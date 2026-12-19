import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { createTerminalCapture, terminalPreview } from '../ai/terminal-output.js'

const bridges = new WeakMap()
const READY_WAIT = 3000
const START_WAIT = 30000
const COMMAND_LIMIT = 60 * 60 * 1000
const INTERRUPT_WAIT = 10000

// 仅在实际下发时创建一次性 sh。外层 sh 等前台管道退出再打印状态，
// Ctrl-C 不会跳过结束标记，也不会修改交互 shell 的 trap、提示符或键绑定。
function envelope(command, token) {
  const payload = Buffer.from(command).toString('base64')
  const marker = name => `printf "\\033]${ token }${ name }\\007"`
  // 先检查解码器退出码，避免执行部分解码的脚本，或被管道末端空 sh 的 0 掩盖。
  const wrapper = [
    'trap ":" INT',
    'if script=$(printf %s "$1" | base64 -d)',
    'then ' + marker('begin'),
    'printf %s "$script" | env PAGER=cat SYSTEMD_PAGER= GIT_PAGER=cat LESS= sh',
    marker('end:%s') + ' "$?"',
    'else ' + marker('decode_error:%s') + ' "$?"',
    'fi'
  ].join('; ')
  // 外层交互 Shell 仍能报告 sh 本身无法启动的情况。
  return ` sh -c '${ wrapper }' sh '${ payload }' || ${ marker('launch_error') }\n`
}

