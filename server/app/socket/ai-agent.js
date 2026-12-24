/**
 * Agent 的 WebSocket 通道
 *
 * 复用 createSecureWs 的统一鉴权，与 /terminal、/sftp-v2 等保持一致。
 *
 * 客户端 → 服务端：
 *   ws_agent_run      发起一个 turn { sessionId?, input, modelId, permission, scope }
 *                     terminal 额外携带 hostIds、hostId 与终端上下文
 *                     只发本轮输入，历史由后端持有
 *   ws_agent_approve  回传审批结果 { requestId, approved, scope }
 *   ws_agent_stop     中断当前 turn
 *
 * 服务端 → 客户端：统一用 agent_event 事件，payload.type 区分种类。
 * 单一事件通道比十几个具名事件更好维护，前端一个 switch 就能分发。
 */

import { createSecureWs } from '../utils/ws-tool.js'
import { parseCookies } from '../utils/verify-auth.js'
import { getClientIP } from '../utils/tools.js'
import { RuntimeState } from '../utils/runtime-state.js'
import { resolveReferences } from '../ai/references.js'
import { listSkills, skillEvents } from '../ai/skills/registry.js'
import { runTurn } from '../ai/runtime.js'
import { resolveApproval, clearSession, listPending } from '../ai/approval.js'
import { clearBySession } from '../ai/output-store.js'
import { disconnect as disconnectHost } from '../ai/ssh.js'
import { PRESETS, DEFAULT_PRESET, normalizeMode } from '../ai/policy.js'
import { listConfiguredModels } from '../ai/provider.js'
import { listToolMetadata } from '../ai/tools/registry.js'
// 会话的读取走 REST（controller/agent-session.js），socket 只负责跑 turn。
// 同一件事只留一条路径，避免两边行为漂移。
import { createSession, getSession, appendTurn, prepareUserEdit } from '../ai/session-store.js'
import { resolveTerminalDispatch, reportTerminalDispatchProgress, clearTerminalDispatchBySession } from '../ai/terminal-dispatch.js'
import { claimSessionRun, releaseSessionRun } from '../ai/session-run-lock.js'

const runtimeState = new RuntimeState().getInstance()

/** Plus 是否可用，判定方式与 utils/decrypt-file.js 保持一致 */
function isPlusAvailable() {
  return Boolean(runtimeState.getDecryptKey()) && !runtimeState.getPlusKicked()
}

/**
 * 审计用的操作者标识。
 *
 * verifyWsAuthSync 只做校验、不往 socket 上挂用户信息，而 easynode 是
 * 单用户面板，所以用 session 前缀 + 客户端 IP 作为操作者标识 —— 事后
 * 至少能对上是哪个登录会话、从哪个 IP 发起的。
 */
function resolveOperator(socket) {
  const ip = getClientIP(socket.conn.remoteAddress, socket.handshake.headers['x-forwarded-for'])
  const { session } = parseCookies(socket.handshake.headers.cookie || '')
  const sessionTag = session ? String(session).slice(0, 8) : 'unknown'
  return `${ sessionTag }@${ ip }`
}

/** socket.id -> { controller, sessionId, scope, editing } */
const active = new Map()

function createEmitter(socket) {
  return (payload) => {
    if (socket.disconnected) return
    socket.emit('agent_event', payload)
  }
}

/** 断开该会话用过的 agent SSH 连接 */
function releaseHosts(hostIds) {
  for (const hostId of hostIds || []) disconnectHost(hostId)
}

function abortActive(socketId) {
  const entry = active.get(socketId)
  if (!entry) return
  try {
    entry.controller.abort()
  } catch {
    // 忽略
  }
}

