import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { getTerminalAiCommandBridge } from '../app/utils/terminal-ai-command.js'
import { createTerminalCapture, terminalPreview } from '../app/ai/terminal-output.js'
import { requestTerminalDispatch, reportTerminalDispatchProgress } from '../app/ai/terminal-dispatch.js'

function harness() {
  const stream = new EventEmitter()
  const socket = new EventEmitter()
  const writes = []
  const results = []
  const progress = []
  stream.write = data => writes.push(data)
  const bridge = getTerminalAiCommandBridge(stream)
  bridge.bind(socket)
  socket.on('terminal_ai_command_result', data => results.push(data))
  socket.on('terminal_ai_command_progress', data => progress.push(data))
  return {
    bridge, stream, socket, writes, results, progress,
    start: (requestId = 'id', command = 'uptime') => socket.emit('ai_terminal_command', { requestId, command }),
    cancel: (requestId = 'id') => socket.emit('ai_terminal_command_cancel', { requestId }),
    frame: marker => `\x1b]${ writes.findLast(line => line.includes('777;')).match(/777;enai-[\da-f-]+:/)[0] }${ marker }\x07`
  }
}

// 使用隔离的 PATH 测试真实包装器，解码器即使输出了部分合法命令也不能执行。
function testWrapperFailures() {
  const path = mkdtempSync(join(tmpdir(), 'terminal-wrapper-'))
  try {
    const h = harness()
    h.bridge.handleOutput('test$ ')
    const execute = () => {
      h.start('wrapper', 'printf executed')
      const { stdout, stderr, status } = spawnSync('/bin/sh', ['-c', h.writes.at(-1)], {
        cwd: path, env: { PATH: path }, encoding: 'utf8'
      })
      assert.equal(status, 0, stderr)
      assert.doesNotMatch(stdout, /executed/)
      assert.equal(h.bridge.handleOutput(stdout + 'test$ '), 'test$ ')
      const result = h.results.pop()
      assert.equal(result.ok, false)
      return result
    }
    assert.match(execute().error, /启动 sh/)
    symlinkSync('/bin/sh', join(path, 'sh'))
    symlinkSync('/usr/bin/env', join(path, 'env'))
    assert.match(execute().error, /解码失败/)
    writeFileSync(join(path, 'base64'), '#!/bin/sh\nprintf "printf executed"\nexit 7\n', { mode: 0o755 })
    const partial = execute()
    assert.equal(partial.exitCode, 7)
    assert.match(partial.error, /解码失败/)
    assert.ok(h.progress.every(event => event.phase === 'submitted'))
    h.stream.emit('close')
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}

if (process.platform !== 'win32') testWrapperFailures()

mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 123456 })
try {
  const h = harness()
  const { bridge, stream, results, writes, progress, frame } = h
  const prompt = '\x1b[?2004hroot@host:~# '
  const banner = '欢迎登录\r\n' + prompt
  assert.equal(bridge.handleOutput(Buffer.from(banner)), banner)
  assert.deepEqual(writes, [], '连接不注入命令')
  bridge.writeInput('x')
  bridge.handleOutput('x')
  h.start()
  assert.match(results.pop().error, /未提交/)
  bridge.writeInput('\x7f')
  bridge.handleOutput('\b \b')
  h.start()
  assert.equal(progress.at(-1).phase, 'submitted')
  assert.equal(bridge.handleOutput(writes.at(-1)), '')
  mock.timers.tick(5000)
  assert.equal(results.length, 0, '慢启动不可丢弃已提交命令')
  h.start('next')
  assert.match(results.pop().error, /未提交/)
  const bytes = Buffer.from(frame('begin') + '分包输出')
  assert.equal(Array.from(bytes, byte => bridge.handleOutput(Buffer.from([byte]))).join(''), '分包输出')
  assert.equal(progress.at(-1).phase, 'running')
  assert.equal(progress.at(-1).durationMs, 0)
  mock.timers.tick(31000)
  assert.equal(progress.at(-1).output, '分包输出')
  h.cancel('wrong')
  assert.notEqual(writes.at(-1), '\x03')
  h.cancel()
  h.cancel()
  assert.equal(writes.filter(data => data === '\x03').length, 1)
  assert.equal(bridge.handleOutput(frame('end:130')), '')
  assert.deepEqual([results[0].outcome, results[0].output, results[0].interruptDurationMs], ['interrupted', '分包输出', 31000])

  h.start('next')
  assert.equal(progress.at(-1).phase, 'waiting')
  bridge.handleOutput(prompt)
  bridge.handleOutput(frame('begin'))
  h.cancel('next')
  assert.equal(bridge.handleOutput('ok' + frame('end:0') + prompt), 'ok' + prompt)
  assert.equal(results.at(-1).outcome, 'completed_after_interrupt')

  bridge.writeInput('sleep 30\r')
  bridge.handleOutput('sleep 30\r\n100% ')
  const previous = writes.length
  h.start()
  mock.timers.tick(3000)
  assert.match(results.at(-1).error, /未提交/)
  assert.equal(writes.length, previous)
  bridge.handleOutput('\x1b[?1049h' + prompt)
  h.start()
  h.cancel()
  assert.equal(results.at(-1).outcome, 'cancelled_before_start')
  assert.equal(writes.length, previous)
  bridge.unbind()
  assert.equal(h.socket.listenerCount('ai_terminal_command'), 0)
  bridge.handleOutput('\x1b[?1049l' + prompt)
  assert.equal(getTerminalAiCommandBridge(stream), bridge)
  bridge.bind(h.socket)
  h.start()
  bridge.handleOutput(frame('begin') + '部分结果')
  mock.timers.tick(3600000)
  assert.equal(progress.at(-1).phase, 'interrupting')
  assert.equal(writes.at(-1), '\x03')
  mock.timers.tick(10000)
  assert.equal(results.at(-1).outcome, 'timeout_unconfirmed')
  h.start()
  assert.match(results.pop().error, /未提交/)
  const count = results.length
  bridge.handleOutput(frame('end:130') + prompt)
  assert.equal(results.length, count)
  h.start()
  h.cancel()
  const beforeStart = writes.length
  bridge.handleOutput(frame('begin'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes.length, beforeStart + 1)
  assert.equal(writes.at(-1), '\x03')
  stream.emit('close')
  assert.equal(results.at(-1).outcome, 'interrupt_unconfirmed')
  assert.equal(h.socket.listenerCount('ai_terminal_command'), 0)

  const late = harness()
  late.bridge.handleOutput(prompt)
  late.start()
  late.cancel()
  mock.timers.tick(11000)
  assert.equal(late.results[0].outcome, 'interrupt_unconfirmed')
  assert.equal(late.writes.length, 1)
  late.bridge.handleOutput(late.frame('begin'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.writes.at(-1), '\x03')
  late.bridge.handleOutput(late.frame('end:130') + prompt)
  assert.equal(late.results.length, 1)
  late.start('fast')
  late.cancel('fast')
  late.bridge.handleOutput(late.frame('begin') + late.frame('end:0') + prompt)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.writes.filter(data => data === '\x03').length, 1)

  const failed = harness()
  failed.bridge.handleOutput(prompt)
  failed.start()
  const echo = failed.writes[0]
  assert.equal(failed.bridge.handleOutput(echo.slice(0, 10)), '')
  const diagnostic = 'sh: command not found\r\n'
  const beforePrompt = failed.bridge.handleOutput(echo.slice(10) + diagnostic + prompt.slice(0, 6))
  assert.ok(beforePrompt.startsWith(diagnostic))
  assert.equal(failed.results.length, 0)
  assert.equal(beforePrompt + failed.bridge.handleOutput(prompt.slice(6)), diagnostic + prompt)
  mock.timers.tick(3000)
  assert.match(failed.results[0].error, /启动标记/)
  assert.equal(failed.bridge.skipResumeEnter, false)
  failed.start('end-only')
  failed.bridge.handleOutput(failed.frame('end:0') + prompt)
  assert.equal(failed.results[1].ok, false, '缺少开始标记时不能报告成功')
  failed.start('missing')
  mock.timers.tick(30000)
  mock.timers.tick(10000)
  assert.equal(failed.results[2].outcome, 'timeout_unconfirmed')
  assert.ok(!failed.writes.includes('\x03'), '缺少开始标记时禁止盲发 Ctrl-C')
  failed.start('blocked')
  assert.match(failed.results.pop().error, /未提交/)
  assert.equal(failed.bridge.handleOutput(prompt), prompt)
  failed.start('recovered')
  const redraw = failed.writes.at(-1)
  assert.equal(failed.bridge.handleOutput(redraw + prompt), prompt)
  assert.equal(failed.bridge.handleOutput(redraw), '')
  mock.timers.tick(5000)
  assert.equal(failed.results.length, 3, '重复回显中的提示符不能提前判定启动失败')
  failed.bridge.handleOutput(failed.frame('begin') + 'ok' + failed.frame('end:0') + prompt)
  assert.equal(failed.results.length, 4)
  assert.equal(failed.results.at(-1).output, 'ok')

  for (const shellPrompt of ['test$ ', '\x1b[mtest$ \x1b[K\x1b[?2004h']) {
    const split = harness()
    split.bridge.handleOutput(shellPrompt)
    split.start()
    const output = split.writes[0] + diagnostic + shellPrompt
    assert.equal(Array.from(output, char => split.bridge.handleOutput(char)).join(''), diagnostic + shellPrompt)
    mock.timers.tick(3000)
    assert.equal(split.results[0].ok, false)
    assert.equal(split.bridge.skipResumeEnter, false)
  }

  const replies = harness()
  replies.start()
  replies.bridge.writeInput('\x1b[?1;2c')
  replies.bridge.handleOutput(prompt)
  replies.bridge.handleOutput(replies.frame('begin') + 'first')
  for (const response of ['\x1b[1;6R', '\x1b[?2;3R', '\x1b[0n', '\x1b[>0;276;0c', '\x1b[?2004;1$y',
    '\x1b[I', '\x1b[O', '\x1b[8;24;80t', '\x1b]11;rgb:aaaa/bbbb/cccc\x1b\\', '\x1bP1$r0m\x1b\\']) {
    replies.bridge.writeInput(response)
    assert.equal(replies.writes.at(-1), response)
  }
  replies.bridge.handleOutput('last')
  replies.cancel()
  assert.equal(replies.writes.at(-1), '\x03')
  replies.bridge.handleOutput(replies.frame('end:130') + prompt)
  assert.equal(replies.results[0].output, 'firstlast')
  assert.equal(replies.bridge.skipResumeEnter, false)
  for (const key of ['\x1b[A', '\x1b[1;6Rtyped', '\x1b[200~paste\x1b[201~', '\r']) {
    const manual = harness()
    manual.bridge.handleOutput(prompt)
    manual.start()
    manual.bridge.handleOutput(manual.frame('begin') + 'first')
    manual.bridge.writeInput(key)
    manual.bridge.handleOutput('private')
    manual.cancel()
    assert.equal(manual.writes.at(-1), key)
    assert.equal(manual.results[0].output, 'first')
    assert.equal(manual.results[0].outcome, 'interrupt_unconfirmed')
    manual.stream.emit('close')
  }

  const suspended = harness()
  suspended.bridge.handleOutput(prompt)
  suspended.start()
  suspended.bridge.handleOutput(suspended.frame('begin') + 'running')
  suspended.bridge.unbind()
  assert.equal(suspended.results.at(-1).outcome, 'connection_lost')
  assert.equal(suspended.bridge.skipResumeEnter, true)
  suspended.bridge.bind(suspended.socket)
  suspended.start('conflict')
  assert.match(suspended.results.pop().error, /未提交/)
  suspended.bridge.writeInput('\x03')
  assert.equal(suspended.writes.at(-1), '\x03', '恢复后允许手动中断原命令')
  suspended.bridge.handleOutput(suspended.frame('end:130') + prompt)
  assert.equal(suspended.results.length, 1)
  assert.equal(suspended.bridge.skipResumeEnter, false)
  suspended.bridge.writeInput('sleep 10\r')
  suspended.bridge.handleOutput('\x1b[?2004l\r\nroot@host:~# ')
  suspended.start()
  mock.timers.tick(3000)
  assert.equal(suspended.writes.length, 3)
  suspended.bridge.handleOutput('\x1b[?1049h' + 'x'.repeat(2000) + '\r\n' + prompt)
  suspended.start()
  mock.timers.tick(3000)
  assert.equal(suspended.writes.length, 3)

  const events = []
  const pending = requestTerminalDispatch({ toolCallId: 'tool', emit: e => events.push(e) })
  const secret = 'dummy-example-value'
  const output = 'api_key=' + secret + '.'.repeat(6144 - secret.length)
  reportTerminalDispatchProgress(events[0].requestId, { phase: 'running', output, durationMs: 0 })
  assert.ok(!events.at(-1).output.includes(secret))
  mock.timers.tick(61 * 60000)
  const fallback = await pending
  assert.equal(fallback.outcome, 'timeout_unconfirmed')
  assert.ok(!fallback.output.includes(secret))
  assert.ok(!terminalPreview('-----BEGIN PRIVATE KEY-----\n' + secret).includes(secret))
  const capture = createTerminalCapture()
  capture.append('api_key=' + '.'.repeat(256 * 1024))
  capture.append(secret + '\nvisible')
  assert.equal(capture.text, 'visible')
  assert.ok(capture.truncated)
} finally {
  mock.timers.reset()
}
console.log('终端命令边界、慢启动、手动输入、中断与超时脱敏测试通过')
