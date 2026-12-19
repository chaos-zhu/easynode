/**
 * Agent 与 Web 终端之间的请求标识必须端到端保持一致。
 *
 * 允许注入 factory，方便在不依赖浏览器 crypto 的 Node 测试中验证回退路径。
 */
export function resolveTerminalRequestId(options = {}, factory = defaultRequestId) {
  const provided = String(options.requestId || '').trim()
  return provided || factory()
}

function defaultRequestId() {
  return globalThis.crypto?.randomUUID?.() || `${ Date.now() }-${ Math.random() }`
}

// 分屏焦点可能在命令执行期间改变。中断只发给接收该请求的终端实例。
export function createTerminalCommandHandlers(getTerminal, hostId) {
  const owners = new Map()
  return {
    async onTerminalCommand({ command, hostId: target, requestId, reportProgress }) {
      if (target !== hostId) return { ok: false, error: '终端命令目标已变化' }
      const terminal = getTerminal()
      if (!terminal) return { ok: false, error: '当前终端不可用' }
      owners.set(requestId, terminal)
      try {
        return await terminal.executeAiCommand(command, { requestId, onProgress: reportProgress })
      } finally {
        owners.delete(requestId)
      }
    },
    onTerminalCommandCancel({ requestId }) {
      return owners.get(requestId)?.cancelAiCommand(requestId)
        || { ok: false, error: '原终端不可用，无法确认命令已停止' }
    }
  }
}
