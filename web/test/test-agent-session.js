import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import { DEFAULT_PRESET, PRESET_FALLBACK, normalizeMode } from '../src/components/ai-agent/presets.js'
import { referencePayload } from '../src/composables/agentReferences.js'
import * as messages from '../src/composables/agentMessages.js'

// 执行 composable 自身，只替换网络、存储和组件生命周期依赖。
const source = readFileSync(new URL('../src/composables/useAgentSession.js', import.meta.url), 'utf8')
  .replace(/^import\s[\s\S]*?from '[^']+'\n/gm, '')
  .replace('export function useAgentSession', 'function useAgentSession')

class Socket extends EventEmitter {
  sent = []
  emit(name, payload) {
    this.sent.push({ name, payload })
    return this
  }
  receive(name, payload) { return super.emit(name, payload) }
  close() { this.receive('disconnect') }
}

function harness(config = {}) {
  const socket = Vue.markRaw(new Socket())
  const effect = Vue.effectScope()
  const cleanups = []
  const history = {
    id: 'legacy-session', scope: config.scope || 'ops', hostId: config.hostId,
    hostIds: ['old-selection',], messages: [], modelId: 'fixture', permission: 'review'
  }
  const saved = { ...(config.saved || {}) }
  const refreshed = []
  const store = { aiConfig: { models: ['fixture',] },
    getHostCatalog: async () => { refreshed.push('hosts'); if (config.failRefresh) throw new Error('offline') },
    getScriptCatalog: async () => { refreshed.push('scripts') }
  }
  const dependencies = {
    ...Vue,
    ...messages,
    referencePayload,
    onBeforeUnmount: fn => cleanups.push(fn),
    useStore: () => store,
    generateSocketInstance: () => socket,
    $api: {
      getAgentSessionDetail: async () => ({ data: history }),
      forkAgentSession: async () => ({ data: { ...history, id: 'fork' } }),
      getAgentSessions: async () => ({ data: [] })
    },
    localStorage: { getItem: key => saved[key] ?? null, setItem(key, value) { saved[key] = value } },
    DEFAULT_PRESET, PRESET_FALLBACK, normalizeMode
  }
  const create = new Function(...Object.keys(dependencies), `${ source }; return useAgentSession`)(...Object.values(dependencies))
  const session = effect.run(() => create(config))
  session.connect()
  socket.receive('connect')
  return { session, socket, history, refreshed, store, saved, close() { cleanups.forEach(fn => fn()); effect.stop() } }
}

const global = harness()
try {
  global.session.send('解释 uptime 命令')
  let payload = global.socket.sent.find(item => item.name === 'ws_agent_run').payload
  assert.equal(payload.scope, 'ops')
  assert.ok(!Object.hasOwn(payload, 'hostIds'))
  assert.ok(!Object.hasOwn(global.session.settings, 'hostIds'))
  global.session.resetConversation()
  await global.session.loadSession('legacy-session')
  global.session.send('继续解释')
  payload = global.socket.sent.at(-1).payload
  assert.equal(payload.sessionId, 'legacy-session')
  assert.ok(!Object.hasOwn(payload, 'hostIds'))
  global.socket.receive('agent_event', { type: 'finish', finishReason: 'stop' })
  await global.session.forkSession(0)
  global.session.send('分支继续')
  assert.equal(global.socket.sent.at(-1).payload.sessionId, 'fork')
  assert.ok(!Object.hasOwn(global.socket.sent.at(-1).payload, 'hostIds'))
} finally {
  global.close()
}

const terminal = harness({ scope: 'terminal', hostId: 'current-host' })
try {
  const terminalContext = { output: 'snapshot', capturedAt: 1 }
  terminal.session.send('查看负载', { terminalContext })
  const payload = terminal.socket.sent.at(-1).payload
  assert.equal(payload.scope, 'terminal')
  assert.deepEqual(payload.hostIds, ['current-host',])
  assert.equal(payload.hostId, 'current-host')
  assert.equal(payload.terminalContext, terminalContext)
  assert.equal(payload.terminalPermission, 'assist')
  terminal.session.resetConversation()
  terminal.history.hostId = 'other-host'
  await assert.rejects(() => terminal.session.loadSession('foreign-terminal'), /不属于当前/)
} finally {
  terminal.close()
}
console.log('全局助手发送、旧历史与分支恢复、终端请求协议回归通过')

