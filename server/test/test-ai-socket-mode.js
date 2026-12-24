import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PRESETS, DEFAULT_PRESET, normalizeMode } from '../app/ai/policy.js'
const source = readFileSync(new URL('../app/socket/ai-agent.js', import.meta.url), 'utf8')
  .replace(/^import\s[\s\S]*?from '[^']+'\n/gm, '')
  .replace('export default (httpServer)', 'const setup = (httpServer)')
let connection
const handlers = new Map()
const emitted = []
const runs = []
const saved = []
const created = []
let currentScope = 'ops'
let locked = false
let scenario = ''
let checks = 0
const noop = () => {}
const dependencies = {
  skillEvents: new EventEmitter(),
  createSecureWs: () => ({ emit: (name, payload) => emitted.push(payload), on: (_event, cb) => { connection = cb } }),
  parseCookies: () => ({}), getClientIP: () => 'fixture',
  RuntimeState: class { getInstance() { return { getDecryptKey: () => '', getPlusKicked: () => false } } },
  resolveReferences: async payload => {
    if (payload.editTurnIndex !== undefined) {
      assert.ok(locked)
      checks++
    }
    if (payload.skillInvocation?.skillId === 'invalid') throw new Error('引用无效')
    return { meta: payload.skillInvocation ? { skillInvocation: { id: 'custom-fixture' } } : {} }
  },
  runTurn: async (params, references) => {
    runs.push({ ...params, references })
    if (!params.editSession) return { responseMessages: [] }
    if (scenario === 'startup') throw new Error('模型启动失败')
    params.emit({ type: 'turn_start' })
    if (scenario === 'disconnect') handlers.get('disconnect')()
    if (scenario === 'stop') handlers.get('ws_agent_stop')()
    if (scenario === 'tool-abort') {
      params.emit({ type: 'aborted' })
      return { finishReason: 'abort', responseMessages: [], toolMeta: { call: { tool: 'skill_get' } } }
    }
    if (scenario === 'continuation-failed') {
      params.emit({ type: 'error', message: '模型响应出错，详细错误' })
      return { finishReason: 'error', warning: '模型响应出错', responseMessages: [{ role: 'tool', content: [] }] }
    }
    params.emit({ type: 'finish' })
    return { finishReason: 'stop', responseMessages: [{ role: 'assistant', content: '修改结果' }] }
  },
  resolveApproval: noop, clearSession: noop, listPending: () => [], clearBySession: noop,
  disconnectHost: noop, PRESETS, DEFAULT_PRESET, normalizeMode,
  listSkills: () => [{ id: 'custom-fixture' }],
  listConfiguredModels: async () => ({ models: [] }), listToolMetadata: async () => [],
  createSession: async input => { created.push(input); return { id: 'fixture', ...input } },
  getSession: async id => id === 'fixture' && ({ id, scope: currentScope, updatedAt: 101, messages: [{ role: 'user', content: '旧问题' }], hostId: 'host', permission: 'full_access' }),
  prepareUserEdit: (session, index) => {
    if (index !== 0) throw new Error('序号无效')
    return { ...session, messages: [] }
  },
  appendTurn: async (_id, patch) => {
    assert.ok(locked)
    if (scenario === 'persistence') throw new Error('保存失败')
    if (patch.editSession) assert.equal(emitted.at(-1).type, 'turn_start')
    saved.push(patch)
    return { id: 'fixture', permission: patch.permission }
  },
  resolveTerminalDispatch: noop, reportTerminalDispatchProgress: noop, clearTerminalDispatchBySession: noop,
  claimSessionRun: () => {
    if (locked || scenario === 'busy') return false
    locked = true
    return true
  },
  releaseSessionRun: () => { locked = false },
  logger: { info: noop, warn: noop, error: noop }
}
const setup = new Function(...Object.keys(dependencies), `${ source }; return setup`)(...Object.values(dependencies))
const httpServer = new EventEmitter()
setup(httpServer)
connection({ id: 'fixture', disconnected: false, conn: { remoteAddress: '' }, handshake: { headers: {} },
  emit: (_name, payload) => emitted.push(payload), on: (name, fn) => handlers.set(name, fn) })

