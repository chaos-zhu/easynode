/**
 * Agent 运行时
 *
 * 消费 streamText 的 fullStream，把 AI SDK 的事件映射成 easynode 自己的
 * socket 事件协议。之所以不用 AI SDK 的 HTTP data stream，是因为这里需要
 * 双向通信：审批回传、中途停止、切换权限档位。
 *
 * 审批采用"在回调里 await"的方式而不是 SDK 的 'user-approval' 状态 ——
 * 后者要求客户端按 HTTP 往返的方式续跑，在 socket 架构下反而更绕。
 */

import { streamText, stepCountIs } from 'ai'
import { createHash } from 'node:crypto'
import { resolveModel } from './provider.js'
import { redact } from './redact.js'
import { resolveReferences, publicReferences, withReferences } from './references.js'
import { prepareSkillChange, skillMutations } from './skills/management.js'
import { buildTools } from './tools/index.js'
import { getToolSpec, requiresPlus } from './tools/spec.js'
import { loadToolDefinitions, publicToolMetadata, toolInfo } from './tools/registry.js'
import { createMcpClientManager } from './mcp/client.js'
import { checkRestrictedToolAccess } from './tools/executors.js'
import { buildSystemPrompt } from './prompt.js'
import { classifyCommand, Risk, primaryReason } from './safety.js'
import {
  DEFAULT_PRESET,
  Effect,
  Mode,
  isEffectAllowed,
  needsApproval,
  normalizeMode,
  resolveEffectivePolicy,
  strongerEffect
} from './policy.js'
import { requestApproval } from './approval.js'
import { compactMessages, isContextLengthError } from './compaction.js'
import { resolveHostAccess, resolvePanelHostAccess, buildAllowedHostIds } from './host-access.js'
import { loadForModel } from './session-store.js'
import { writeAudit, ACTION } from './audit.js'
import { HostListDB } from '../utils/db-class.js'
import { requestTerminalDispatch } from './terminal-dispatch.js'
import { PANEL_BATCH_SCHEMAS, preparePanelBatch, resolvePanelBatchAccess } from '../services/panel-batch.js'
import { getScriptById } from '../services/script-library.js'
import { classifyReadPath, stricterDataRisk } from './data-policy.js'
import { buildWriteFilePreview } from './write-preview.js'
import { resolveRemotePath } from './remote-path.js'
import { isSensitiveMutationPath } from './file-mutation-policy.js'
import {
  findStoredTask,
  normalizeTaskInput,
  resolveTaskScript,
  scheduledTaskDeleteFingerprint,
  scheduledTaskFingerprint
} from '../services/scheduled-task-store.js'

const hostListDB = new HostListDB().getInstance()

/**
 * 组装目标主机摘要。具体调用仍按目标主机自己的策略判定，多主机之间
 * 不再互相收紧工具范围。
 */
async function loadHostSummaries(hostIds, sessionMode) {
  const policy = resolveEffectivePolicy(sessionMode)
  if (!hostIds?.length) return { hosts: [], policy }

  const hosts = await hostListDB.findAsync({ _id: { $in: hostIds } })
  const summaries = hosts.map((host) => {
    const resolved = resolveEffectivePolicy(sessionMode, host.aiPolicy)
    return {
      hostId: host._id,
      name: host.name,
      host: host.host,
      port: host.port,
      username: host.username,
      enabled: resolved.enabled,
      mode: resolved.mode,
      maxEffect: resolved.maxEffect,
      clamped: resolved.clamped.mode || resolved.clamped.effect
    }
  })
  policy.clamped = {
    mode: summaries.some((item) => item.mode !== policy.mode),
    effect: summaries.some((item) => item.maxEffect === Effect.READ)
  }
  policy.enabled = summaries.some((item) => item.enabled)
  // 终端会话绑定单台主机，MCP 等无 hostArg 的工具也遵守该主机模式上限。
  if (summaries.length === 1) {
    policy.mode = summaries[0].mode
    policy.preset = policy.mode
    policy.maxEffect = summaries[0].maxEffect
  }
  return { hosts: summaries, policy }
}

/**
 * 构造 toolApproval 回调
 *
 * 四段判定，顺序不能变：
 *   1. deny  —— 硬拦截，任何档位都不放行，也不询问用户
 *   2. 主机策略 —— 目标主机的操作上限
 *   3. Plus —— 写入/删除在审批前即时验权
 *   4. 审批 —— 自动放行或挂起等用户
 */