{
  let complete
  const cancels = []
  const h = harness({
    scope: 'terminal', hostId: 'current-host',
    onTerminalCommand: ({ reportProgress }) => {
      reportProgress({ phase: 'running', durationMs: 35000 })
      return new Promise(resolve => { complete = resolve })
    },
    onTerminalCommandCancel: ({ requestId }) => {
      cancels.push(requestId)
      complete({ ok: false, outcome: 'interrupted', durationMs: 35000, output: 'partial' })
      return { ok: true }
    }
  })
  try {
    const receive = event => h.socket.receive('agent_event', event)
    const toolCallId = 'terminal-1'
    const requestId = 'cmd-1'
    receive({ type: 'turn_start' })
    receive({ type: 'tool_call', tool: 'terminal_command', toolCallId })
    receive({ type: 'terminal_command_request', toolCallId, requestId })
    const progress = h.socket.sent.at(-1)
    assert.equal(progress.name, 'ws_terminal_command_progress')
    receive({ type: 'terminal_command_progress', toolCallId, ...progress.payload })
    const part = h.session.state.messages.at(-1).parts[0]
    h.session.interruptTerminalCommand({ ...part, toolCallId: 'unrelated' })
    h.session.interruptTerminalCommand(part)
    receive({ type: 'terminal_command_progress', toolCallId, ...progress.payload })
    await h.session.interruptTerminalCommand(part)
    assert.deepEqual(cancels, [requestId,])
    assert.equal(h.socket.sent.some(item => item.name === 'ws_agent_stop'), false)
    const result = h.socket.sent.find(item => item.name === 'ws_terminal_command_result')
    assert.equal(result.payload.outcome, 'interrupted')
    assert.equal(result.payload.output, 'partial')
    const output = { outcome: 'interrupted', stdout: 'partial', durationMs: 35000 }
    receive({ type: 'tool_result', toolCallId, output })
    receive({ type: 'terminal_command_progress', toolCallId, ...progress.payload })
    assert.equal(part.status, messages.ToolStatus.INTERRUPTED)
    assert.equal(h.session.state.running, true)
    receive({ type: 'text_delta', text: '继续分析' })
    assert.equal(h.session.state.messages.at(-1).parts.at(-1).text, '继续分析')
    const restored = messages.fromModelMessages([
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'terminal_command', toolCallId },] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId, output: { type: 'json', value: output } },] },
    ])
    assert.equal(restored[0].parts[0].status, part.status)
    assert.equal(restored[0].parts[0].durationMs, 35000)
  } finally {
    h.close()
  }
}

for (const failRefresh of [false, true,]) {
  const h = harness({ failRefresh })
  try {
    h.socket.receive('agent_event', { type: 'panel_data_changed', domains: ['hosts', 'scripts', 'unknown',] })
    h.socket.receive('agent_event', { type: 'panel_data_changed', domains: ['hosts', 'scheduled_tasks',] })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.deepEqual(h.refreshed.sort(), ['hosts', 'scripts',])
    assert.equal(h.store.panelTaskRevision, 1)
    assert.equal(h.session.state.error, null)
    assert.equal(h.session.historyNotice.value.includes('刷新失败'), failRefresh)
    await h.session.loadSession('legacy-session')
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(h.refreshed.length, 2, 'history must not refresh catalogs')
  } finally { h.close() }
}
const isolated = harness({ scope: 'terminal', hostId: 'current-host' })
isolated.socket.receive('agent_event', { type: 'panel_data_changed', domains: ['hosts',] })
await new Promise(resolve => setTimeout(resolve, 150))
assert.deepEqual(isolated.refreshed, [])
isolated.close()
console.log('面板变更通知定向刷新、合并、失败提示与历史隔离通过')

for (const mode of ['review', 'invalid', 'full_access', 'authorized',]) {
  const h = harness({ saved: { agentMode: mode, terminalAgentMode: mode } })
  const expected = normalizeMode(mode)
  try {
    assert.equal(h.session.settings.preset, expected)
    assert.equal(h.session.settings.terminalPermission, expected)
    h.history.permission = mode
    await h.session.loadSession(h.history.id)
    assert.equal(h.session.settings.preset, expected)
    h.session.setPreset(mode)
    assert.equal(h.saved.agentMode, expected)
    h.session.setTerminalPermission(mode)
    assert.equal(h.saved.terminalAgentMode, expected)
    h.socket.receive('agent_event', { type: 'ready', presets: PRESET_FALLBACK, defaultPreset: 'assist' })
    assert.equal(h.session.settings.preset, expected)
  } finally { h.close() }
}
const restoredTerminal = harness({ scope: 'terminal', hostId: 'current-host', saved: { agentMode: 'authorized' } })
try {
  restoredTerminal.history.permission = 'full_access'
  await restoredTerminal.session.loadSession(restoredTerminal.history.id)
  assert.equal(restoredTerminal.session.settings.terminalPermission, 'full_access')
  assert.equal(restoredTerminal.session.settings.preset, 'authorized')
  restoredTerminal.session.send('执行任务', { terminalContext: { output: '' } })
  assert.equal(restoredTerminal.socket.sent.at(-1).payload.terminalPermission, 'full_access')
  restoredTerminal.socket.receive('agent_event', { type: 'policy_clamped', mode: 'authorized', hostName: '生产机' })
  assert.ok(restoredTerminal.session.historyNotice.value.includes('授权'))
} finally { restoredTerminal.close() }
console.log('新模式、旧缓存、历史恢复与主机降级提示回归通过')

