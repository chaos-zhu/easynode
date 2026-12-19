import { randomUUID } from 'node:crypto'
import { terminalOutput, terminalPreview } from './terminal-output.js'

// 长任务由终端侧的命令边界协议判断完成；这里仅防止浏览器或会话失联后
// 无限悬挂。持续输出的 docker pull / 构建任务可正常运行一小时。
const TIMEOUT_MS = 61 * 60 * 1000
const OUTCOMES = new Set(['interrupted', 'completed_after_interrupt', 'interrupt_unconfirmed',
  'timeout', 'timeout_unconfirmed', 'connection_lost'])
const pending = new Map()

export function requestTerminalDispatch({ sessionId, hostId, command, explanation, toolCallId, emit, signal, allowSensitive = false }) {
  const requestId = randomUUID()

  return new Promise((resolve) => {
    const settle = (result) => {
      const entry = pending.get(requestId)
      if (!entry) return
      clearTimeout(entry.timer)
      pending.delete(requestId)
      if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort)
      resolve(result)
    }

    // 终端命令已经通过另一个 socket 写进 PTY。这里不能只结束 agent
    // 的等待，否则 UI 虽显示“已停止”，远端进程仍会继续跑。
    const cancel = (reason, outcome) => {
      const entry = pending.get(requestId)
      if (!entry) return
      emit({ type: 'terminal_command_cancel', requestId, toolCallId, reason })
      settle({
        ok: false, error: reason, outcome: outcome || (entry.submitted ? 'interrupt_unconfirmed' : undefined),
        output: entry.progress?.output, durationMs: entry.startedAt === undefined ? undefined : Date.now() - entry.startedAt
      })
    }

    const timer = setTimeout(() => {
      cancel('等待终端结果超时，未确认命令停止', 'timeout_unconfirmed')
    }, TIMEOUT_MS)
    const onAbort = () => cancel('对话已停止，已请求中断远端命令')

    pending.set(requestId, { sessionId, toolCallId, emit, timer, onAbort, settle, allowSensitive })
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }

    emit({ type: 'terminal_command_request', requestId, hostId, command, explanation, toolCallId })
  })
}

export function resolveTerminalDispatch(requestId, payload = {}) {
  const entry = pending.get(requestId)
  if (!entry) return { ok: false, error: '终端命令请求已失效' }
  const outcome = OUTCOMES.has(payload.outcome) ? payload.outcome : undefined
  entry.settle({
    ok: !outcome && Boolean(payload.ok),
    outcome,
    truncated: Boolean(payload.truncated),
    interruptDurationMs: Number.isFinite(payload.interruptDurationMs) ? payload.interruptDurationMs : undefined,
    error: payload.error,
    output: terminalOutput(payload.output, entry.allowSensitive),
    capturedAt: Number.isFinite(payload.capturedAt) ? payload.capturedAt : undefined,
    durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : undefined,
    exitCode: Number.isFinite(payload.exitCode) ? payload.exitCode : null
  })
  return { ok: true }
}

export function reportTerminalDispatchProgress(requestId, payload = {}) {
  const entry = pending.get(requestId)
  if (!entry) return { ok: false, error: '终端命令请求已失效' }
  entry.progress = {
    phase: payload.phase,
    output: terminalPreview(payload.output),
    capturedAt: Number.isFinite(payload.capturedAt) ? payload.capturedAt : undefined,
    durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : undefined
  }
  if (payload.phase !== 'waiting') entry.submitted = true
  if (entry.progress.durationMs !== undefined) entry.startedAt ??= Date.now() - entry.progress.durationMs
  entry.emit({ type: 'terminal_command_progress', requestId, toolCallId: entry.toolCallId, ...entry.progress })
  return { ok: true }
}

export function clearTerminalDispatchBySession(sessionId) {
  for (const [requestId, entry] of pending.entries()) {
    if (entry.sessionId !== sessionId) continue
    entry.emit({
      type: 'terminal_command_cancel',
      requestId,
      toolCallId: entry.toolCallId,
      reason: '会话已结束，已请求中断远端命令'
    })
    entry.settle({ ok: false, error: '会话已结束，已请求中断远端命令' })
  }
}
