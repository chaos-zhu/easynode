// 可选真实 PTY 测试，使用本机 Python 3 标准库。无需 SSH 服务器或模型服务。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getTerminalAiCommandBridge } from '../app/utils/terminal-ai-command.js'

async function run(shell, args) {
  const home = mkdtempSync(join(tmpdir(), 'easy-terminal-'))
  const proc = spawn('python3', ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', shell, ...args], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, HISTFILE: '/dev/null', PS1: 'test$ ', TERM: 'xterm-color' }
  })
  const stream = new EventEmitter()
  const socket = new EventEmitter()
  const bridge = getTerminalAiCommandBridge(stream)
  bridge.bind(socket)
  const deadline = AbortSignal.timeout(15000)
  let visible = ''
  stream.write = data => proc.stdin.write(data)
  proc.stdout.on('data', data => {
    const text = bridge.handleOutput(data)
    visible += text
    if (text.includes('test$ ')) socket.emit('prompt')
    if (text.includes('partial')) socket.emit('partial')
  })
  const wait = event => once(socket, event, { signal: deadline })
  function execute(requestId, command) {
    const result = wait('terminal_ai_command_result')
    socket.emit('ai_terminal_command', { command, requestId })
    return result.then(([value]) => value)
  }
  try {
    await wait('prompt')
    // 在临时 PTY 中隐藏 sh，验证回显过滤不会吞掉启动错误，恢复 PATH 后可复用原会话。
    const hidden = wait('prompt')
    bridge.writeInput('saved_path=$PATH; PATH=/nonexistent\n')
    await hidden
    const beforeFailure = visible.length
    const returned = wait('prompt')
    const failed = await execute('missing-sh', 'printf unexpected')
    await returned
    assert.equal(failed.ok, false)
    assert.match(failed.error, /启动 sh/)
    assert.match(visible.slice(beforeFailure), /\bsh\b/)
    const restored = wait('prompt')
    bridge.writeInput('PATH=$saved_path\n')
    await restored
    const first = await execute('one', 'printf hello')
    assert.equal(first.output, 'hello')
    assert.equal(first.exitCode, 0)
    if (shell.endsWith('zsh')) {
      const ready = wait('prompt')
      bridge.writeInput('preexec() { sleep 3.2; }\n')
      await ready
    }
    const partial = wait('partial')
    const pending = execute('two', 'printf partial; sleep 10')
    await partial
    socket.emit('ai_terminal_command_cancel', { requestId: 'two' })
    const result = await pending
    assert.equal(result.outcome, 'interrupted')
    assert.equal(result.exitCode, 130)
    assert.match(result.output, /partial/)
    assert.doesNotMatch(visible, /777;enai-|base64 -d/)
    console.log(`${ shell } 真实 PTY 命令边界和中断测试通过`)
  } finally {
    proc.kill()
    stream.emit('close')
    rmSync(home, { recursive: true, force: true })
  }
}

for (const [shell, args] of [['/bin/bash', ['--norc', '--noprofile', '-i']], ['/bin/zsh', ['-fi']], ['/bin/sh', ['-i']]]) {
  if (existsSync(shell)) await run(shell, args)
}