for (const scope of ['ops', 'terminal',]) {
  const h = harness({ scope, hostId: 'current-host' })
  const receive = event => h.socket.receive('agent_event', event)
  const clamp = () => receive({ type: 'policy_clamped', toolCallId: 'limited-call', mode: 'assist', hostName: '生产机' })
  try {
    receive({ type: 'turn_start', policy: { mode: 'full_access' } })
    clamp()
    receive({ type: 'tool_result', toolCallId: 'other-call', output: {} })
    assert.ok(h.session.historyNotice.value.includes('协助'))
    receive({ type: 'tool_result', toolCallId: 'limited-call', output: {} })
    assert.equal(h.session.historyNotice.value, '')

    // End events also clean up legacy clamp events without a call ID.
    for (const type of ['turn_start', 'finish', 'aborted', 'stopped', 'error',]) {
      receive({ type: 'policy_clamped', mode: 'assist', hostName: '生产机' })
      receive({ type, policy: { mode: 'full_access' } })
      assert.equal(h.session.historyNotice.value, '', type)
    }
    clamp()
    receive({ type: 'compacted', droppedCount: 10 })
    const compactionNotice = h.session.historyNotice.value
    receive({ type: 'tool_result', toolCallId: 'limited-call', output: {} })
    receive({ type: 'finish' })
    assert.equal(h.session.historyNotice.value, compactionNotice)

    clamp()
    h.session.send('继续', { terminalContext: { output: '' } })
    assert.equal(h.session.historyNotice.value, '')
    clamp()
    h.socket.receive('disconnect')
    assert.equal(h.session.historyNotice.value, '')
  } finally { h.close() }
}
console.log('降级提示按调用及轮次清理，不影响其他提示')

{
  const h = harness()
  const skillInvocation = { id: 'custom-1', name: '交接报告', slug: 'report', version: 1 }
  const mentionedHosts = [{ hostId: 'server', name: '主机', address: '10.0.0.1:22' },]
  const references = { skillInvocation, mentionedHosts }
  try {
    h.socket.receive('agent_event', { type: 'ready', skills: [skillInvocation,] })
    assert.deepEqual(h.session.options.skills, [skillInvocation,])
    h.socket.receive('agent_event', { type: 'skills_updated', skills: [] })
    assert.deepEqual(h.session.options.skills, [])
    assert.equal(h.store.panelSkillRevision, 1)
    h.session.send('失效引用', { references })
    h.socket.receive('agent_event', { type: 'error', message: '引用无效', referencesRejected: true })
    assert.equal(h.session.state.messages.length, 0)
    assert.equal(h.session.draft.value, '失效引用')
    assert.deepEqual(h.session.draftReferences.value, references)
    h.history.updatedAt = 123
    h.history.messages = [{ role: 'user', content: '巡检' }, { role: 'assistant', content: '完成' },]
    h.history.turnMeta = [references,]
    await h.session.loadSession(h.history.id)
    const message = h.session.state.messages[0]
    assert.deepEqual(message.mentionedHosts, mentionedHosts)
    assert.deepEqual(message.skillInvocation, skillInvocation)
    const content = messages.messageText(message)
    assert.equal(content, '@交接报告 @主机 巡检')
    for (const failure of ['referencesRejected', 'error', 'stopped', 'disconnect',]) {
      await h.session.editAndResend(message, content)
      assert.equal(h.session.state.messages.length, 2)
      assert.equal(h.socket.sent.at(-1).payload.editTurnIndex, 0)
      assert.equal(h.socket.sent.at(-1).payload.editUpdatedAt, 123)
      assert.equal(h.socket.sent.at(-1).payload.editTurnCount, 1)
      assert.deepEqual(h.socket.sent.at(-1).payload.referenceSpans, message.referenceSpans)
      if (failure !== 'referencesRejected') h.socket.receive('agent_event', { type: 'turn_start' })
      if (failure === 'disconnect') {
        h.socket.receive('disconnect')
        h.socket.receive('connect')
      } else {
        h.socket.receive('agent_event', { type: failure === 'stopped' ? 'stopped' : 'error',
          message: '失败', referencesRejected: failure === 'referencesRejected' })
      }
      assert.equal(h.session.state.messages[0].id, message.id)
      assert.equal(messages.messageText(h.session.state.messages[1]), '完成')
    }
    await h.session.editAndResend(message, content)
    assert.deepEqual(h.socket.sent.at(-1).payload.skillInvocation, referencePayload(references).skillInvocation)
    assert.deepEqual(h.socket.sent.at(-1).payload.mentionedHostIds, ['server',])
    h.socket.receive('agent_event', { type: 'turn_start', ...references })
    h.socket.receive('agent_event', { type: 'finish', finishReason: 'stop' })
    await h.session.editAndResend(h.session.state.messages[0], '改成普通消息', { references: {} })
    assert.ok(!Object.hasOwn(h.socket.sent.at(-1).payload, 'skillInvocation'))
    assert.ok(!Object.hasOwn(h.socket.sent.at(-1).payload, 'mentionedHostIds'))
    h.session.draftReferences.value = references
    h.session.resetConversation()
    assert.deepEqual(h.session.draftReferences.value, {})
  } finally {
    h.close()
  }
}
console.log('AI 历史引用还原、重新生成、编辑移除和新会话重置通过')
