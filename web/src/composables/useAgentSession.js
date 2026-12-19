/**
 * Agent 会话：socket 生命周期 + 状态
 *
 * 会话历史由后端持有，前端每次只发本轮输入。所以这里的 messages 是
 * 渲染副本，不是发给模型的真值 —— 不要试图从它反推请求体。
 */

import { reactive, ref, computed, onBeforeUnmount, watch } from 'vue'
import { generateSocketInstance } from '@/utils'
import $api from '@/api'
import useStore from '@/store'
import {
  applyApprovalResponse,
  applyEvent,
  createUserMessage,
  findUserTurnIndex,
  messageText,
  fromModelMessages,
  emptyUsage
} from './agentMessages'
import { referencePayload } from './agentReferences'
import { DEFAULT_PRESET, PRESET_FALLBACK, normalizeMode } from '@/components/ai-agent/presets'

export function useAgentSession(config = {}) {
  const store = useStore()
  const scope = config.scope === 'terminal' ? 'terminal' : 'ops'
  const terminalHostId = config.hostId || ''
  const socket = ref(null)
  const connected = ref(false)
  const connectError = ref('')

  const state = reactive({
    sessionId: '',
    title: '',
    messages: [],
    pendingApprovals: [],
    // usage 是会话累计量（以库里为准），turnUsage 是本轮实时累加
    usage: emptyUsage(),
    turnUsage: emptyUsage(),
    running: false,
    aborted: false,
    error: null,
    finishReason: '',
    policy: null,
    clamped: null,
    availableTools: [],
    waitingForModel: false,
    stopping: false,
    completionId: 0,
    terminalCancelWarning: '',
    plusRequired: null
  })

  const options = reactive({
    models: [],
    presets: [],
    defaultModel: '',
    defaultPreset: DEFAULT_PRESET,
    tools: [],
    skills: [],
    plusAvailable: false
  })

  const savedTerminalPermission = localStorage.getItem('terminalAgentMode')

  const settings = reactive({
    modelId: localStorage.getItem(scope === 'terminal' ? 'terminalAgentModel' : 'agentModel') || '',
    preset: normalizeMode(localStorage.getItem('agentMode')),
    terminalPermission: normalizeMode(savedTerminalPermission)
  })

  let updatedAt
  let pendingEdit
  const draft = ref('')
  const draftReferences = ref({})
  const sessions = ref([])
  const historyNotice = ref('')
  let policyNotice = null

  function clearPolicyNotice() {
    if (policyNotice && historyNotice.value === policyNotice.text) historyNotice.value = ''
    policyNotice = null
  }
  const panelDomains = new Set()
  let panelRefreshTimer = null
  let panelRefreshRunning = false
  let panelDisposed = false

  function schedulePanelRefresh(domains) {
    if (scope !== 'ops' || panelDisposed) return
    for (const domain of Array.isArray(domains) ? domains : []) {
      if (['hosts', 'scripts', 'scheduled_tasks',].includes(domain)) panelDomains.add(domain)
    }
    if (!panelDomains.size || panelRefreshTimer || panelRefreshRunning) return
    panelRefreshTimer = setTimeout(flushPanelRefresh, 100)
  }

  async function flushPanelRefresh() {
    panelRefreshTimer = null
    panelRefreshRunning = true
    const domains = [...panelDomains,]
    panelDomains.clear()
    const jobs = []
    if (domains.includes('hosts')) jobs.push(store.getHostCatalog())
    if (domains.includes('scripts')) jobs.push(store.getScriptCatalog())
    if (domains.includes('scheduled_tasks')) store.panelTaskRevision = (store.panelTaskRevision || 0) + 1
    const results = await Promise.allSettled(jobs)
    if (!panelDisposed && results.some(result => result.status === 'rejected')) {
      historyNotice.value = '面板数据已发生变更，但列表刷新失败，请手动刷新；操作结果不受影响。'
    }
    panelRefreshRunning = false
    schedulePanelRefresh([])
  }

  const cancelledTerminalRequests = new Set()
  const activeTerminalRequests = new Map()
  const pendingTerminalCancellations = new Set()
  let deferredTerminalEndEvent = null
  let plusRequiredTimer = null
  let plusRequiredDeadline = 0
  let plusRequiredRemainingMs = 0

  const canSend = computed(() => connected.value && !state.running && !state.stopping)

  const displayedTools = computed(() => state.running
    ? options.tools.filter(tool => state.availableTools.includes(tool.name))
    : options.tools)
  const selectedHostCount = computed(() => {
    if (scope === 'terminal') return 1
    const current = state.running ? state.messages.findLast(message => message.role === 'user') : draftReferences.value
    return current?.mentionedHosts?.length || 0
  })

  function applyModels(models, defaultModel = '') {
    options.models = Array.isArray(models) ? [...models,] : []
    options.defaultModel = defaultModel || options.models[0] || ''
    if (!settings.modelId || !options.models.includes(settings.modelId)) {
      settings.modelId = options.defaultModel
    }
  }

  // ready 只在 WebSocket 建连时发送。设置页保存 Provider 后连接仍然存在，
  // 因此还要跟随全局配置更新，避免模型下拉框一直停留在旧列表。
  watch(
    () => store.aiConfig?.models,
    (models) => {
      if (Array.isArray(models)) applyModels(models)
    },
    { immediate: true, deep: true }
  )

  function dismissPlusRequired() {
    if (plusRequiredTimer) {
      clearTimeout(plusRequiredTimer)
      plusRequiredTimer = null
    }
    plusRequiredDeadline = 0
    plusRequiredRemainingMs = 0
    state.plusRequired = null
  }

  function resumePlusRequiredTimer() {
    if (!state.plusRequired || plusRequiredTimer) return
    if (plusRequiredRemainingMs <= 0) return dismissPlusRequired()
    plusRequiredDeadline = Date.now() + plusRequiredRemainingMs
    plusRequiredTimer = setTimeout(dismissPlusRequired, plusRequiredRemainingMs)
  }

  function pausePlusRequiredTimer() {
    if (!state.plusRequired || !plusRequiredTimer) return
    plusRequiredRemainingMs = Math.max(0, plusRequiredDeadline - Date.now())
    clearTimeout(plusRequiredTimer)
    plusRequiredTimer = null
  }

  function showPlusRequired(event) {
    dismissPlusRequired()
    state.plusRequired = {
      tool: event.tool,
      effect: event.effect,
      message: event.message || '非读取操作需激活 [Plus] 使用',
      activationPath: event.activationPath || '/setting?tabKey=plus'
    }
    plusRequiredRemainingMs = 10 * 1000
    resumePlusRequiredTimer()
  }

  function resetConversation() {
    pendingEdit = null
    updatedAt = undefined
    draft.value = ''
    draftReferences.value = {}
    state.sessionId = ''
    state.title = ''
    state.messages.splice(0)
    state.pendingApprovals.splice(0)
    state.usage = emptyUsage()
    state.turnUsage = emptyUsage()
    state.running = false
    state.waitingForModel = false
    state.aborted = false
    state.error = null
    state.finishReason = ''
    state.stopping = false
    state.terminalCancelWarning = ''
    dismissPlusRequired()
    deferredTerminalEndEvent = null
    historyNotice.value = ''
    policyNotice = null
  }

  function rollbackEdit() {
    if (!pendingEdit) return
    if (pendingEdit.original) {
      state.messages.splice(pendingEdit.messageIndex, Infinity, ...pendingEdit.original)
    }
    state.pendingApprovals.splice(0)
    state.turnUsage = emptyUsage()
    pendingEdit = null
  }

  function handleEvent(event) {
    if (event.interruptedSessionId) {
      historyNotice.value = '原会话已保留，工具操作记录已另存为“已中断”分支'
      refreshSessions()
    }
    const editing = Boolean(pendingEdit)
    if (pendingEdit) {
      if (event.type === 'turn_start') {
        pendingEdit.original = state.messages.splice(pendingEdit.messageIndex, Infinity, pendingEdit.message)
      } else if (event.type === 'finish') {
        // 服务端仅在编辑已提交后发送 finish。
        pendingEdit = null
      } else if (['error', 'aborted', 'stopped',].includes(event.type)) {
        rollbackEdit()
      }
    }
    if (['turn_start', 'finish', 'aborted', 'stopped', 'error',].includes(event.type)
      || (event.type === 'tool_result' && event.toolCallId && event.toolCallId === policyNotice?.toolCallId)) {
      clearPolicyNotice()
    }
    switch (event.type) {
      case 'error': {
        const last = state.messages.at(-1)
        if (!editing && event.referencesRejected && last?.role === 'user') {
          // 服务端在建会话前拒绝引用，本地也撤回尚未落盘的用户气泡。
          state.messages.pop()
          if (!draft.value && !draftReferences.value.skillInvocation && !draftReferences.value.mentionedHosts?.length) {
            draft.value = messageText(last)
            draftReferences.value = {
              skillInvocation: last.skillInvocation, mentionedHosts: last.mentionedHosts,
              ...(last.referenceSpans && { referenceSpans: last.referenceSpans })
            }
          }
        }
        applyEvent(state, event)
        return
      }
      case 'panel_data_changed':
        schedulePanelRefresh(event.domains)
        return
      case 'policy_clamped': {
        const label = PRESET_FALLBACK.find(preset => preset.key === event.mode)?.label || '协助'
        historyNotice.value = `主机「${ event.hostName }」限制了权限，本次操作按「${ label }」模式执行`
        policyNotice = { toolCallId: event.toolCallId, text: historyNotice.value }
        return
      }
      case 'skills_updated':
        if (scope === 'ops') store.panelSkillRevision = (store.panelSkillRevision || 0) + 1
        options.skills = Array.isArray(event.skills) ? event.skills : []
        return

      case 'ready':
        applyModels(event.models, event.defaultModel)
        options.presets = (event.presets || []).filter(preset => PRESET_FALLBACK.some(item => item.key === preset.key))
        options.defaultPreset = normalizeMode(event.defaultPreset)
        options.skills = Array.isArray(event.skills) ? event.skills : []
        options.tools = Array.isArray(event.tools) ? event.tools : []
        options.plusAvailable = Boolean(event.plusAvailable)
        return

      case 'turn_start':
        if (Array.isArray(event.availableToolMetadata)) {
          const current = new Map(options.tools.map((tool) => [tool.name, tool,]))
          for (const tool of event.availableToolMetadata) current.set(tool.name, tool)
          options.tools = [...current.values(),]
        }
        applyEvent(state, event)
        return

      case 'session_created':
        state.sessionId = event.session.id
        state.title = event.session.title
        return

      case 'session_saved':
        if (event.session.id !== state.sessionId) return
        updatedAt = event.session.updatedAt
        state.title = event.session.title
        // 库里的累计量是权威值，本轮增量已并入其中，就地清零避免重复计
        if (event.session.usage) {
          state.usage = { ...emptyUsage(), ...event.session.usage }
          state.turnUsage = emptyUsage()
        }
        refreshSessions()
        return

      case 'history_repaired':
        historyNotice.value = `已修复 ${ event.count } 处中断遗留的工具调用记录`
        return

      case 'compacted':
        // 压缩会丢掉原始细节，必须让用户知道，否则会疑惑"它怎么忘了前面说的"
        historyNotice.value = event.degraded
          ? `上下文超出预算，已裁剪最早的 ${ event.droppedCount } 条对话（摘要生成失败，细节已丢失）`
          : `上下文已压缩：${ event.droppedCount } 条历史对话被浓缩为摘要`
        return

      case 'pending_approvals':
        // 重连后后端告知仍有挂起的审批，但缺少完整上下文，
        // 只提示用户，具体卡片等后端重发 approval_request
        if (event.items?.length) {
          historyNotice.value = `有 ${ event.items.length } 个操作仍在等待确认`
        }
        return

      case 'tool_requires_plus':
        options.plusAvailable = false
        showPlusRequired(event)
        return

      case 'terminal_command_request':
        handleTerminalCommand(event)
        return

      case 'terminal_command_cancel':
        handleTerminalCommandCancel(event)
        return

      case 'stopped':
      case 'aborted':
        if (pendingTerminalCancellations.size) {
          deferredTerminalEndEvent = event
          return
        }
        applyEvent(state, event)
        return

      default:
        applyEvent(state, event)
    }
  }

  function connect() {
    if (socket.value) return
    const instance = generateSocketInstance('/ai-agent')
    socket.value = instance

    instance.on('connect', () => {
      connected.value = true
      connectError.value = ''
    })
    instance.on('connect_error', (error) => {
      connected.value = false
      connectError.value = error.message === 'No Cookie' ? '登录状态已失效，请重新登录' : error.message
    })
    instance.on('disconnect', () => {
      connected.value = false
      rollbackEdit()
      clearPolicyNotice()
      // 后端在 socket 断开时会中止本轮并清掉挂起的审批，前端必须同步收尾：
      // 只把 running 置 false 的话，进行中和等待确认的卡片会永远转圈
      const disconnectEvent = { type: 'error', message: '与服务端的连接已断开，本次任务已中止' }
      if (activeTerminalRequests.size) {
        deferredTerminalEndEvent = disconnectEvent
        cancelActiveTerminalRequests('Agent 连接已断开，正在中断远端命令')
      } else if (state.running || state.pendingApprovals.length) {
        applyEvent(state, disconnectEvent)
      }
      state.pendingApprovals.splice(0)
    })
    instance.on('agent_event', handleEvent)
  }

  function disconnect() {
    clearPolicyNotice()
    if (!socket.value) return
    cancelActiveTerminalRequests('Agent 面板已关闭，正在中断远端命令')
    socket.value.off('agent_event', handleEvent)
    socket.value.close()
    socket.value = null
    connected.value = false
  }

  function send(text, extra = {}) {
    const content = String(text || '').trim()
    if (!content || !canSend.value) return

    clearPolicyNotice()
    const { skillInvocation, mentionedHosts, referenceSpans } = extra.references || {}
    const references = { skillInvocation, mentionedHosts: scope === 'ops' ? mentionedHosts : undefined, referenceSpans }
    state.availableTools = []
    const message = { ...createUserMessage(content), ...references }
    if (extra.edit) pendingEdit = { ...extra.edit, message }
    else state.messages.push(message)
    state.aborted = false
    state.error = null
    state.terminalCancelWarning = ''
    state.running = true

    socket.value.emit('ws_agent_run', {
      sessionId: state.sessionId || undefined,
      input: content,
      ...(extra.edit && {
        editTurnIndex: extra.edit.turnIndex,
        editUpdatedAt: updatedAt,
        editTurnCount: state.messages.filter(item => item.role === 'user').length
      }),
      ...referencePayload(references),
      modelId: settings.modelId,
      permission: settings.preset,
      ...(scope === 'terminal' ? { hostIds: [terminalHostId,] } : {}),
      scope,
      hostId: scope === 'terminal' ? terminalHostId : undefined,
      terminalPermission: scope === 'terminal' ? settings.terminalPermission : undefined,
      terminalContext: scope === 'terminal' ? extra.terminalContext : undefined
    })
  }

  async function editAndResend(message, content, extra = {}) {
    if (!canSend.value) throw new Error('当前无法发送消息，请检查连接和任务状态')
    if (!state.sessionId) throw new Error('当前消息尚未保存，请稍后再试')
    const messageIndex = state.messages.findIndex(item => item.id === message.id)
    const turnIndex = findUserTurnIndex(state.messages, message.id)
    if (messageIndex === -1 || turnIndex === -1) throw new Error('未找到要编辑的消息')

    if (!content?.trim()) throw new Error('消息内容不能为空')
    send(content, { ...extra, references: extra.references || message, edit: { messageIndex, turnIndex } })
  }

  async function handleTerminalCommand(event) {
    if (!socket.value || scope !== 'terminal') return
    activeTerminalRequests.set(event.requestId, event.toolCallId)
    let result = { ok: false, error: '当前不在终端 AI 会话中' }
    try {
      result = await config.onTerminalCommand?.({
        ...event,
        reportProgress: (progress = {}) => {
          socket.value?.emit('ws_terminal_command_progress', {
            requestId: event.requestId,
            phase: progress.phase,
            output: progress.output,
            capturedAt: progress.capturedAt,
            durationMs: progress.durationMs
          })
        }
      }) || { ok: false, error: '终端命令处理器不可用' }
    } catch (error) {
      result = { ok: false, error: error.message || '写入终端失败' }
    } finally {
      activeTerminalRequests.delete(event.requestId)
    }
    // 已取消的请求不再回写 agent socket；服务端已结束该等待，回写只会
    // 产生“请求已失效”的噪声。
    if (cancelledTerminalRequests.delete(event.requestId)) {
      if (result.ok && !pendingTerminalCancellations.has(event.requestId)) {
        state.terminalCancelWarning = ''
      }
      return
    }
    socket.value?.emit('ws_terminal_command_result', {
      requestId: event.requestId,
      ok: Boolean(result.ok),
      error: result.error,
      output: result.output,
      capturedAt: result.capturedAt,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      outcome: result.outcome,
      truncated: result.truncated,
      interruptDurationMs: result.interruptDurationMs
    })
  }

  async function handleTerminalCommandCancel(event) {
    if (scope !== 'terminal' || !event.requestId) return
    if (pendingTerminalCancellations.has(event.requestId)) return
    cancelledTerminalRequests.add(event.requestId)
    pendingTerminalCancellations.add(event.requestId)
    state.stopping = true
    state.terminalCancelWarning = ''
    let result
    try {
      result = await config.onTerminalCommandCancel?.(event)
    } catch (error) {
      result = { ok: false, error: error.message || '发送中断请求失败' }
    } finally {
      pendingTerminalCancellations.delete(event.requestId)
      state.stopping = pendingTerminalCancellations.size > 0
    }

    if (!result?.ok) {
      state.terminalCancelWarning = result?.error || '无法确认远端命令已停止，请在终端中人工核对'
    }

    if (!pendingTerminalCancellations.size && deferredTerminalEndEvent) {
      const finalEvent = deferredTerminalEndEvent
      deferredTerminalEndEvent = null
      applyEvent(state, finalEvent)
    }
  }

  async function interruptTerminalCommand(part) {
    if (scope !== 'terminal' || part.status !== 'running' || part.terminalPhase !== 'running'
      || !part.requestId || activeTerminalRequests.get(part.requestId) !== part.toolCallId) return
    part.terminalPhase = 'interrupting'
    try {
      const result = await config.onTerminalCommandCancel?.({ requestId: part.requestId })
      if (result?.ok || !activeTerminalRequests.has(part.requestId)) return
      state.terminalCancelWarning = result?.error || '无法确认命令已停止'
    } catch (error) {
      state.terminalCancelWarning = error.message
    }
    if (part.status === 'running') part.terminalPhase = 'running'
  }

  function cancelActiveTerminalRequests(reason) {
    for (const requestId of activeTerminalRequests.keys()) {
      handleTerminalCommandCancel({ requestId, reason })
    }
  }

  function stop() {
    if (!socket.value) return
    cancelActiveTerminalRequests('用户已停止对话，正在中断远端命令')
    socket.value.emit('ws_agent_stop')
  }

  function respondApproval(requestId, approved, scope = 'once') {
    if (!socket.value) return
    socket.value.emit('ws_agent_approve', { requestId, approved, scope })
    applyApprovalResponse(state, requestId, approved)
  }

  async function refreshSessions() {
    try {
      const params = scope === 'terminal'
        ? { scope: 'terminal', hostId: terminalHostId }
        : { scope: 'ops' }
      const { data } = await $api.getAgentSessions(params)
      sessions.value = data || []
    } catch {
      // 列表拉取失败不该打断对话，静默处理
    }
  }

  async function loadSession(id) {
    if (state.running) return
    const { data } = await $api.getAgentSessionDetail(id)
    if (!state.running) applySession(data)
  }

  function applySession(data) {
    if ((data.scope || 'ops') !== scope || (scope === 'terminal' && data.hostId !== terminalHostId)) {
      throw new Error('该会话不属于当前 AI 助手')
    }
    resetConversation()
    state.sessionId = data.id
    updatedAt = data.updatedAt
    state.title = data.title
    state.messages.push(...fromModelMessages(data.messages, data.toolMeta, data.turnMeta))
    state.usage = { ...emptyUsage(), ...(data.usage || {}) }
    if (data.modelId && options.models.includes(data.modelId)) settings.modelId = data.modelId
    if (scope === 'terminal') settings.terminalPermission = normalizeMode(data.permission)
    else settings.preset = normalizeMode(data.permission)
  }

  async function forkSession(turnIndex, messageIndex) {
    if (state.running) throw new Error('当前任务仍在执行')
    if (!state.sessionId) throw new Error('当前消息尚未保存，请稍后再试')
    const { data } = await $api.forkAgentSession(state.sessionId, { turnIndex, messageIndex })
    if (!state.running) applySession(data)
    await refreshSessions()
    return data
  }

  async function removeSession(id) {
    await $api.removeAgentSession(id)
    if (state.sessionId === id) resetConversation()
    await refreshSessions()
  }

  async function clearSessions() {
    const params = scope === 'terminal'
      ? { scope: 'terminal', hostId: terminalHostId }
      : { scope: 'ops' }
    await $api.clearAgentSessions(params)
    resetConversation()
    await refreshSessions()
  }

  async function renameSession(id, title) {
    const { data } = await $api.updateAgentSession(id, { title })
    if (state.sessionId === id) {
      state.title = title
      updatedAt = data.updatedAt
    }
    await refreshSessions()
  }

  function setModel(modelId) {
    settings.modelId = modelId
    localStorage.setItem(scope === 'terminal' ? 'terminalAgentModel' : 'agentModel', modelId)
  }

  function setPreset(preset) {
    settings.preset = normalizeMode(preset)
    localStorage.setItem('agentMode', settings.preset)
  }

  function setTerminalPermission(permission) {
    settings.terminalPermission = normalizeMode(permission)
    localStorage.setItem('terminalAgentMode', settings.terminalPermission)
  }

  onBeforeUnmount(() => {
    panelDisposed = true
    clearTimeout(panelRefreshTimer)
    panelDomains.clear()
    dismissPlusRequired()
    disconnect()
  })

  return {
    socket,
    connected,
    connectError,
    draft,
    draftReferences,
    displayedTools,
    selectedHostCount,
    editAndResend,
    state,
    options,
    settings,
    sessions,
    historyNotice,
    canSend,
    connect,
    disconnect,
    send,
    stop,
    interruptTerminalCommand,
    dismissPlusRequired,
    pausePlusRequiredTimer,
    resumePlusRequiredTimer,
    respondApproval,
    resetConversation,
    refreshSessions,
    loadSession,
    forkSession,
    removeSession,
    clearSessions,
    renameSession,
    setModel,
    setPreset,
    setTerminalPermission
  }
}
