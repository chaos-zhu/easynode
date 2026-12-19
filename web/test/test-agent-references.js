import assert from 'node:assert/strict'
import { mentionAt, referenceOptions, referencePayload, insertReference, updateReferences, trimMessage, inlineMessage } from '../src/composables/agentReferences.js'

for (const text of ['', '普通消息', 'mail@example.com', 'ssh root@host', '@logs ', '/etc/@path',]) {
  assert.equal(mentionAt(text, text.length), null)
}
for (const text of ['@', '检查@', '请查看 @', '第一行\n@',]) {
  assert.equal(mentionAt(text, text.length).query, '')
}
const text = '检查@日志 最近一小时'
const mention = mentionAt(text, 5)
assert.equal(mention.query, '日志')

const skills = [
  { id: 'check', slug: 'health', version: 1, name: '健康检查', scopes: ['ops',], description: '巡检' },
  { id: 'logs', slug: 'logs', version: 1, name: '日志', scopes: ['ops', 'terminal',], description: '排查服务异常' },
]
const hosts = [
  { id: 'a', name: 'Web', host: '10.0.0.1', group: 'g', password: 'hidden' },
  { id: 'b', name: 'Web', host: '10.0.0.2', aiPolicy: { enabled: false } },
]
const rows = (query, options = {}) => referenceOptions({
  skills, hosts, groups: [{ id: 'g', name: '上海' },], scope: 'ops', query, references: {}, ...options
})
assert.deepEqual(rows('', { scope: 'terminal' }).map(row => row.key), ['logs',])
for (const query of ['HEAL', '健康', '巡检',]) assert.equal(rows(query)[0].key, 'check')
for (const query of ['日志', 'LOG', '异常',]) assert.equal(rows(query)[0].key, 'logs')
for (const query of ['10.0.0.1', '上海',]) assert.equal(rows(query)[0].key, 'a')
assert.ok(rows('web')[1].disabled)
const selected = { skillInvocation: skills[0], mentionedHosts: [rows('上海')[0].value,] }
assert.ok(!JSON.stringify(selected).includes('hidden'))
assert.deepEqual(rows('', { references: selected }).map(row => row.key), ['b', 'logs',])
const revised = { ...skills[0], version: 2 }
assert.equal(rows('健康', { skills: [revised,], references: selected })[0].value.version, 2)
assert.deepEqual(referencePayload(selected), {
  skillInvocation: { skillId: 'check', version: 1, arguments: {} }, mentionedHostIds: ['a',]
})
assert.deepEqual(referencePayload({}), {})
console.log('AI 引用触发、光标位置、搜索、作用域、去重及提交字段测试通过')

const pick = (type, key, name) => ({ type, key, name, value: { hostId: key, name } })
const a = insertReference('把的配置同步到@', {}, { start: 7, end: 8 }, pick('host', 'a', '甲'))
const b = insertReference(a.text, a.references, { start: 1, end: 1 }, pick('host', 'b', '乙'))
assert.equal(b.text, '把@乙 的配置同步到@甲 ')
assert.equal(b.caret, 4)
assert.deepEqual(b.references.referenceSpans.map(span => b.text.slice(span.start, span.end)), ['@乙', '@甲',])
const spaced = insertReference('@ 查看状态', {}, { start: 0, end: 1 }, pick('host', 'a', '飞牛'))
assert.equal(spaced.text, '@飞牛 查看状态')
assert.equal(spaced.caret, 4)
assert.deepEqual(referencePayload(b.references).mentionedHostIds, ['b', 'a',])
const expanded = updateReferences(b.references, b.text, '  🧭' + b.text, 4, { start: 0, end: 0 })
const trimmed = trimMessage('  🧭' + b.text, expanded)
assert.deepEqual(trimmed.references.referenceSpans.map(span => span.start), [3, 12,])
const same = inlineMessage('', { mentionedHosts: [{ hostId: 'a', name: '同名' }, { hostId: 'b', name: '同名' },] })
const remaining = updateReferences(same.references, same.text, '@同名 ', 0, { start: 0, end: 4 })
assert.deepEqual(referencePayload(remaining).mentionedHostIds, ['b',])
assert.equal(remaining.referenceSpans[0].start, 0)
assert.deepEqual(updateReferences(remaining, '@同名 ', '@同名 ', 3, { start: 0, end: 3 }), {})
const oldSkill = insertReference('检查@health', {}, { start: 2, end: 9 }, rows('health')[0])
const changed = insertReference(oldSkill.text + '@', oldSkill.references, { start: 7, end: 8 }, rows('logs')[0])
assert.equal(changed.text, '检查@日志')
assert.equal(changed.references.skillInvocation.id, 'logs')
assert.equal(changed.references.referenceSpans[0].start, 2)
console.log('AI 行内引用顺序、同名删除、选区替换、空白和 Unicode 偏移测试通过')