function createToolApproval(ctx) {
  return async ({ toolCall }) => {
    const spec = ctx.toolDefinitionMap?.get(toolCall.toolName) || getToolSpec(toolCall.toolName)
    if (!spec) return 'not-applicable'

    const input = toolCall.input || {}
    const info = toolInfo(spec)
    if (info) {
      ctx.toolMeta[toolCall.toolCallId] = {
        ...(ctx.toolMeta[toolCall.toolCallId] || {}),
        toolInfo: info
      }
    }
    let approvalInput = input
    let approvalPreview = null
    let dataRisk = null
    let approvedReadPath = null
    let hostPolicy = ctx.policy
    let hostName
    const hostId = spec.hostArg ? input[spec.hostArg] : null
    if (hostId) {
      try {
        const access = await resolveHostAccess(hostId, ctx)
        hostPolicy = access.policy
        hostName = access.host.name
        if (ctx.scope === 'ops') {
          ctx.toolMeta[toolCall.toolCallId] = {
            ...ctx.toolMeta[toolCall.toolCallId],
            targetHost: {
              hostId: access.host._id,
              name: access.host.name,
              address: `${ access.host.host }:${ access.host.port || 22 }`
            }
          }
        }
      } catch (error) {
        return denyToolCall(ctx, toolCall, input, error.message, '主机策略')
      }
    }

    let verdict = null
    let effect = spec.effect
    let risk = Risk.NORMAL
    let reason = null
    let targets = []
    let sensitiveDisclosure = false
    let scriptHash = null
    let scheduledTaskHash = null
    let hostPolicies = []
    let panelBatchHash = null
    let skillChange = null

    if (skillMutations.includes(toolCall.toolName)) {
      try {
        if (ctx.scope !== 'ops') throw new Error('仅全局助手可管理 Skill')
        skillChange = await prepareSkillChange(toolCall.toolName, input)
        approvalInput = skillChange.preview
        targets = [`${ approvalInput.name } (@${ approvalInput.slug })`]
        if (effect === Effect.DELETE) {
          risk = Risk.HIGH
          reason = { level: risk, category: '删除 Skill', reason: '删除后无法再引用该 Skill，已有会话记录会保留。' }
        }
      } catch (error) {
        return denyToolCall(ctx, toolCall, input, error.message, 'Skill 管理')
      }
    }

    if (Object.hasOwn(PANEL_BATCH_SCHEMAS, toolCall.toolName)) {
      try {
        if (ctx.scope !== 'ops') throw new Error('面板管理工具仅供全局助手使用')
        const batch = await preparePanelBatch(toolCall.toolName, input)
        panelBatchHash = batch.fingerprint
        approvalPreview = {
          type: 'panel_batch', domain: batch.domain, action: batch.action,
          items: batch.items.map(({ id, name, changed, group, members, affectedTasks, changes }) => ({
            id, name, changed, group, members, affectedTasks,
            changes: changes.map(change => change.diff ? { field: change.field, diff: change.diff } : change)
          }))
        }
        approvalInput = { domain: batch.domain, action: batch.action, count: batch.items.length, targets: batch.items.map(item => item.name) }
        targets = batch.items.map(item => item.name)
        const access = await resolvePanelBatchAccess(batch, ctx)
        effect = access.effect
        risk = access.risk
        reason = access.reason
        hostPolicies = access.hostPolicies
      } catch (error) {
        return denyToolCall(ctx, toolCall, input, error.message, '面板批量管理')
      }
    }

    if (toolCall.toolName === 'run_script') {
      const script = await getScriptById(input.scriptId)
      if (!script?.command) {
        return denyToolCall(ctx, toolCall, input, '脚本不存在或没有可执行内容，请先刷新脚本库后重试', '脚本库')
      }
      verdict = classifyCommand(script.command)
      effect = verdict.effect
      risk = verdict.risk
      reason = primaryReason(verdict)
      targets = verdict.targets
      sensitiveDisclosure = hasSensitiveRead(verdict)
      scriptHash = createHash('sha256').update(script.command).digest('hex')
      approvalInput = {
        ...input,
        scriptName: script.name,
        command: script.command
      }
      ctx.toolMeta[toolCall.toolCallId] = {
        ...(ctx.toolMeta[toolCall.toolCallId] || {}),
        scriptName: script.name
      }
    }

    if (toolCall.toolName === 'read_file') {
      const realPath = await resolveRemotePath(input.hostId, input.path)
      dataRisk = stricterDataRisk(classifyReadPath(input.path), classifyReadPath(realPath))
      approvedReadPath = realPath
      effect = Effect.READ
      risk = dataRisk.risk
      targets = [realPath]
      if (risk === Risk.HIGH) {
        reason = dataRisk
        sensitiveDisclosure = true
        approvalPreview = { type: 'read_file', path: input.path, realPath, sensitiveDisclosure: true }
      }
    }

    const isTerminalCommand = ctx.scope === 'terminal' && toolCall.toolName === 'terminal_command'
    if ((toolCall.toolName === 'exec_command' || isTerminalCommand) && input.command) {
      verdict = classifyCommand(
        input.cwd ? `cd ${ input.cwd } && ${ input.command }` : String(input.command)
      )
      effect = verdict.effect
      risk = verdict.risk
      reason = primaryReason(verdict)
      targets = verdict.targets
      sensitiveDisclosure = hasSensitiveRead(verdict)
    }

    if (['scheduled_task_create', 'scheduled_task_update', 'scheduled_task_delete'].includes(toolCall.toolName)) {
      try {
        const existing = input.taskId ? await findStoredTask(input.taskId) : null
        if (input.taskId && !existing) throw new Error('定时任务不存在')

        if (toolCall.toolName === 'scheduled_task_delete') {
          effect = Effect.DELETE
          risk = Risk.NORMAL
          targets = existing.hostIds
          scheduledTaskHash = scheduledTaskDeleteFingerprint(existing)
          approvalInput = { taskId: existing._id, taskName: existing.name, hostIds: existing.hostIds }
        } else {
          const normalized = await normalizeTaskInput(input, existing)
          const finalTask = existing ? { ...existing, ...normalized } : normalized
          const resolvedScript = await resolveTaskScript(finalTask)
          verdict = classifyCommand(resolvedScript.command)
          effect = strongerEffect(Effect.WRITE, verdict.effect)
          risk = verdict.risk
          reason = primaryReason(verdict)
          targets = verdict.targets
          scheduledTaskHash = await scheduledTaskFingerprint(finalTask)
          approvalInput = {
            ...input,
            hostIds: finalTask.hostIds,
            scriptName: resolvedScript.scriptName,
            command: resolvedScript.command
          }
        }

        hostPolicies = await Promise.all((toolCall.toolName === 'scheduled_task_delete'
          ? existing.hostIds
          : approvalInput.hostIds).map(async targetHostId => {
          const access = await resolvePanelHostAccess(targetHostId, ctx)
          return access
        }))
        hostName = hostPolicies.map(item => item.host.name).join('、')
      } catch (error) {
        return denyToolCall(ctx, toolCall, input, error.message, '定时任务')
      }
    }

    ctx.toolMeta[toolCall.toolCallId] = {
      ...(ctx.toolMeta[toolCall.toolCallId] || {}),
      effect,
      risk,
      targets,
      riskReason: reason?.reason,
      riskCategory: reason?.category,
      sensitiveDisclosure: sensitiveDisclosure || undefined
    }

    if (risk === Risk.DENY) {
      writeAudit({
        action: ACTION.DENIED,
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        hostId: input.hostId,
        hostName,
        tool: toolCall.toolName,
        command: input.command || approvalInput.command,
        risk,
        reason: reason?.reason
      })
      ctx.toolMeta[toolCall.toolCallId].denied = true
      ctx.emit({ type: 'tool_denied', toolCallId: toolCall.toolCallId, tool: toolCall.toolName,
        reason: reason?.reason, category: reason?.category, command: input.command || approvalInput.command,
        permanent: true })
      return {
        type: 'denied',
        reason: `该命令被安全策略永久拒绝：${ reason?.reason || '命中拒绝规则' }。不要改写或拆分绕过；可以把原始命令展示给用户，由用户自行决定是否在终端执行。`
      }
    }

    const blockedScheduledHost = hostPolicies.find(item => !isEffectAllowed(effect, item.policy.maxEffect))
    if (blockedScheduledHost) {
      return denyToolCall(ctx, toolCall, input,
        `主机「${ blockedScheduledHost.host.name }」仅允许 AI 读取，不能执行${ effect === Effect.DELETE ? '删除' : '写入' }操作`,
        '主机策略')
    }

    if (hostId && !isEffectAllowed(effect, hostPolicy.maxEffect)) {
      return denyToolCall(ctx, toolCall, input,
        `主机「${ hostName || input.hostId }」仅允许 AI 读取，不能执行${ effect === Effect.DELETE ? '删除' : '写入' }操作`,
        '主机策略')
    }

    // Plus 是工具执行权限，不是会话启动时的能力快照。写操作在审批前
    // 读取当前授权，避免让用户确认一个必然无法执行的操作。
    if (requiresPlus(spec, effect)) {
      const access = await checkRestrictedToolAccess(
        ctx,
        toolCall.toolName,
        effect,
        toolCall.toolCallId
      )
      if (!access.ok) {
        ctx.toolMeta[toolCall.toolCallId] = {
          ...ctx.toolMeta[toolCall.toolCallId],
          denied: true,
          riskCategory: 'Plus 权限',
          riskReason: access.error
        }
        return { type: 'denied', reason: access.error }
      }
    }

    // write_file 的远端预览会建立 SFTP 连接，必须放在 Plus 校验之后。
    if (toolCall.toolName === 'write_file') {
      try {
        approvalPreview = await buildWriteFilePreview(input.hostId, input)
        approvalInput = { ...input }
        delete approvalInput.content
        targets = [approvalPreview.realPath]
        if (isSensitiveMutationPath(approvalPreview.realPath)) {
          risk = Risk.HIGH
          reason = {
            level: Risk.HIGH,
            category: '敏感路径变更',
            reason: '目标位于系统配置、账号或业务数据路径，需要单次确认'
          }
        }
        ctx.toolMeta[toolCall.toolCallId] = {
          ...ctx.toolMeta[toolCall.toolCallId],
          effect,
          risk,
          targets,
          riskReason: reason?.reason,
          riskCategory: reason?.category
        }
      } catch (error) {
        return denyToolCall(ctx, toolCall, input, `无法准备文件写入：${ error.message }`, '文件写入')
      }
    }

    const effectivePolicies = hostPolicies.length ? hostPolicies.map(item => item.policy) : [hostPolicy]
    const effectiveMode = effectivePolicies.some(policy => policy.mode === Mode.ASSIST)
      ? Mode.ASSIST
      : (effectivePolicies.some(policy => policy.mode === Mode.AUTHORIZED) ? Mode.AUTHORIZED : Mode.FULL_ACCESS)
    if (effectiveMode !== ctx.sessionMode) {
      ctx.emit({ type: 'policy_clamped', toolCallId: toolCall.toolCallId,
        mode: effectiveMode, hostName: hostName || ctx.hosts[0]?.name || '' })
    }
    const shouldApprove = effectivePolicies.some(policy => needsApproval({
      mode: policy.mode,
      effect,
      risk,
      approvalPolicy: spec.approvalPolicy
    }))

    if (!shouldApprove) {
      authorizePreparedCall(ctx, toolCall.toolCallId, {
        approvalPreview,
        approvedReadPath,
        sensitiveDisclosure,
        scriptHash,
        scheduledTaskHash,
        panelBatchHash,
        skillChange
      })
      return 'not-applicable'
    }

    const result = await requestApproval({
      sessionId: ctx.sessionId,
      toolName: toolCall.toolName,
      toolCallId: toolCall.toolCallId,
      input: approvalInput,
      mode: effectiveMode,
      effect,
      targets,
      riskLevel: risk,
      risk: reason,
      hostName: hostName || ctx.hosts.find((item) => item.hostId === input.hostId)?.name,
      targetHost: ctx.toolMeta[toolCall.toolCallId]?.targetHost,
      providerName: spec.source?.type === 'mcp' ? spec.source.name : undefined,
      toolInfo: info,
      preview: approvalPreview,
      sensitiveDisclosure,
      grantable: spec.source?.type === 'mcp' || (
        hostPolicy.mode === Mode.ASSIST && effect === Effect.WRITE
          && risk === Risk.NORMAL && !isTerminalCommand
      ),
      emit: ctx.emit,
      signal: ctx.signal
    })

    ctx.toolMeta[toolCall.toolCallId] = {
      ...ctx.toolMeta[toolCall.toolCallId],
      approved: result.approved,
      approvalScope: result.scope,
      approvalCached: result.cached || undefined
    }

    if (result.approved) {
      authorizePreparedCall(ctx, toolCall.toolCallId, {
        approvalPreview,
        approvedReadPath,
        sensitiveDisclosure,
        scriptHash,
        scheduledTaskHash,
        panelBatchHash,
        skillChange
      })
      return { type: 'approved' }
    }
    return { type: 'denied', reason: result.reason || '用户拒绝了该操作' }
  }
}