// xterm 通过 onData 同时发送键盘输入和协议答复。仅匹配完整的单条答复，
// 方向键、粘贴及混入普通文本的输入仍需走手动输入保护。
function isTerminalResponse(key) {
  if (typeof key !== 'string' || key[0] !== '\x1b') return false
  return /^\x1b\[(?:[IO]|0n|\??\d+;\d+R|[?>]\d+(?:;\d+)*c|\??\d+;\d+\$y|[468];\d+;\d+t)$/.test(key)
    || /^\x1b\](?:1[012]|4;\d+);rgb:[\da-f]+\/[\da-f]+\/[\da-f]+(?:\x07|\x1b\\)$/i.test(key)
    || /^\x1bP[01]\$r[\d; "a-z]*\x1b\\$/.test(key)
}

// 被动观察常见 shell 提示符或已有的 OSC 133/633 提示符结束标记。
// 不往未知前台程序写入探测脚本。复杂的行编辑必须等下一次提交后重新识别。
function createPromptObserver() {
  let tail = ''
  let alternate = false
  let modes = ''
  let bracketed = false
  let pasteEnabled = false
  let editing = 0
  let prompt = ''
  let erasing = false
  let ready = false

  function output(value) {
    if (!value) return
    // 全屏程序可能在一个大包的开头切换屏幕。模式序列也可能跨包。
    const controls = modes + value
    for (const [, mode, state] of controls.matchAll(/\x1b\[\?(1049|1047|47|2004)([hl])/g)) {
      if (mode === '2004') {
        bracketed = true
        pasteEnabled = state === 'h'
      } else alternate = state === 'h'
    }
    modes = controls.slice(-7)
    tail = (tail + value).slice(-1024)
    if (erasing && /(?:\x08 \x08|\x08\x1b\[K)$/.test(tail)) {
      tail = prompt
      erasing = false
    }
    const line = stripVTControlCharacters(tail).split(/[\r\n]/).at(-1)
    const explicit = /\x1b\](?:133|633);B(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)$/.test(tail)
    // 进度条的 100% 、命令输出中的普通 # 等不是提示符。
    const common = /[$#%❯➜] $/.test(line) && !/^\d+% $/.test(line)
      && (/^(?:\([^)]+\) )?(?:\[[^\]]+\]|[\w./~@:-]+ ?)?[$#%] $/.test(line) || /[@~❯➜]/.test(line))
    ready = !alternate && !editing && (explicit || (common && (!bracketed || pasteEnabled)))
    if (ready) prompt = line
  }

  function input(key) {
    const text = String(key)
    erasing = false
    if (/[\r\n\x03]$/.test(text)) {
      editing = 0
      tail = ''
    } else if (text === '\x7f' || text === '\b') {
      if (editing > 0 && --editing === 0) {
        erasing = true
      }
    } else if ((ready || editing > 0) && /^[ -~]+$/.test(text)) {
      editing += text.length
    } else {
      editing = -1
    }
    ready = false
  }

  return {
    input, output,
    get ready() { return ready },
    get line() { return prompt },
    get tail() { return tail },
    get editing() { return editing !== 0 }
  }
}

export function getTerminalAiCommandBridge(stream) {
  if (!bridges.has(stream)) bridges.set(stream, createBridge(stream))
  return bridges.get(stream)
}

function createBridge(stream) {
  const decoder = new StringDecoder('utf8')
  const prompt = createPromptObserver()
  let socket
  let active

  function snapshot() {
    const { requestId, startedAt, interruptDurationMs } = active
    return { requestId, durationMs: startedAt === undefined ? undefined : Date.now() - startedAt, interruptDurationMs }
  }

  function progress() {
    if (!active || active.reported) return
    socket?.emit('terminal_ai_command_progress', {
      ...snapshot(), phase: active.reason ? 'interrupting' : active.phase,
      output: terminalPreview(active.capture.text)
    })
  }

  function finish(result, keepTracking = false) {
    const job = active
    clearTimeout(job.timer)
    clearTimeout(job.promptTimer)
    clearTimeout(job.progressTimer)
    if (!job.reported) {
      const output = stripVTControlCharacters(job.capture.text)
      const payload = { ...snapshot(), capturedAt: Date.now(), output, truncated: job.capture.truncated, ...result }
      job.reported = true
      job.capture = null
      job.command = ''
      socket?.emit('terminal_ai_command_result', payload)
    }
    if (!keepTracking) active = null
  }

  function unconfirmed() {
    finish({
      ok: false,
      outcome: active.reason === 'timeout' ? 'timeout_unconfirmed' : 'interrupt_unconfirmed',
      error: '未确认命令已停止，请查看当前终端'
    }, true)
  }

  function sendInterrupt() {
    if (active.manualInput) return unconfirmed()
    try {
      stream.write('\x03')
    } catch {
      unconfirmed()
    }
  }

  function interrupt(reason) {
    if (!active || active.reason || active.reported) return
    if (active.phase === 'waiting') {
      finish({ ok: false, outcome: 'cancelled_before_start', error: '已取消，命令未提交' })
      return
    }
    active.reason = reason
    active.interruptDurationMs = snapshot().durationMs
    clearTimeout(active.timer)
    active.timer = setTimeout(unconfirmed, INTERRUPT_WAIT)
    progress()
    // 已写入但尚未开始时保留请求，等本次 begin 到达才允许中断。
    if (active.phase === 'running') sendInterrupt()
  }

  function submit() {
    if (active?.phase !== 'waiting' || !prompt.ready) return
    clearTimeout(active.timer)
    active.phase = 'submitted'
    active.originalPrompt = prompt.line
    active.echo = ''
    active.timer = setTimeout(() => interrupt('timeout'), START_WAIT)
    prompt.input('\n')
    progress()
    try {
      socket.emit('terminal_ai_command_echo', { requestId: active.requestId, command: active.command })
      stream.write(envelope(active.command, active.token))
    } catch (error) {
      finish({ ok: false, error: `写入终端失败：${ error.message }` })
    }
  }

  function start({ command, requestId } = {}) {
    const input = typeof command === 'string' ? command.trim() : ''
    const reject = error => socket.emit('terminal_ai_command_result', { requestId, ok: false, error })
    if (!input || !requestId) return reject('终端命令不能为空')
    if (active) return reject('上一条命令尚未确认退出，命令未提交')
    if (prompt.editing) return reject('终端有未提交的输入，命令未提交')
    active = {
      requestId, command: input, token: `777;enai-${ randomUUID() }:`,
      phase: 'waiting', capture: createTerminalCapture(), pending: '',
      timer: setTimeout(() => finish({
        ok: false, error: '终端忙或无法识别空闲 Shell 提示符，命令未提交'
      }), READY_WAIT)
    }
    if (prompt.ready) submit()
    else progress()
  }

  function capture(value) {
    if (!value || active.reported || active.manualInput) return
    active.capture.append(value)
    if (!active.progressTimer) {
      active.progressTimer = setTimeout(() => {
        active.progressTimer = null
        progress()
      }, 400)
    }
  }

  function idleOutput(value) {
    prompt.output(value)
    submit()
    return value
  }

  function startupOutput(value, atMarker) {
    // PTY 和 Zsh 行编辑器可能各回显一次。逐行过滤包装器，透传启动错误。
    const lines = (active.echo + value).split('\n')
    const tail = lines.pop()
    const wrapper = /sh -c 'trap |777;enai-/
    let visible = ''
    for (const line of lines) {
      if (!wrapper.test(line)) visible += line + '\n'
    }
    // 仅缓存可能跨包的回显开头，避免阻塞无换行的交互提示。
    // 提示符结尾的空格、清行和粘贴模式序列也可能单独成包。
    const possibleEcho = tail.length < 1024 && (/^[ \x08\x1b\r]/.test(tail) || 'sh -c '.startsWith(tail))
      && !stripVTControlCharacters((lines.length ? '' : prompt.tail) + tail).endsWith(active.originalPrompt)
    const hidden = wrapper.test(tail) || (!atMarker && possibleEcho)
    active.echo = hidden && !atMarker ? tail.slice(0, 1024) : ''
    return hidden ? visible : visible + tail
  }

  function checkStartupPrompt(visible) {
    clearTimeout(active.promptTimer)
    if (!visible) return
    prompt.output(visible)
    if (!prompt.ready || prompt.line !== active.originalPrompt || active.pending || active.echo) return
    const failed = () => finish({ ok: false, error: 'Shell 已返回提示符，但未收到命令启动标记，请核实终端输出' })
    // Zsh 可能在真正启动前短暂重绘提示符。若随后有输出，优先等待协议标记。
    if (active.reported || active.reason) failed()
    else active.promptTimer = setTimeout(failed, READY_WAIT)
  }

  function handleOutput(data) {
    const text = typeof data === 'string' ? data : decoder.write(data)
    if (!active || active.phase === 'waiting') return idleOutput(text)
    let input = active.pending + text
    active.pending = ''
    const prefix = `\x1b]${ active.token }`
    let visible = ''
    while (active) {
      const index = input.indexOf(prefix)
      const end = index < 0 ? -1 : input.indexOf('\x07', index + prefix.length)
      let split = index
      if (index < 0) {
        // 仅缓存可能属于下一个标记的后缀，允许 UTF-8、OSC 任意拆包。
        const esc = input.lastIndexOf('\x1b')
        split = esc >= 0 && prefix.startsWith(input.slice(esc)) ? esc : input.length
      }
      const value = input.slice(0, split)
      if (active.phase === 'running') {
        visible += value
        capture(value)
      } else visible += startupOutput(value, index >= 0)
      if (end < 0) {
        active.pending = input.slice(split)
        if (active.pending.length > prefix.length + 32) active.pending = ''
        if (active.phase === 'submitted') checkStartupPrompt(visible)
        break
      }
      const marker = input.slice(index + prefix.length, end)
      input = input.slice(end + 1)
      if (active.phase === 'submitted') {
        clearTimeout(active.promptTimer)
        if (!active.manualInput) prompt.input('\n')
      }
      if (marker === 'begin' && active.phase === 'submitted') {
        if (!active.reason && !active.reported) {
          clearTimeout(active.timer)
          active.timer = setTimeout(() => interrupt('timeout'), COMMAND_LIMIT)
        }
        active.startedAt = Date.now()
        active.phase = 'running'
        progress()
        if (active.reason) {
          // 浏览器可能已收到“未确认停止”。迟到的 begin 仍属于这条命令；
          // 先消费同一批次的 end，避免在它已退出后发送 Ctrl-C。
          const job = active
          setImmediate(() => { if (job === active) sendInterrupt() })
        }
      } else if (active.phase === 'submitted' && (marker === 'launch_error' || /^(?:decode_error|end):\d+$/.test(marker))) {
        const exitCode = marker === 'launch_error' ? undefined : Number(marker.split(':')[1])
        const error = marker === 'launch_error' ? '终端无法启动 sh，请检查 Shell 环境'
          : marker.startsWith('decode_error:') ? '命令解码失败，未执行，请检查 base64 -d 是否可用'
            : '收到退出码但未收到命令启动标记，请核实终端输出'
        finish({ ok: false, error, exitCode })
        return visible + idleOutput(input)
      } else if (active.phase === 'running' && /^end:\d+$/.test(marker)) {
        const exitCode = Number(marker.slice(4))
        const outcome = active.reason === 'timeout' ? 'timeout'
          : active.reason ? (exitCode === 130 ? 'interrupted' : 'completed_after_interrupt') : undefined
        finish({ ok: !outcome, outcome, exitCode })
        return visible + idleOutput(input)
      }
    }
    return visible
  }

  function cancel({ requestId } = {}) {
    if (requestId && requestId === active?.requestId) interrupt('user')
  }

  function unbind() {
    // 挂起只断开浏览器。仍在运行的进程由原 PTY 跟踪至退出，恢复后不重发。
    if (active && !active.reported) {
      const submitted = active.phase !== 'waiting'
      finish({
        ok: false, error: '终端已挂起',
        outcome: submitted ? 'connection_lost' : 'cancelled_before_start'
      }, submitted)
    }
    socket?.off('ai_terminal_command', start)
    socket?.off('ai_terminal_command_cancel', cancel)
    socket = null
  }

  function close() {
    if (active) finish({
      ok: false, error: '终端连接已关闭',
      outcome: active.phase === 'waiting' ? 'cancelled_before_start'
        : active.reason === 'timeout' ? 'timeout_unconfirmed' : active.reason ? 'interrupt_unconfirmed' : 'connection_lost'
    })
    unbind()
  }

  stream.once('close', close)
  stream.once('error', close)
  return {
    handleOutput, unbind,
    get skipResumeEnter() { return Boolean(active || prompt.editing) },
    bind(next) {
      unbind()
      socket = next
      socket.on('ai_terminal_command', start)
      socket.on('ai_terminal_command_cancel', cancel)
    },
    writeInput(key) {
      if (isTerminalResponse(key)) {
        stream.write(key)
        return
      }
      prompt.input(key)
      if (active?.phase === 'waiting') finish({ ok: false, error: '检测到手动输入，命令未提交' })
      if (active) {
        clearTimeout(active.promptTimer)
        if (key === '\x03' && active.phase === 'running' && !active.reported && !active.reason && !active.manualInput) {
          interrupt('user')
          return
        }
        active.manualInput = true
      }
      stream.write(key)
    }
  }
}