export default (httpServer) => {
  const serverIo = createSecureWs(httpServer, '/ai-agent')

  const publishSkills = skills => serverIo.emit('agent_event', { type: 'skills_updated', skills })
  skillEvents.on('change', publishSkills)
  httpServer.once('close', () => skillEvents.off('change', publishSkills))

  serverIo.on('connection', (socket) => {
    const operator = resolveOperator(socket)
    logger.info(`ai-agent websocket 已连接: ${ operator }`)
    const emit = createEmitter(socket)
    // 只记录实际通过主机策略校验的全局目标，查询目录不会建立或释放 SSH。
    const usedHostIds = new Set()

    // 连接建立后先告诉前端可用的模型与权限预设，避免前端再发一轮 HTTP
    Promise.all([listConfiguredModels(), listToolMetadata()])
      .then(async ([config, tools]) => {
        const skills = await listSkills()
        emit({
          type: 'ready',
          models: config.models,
          defaultModel: config.defaultModel,
          presets: Object.values(PRESETS).map(({ key, label, desc }) => ({ key, label, desc })),
          defaultPreset: DEFAULT_PRESET,
          plusAvailable: isPlusAvailable(),
          skills,
          tools
        })
      })
      .catch((error) => emit({ type: 'error', message: error.message }))

    socket.on('ws_agent_run', async (payload = {}) => {
      const { input, modelId, permission, hostIds, hostId, terminalContext, terminalPermission } = payload
      const scope = payload.scope === 'terminal' ? 'terminal' : 'ops'
      // 只有未传字段才继承旧客户端字段或历史值；显式无效值必须回退协助。
      const requestedPermission = scope === 'terminal' && terminalPermission !== undefined
        ? terminalPermission : permission
      // 全局助手统一按面板范围工作，忽略旧客户端的选择；终端仍须显式绑定。
      const selectedHostIds = scope === 'terminal' && Array.isArray(hostIds) ? hostIds : []

      if (active.has(socket.id)) {
        return emit({ type: 'error', message: '当前会话仍有任务在执行，请先停止' })
      }
      if (!input || typeof input !== 'string' || !input.trim()) {
        return emit({ type: 'error', message: '消息内容不能为空' })
      }

      const editing = payload.editTurnIndex !== undefined
      if ((editing || payload.sessionId) && (typeof payload.sessionId !== 'string' || !payload.sessionId)) {
        return emit({ type: 'error', message: '无效的会话标识' })
      }
      if (scope === 'terminal' && (!hostId || !terminalContext || typeof terminalContext.output !== 'string'
        || terminalContext.output.length > 16 * 1024 || selectedHostIds.length !== 1 || selectedHostIds[0] !== hostId)) {
        return emit({ type: 'error', message: '终端 AI 缺少当前终端上下文或目标主机' })
      }

      const controller = new AbortController()
      const entry = { controller, sessionId: '', scope, editing }
      active.set(socket.id, entry)
      function lock(id) {
        if (!claimSessionRun(id, socket.id)) throw new Error('该会话正在其他客户端执行，请稍后再试')
        entry.sessionId = id
      }

      try {
        // 已有会话从读取历史开始持锁，编辑和重新生成始终使用同一次引用校验。
        if (payload.sessionId) lock(payload.sessionId)
        let references
        try {
          references = await resolveReferences(payload, scope)
        } catch (error) {
          return emit({ type: 'error', message: error.message, referencesRejected: true })
        }
        if (socket.disconnected) return
        if (controller.signal.aborted) return emit({ type: 'stopped' })
        let session
        if (payload.sessionId) {
          session = await getSession(payload.sessionId)
          if (!session) throw new Error('会话不存在，请刷新后再试')
          if ((session.scope || 'ops') !== scope) throw new Error('不能在不同类型的 AI 会话之间混用历史')
          if (scope === 'terminal' && session.hostId !== hostId) throw new Error('当前终端与历史会话主机不一致')
        } else {
          session = await createSession({
            hostIds: selectedHostIds,
            modelId,
            permission: normalizeMode(requestedPermission),
            scope,
            hostId: scope === 'terminal' ? hostId : ''
          })
          lock(session.id)
          emit({ type: 'session_created', session: { id: session.id, title: session.title } })
        }
        if (socket.disconnected) return
        if (controller.signal.aborted) return emit({ type: 'stopped' })
        // 长会话落盘时会丢弃过早的轮次，旧页面即使拿到最新时间戳也可能指向错误的消息。
        if (editing && (payload.editUpdatedAt !== session.updatedAt
          || payload.editTurnCount !== session.messages.filter(message => message.role === 'user').length)) {
          throw new Error('会话已变更，请重新打开会话后再编辑')
        }
        const editSession = editing ? prepareUserEdit(session, payload.editTurnIndex, input) : undefined
        const pendingApprovals = listPending(session.id)
        if (pendingApprovals.length) emit({ type: 'pending_approvals', items: pendingApprovals })

        const requestedMode = normalizeMode(requestedPermission === undefined ? session.permission : requestedPermission)
        const turnCreatedAt = Date.now()
        const userMessage = { role: 'user', content: input }
        let turnResult
        let endEvent
        // 编辑成功必须等到落盘再通知前端，避免客户端提前丢弃旧分支。
        const onEvent = event => {
          if (editing && ['finish', 'error', 'aborted'].includes(event.type)) endEvent = event
          else emit(event)
        }
        try {
          turnResult = await runTurn({
            sessionId: session.id,
            editSession,
            userId: operator,
            userMessage,
            modelId: modelId || session.modelId,
            permission: requestedMode,
            hostIds: selectedHostIds,
            usedHostIds,
            scope,
            terminalHostId: scope === 'terminal' ? hostId : undefined,
            terminalPermission: scope === 'terminal' ? requestedMode : undefined,
            terminalContext: scope === 'terminal' ? terminalContext : undefined,
            signal: controller.signal,
            emit: onEvent
          }, references)
        } catch (error) {
          if (editing) throw error
          emit({ type: 'error', message: error.message })
        }

        const failedEdit = editing && (controller.signal.aborted || socket.disconnected || endEvent?.type === 'error'
          || ['abort', 'error'].includes(turnResult.finishReason) || !turnResult.responseMessages?.length)
        const patch = {
          editSession,
          permission: requestedMode,
          newMessages: [userMessage, ...(turnResult?.responseMessages || [])],
          createdAt: turnCreatedAt,
          references: references.meta,
          toolMeta: turnResult?.toolMeta,
          warning: turnResult?.warning,
          usage: turnResult?.usage
        }
        if (failedEdit) {
          // 已执行的操作不能随中止丢失，单独保存其记录，保留原会话。
          const event = controller.signal.aborted ? { type: 'stopped' }
            : endEvent && endEvent.type !== 'finish' ? endEvent : { type: 'error', message: '编辑未完成，原会话已保留' }
          if (Object.keys(turnResult.toolMeta || {}).length || patch.newMessages.some(msg => msg.role === 'tool')) {
            const branch = await appendTurn(session.id, { ...patch, interruptedEdit: true })
            event.interruptedSessionId = branch.id
          }
          return emit(event)
        }
        const saved = await appendTurn(session.id, patch)
        if (endEvent) emit(endEvent)
        emit({
          type: 'session_saved',
          session: { id: saved.id, title: saved.title, usage: saved.usage, updatedAt: saved.updatedAt }
        })
      } catch (error) {
        logger.error(`[ai-agent] turn 失败: ${ error.message }`)
        emit({ type: 'error', message: error.message })
      } finally {
        active.delete(socket.id)
        if (entry.sessionId) releaseSessionRun(entry.sessionId, socket.id)
        if (scope === 'ops' && (socket.disconnected || controller.signal.aborted)) {
          releaseHosts(usedHostIds)
          usedHostIds.clear()
        }
      }
    })

    socket.on('ws_agent_approve', (payload = {}) => {
      const { requestId, approved, scope } = payload
      if (!requestId) return emit({ type: 'error', message: '缺少 requestId' })
      const result = resolveApproval(requestId, { approved, scope })
      if (!result.ok) emit({ type: 'error', message: result.error })
    })

    socket.on('ws_agent_stop', () => {
      abortActive(socket.id)
      if (!active.get(socket.id)?.editing) emit({ type: 'stopped' })
    })

    socket.on('ws_terminal_command_result', (payload = {}) => {
      // 迟到的命令结果不能把下一轮对话标成失败。
      resolveTerminalDispatch(payload.requestId, payload)
    })

    socket.on('ws_terminal_command_progress', (payload = {}) => {
      reportTerminalDispatchProgress(payload.requestId, payload)
    })

    socket.on('disconnect', () => {
      const entry = active.get(socket.id)
      abortActive(socket.id)
      if (entry?.sessionId) {
        clearSession(entry.sessionId)
        clearTerminalDispatchBySession(entry.sessionId)
        clearBySession(entry.sessionId)
      }
      // agent 建立的 SSH 连接虽有空闲超时兜底，但用户关掉面板后没必要
      // 再占着连接，主动断开
      releaseHosts(usedHostIds)
      logger.info('ai-agent websocket 已断开')
    })
  })
}