function targetHostMetadata(ctx, toolCallId) {
  const targetHost = ctx.scope === 'ops' ? ctx.toolMeta[toolCallId]?.targetHost : null
  return targetHost ? { targetHost } : {}
}

function hasSensitiveRead(verdict) {
  return verdict?.hits.some((hit) => (
    hit.id.endsWith('read-blocked-credentials') || hit.id.endsWith('read-credentials')
  )) || false
}

function authorizePreparedCall(ctx, toolCallId, prepared) {
  if (prepared.approvalPreview?.type === 'write_file') {
    ctx.authorizedWrites.set(toolCallId, prepared.approvalPreview.snapshotHash)
  }
  if (prepared.approvedReadPath) ctx.approvedReads.set(toolCallId, prepared.approvedReadPath)
  if (prepared.sensitiveDisclosure) ctx.sensitiveOutputs.add(toolCallId)
  if (prepared.scriptHash) ctx.authorizedScripts.set(toolCallId, prepared.scriptHash)
  if (prepared.skillChange) ctx.authorizedSkillChanges.set(toolCallId, prepared.skillChange)
  if (prepared.panelBatchHash) ctx.authorizedPanelBatches.set(toolCallId, prepared.panelBatchHash)
  if (prepared.scheduledTaskHash) ctx.authorizedScheduledTasks.set(toolCallId, prepared.scheduledTaskHash)
}