// Execute the real socket handler with network/model/storage dependencies replaced.
const invalidModes = ['', null, false, 0, 'invalid', 'review', [], {}]
for (const scope of ['ops', 'terminal']) {
  currentScope = scope
  for (const existing of [false, true]) {
    const base = {
      input: 'inspect', scope, ...(existing ? { sessionId: 'fixture' } : {}),
      ...(scope === 'terminal' ? {
        hostId: 'host', hostIds: ['host'], terminalContext: { output: '' }
      } : {})
    }
    const cases = [
      ...invalidModes.map(value => ({ fields: { permission: value }, expected: 'assist' })),
      ...['assist', 'authorized', 'full_access'].map(value => ({ fields: { permission: value }, expected: value })),
      { fields: {}, expected: existing ? 'full_access' : 'assist' }
    ]
    if (scope === 'terminal') {
      cases.push(
        ...invalidModes.map(value => ({
          fields: { terminalPermission: value, permission: 'full_access' }, expected: 'assist'
        })),
        { fields: { terminalPermission: 'full_access', permission: 'assist' }, expected: 'full_access' },
        { fields: { terminalPermission: 'authorized', permission: 'full_access' }, expected: 'authorized' }
      )
    }
    for (const { fields, expected } of cases) {
      const before = runs.length
      await handlers.get('ws_agent_run')({ ...base, ...fields })
      assert.equal(runs.length, before + 1, JSON.stringify(emitted))
      assert.equal(runs.at(-1).permission, expected)
      assert.equal(saved.at(-1).permission, expected)
      if (!existing) assert.equal(created.at(-1).permission, expected)
      if (scope === 'terminal') assert.equal(runs.at(-1).terminalPermission, expected)
    }
  }
}
assert.ok(!emitted.some(event => event.type === 'error'), JSON.stringify(emitted))
assert.deepEqual(emitted.find(event => event.type === 'ready').skills, [{ id: 'custom-fixture' }])
const counts = [runs.length, created.length, saved.length]
await handlers.get('ws_agent_run')({ input: '巡检', skillInvocation: { skillId: 'invalid' } })
assert.equal(emitted.at(-1).referencesRejected, true)
assert.deepEqual([runs.length, created.length, saved.length], counts)
await handlers.get('ws_agent_run')({ input: '巡检', skillInvocation: { skillId: 'custom-fixture' } })
assert.deepEqual(runs.at(-1).references.meta, saved.at(-1).references)
assert.deepEqual(saved.at(-1).references.skillInvocation, { id: 'custom-fixture' })
console.log(`Socket 模式新建、恢复、终端字段优先级与无效值回退通过（${ runs.length } 项）`)

currentScope = 'ops'
const edit = { sessionId: 'fixture', input: '修改消息', editTurnIndex: 0, editUpdatedAt: 101, editTurnCount: 1 }
const savedBefore = saved.length
const createdBefore = created.length
for (const [name, override] of [
  ['truncated', { editTurnCount: 2 }], ['stale', { editUpdatedAt: 100 }], ['missing', { sessionId: 'missing' }],
  ['invalid', { skillInvocation: { skillId: 'invalid' } }], ['bad-index', { editTurnIndex: -1 }],
  ['busy', {}], ['startup', {}], ['persistence', {}], ['disconnect', {}], ['stop', {}]
]) {
  scenario = name
  await handlers.get('ws_agent_run')({ ...edit, ...override })
  assert.equal(locked, false)
  assert.equal(saved.length, savedBefore, name)
  assert.equal(created.length, createdBefore)
  assert.ok(['error', 'stopped'].includes(emitted.at(-1).type))
}
scenario = ''
checks = 0
await handlers.get('ws_agent_run')(edit)
assert.equal(checks, 1)
assert.equal(saved.length, savedBefore + 1)
assert.deepEqual(saved.at(-1).editSession, runs.at(-1).editSession)
assert.deepEqual(emitted.slice(-2).map(event => event.type), ['finish', 'session_saved'])
scenario = 'tool-abort'
await handlers.get('ws_agent_run')(edit)
assert.ok(saved.at(-1).interruptedEdit)
assert.ok(emitted.at(-1).interruptedSessionId)
assert.equal(emitted.at(-1).type, 'aborted')
scenario = 'continuation-failed'
await handlers.get('ws_agent_run')(edit)
assert.equal(saved.at(-1).interruptedEdit, true)
assert.equal(saved.at(-1).warning, '模型响应出错')
assert.equal(emitted.at(-1).type, 'error')
assert.ok(emitted.at(-1).interruptedSessionId)
console.log('编辑重发单次校验、锁冲突、过期版本、启动失败、保存失败、断开及停止通过')

dependencies.skillEvents.emit('change', [])
assert.deepEqual(emitted.at(-1), { type: 'skills_updated', skills: [] })
httpServer.emit('close')
assert.equal(dependencies.skillEvents.listenerCount('change'), 0)