function denyToolCall(ctx, toolCall, input, reason, category) {
  ctx.toolMeta[toolCall.toolCallId] = {
    ...(ctx.toolMeta[toolCall.toolCallId] || {}),
    denied: true,
    riskReason: reason,
    riskCategory: category
  }
  ctx.emit({ type: 'tool_denied', toolCallId: toolCall.toolCallId, tool: toolCall.toolName,
    reason, category, command: input.command, permanent: false })
  return { type: 'denied', reason }
}

/**
 * 跑一个 turn。
 *
 * @param {object} params
 * @param {string} params.sessionId
 * @param {string} [params.userId]
 * @param {Array}  params.messages ModelMessage[]
 * @param {string} [params.modelId]
 * @param {string} [params.permission] 会话模式
 * @param {string[]} [params.hostIds] 目标主机
 * @param {AbortSignal} params.signal
 * @param {(event: object) => void} params.emit 推送事件给前端
 * @returns {Promise<{ finishReason: string, usage: object, text: string }>}
 */
export async function runTurn(params, resolvedReferences) {
  const { sessionId, userId, userMessage, signal, emit } = params

  const sessionMode = normalizeMode(params.scope === 'terminal'
    ? (params.terminalPermission || DEFAULT_PRESET)
    : (params.permission || DEFAULT_PRESET))
  const scope = params.scope || 'ops'
  const { skill, meta } = resolvedReferences ?? await resolveReferences(params, scope)
  // 旧 hostIds 仅用于终端，显式 @ 引用独立于会话和历史选择。
  const { hosts, policy } = await loadHostSummaries(params.scope === 'terminal' ? params.hostIds : [], sessionMode)

  if (params.scope === 'terminal' && hosts.length !== 1) {
    throw new Error('终端 AI 必须绑定一个有效的目标主机')
  }

  if (!policy.enabled) {
    throw new Error('目标主机已被禁止 AI 操作，请在主机设置中开启后重试')
  }

  const { model, modelId, contextLimit, maxSteps } = await resolveModel({ modelId: params.modelId })
  // 显式传入的优先，其次是 AI 配置里的，最后落到 compaction 的默认值
  const effectiveContextLimit = params.contextLimit || contextLimit

  // 工具调用的展示用信息（风险判定、审批结果、耗时），随会话一起落盘，
  // 刷新页面后卡片才能还原成"已批准 / 被拦截"而不是一片空白
  const toolMeta = {}

  const ctx = {
    sessionId,
    userId,
    policy,
    sessionMode,
    scope,
    skill,
    mentionedHostIds: meta.mentionedHosts && new Set(meta.mentionedHosts.map(host => host.hostId)),
    terminalHostId: params.terminalHostId,
    terminalPermission: sessionMode,
    allowedHostIds: buildAllowedHostIds(params.scope === 'terminal' ? params.hostIds : []),
    usedHostIds: params.scope === 'terminal' ? undefined : params.usedHostIds,
    hosts,
    toolMeta,
    authorizedWrites: new Map(),
    authorizedScripts: new Map(),
    authorizedScheduledTasks: new Map(),
    authorizedPanelBatches: new Map(),
    authorizedSkillChanges: new Map(),
    approvedReads: new Map(),
    sensitiveOutputs: new Set(),
    mcpClients: createMcpClientManager(signal),
    signal,
    emit,
    requestTerminalDispatch: params.scope === 'terminal'
      ? async (input) => requestTerminalDispatch({
        sessionId,
        hostId: params.terminalHostId,
        command: input.command,
        explanation: input.explanation,
        toolCallId: input.toolCallId,
        allowSensitive: ctx.sensitiveOutputs.has(input.toolCallId),
        emit,
        signal
      })
      : null,
    onToolEvent: (event) => {
      if (event.toolCallId) {
        toolMeta[event.toolCallId] = {
          ...toolMeta[event.toolCallId],
          tool: event.tool,
          durationMs: event.durationMs,
          failed: event.phase === 'error' || undefined,
          ...(event.outcome ? { outcome: event.outcome } : {}),
          toolInfo: event.toolInfo
        }
      }
      emit({ type: 'tool_progress', ...event, ...targetHostMetadata(ctx, event.toolCallId) })
    }
  }

  const available = await loadToolDefinitions(ctx)
  const toolDefinitions = ctx.mentionedHostIds ? available.filter(tool => tool.name !== 'host_list') : available
  ctx.toolDefinitions = toolDefinitions
  ctx.toolDefinitionMap = new Map(toolDefinitions.map((definition) => [definition.name, definition]))
  const tools = buildTools(ctx, toolDefinitions)

  emit({
    type: 'turn_start',
    ...publicReferences(meta),
    sessionId,
    modelId,
    policy: { mode: policy.mode, maxEffect: policy.maxEffect, preset: policy.preset },
    clamped: policy.clamped,
    availableTools: Object.keys(tools),
    availableToolMetadata: toolDefinitions.map(publicToolMetadata),
    scope: ctx.scope,
    terminalPermission: ctx.scope === 'terminal' ? ctx.terminalPermission : undefined
  })

  const system = buildSystemPrompt(ctx)

  // 历史读取放在这里而不是 socket 层：主动压缩需要模型实例，而模型是这里
  // 解析的。放到调用方会导致 resolveModel 被解析两次、两处配置还可能不一致。
  // 主动压缩的落库在 session-store 内部完成（只有那里有稳定的消息下标）。
  const history = await loadForModel(sessionId, {
    editSession: params.editSession,
    model,
    contextLimit: effectiveContextLimit,
    signal
  })

  if (history.repaired) {
    emit({ type: 'history_repaired', count: history.repaired })
  }
  if (history.compactedNow) {
    emitCompaction(emit, history.compactedNow)
  }

  // 应急压缩：撞上厂商的上下文上限后强制压一次重试。这条不落库，
  // 因为 token 估算不准是常态，没必要为一次意外改写会话。
  const contextualMessage = params.terminalContext
    ? withTerminalContext(userMessage, params.terminalContext, hosts[0])
    : userMessage
  // 自定义指令由用户编写，只能以用户消息身份进入本轮上下文。
  const turnMessage = withReferences(contextualMessage, meta)
  let working = [...history.messages, turnMessage]
  let attempt = 0
  for (;;) {
    try {
      return await streamOnce({ model, system, messages: working, tools, ctx, maxSteps, toolMeta, emit, signal })
    } catch (error) {
      const retryable = attempt === 0 && !signal?.aborted && (isContextLengthError(error) || isContextLengthError(error?.cause))
      if (!retryable) {
        // 未产生输出的异常由 socket 层统一通知，避免重复发送两次 error。
        logger.error(`[ai-runtime] session=${ sessionId } turn 执行失败: ${ error.message }`)
        throw error
      }

      attempt += 1
      logger.warn('[ai-runtime] 上下文超限，强制压缩后重试')
      const forced = await compactMessages({
        messages: working,
        scope: ctx.scope,
        model,
        contextLimit: effectiveContextLimit,
        force: true,
        keepRecentTurns: 1,
        signal
      })
      if (!forced.compacted) {
        // 已经压无可压，说明单轮内容本身就超限，如实报错
        throw new Error(`上下文超出模型限制，且已无可压缩的历史：${ error.message }`, { cause: error })
      }
      working = forced.messages
      emitCompaction(emit, forced)
    }
  }
}

/**
 * 终端画面不作为模型记忆。真正可审计的命令输出由 terminal_command 的
 * tool result 进入会话历史；这里仅标记当前用户正在使用哪一个 Web 终端。
 */
function withTerminalContext(userMessage, terminalContext, host) {
  const output = String(terminalContext.output || '').trim()
  const capturedAt = terminalContext.capturedAt ? new Date(terminalContext.capturedAt).toLocaleString('zh-CN') : '刚刚'
  const text = [
    typeof userMessage.content === 'string' ? userMessage.content : '',
    '',
    `[当前 Web 终端：${ host?.name || terminalContext.hostName || '未知主机' }，连接状态正常，时间 ${ capturedAt }]`,
    output ? `[用户显式附带的终端文本]\n${ output }` : ''
  ].join('\n')
  return { ...userMessage, content: text }
}

function emitCompaction(emit, result) {
  emit({
    type: 'compacted',
    droppedCount: result.droppedCount,
    beforeTokens: result.beforeTokens,
    afterTokens: result.afterTokens,
    degraded: result.degraded || false,
    reason: result.reason
  })
}

// 工具调用前的进度说明也会进入累计文本，只有最后一步能说明模型是否给出了答复。
function incompleteTurn(finishReason, lastStep, maxSteps, streamError) {
  const hasText = Boolean(lastStep.text.trim())
  const hasTools = lastStep.toolCalls.length > 0
  // 流内局部错误可能已恢复，以实际完成的回答为准。
  if (finishReason === 'stop' && hasText && !hasTools) return
  if (isContextLengthError(streamError)) {
    return { failed: true, warning: '模型上下文超限，本轮未完成。请缩小问题范围或新建会话。' }
  }
  if (finishReason === 'error' || streamError) {
    return { failed: true, warning: '模型响应出错，本轮未完成。' }
  }
  if (finishReason === 'content-filter') {
    return { failed: true, warning: '模型服务的内容过滤规则中止了本轮回答。' }
  }
  if (finishReason === 'length') {
    return { failed: !hasText && !hasTools, warning: '模型达到输出长度限制，回答可能不完整。可发送“继续”接着处理。' }
  }
  if (hasTools && lastStep.stepNumber + 1 >= maxSteps) {
    return { warning: `本轮已达到最大迭代次数（${ maxSteps } 次），模型尚未总结工具结果。可发送“继续”接着处理。` }
  }
  if (finishReason === 'tool-calls' || hasTools) {
    return { failed: true, warning: '工具调用后模型未继续回答。请先核对工具结果，再决定是否继续。' }
  }
  if (finishReason !== 'stop') {
    return { failed: !hasText, warning: '模型响应未正常结束，回答可能不完整。' }
  }
  return { failed: true, warning: '模型未返回回答正文。可发送“继续”接着处理。' }
}

/**
 * 跑一次流式请求并把事件映射出去。
 *
 * 抽成独立函数是为了让上下文超限重试能整体重跑一次，而不必在事件循环里
 * 判断"这次是不是重试"。
 */
async function streamOnce({ model, system, messages, tools, ctx, maxSteps, toolMeta, emit, signal }) {
  let accumulated = ''
  let produced = false
  let awaitingModelAfterTool = null
  let streamError
  let lastStep
  const completedMessages = []

  const result = streamText({
    model,
    system,
    messages,
    tools,
    toolApproval: createToolApproval(ctx),
    stopWhen: stepCountIs(maxSteps),
    onStepEnd(step) {
      // 续答流异常时 SDK 可能拒绝整个 responseMessages，保留已完成步骤用于落盘。
      lastStep = step
      completedMessages.push(...step.response.messages)
    },
    // SDK 默认会打印完整请求，日志只记定位信息，错误详情由 fullStream 脱敏后发送。
    onError({ error }) {
      logger.warn(`[ai-runtime] session=${ ctx.sessionId } stream_error=${ error?.name || 'error' } status=${ error?.statusCode || '-' }`)
    },
    abortSignal: signal
  })

  // 只有真正推给用户的内容才算"已产出"。start / finish-step 这类
  // 控制片段不算，否则超限错误会因为收到过一个空片段而失去重试机会。
  const VISIBLE_PARTS = new Set(['text-delta', 'reasoning-delta', 'tool-call', 'tool-result', 'tool-error'])

  try {
    for await (const part of result.fullStream) {
      // finish-step 仅代表这一轮工具步骤收尾，随后 SDK 还会把工具结果
      // 回传给模型并等待下一轮输出；不能在这里结束“分析工具结果”状态。
      if (awaitingModelAfterTool && ['text-delta', 'reasoning-delta', 'tool-call'].includes(part.type)) {
        const durationMs = Date.now() - awaitingModelAfterTool.startedAt
        console.info('[ai-agent] 模型已处理工具结果', {
          sessionId: ctx.sessionId,
          toolCallId: awaitingModelAfterTool.toolCallId,
          durationMs,
          nextEvent: part.type
        })
        emit({ type: 'model_resumed', toolCallId: awaitingModelAfterTool.toolCallId, durationMs })
        awaitingModelAfterTool = null
      }

      // 一旦有内容产出就不能再重试，否则前端会看到两遍
      if (VISIBLE_PARTS.has(part.type)) produced = true
      switch (part.type) {
        case 'start-step':
          streamError = undefined
          break

        case 'text-delta':
          accumulated += part.text
          emit({ type: 'text_delta', text: part.text })
          break

        case 'reasoning-delta':
          emit({ type: 'reasoning_delta', text: part.text })
          break

        case 'tool-call': {
          const info = toolInfo(ctx.toolDefinitionMap?.get(part.toolName))
          emit({
            type: 'tool_call',
            toolCallId: part.toolCallId,
            tool: part.toolName,
            input: part.input,
            toolInfo: info,
            ...targetHostMetadata(ctx, part.toolCallId)
          })
          break
        }

        case 'tool-result':
          emit({
            type: 'tool_result',
            toolCallId: part.toolCallId,
            tool: part.toolName,
            output: part.output,
            ...targetHostMetadata(ctx, part.toolCallId),
            toolInfo: toolInfo(ctx.toolDefinitionMap?.get(part.toolName))
          })
          awaitingModelAfterTool = { toolCallId: part.toolCallId, startedAt: Date.now() }
          emit({ type: 'awaiting_model', toolCallId: part.toolCallId })
          break

        case 'tool-error':
          emit({
            type: 'tool_result',
            toolCallId: part.toolCallId,
            tool: part.toolName,
            error: String(part.error?.message || part.error),
            ...targetHostMetadata(ctx, part.toolCallId),
            toolInfo: toolInfo(ctx.toolDefinitionMap?.get(part.toolName))
          })
          awaitingModelAfterTool = { toolCallId: part.toolCallId, startedAt: Date.now() }
          emit({ type: 'awaiting_model', toolCallId: part.toolCallId })
          break

        case 'finish-step':
          emit({ type: 'step_finish', usage: part.usage, finishReason: part.finishReason })
          break

        case 'error':
          // 流内的 error 片段不等于整轮失败（后续 step 可能仍会产出），
          // 用独立类型上报，避免前端据此把工具卡片全标成失败
          streamError = part.error
          emit({ type: 'stream_error', message: streamErrorMessage(streamError) })
          break

        default:
          // 其余事件（start / finish / source / file 等）暂不透传
          break
      }
    }

    const [finishReason, usage, responseMessages] = await Promise.all([
      result.finishReason,
      result.totalUsage,
      result.responseMessages
    ])

    signal?.throwIfAborted()
    // 有些兼容接口用 HTTP 200 的流内错误报告超限，SDK 仍会正常结算本轮。
    if (!produced && isContextLengthError(streamError)) throw streamError
    const incomplete = incompleteTurn(finishReason, lastStep, maxSteps, streamError)
    const turn = { finishReason, usage, text: accumulated, responseMessages, toolMeta }
    if (incomplete) {
      const { warning, failed } = incomplete
      logger.warn(`[ai-runtime] session=${ ctx.sessionId } scope=${ ctx.scope } reason=${ finishReason } steps=${ lastStep.stepNumber + 1 }/${ maxSteps } ${ warning }`)
      turn.warning = warning
      if (failed) {
        const message = streamError ? `${ warning } ${ streamErrorMessage(streamError) }` : warning
        emit({ type: 'error', message })
        return { ...turn, finishReason: 'error', error: message }
      }
    }
    emit({ type: 'finish', finishReason, usage, text: accumulated, warning: turn.warning })
    return turn
  } catch (error) {
    // 中断或失败时都要把已产生的消息交出去。丢掉的话，历史里会留下
    // "有 tool-call 没有 tool-result"的残缺记录，更糟的是模型已经真的
    // 在主机上执行过命令，却没有任何记录
    const partial = await collectPartialMessages(result, completedMessages)

    if (signal?.aborted) {
      emit({ type: 'aborted', text: accumulated })
      return { finishReason: 'abort', usage: null, text: accumulated, responseMessages: partial, toolMeta }
    }
    // 只有尚未产出内容时才允许上层尝试压缩重试。
    const message = streamErrorMessage(streamError || error)
    if (!produced) {
      const cause = streamError || error
      throw new Error(message, { cause })
    }

    // 已执行过工具时直接返回部分结果，不能让上下文压缩重试再次执行命令。
    const warning = '模型响应中断，本轮未完成。'
    logger.error(`[ai-runtime] session=${ ctx.sessionId } scope=${ ctx.scope } reason=interrupted steps=${ (lastStep?.stepNumber ?? -1) + 1 }/${ maxSteps } ${ warning }`)
    emit({ type: 'error', message: `${ warning } ${ message }` })
    return { finishReason: 'error', error: message, warning, usage: null, text: accumulated, responseMessages: partial, toolMeta }
  } finally {
    await ctx.mcpClients.close()
  }
}

function streamErrorMessage(error) {
  return redact(String(error?.message || error)).text.slice(0, 500)
}

async function collectPartialMessages(result, completedMessages) {
  try {
    return await result.responseMessages
  } catch {
    return completedMessages
  }
}
