/** 全局助手真实运行链路回归：模拟模型 HTTP 响应，不连接模型服务或远端主机。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const originalCwd = process.cwd()
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easynode-global-agent-'))
fs.mkdirSync(path.join(testDir, 'app/db'), { recursive: true })
process.chdir(testDir)
const audit = []
global.logger = { warn() {}, info(line) { audit.push(line) }, error() {} }

const { HostListDB, AIConfigDB, ScriptGroupDB, GroupDB, KeyDB, ScriptsDB, ScheduledTaskDB } = await import('../app/utils/db-class.js')
const { runTurn } = await import('../app/ai/runtime.js')
const { createSession, appendTurn, getSession, forkSession } = await import('../app/ai/session-store.js')
const { resolveTerminalDispatch } = await import('../app/ai/terminal-dispatch.js')
const { resolveApproval } = await import('../app/ai/approval.js')
const hostDB = new HostListDB().getInstance()
await new AIConfigDB().getInstance().insertAsync({
  apiUrl: 'https://agent-fixture.invalid/v1', apiKey: 'fixture-key', models: ['fixture'], maxSteps: 5
})
const open = await hostDB.insertAsync({ name: '香港-01', host: '10.0.0.1', port: 22 })
const restricted = await hostDB.insertAsync({
  name: '上海生产', host: '10.0.0.2', port: 2222,
  aiPolicy: { enabled: true, maxEffect: 'read', maxMode: 'review' }
})
const disabled = await hostDB.insertAsync({ name: '禁用机', host: '10.0.0.3', aiPolicy: { enabled: false } })
const targetHost = { hostId: restricted._id, name: restricted.name, address: '10.0.0.2:2222' }

const originalFetch = globalThis.fetch
let replies = []
let requests = []
let sequence = 0
function call(name, input) {
  return { name, input, id: `fixture-call-${ ++sequence }` }
}

globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://agent-fixture.invalid/v1/chat/completions')
  requests.push(JSON.parse(init.body))
  const reply = replies.shift()
  assert.ok(reply, '模型调用次数不能超过预设响应')
  if (reply instanceof Response) return reply
  const delta = typeof reply === 'string'
    ? { content: reply }
    : { tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.input) } }] }
  const chunk = (value, finishReason) => ({
    id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture',
    choices: [{ index: 0, delta: value, finish_reason: finishReason }]
  })
  const body = [chunk(delta, null), chunk({}, typeof reply === 'string' ? 'stop' : 'tool_calls')]
    .map(value => `data: ${ JSON.stringify(value) }\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function turn(params, responses, approve = false, onEvent, expectedError) {
  replies = [...responses]
  requests = []
  const events = []
  const usedHostIds = new Set()
  const result = await runTurn({
    scope: 'ops', permission: 'review', modelId: 'fixture',
    userMessage: { role: 'user', content: '检查上海生产的负载' },
    signal: new AbortController().signal,
    ...params,
    usedHostIds,
    emit(event) {
      events.push(event)
      onEvent?.(event)
      if (event.type === 'approval_request') resolveApproval(event.requestId, { approved: approve })
    }
  })
  assert.equal(replies.length, 0)
  if (expectedError) {
    assert.match(events.at(-1).message, expectedError)
    assert.equal(events.at(-1).type, 'error')
    assert.ok(!events.some(event => event.type === 'finish'))
  } else assert.ok(!events.some(event => event.type === 'error'), JSON.stringify(events))
  return { result, events, usedHostIds }
}

try {
  await new GroupDB().getInstance().updateAsync({ _id: 'default' }, { _id: 'default', name: 'Default' }, { upsert: true })
  await new ScriptGroupDB().getInstance().updateAsync({ _id: 'default' }, { _id: 'default', name: 'Default' }, { upsert: true })
  // 问答本身不会由运行时主动枚举主机；模型是否遵循提示词另做实际对话验收。
  const greeting = await createSession({ scope: 'ops' })
  const originalFind = hostDB.findAsync
  let catalogReads = 0
  hostDB.findAsync = function(...args) {
    catalogReads += 1
    return originalFind.apply(this, args)
  }
  const chat = await turn({ sessionId: greeting.id, userMessage: { role: 'user', content: '你好' } }, ['你好'])
  hostDB.findAsync = originalFind
  assert.equal(catalogReads, 0)
  assert.equal(chat.usedHostIds.size, 0)
  assert.equal(chat.events.filter(event => event.type === 'tool_call').length, 0)
  assert.ok(!requests[0].messages[0].content.includes(open.name))

  const { saveSkill, listSkills, resolveSkill, skillEvents } = await import('../app/ai/skills/registry.js')
  const { getAgentSkills, addAgentSkill, editAgentSkill, removeAgentSkill } = await import('../app/controller/agent-skill.js')
  const { publicSession, resolveReferences, withReferenceHistory } = await import('../app/ai/references.js')
  const { loadForModel, truncateForUserEdit } = await import('../app/ai/session-store.js')
  const catalogs = []
  skillEvents.on('change', skills => catalogs.push(skills))
  async function manage(handler, body = {}, id) {
    let response
    await handler({
      request: { body, params: { id }, query: { version: body.version } },
      res: { success({ data }) { response = data }, fail({ msg }) { throw new Error(msg) } }
    })
    return response.skills
  }

  assert.deepEqual(await manage(getAgentSkills), [])
  assert.deepEqual(await listSkills(), [])
  const report = {
    name: '交接报告', slug: 'REPORT', instruction: '仅汇总本次交接涉及的资源。', scopes: ['ops']
  }
  const summary = { name: '整理摘要', instruction: '按主题归纳并生成两条摘要。' }
  const [reportSkill] = await manage(addAgentSkill, report)
  const summarySkill = (await manage(addAgentSkill, summary)).find(skill => skill.name === summary.name)
  assert.equal(reportSkill.slug, 'report')
  assert.equal(summarySkill.slug, summary.name)
  assert.equal(reportSkill.version, 1)
  assert.equal(reportSkill.enabled, true)
  assert.deepEqual(await listSkills(), catalogs.at(-1))
  assert.ok(catalogs.flat().every(skill => !skill.instruction && !skill.allowedTools))
  await assert.rejects(saveSkill({ ...report, slug: 'report' }), /标识已存在/)
  for (const invalid of [{ instruction: ' ' }, { instruction: 'x'.repeat(16385) }, { scopes: [] },
    { slug: '@bad' }, { scopes: ['invalid'] }, { allowedTools: [] }, { requiresHost: true }, { hostIds: ['bad'] }]) {
    await assert.rejects(saveSkill({ ...report, ...invalid }))
  }
  const skillInvocation = { skillId: reportSkill.id, version: 1, arguments: {} }
  await assert.rejects(resolveSkill(skillInvocation, 'terminal'), /无法使用/)
  const summaryRequest = { skillId: summarySkill.id, version: 1 }
  const ordinaryTools = chat.events.find(event => event.type === 'turn_start').availableTools
  const skillOnly = await turn({ sessionId: greeting.id, skillInvocation: summaryRequest }, ['摘要'])
  assert.deepEqual(skillOnly.events.find(event => event.type === 'turn_start').availableTools, ordinaryTools)
  assert.ok(requests[0].messages.at(-1).content.includes(summary.instruction))
  assert.ok(!requests[0].messages[0].content.includes(summary.instruction))
  for (const invalid of [null, [], { ...skillInvocation, version: 2 }, { ...skillInvocation, skillId: 'missing' },
    { ...skillInvocation, instruction: 'fake' }, { ...skillInvocation, allowedTools: ['write_file'] },
    { ...skillInvocation, arguments: { extra: 'x'.repeat(5000) } }]) {
    await assert.rejects(resolveSkill(invalid, 'ops'), /Skill/)
  }
  for (const mentionedHostIds of [[], ['missing'], [disabled._id], [open._id, disabled._id], [23], [null], new Array(51).fill(open._id)]) {
    await assert.rejects(turn({ sessionId: greeting.id, skillInvocation, mentionedHostIds }, []), /服务器|禁止 AI/)
    assert.equal(requests.length, 0)
  }
  await assert.rejects(turn({ scope: 'terminal', mentionedHostIds: [open._id] }, []), /当前终端/)
  const { fit, read } = await import('../app/ai/output-store.js')
  const outputHandle = fit('x'.repeat(10000), { sessionId: greeting.id, hostId: open._id }).handle
  assert.equal(read(outputHandle, { sessionId: greeting.id, mentionedHostIds: new Set([restricted._id]) }).ok, false)
  assert.equal(read(outputHandle, { sessionId: greeting.id, mentionedHostIds: new Set([open._id]) }).ok, true)
  const selected = await createSession({ scope: 'ops' })
  const userMessage = { role: 'user', content: '重点检查内存' }
  const request = { sessionId: selected.id, userMessage, skillInvocation, mentionedHostIds: [restricted._id, restricted._id] }
  const { meta: references } = await resolveReferences(request, 'ops')
  const inspected = await turn(request, [call('host_status', { hostId: open._id }), '目标超出范围'])
  const start = inspected.events.find(event => event.type === 'turn_start')
  assert.deepEqual(start.mentionedHosts, [targetHost])
  assert.ok(!JSON.stringify(start).includes('instruction'))
  assert.deepEqual(start.availableTools, ordinaryTools.filter(name => name !== 'host_list'))
  assert.ok(inspected.events.some(event => event.type === 'tool_denied' && event.reason.includes('引用')))
  assert.equal(inspected.usedHostIds.size, 0)
  assert.ok(requests[0].messages.at(-1).content.includes(report.instruction))
  assert.ok(!requests[0].messages[0].content.includes(summary.instruction))
  assert.ok(requests[0].messages.at(-1).content.includes(restricted._id))
  assert.ok(!requests[0].messages.at(-1).content.includes(open._id))
  await appendTurn(selected.id, { newMessages: [userMessage, ...inspected.result.responseMessages], references })
  const saved = await getSession(selected.id)
  assert.deepEqual(saved.messages[0], userMessage)
  assert.equal(saved.turnMeta[0].skillInvocation.instructionSnapshot, report.instruction)
  assert.ok(!JSON.stringify(publicSession(saved)).includes('instructionSnapshot'))
  const forked = await forkSession(selected.id, 0)
  assert.deepEqual(forked.turnMeta[0].mentionedHosts, [targetHost])
  assert.ok((await loadForModel(forked.id)).messages[0].content.includes(report.instruction))
  await turn({ sessionId: selected.id }, ['继续'])
  assert.ok(!requests[0].messages[0].content.includes(report.instruction))
  assert.ok(requests[0].tools.some(tool => tool.function.name === 'host_list'))
  assert.deepEqual((await truncateForUserEdit(forked.id, 0, '修改')).turnMeta, [])
  const multi = await turn({ sessionId: greeting.id, mentionedHostIds: [open._id, restricted._id] }, ['对比'])
  assert.deepEqual(multi.events.find(event => event.type === 'turn_start').mentionedHosts.map(h => h.hostId), [open._id, restricted._id])
  const inline = await createSession({ scope: 'ops' })
  const content = '把@上海生产的配置同步到@香港-01 @交接报告'
  const span = (type, id, label) => ({ type, id, start: content.indexOf(label), end: content.indexOf(label) + label.length })
  const referenceSpans = [
    span('host', restricted._id, '@上海生产'),
    span('host', open._id, '@香港-01'),
    span('skill', reportSkill.id, '@交接报告')
  ]
  const inlineRequest = {
    sessionId: inline.id, userMessage: { role: 'user', content }, skillInvocation,
    mentionedHostIds: [restricted._id, open._id], referenceSpans
  }
  for (const bad of [[], null, [null, ...referenceSpans.slice(1)], [...referenceSpans].reverse(),
    [{ ...referenceSpans[0], start: -1 }, ...referenceSpans.slice(1)],
    [{ ...referenceSpans[0], end: 15 }, ...referenceSpans.slice(1)],
    [{ ...referenceSpans[0], id: open._id }, ...referenceSpans.slice(1)]]) {
    await assert.rejects(resolveReferences({ ...inlineRequest, referenceSpans: bad }, 'ops'), /引用与消息/)
  }
  const inlineTurn = await turn(inlineRequest, ['已记录'])
  assert.deepEqual(inlineTurn.events.find(e => e.type === 'turn_start').referenceSpans, referenceSpans)
  const direction = `把@上海生产[hostId=${ restricted._id }]的配置同步到@香港-01[hostId=${ open._id }]`
  assert.ok(requests[0].messages.at(-1).content.includes(direction))
  const meta = (await resolveReferences(inlineRequest, 'ops')).meta
  await appendTurn(inline.id, { newMessages: [inlineRequest.userMessage, ...inlineTurn.result.responseMessages], references: meta })
  const historical = (await loadForModel(inline.id)).messages[0].content
  assert.ok(historical.includes(direction))
  assert.ok(historical.includes('不代表当前任务或授权'))
  assert.equal((await getSession(inline.id)).messages[0].content, content)
  const other = { ...meta, skillInvocation: { ...meta.skillInvocation, id: 'other', slug: 'other-report', version: 9 } }
  delete other.referenceSpans
  const sameName = withReferenceHistory([userMessage, userMessage], [{ skillInvocation: meta.skillInvocation }, other])
  for (const [index, skill] of [meta.skillInvocation, other.skillInvocation].entries()) {
    assert.ok(sameName[index].content.includes(JSON.stringify({
      skillId: skill.id, name: skill.name, slug: skill.slug, version: skill.version, instruction: report.instruction
    })))
  }
  console.log('引用位置校验、模型中的操作方向、历史原文及同名 Skill 身份通过')
  await manage(editAgentSkill, { ...summary, enabled: false, version: 1 }, summarySkill.id)
  assert.equal(catalogs.at(-1).length, 1)
  await assert.rejects(resolveSkill(summaryRequest, 'ops'), /无法使用/)
  await assert.rejects(manage(editAgentSkill, { ...summary, version: 1 }, summarySkill.id), /已更新/)
  const edited = await manage(editAgentSkill, { ...summary, description: '归纳重点', version: 2 }, summarySkill.id)
  assert.equal(edited.find(skill => skill.id === summarySkill.id).enabled, false)
  await manage(editAgentSkill, { ...summary, version: 3, enabled: true }, summarySkill.id)
  await assert.rejects(resolveSkill(summaryRequest, 'ops'), /版本/)
  const terminalSummary = await turn({
    sessionId: (await createSession({ scope: 'terminal', hostId: open._id })).id,
    scope: 'terminal', hostIds: [open._id], terminalHostId: open._id, terminalContext: { output: '' },
    skillInvocation: { skillId: summarySkill.id, version: 4 }
  }, ['需要服务名'])
  assert.deepEqual(terminalSummary.events.find(event => event.type === 'turn_start').availableTools, ['read_output', 'terminal_command'])
  assert.ok(requests[0].messages.at(-1).content.includes(summary.instruction))
  await assert.rejects(manage(removeAgentSkill, { version: 2 }, summarySkill.id), /已更新/)
  await manage(removeAgentSkill, { version: 4 }, summarySkill.id)
  await manage(removeAgentSkill, { version: 1 }, reportSkill.id)
  assert.deepEqual(catalogs.at(-1), [])
  await assert.rejects(resolveSkill(skillInvocation, 'ops'), /无法使用/)
  assert.ok((await loadForModel(selected.id)).messages[0].content.includes(report.instruction))
  console.log('Skill 校验、目标限制、工具一致性、历史还原及终端隔离通过')

  for (const hostIds of [undefined, [], [open._id], [disabled._id]]) {
    const session = await createSession({ scope: 'ops', hostIds: [disabled._id] })
    const query = call('host_list', { keyword: '生产' })
    const command = call('exec_command', { hostId: restricted._id, command: 'cat /etc/shadow' })
    const { result, events, usedHostIds } = await turn({ sessionId: session.id, hostIds }, [query, command, '用户拒绝，已停止'])
    assert.ok(events.find(event => event.type === 'turn_start').availableTools.includes('host_list'))
    assert.ok(!events.find(event => event.type === 'turn_start').availableTools.includes('terminal_command'))
    const listing = events.find(event => event.type === 'tool_result' && event.tool === 'host_list')
    assert.deepEqual(listing.output.hosts.map(host => host.hostId), [restricted._id])
    const approval = events.find(event => event.type === 'approval_request')
    assert.deepEqual(approval.targetHost, targetHost)
    assert.equal(approval.mode, 'assist')
    assert.deepEqual(result.toolMeta[command.id].targetHost, targetHost)
    assert.deepEqual([...usedHostIds], [restricted._id])
    assert.equal(result.toolMeta[command.id].approved, false)
    await appendTurn(session.id, {
      newMessages: [{ role: 'user', content: '检查上海生产的负载' }, ...result.responseMessages], toolMeta: result.toolMeta
    })
    assert.deepEqual((await getSession(session.id)).toolMeta[command.id].targetHost, targetHost)
    assert.deepEqual((await forkSession(session.id, 0)).toolMeta[command.id].targetHost, targetHost)
  }

  for (const [hostId, reason] of [[disabled._id, '禁止 AI'], ['deleted-host', '未找到主机']]) {
    const session = await createSession({ scope: 'ops' })
    const command = call('exec_command', { hostId, command: 'uptime' })
    const denied = await turn({ sessionId: session.id }, [command, '目标不可访问'])
    assert.ok(denied.events.some(event => event.type === 'tool_denied' && event.reason.includes(reason)))
    assert.equal(denied.events.filter(event => event.type === 'approval_request').length, 0)
    assert.equal(denied.usedHostIds.size, 0)
  }

  const blockedBatch = call('host_metadata_batch_update', { items: [{ hostId: restricted._id, changes: { name: 'Disallowed' } }] })
  const blocked = await turn({ sessionId: (await createSession({ scope: 'ops' })).id }, [blockedBatch, '只读主机不可修改'])
  assert.ok(blocked.events.some(event => event.type === 'tool_denied' && event.reason.includes('仅允许')))
  assert.equal(blocked.events.filter(event => event.type === 'approval_request').length, 0)
  const noPlus = call('script_batch_create', { items: [{ name: 'No license', command: 'echo saved' }] })
  const free = await turn({ sessionId: (await createSession({ scope: 'ops' })).id }, [noPlus, '需要 Plus'])
  assert.ok(free.events.some(event => event.type === 'tool_requires_plus'))
  assert.equal(free.events.filter(event => event.type === 'panel_data_changed').length, 0)

  // Exercise real approvals and execution without requiring a release license.
  // Only replace the Plus loading boundary; no SSH commands are executed.
  const { BUILTIN_TOOL_DEFINITIONS } = await import('../app/ai/tools/registry.js')
  const { executeSkillChange, skillMutations } = await import('../app/ai/skills/management.js')
  const writes = BUILTIN_TOOL_DEFINITIONS.filter(tool => skillMutations.includes(tool.name))
  const originals = writes.map(tool => ({ plusPolicy: tool.plusPolicy, execute: tool.execute }))
  const skillTurn = async (name, input, approve = false, permission = 'assist') => {
    const { events, usedHostIds } = await turn({
      sessionId: greeting.id, permission, userMessage: { role: 'user', content: '管理自定义 Skill' }
    }, [call(name, input), '完成'], approve)
    assert.equal(usedHostIds.size, 0)
    return {
      events,
      approval: events.find(event => event.type === 'approval_request'),
      output: events.find(event => event.type === 'tool_result')?.output
    }
  }
  const draft = { name: '交接小结', slug: 'SHIFT', instruction: '按服务区分事项', description: '交接专用' }
  const unlicensed = await skillTurn('skill_create', draft, true)
  assert.ok(unlicensed.events.some(event => event.type === 'tool_requires_plus'))
  assert.ok(!unlicensed.approval)
  assert.equal(writes.length, 3)
  assert.ok(writes.every(tool => tool.plusPolicy === 'required' && tool.scopes.join() === 'ops'))
  const updateSchema = writes.find(tool => tool.name === 'skill_update').inputSchema
  for (const changes of [{}, { version: 3 }, { instruction: ' ' }, { scopes: [] }, { allowedTools: [] }]) {
    assert.equal(updateSchema.safeParse({ skillId: 'id', version: 1, changes }).success, false)
  }
  try {
    for (const tool of writes) {
      tool.plusPolicy = 'free'
      tool.execute = (ctx, input, options) => executeSkillChange(ctx, tool.name, options.toolCallId)
    }
    const changesBefore = catalogs.length
    const refused = await skillTurn('skill_create', draft)
    assert.equal(refused.approval.input.enabled, true)
    assert.equal(refused.approval.input.slug, 'shift')
    assert.equal(refused.approval.grantable, false)
    assert.equal(catalogs.length, changesBefore)
    assert.deepEqual(await manage(getAgentSkills), [])

    const created = await skillTurn('skill_create', draft, true)
    const { skillId, version } = created.output
    assert.equal(version, 1)
    assert.equal(created.output.enabled, true)
    assert.deepEqual(created.output.scopes, ['ops', 'terminal'])
    assert.equal(catalogs.at(-1)[0].id, skillId)
    assert.equal(catalogs.at(-1)[0].instruction, undefined)
    const listing = await skillTurn('skill_list', { keyword: '@SHIFT' })
    assert.deepEqual(listing.output, { total: 1, skills: [created.output] })
    assert.equal(listing.output.skills[0].instruction, undefined)
    assert.equal(listing.approval, undefined)
    const duplicate = (await manage(addAgentSkill, { ...draft, slug: 'other' })).find(item => item.slug === 'other')
    const selectedSkill = await turn({
      sessionId: greeting.id, skillInvocation: { skillId, version }, userMessage: { role: 'user', content: '查看这个 Skill' }
    }, [call('skill_get', { skillId }), '完成'])
    const modelInput = requests[0].messages.at(-1).content
    assert.ok(modelInput.includes(skillId) && modelInput.includes('shift') && !modelInput.includes(duplicate.id))
    assert.equal(selectedSkill.events.find(event => event.type === 'tool_result').output.slug, 'shift')
    await manage(removeAgentSkill, { version: duplicate.version }, duplicate.id)
    const changed = await skillTurn('skill_update', { skillId, version, changes: { enabled: false } }, true)
    assert.deepEqual(changed.approval.input.changes, { enabled: false })
    assert.equal(changed.approval.input.instruction, undefined)
    assert.equal(changed.output.version, 2)
    assert.equal(changed.output.enabled, false)
    assert.deepEqual(catalogs.at(-1), [])
    assert.equal((await skillTurn('skill_list', { enabled: true })).output.total, 0)
    assert.equal((await skillTurn('skill_list', { enabled: false, keyword: '专用' })).output.total, 1)
    const detail = await skillTurn('skill_get', { skillId })
    assert.equal(detail.output.instruction, draft.instruction)
    assert.equal(detail.output.description, draft.description)
    const staleDelete = await skillTurn('skill_delete', { skillId, version }, true)
    assert.ok(staleDelete.events.some(event => event.type === 'tool_denied' && event.reason.includes('已更新')))
    assert.ok(!staleDelete.approval)
    const edit = await skillTurn('skill_update', {
      skillId, version: 2, changes: { instruction: '按主题整理', scopes: ['terminal'] }
    }, false, 'authorized')
    assert.equal(edit.approval, undefined)
    assert.equal(edit.output.enabled, false)
    assert.deepEqual(edit.output.scopes, ['terminal'])
    assert.equal((await manage(getAgentSkills))[0].instruction, '按主题整理')
    const deniedDelete = await skillTurn('skill_delete', { skillId, version: 3 }, false, 'authorized')
    assert.deepEqual(deniedDelete.approval.targets, ['交接小结 (@shift)'])
    assert.equal(deniedDelete.approval.risk.level, 'high')
    assert.equal((await manage(getAgentSkills)).length, 1)
    // 审批等待期间设置页保存另一版本，已批准的旧操作也不得覆盖或删除新版本。
    const { prepareSkillChange } = await import('../app/ai/skills/management.js')
    const deletion = await prepareSkillChange('skill_delete', { skillId, version: 3 })
    await manage(editAgentSkill, { ...draft, version: 3, enabled: true }, skillId)
    const ctx = { scope: 'ops', authorizedSkillChanges: new Map([['once', deletion]]) }
    await assert.rejects(executeSkillChange(ctx, 'skill_delete', 'once'), /已更新/)
    await assert.rejects(executeSkillChange(ctx, 'skill_delete', 'once'), /授权/)
    const approvedDelete = await skillTurn('skill_delete', { skillId, version: 4 }, true)
    assert.equal(approvedDelete.output.deleted, true)
    assert.deepEqual(await manage(getAgentSkills), [])
    assert.deepEqual(catalogs.at(-1), [])
    assert.ok(audit.some(line => line.includes('tool=skill_delete') && line.includes(skillId)))
    assert.ok(!audit.some(line => line.includes(draft.instruction)))
    console.log('全局助手 Skill 增删改查、启停、审批、版本冲突及目录同步通过')
  } finally {
    writes.forEach((tool, index) => Object.assign(tool, originals[index]))
  }

  const { executeAuthorizedPanelBatch } = await import('../app/services/panel-batch.js')
  const definition = BUILTIN_TOOL_DEFINITIONS.find(tool => tool.name === 'script_batch_update')
  const originalDefinition = { plusPolicy: definition.plusPolicy, execute: definition.execute }
  const scripts = new ScriptsDB().getInstance()
  const tasks = new ScheduledTaskDB().getInstance()
  const script = await scripts.insertAsync({ name: 'Referenced script', command: 'echo old', group: 'default' })
  const task = await tasks.insertAsync({ name: 'Referencing task', enabled: true, hostIds: [open._id],
    script: { type: 'library', scriptId: script._id } })
  const update = changes => call('script_batch_update', { items: [{ scriptId: script._id, changes }] })
  const runUpdate = async (mutation, approve = false, permission = 'authorized') => turn({
    sessionId: (await createSession({ scope: 'ops' })).id, permission
  }, [mutation, '完成'], approve)
  definition.plusPolicy = 'free'
  definition.execute = (ctx, input, options) => executeAuthorizedPanelBatch(definition.name, ctx, input, options, () => {})
  try {
    for (const host of [disabled, restricted]) {
      await tasks.updateAsync({ _id: task._id }, { $set: { hostIds: [host._id] } })
      const denied = await runUpdate(update({ command: 'echo new' }), true)
      assert.ok(denied.events.some(event => event.type === 'tool_denied' && /禁止 AI|仅允许/.test(event.reason)))
      assert.equal((await scripts.findOneAsync({ _id: script._id })).command, 'echo old')
      assert.ok(!denied.events.some(event => event.type === 'panel_data_changed'))
    }
    // Metadata edits remain panel-only, even when a task targets a read-only host.
    const metadata = await runUpdate(update({ description: 'Documentation only' }))
    assert.equal(metadata.events.find(event => event.type === 'tool_result').output.status, 'success')
    assert.ok(!metadata.events.some(event => event.type === 'approval_request'))

    await tasks.updateAsync({ _id: task._id }, { $set: { hostIds: [open._id] } })
    const denied = await runUpdate(update({ command: 'rm -rf /' }), true)
    assert.ok(denied.events.some(event => event.type === 'tool_denied' && event.permanent))
    assert.equal((await scripts.findOneAsync({ _id: script._id })).command, 'echo old')
    assert.ok(!denied.events.some(event => event.type === 'approval_request'))

    for (const approved of [false, true]) {
      const mutation = update({ command: 'systemctl restart sshd' })
      const high = await runUpdate(mutation, approved)
      const approval = high.events.find(event => event.type === 'approval_request')
      assert.equal(approval.risk.level, 'high')
      assert.equal(approval.preview.type, 'panel_batch')
      assert.equal(high.result.toolMeta[mutation.id].approved, approved)
      assert.equal((await scripts.findOneAsync({ _id: script._id })).command, approved ? 'systemctl restart sshd' : 'echo old')
    }

    // Host maxMode must still require confirmation in an authorized session.
    await hostDB.updateAsync({ _id: open._id }, { $set: { aiPolicy: { maxMode: 'review' } } })
    const clamped = await runUpdate(update({ command: 'echo safe' }))
    assert.equal(clamped.events.find(event => event.type === 'approval_request').mode, 'assist')
    assert.equal((await scripts.findOneAsync({ _id: script._id })).command, 'systemctl restart sshd')
    await hostDB.updateAsync({ _id: open._id }, { $unset: { aiPolicy: true } })
    const safe = await runUpdate(update({ command: 'echo safe' }))
    assert.ok(!safe.events.some(event => event.type === 'approval_request'))
    assert.equal(safe.events.find(event => event.type === 'tool_result').output.status, 'success')
    assert.equal((await tasks.findOneAsync({ _id: task._id })).enabled, true)

    const fullBatch = await runUpdate(update({ command: 'systemctl restart sshd' }), false, 'full_access')
    assert.ok(!fullBatch.events.some(event => event.type === 'approval_request'))
    assert.equal(fullBatch.events.find(event => event.type === 'tool_result').output.status, 'success')
    assert.equal((await scripts.findOneAsync({ _id: script._id })).command, 'systemctl restart sshd')

    // Saving an unreferenced script does not execute it or inherit host policies.
    await tasks.removeAsync({ _id: task._id })
    const unreferenced = await runUpdate(update({ command: 'systemctl restart sshd' }))
    assert.ok(!unreferenced.events.some(event => event.type === 'approval_request'))
    assert.equal(unreferenced.events.find(event => event.type === 'tool_result').output.status, 'success')
  } finally {
    Object.assign(definition, originalDefinition)
    await hostDB.updateAsync({ _id: open._id }, { $unset: { aiPolicy: true } })
    await tasks.removeAsync({ _id: task._id })
    await scripts.removeAsync({ _id: script._id })
  }

  // Optional local encrypted-module integration. Portable service tests do not require release keys.
  if (process.env.PANEL_BATCH_TEST_PLUS_KEY) {
    const { AESEncryptAsync } = await import('../app/utils/encrypt.js')
    const { RuntimeState } = await import('../app/utils/runtime-state.js')
    await new KeyDB().getInstance().insertAsync({ commonKey: 'isolated-fixture-key' })
    const runtime = new RuntimeState().getInstance()
    runtime.setDecryptKey(await AESEncryptAsync(process.env.PANEL_BATCH_TEST_PLUS_KEY))
    runtime.setPlusKicked(false)
    for (const approved of [false, true]) {
      const mutation = call('host_metadata_batch_update', { items: [{ hostId: open._id, changes: { name: 'Renamed from agent' } }] })
      const output = await turn({ sessionId: (await createSession({ scope: 'ops' })).id }, [mutation, '完成'], approved)
      const approval = output.events.find(event => event.type === 'approval_request')
      assert.equal(approval.preview.type, 'panel_batch')
      assert.equal(approval.preview.items[0].changes[0].before, open.name)
      assert.equal(output.events.filter(event => event.type === 'panel_data_changed').length, approved ? 1 : 0)
      if (approved) {
        const batch = output.events.find(event => event.type === 'tool_result').output
        assert.equal(batch.status, 'success')
        assert.equal(output.result.toolMeta[mutation.id].panelBatchResult.status, 'success')
      }
    }
    const create = call('script_batch_create', { items: [{ name: 'Saved only', command: 'echo never executed' }] })
    const created = await turn({ sessionId: (await createSession({ scope: 'ops' })).id, permission: 'authorized' }, [create, '已保存'])
    assert.equal(created.events.filter(event => event.type === 'approval_request').length, 0)
    assert.equal(created.events.find(event => event.type === 'tool_result').output.status, 'success')
    runtime.clearDecryptKey()
  }

  // Run the real approval pipeline with isolated executors and an in-memory SFTP transport.
  // No model, SSH host, or external MCP service is contacted.
  const { createHash } = await import('node:crypto')
  const { Readable } = await import('node:stream')
  const { default: ssh2 } = await import('ssh2')
  const { disconnectAll } = await import('../app/ai/ssh.js')
  const { AESEncryptAsync } = await import('../app/utils/encrypt.js')
  const { buildWriteFilePreviewWithSftp } = await import('../app/ai/write-preview.js')
  const keyDb = new KeyDB().getInstance()
  if (!await keyDb.findOneAsync({})) await keyDb.insertAsync({ commonKey: 'fixture-only-key' })
  await hostDB.updateAsync({ _id: open._id }, { $set: { authType: 'password', password: await AESEncryptAsync('fixture') } })
  const originalSsh = { connect: ssh2.Client.prototype.connect, sftp: ssh2.Client.prototype.sftp, end: ssh2.Client.prototype.end }
  const fileContent = Buffer.from('token=full-access-fixture-secret')
  let changedPath = false
  let realpathCalls = 0
  const sftp = {
    realpath(pathname, cb) {
      realpathCalls += 1
      cb(null, changedPath && realpathCalls > 1 ? '/root/.ssh/id_ed25519' : pathname)
    },
    stat(_pathname, cb) { cb(null, { size: fileContent.length, mode: 0o100600, isDirectory: () => false }) },
    createReadStream() { return Readable.from([fileContent]) },
    end() {}
  }
  ssh2.Client.prototype.connect = function() { queueMicrotask(() => this.emit('ready')); return this }
  ssh2.Client.prototype.sftp = function(cb) { cb(null, sftp) }
  ssh2.Client.prototype.end = function() { return this }
  const replacedDefinitions = []
  const executions = []
  function replaceExecutor(name, inspect = () => {}) {
    const spec = BUILTIN_TOOL_DEFINITIONS.find(item => item.name === name)
    replacedDefinitions.push([spec, { ...spec }])
    spec.plusPolicy = 'free'
    spec.execute = async (ctx, input, options) => {
      await inspect(ctx, input, options)
      executions.push(name)
      return { ok: true, data: { executed: name } }
    }
  }
  const mcp = {
    name: 'mcp__fixture__probe', source: { type: 'mcp', name: 'Fixture', id: 'fixture' },
    scopes: ['ops', 'terminal'], approvalPolicy: 'always', plusPolicy: 'free', hostArg: null,
    description: 'Fixture MCP tool', inputSchema: { type: 'object', properties: {} },
    execute: async () => { executions.push('mcp'); return { ok: true, data: { executed: 'mcp' } } }
  }
  BUILTIN_TOOL_DEFINITIONS.push(mcp)
  const fullTurn = async (mutation, extra = {}) => turn({
    sessionId: (await createSession({ scope: 'ops', permission: 'full_access' })).id,
    permission: 'full_access', ...extra
  }, [mutation, '完成'])
  const noApproval = result => assert.ok(!result.events.some(event => event.type === 'approval_request'))
  try {
    // Plus remains mandatory even when approval would be automatic.
    const deniedPlus = await fullTurn(call('write_file', { hostId: open._id, path: '/etc/config', content: 'new' }))
    assert.ok(deniedPlus.events.some(event => event.type === 'tool_requires_plus'))
    noApproval(deniedPlus)
    replaceExecutor('exec_command')
    replaceExecutor('terminal_command')
    replaceExecutor('run_script', (ctx, input, options) => {
      assert.equal(ctx.authorizedScripts.get(options.toolCallId), createHash('sha256').update('systemctl restart sshd').digest('hex'))
    })
    replaceExecutor('write_file', async (ctx, input, options) => {
      const snapshot = await buildWriteFilePreviewWithSftp(sftp, input.hostId, input)
      assert.equal(ctx.authorizedWrites.get(options.toolCallId), snapshot.snapshotHash)
    })
    replaceExecutor('scheduled_task_create', (ctx, input, options) => {
      assert.ok(ctx.authorizedScheduledTasks.get(options.toolCallId))
    })
    for (const command of ['uptime', 'touch /tmp/test', 'rm /tmp/test', 'systemctl restart sshd', 'echo "$(date)"']) {
      const result = await fullTurn(call('exec_command', { hostId: open._id, command }))
      noApproval(result)
      assert.equal(result.events.find(event => event.type === 'tool_result').output.executed, 'exec_command')
    }
    for (const permission of ['assist', 'authorized', 'full_access']) {
      const before = executions.length
      const denied = await fullTurn(call('exec_command', { hostId: open._id, command: 'rm -rf /' }), { permission })
      assert.ok(denied.events.some(event => event.type === 'tool_denied' && event.permanent))
      noApproval(denied)
      assert.equal(executions.length, before)
      const external = await fullTurn(call(mcp.name, {}), { permission })
      assert.equal(external.events.some(event => event.type === 'approval_request'), permission !== 'full_access')
      if (permission === 'full_access') assert.equal(external.events.find(event => event.type === 'tool_result').output.executed, 'mcp')
    }
    const [custom] = await manage(addAgentSkill, report)
    const withSkill = await fullTurn(call(mcp.name, {}), { skillInvocation: { skillId: custom.id, version: custom.version } })
    assert.equal(withSkill.events.find(event => event.type === 'tool_result').output.executed, 'mcp')
    await manage(removeAgentSkill, { version: custom.version }, custom.id)
    const read = await fullTurn(call('read_file', { hostId: open._id, path: '/etc/shadow' }))
    noApproval(read)
    assert.equal(read.events.find(event => event.type === 'tool_result').output.content, fileContent.toString())
    // The automatic grant is still bound to the actual path, not just the input string.
    changedPath = true
    realpathCalls = 0
    const changed = await fullTurn(call('read_file', { hostId: open._id, path: '/etc/shadow' }))
    assert.match(changed.events.find(event => event.type === 'tool_result').output.error, /真实路径/)
    changedPath = false
    const write = await fullTurn(call('write_file', { hostId: open._id, path: '/etc/config', content: 'updated' }))
    noApproval(write)
    assert.equal(write.events.find(event => event.type === 'tool_result').output.executed, 'write_file')
    const fixtureScript = await scripts.insertAsync({ name: 'High risk fixture', command: 'systemctl restart sshd', group: 'default' })
    const scriptResult = await fullTurn(call('run_script', { hostId: open._id, scriptId: fixtureScript._id }))
    noApproval(scriptResult)
    assert.equal(scriptResult.events.find(event => event.type === 'tool_result').output.executed, 'run_script')
    const ceilingHost = await hostDB.insertAsync({ name: '授权上限', host: '10.0.0.4', authType: 'password', password: await AESEncryptAsync('fixture'), aiPolicy: { maxMode: 'authorized' } })
    const scheduledInput = { name: 'Mixed hosts', hostIds: [open._id, ceilingHost._id], cron: '0 2 * * *',
      enabled: false, script: { type: 'inline', command: 'systemctl restart sshd' } }
    const mixed = await fullTurn(call('scheduled_task_create', scheduledInput))
    assert.ok(mixed.events.some(event => event.type === 'approval_request'), JSON.stringify(mixed.events.filter(event => event.type === 'tool_denied')))
    assert.equal(mixed.events.find(event => event.type === 'approval_request').mode, 'authorized')
    assert.equal(mixed.events.find(event => event.type === 'policy_clamped').mode, 'authorized')
    assert.equal(mixed.events.find(event => event.type === 'policy_clamped').toolCallId,
      mixed.events.find(event => event.type === 'approval_request').toolCallId)
    const unrestricted = await fullTurn(call('scheduled_task_create', { ...scheduledInput, hostIds: [open._id] }))
    noApproval(unrestricted)
    assert.equal(unrestricted.events.find(event => event.type === 'tool_result').output.executed, 'scheduled_task_create')
    for (const host of [restricted, disabled]) {
      const before = executions.length
      const blocked = await fullTurn(call('exec_command', { hostId: host._id, command: 'touch /tmp/test' }))
      assert.ok(blocked.events.some(event => event.type === 'tool_denied'))
      noApproval(blocked)
      assert.equal(executions.length, before)
    }
    const terminalParams = { scope: 'terminal', hostIds: [ceilingHost._id], terminalHostId: ceilingHost._id,
      terminalPermission: 'full_access', terminalContext: { output: '', hostName: ceilingHost.name } }
    const clampedMcp = await fullTurn(call(mcp.name, {}), terminalParams)
    assert.equal(clampedMcp.events.find(event => event.type === 'turn_start').policy.mode, 'authorized')
    assert.equal(clampedMcp.events.find(event => event.type === 'approval_request').mode, 'authorized')
    const fullTerminal = await fullTurn(call('terminal_command', { hostId: open._id, command: 'systemctl restart sshd' }), {
      ...terminalParams, hostIds: [open._id], terminalHostId: open._id
    })
    noApproval(fullTerminal)
    assert.equal(fullTerminal.events.find(event => event.type === 'tool_result').output.executed, 'terminal_command')
  } finally {
    disconnectAll()
    Object.assign(ssh2.Client.prototype, originalSsh)
    for (const [spec, original] of replacedDefinitions) Object.assign(spec, original)
    BUILTIN_TOOL_DEFINITIONS.splice(BUILTIN_TOOL_DEFINITIONS.indexOf(mcp), 1)
  }
  console.log('完全访问、MCP、敏感读写授权、脚本指纹、多主机上限及终端模式回归通过')

  const terminal = await createSession({ scope: 'terminal', hostId: open._id, hostIds: [open._id] })
  const attempt = call('terminal_command', { hostId: restricted._id, command: 'uptime' })
  const bound = await turn({
    sessionId: terminal.id, scope: 'terminal', hostIds: [open._id], terminalHostId: open._id,
    terminalPermission: 'review', terminalContext: { output: '', hostName: open.name }
  }, [attempt, '不能操作其他终端'])
  assert.deepEqual(bound.events.find(event => event.type === 'turn_start').availableTools, ['read_output', 'terminal_command'])
  assert.ok(bound.events.some(event => event.type === 'tool_denied' && event.reason.includes('未授权')))
  assert.equal(bound.events.filter(event => event.type === 'approval_request').length, 0)
  assert.equal(bound.usedHostIds.size, 0)
  assert.ok(bound.events.every(event => !event.targetHost))
  const interrupted = call('terminal_command', { hostId: open._id, command: 'uptime' })
  const secret = 'dummy-example-value'
  const continuation = await turn({
    sessionId: terminal.id, scope: 'terminal', hostIds: [open._id], terminalHostId: open._id,
    terminalPermission: 'review', terminalContext: { output: '', hostName: open.name }
  }, [interrupted, '继续分析'], false, event => {
    if (event.type !== 'terminal_command_request') return
    assert.equal(event.toolCallId, interrupted.id)
    resolveTerminalDispatch(event.requestId, {
      ok: false, outcome: 'interrupted', durationMs: 49000, interruptDurationMs: 48000, exitCode: 130,
      output: 'partial output\napi_key=' + secret + '\n' + '.'.repeat(6143 - secret.length)
    })
  })
  const output = continuation.events.find(event => event.type === 'tool_result').output
  assert.equal(output.outcome, 'interrupted')
  assert.match(output.note, /已运行 48 秒/)
  assert.equal(output.exitCode, 130)
  const sent = JSON.stringify(requests[1].messages.find(message => message.role === 'tool'))
  assert.match(sent, /partial output/)
  assert.ok(!sent.includes(secret))
  assert.ok(!JSON.stringify(continuation.result.responseMessages).includes(secret))
  assert.equal(continuation.result.text, '继续分析')
  assert.equal(continuation.result.toolMeta[interrupted.id].failed, true)
  assert.equal(continuation.result.toolMeta[interrupted.id].outcome, 'interrupted')
  assert.ok(audit.some(line => line.includes('[ai-audit] exec') && line.includes('outcome=interrupted') && line.includes(interrupted.id)))

  // 工具执行成功后，SDK 可能正常结束流，却没有返回最终答复。
  const terminalParams = {
    sessionId: terminal.id, scope: 'terminal', hostIds: [open._id], terminalHostId: open._id,
    terminalPermission: 'review', terminalContext: { output: '' }
  }
  const commands = count => Array.from({ length: count }, () => call('terminal_command', { hostId: open._id, command: 'uptime' }))
  function completeCommand(event) {
    if (event.type === 'terminal_command_request') {
      resolveTerminalDispatch(event.requestId, { ok: true, output: 'fixture output', exitCode: 0 })
    }
  }
  const atLimit = await turn(terminalParams, commands(5), false, completeCommand)
  assert.equal(requests.length, 5)
  assert.match(atLimit.events.at(-1).warning, /最大迭代次数.*5 次/)
  assert.equal(atLimit.result.responseMessages.at(-1).role, 'tool')
  const justEnough = await turn(terminalParams, [...commands(4), '检查完毕'], false, completeCommand)
  assert.equal(justEnough.events.at(-1).warning, undefined)
  assert.equal(justEnough.result.text, '检查完毕')

  function streamFrame(frame) {
    return new Response(`data: ${ JSON.stringify(frame) }\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }
  const end = (delta, reason) => streamFrame({ choices: [{ index: 0, delta, finish_reason: reason }] })
  const limited = await turn(terminalParams, [end({ content: '未完' }, 'length')])
  assert.match(limited.events.at(-1).warning, /输出长度/)
  assert.equal(limited.result.text, '未完')
  for (const [response, expected] of [
    [end({ reasoning_content: '分析中' }, 'stop'), /未返回回答正文/],
    [end({ reasoning_content: '分析中' }, 'length'), /输出长度/],
    [end({}, null), /未正常结束/],
    [end({}, 'content_filter'), /内容过滤/],
    [streamFrame({ error: { message: 'fixture stream error' } }), /fixture stream error/],
    [new Response(new ReadableStream({
      start(controller) { controller.error(new Error('fixture connection lost')) }
    }), { headers: { 'content-type': 'text/event-stream' } }), /fixture connection lost/],
    [Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 }), /maximum context length/]
  ]) {
    const [command] = commands(1)
    const first = end({ content: '我继续检查', tool_calls: [{ index: 0, id: command.id, type: 'function',
      function: { name: command.name, arguments: JSON.stringify(command.input) } }] }, 'tool_calls')
    const failed = await turn(terminalParams, [first, response], false, completeCommand, expected)
    assert.equal(requests.length, 2)
    assert.equal(failed.events.filter(event => event.type === 'terminal_command_request').length, 1)
    assert.equal(failed.result.finishReason, 'error')
    assert.equal(failed.result.text, '我继续检查')
    assert.equal(failed.result.responseMessages.find(message => message.role === 'tool').content[0].toolCallId, command.id)
  }
  await appendTurn(terminal.id, {
    newMessages: [userMessage, ...atLimit.result.responseMessages], warning: atLimit.result.warning
  })
  assert.equal((await getSession(terminal.id)).turnMeta[0].warning, atLimit.result.warning)
  assert.ok(!JSON.stringify((await loadForModel(terminal.id)).messages).includes(atLimit.result.warning))
  const earlyBranch = await forkSession(terminal.id, 0, 1)
  assert.equal(earlyBranch.turnMeta[0].warning, undefined, '从中间步骤分支不继承后续的终止原因')
  assert.equal((await forkSession(terminal.id, 0)).turnMeta[0].warning, atLimit.result.warning)

  // 已有可压缩历史时，工具后的超限也不可触发整轮重放。
  const afterTool = await turn(terminalParams, [...commands(1),
    streamFrame({ error: { message: 'maximum context length exceeded' } })], false, completeCommand, /上下文超限/)
  assert.equal(requests.length, 2)
  assert.ok(!afterTool.events.some(event => event.type === 'compacted'))

  // 首步无输出时仍允许强制压缩一次。兼容 HTTP 错误和 200 流内错误两条路径。
  for (const overflow of [
    Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 }),
    streamFrame({ error: { message: 'maximum context length exceeded' } })
  ]) {
    const summary = Response.json({
      id: 'summary', model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: '此前摘要' }, finish_reason: 'stop' }]
    })
    const retried = await turn(terminalParams, [overflow, summary, '已恢复'])
    assert.equal(requests.length, 3)
    assert.equal(retried.events.filter(event => event.type === 'compacted').length, 1)
    assert.ok(requests[2].messages.some(message => message.content?.includes('此前摘要')))
    assert.equal(retried.result.text, '已恢复')
    assert.equal(retried.result.warning, undefined)
  }
  const stop = new AbortController()
  const stopped = await turn({ ...terminalParams, signal: stop.signal }, commands(1), false, event => {
    if (event.type === 'terminal_command_request') stop.abort()
  })
  assert.equal(stopped.result.finishReason, 'abort')
  assert.equal(stopped.events.at(-1).type, 'aborted')
  assert.equal(stopped.events.filter(event => event.type === 'terminal_command_cancel').length, 1)
  assert.ok(!stopped.events.some(event => event.type === 'finish' || event.warning))
  console.log('迭代上限、空回复、截断和工具续答错误回归通过')
  console.log('全局助手运行、主机发现、审批目标、历史恢复与终端范围回归通过')
} finally {
  globalThis.fetch = originalFetch
  process.chdir(originalCwd)
  fs.rmSync(testDir, { recursive: true, force: true })
}

process.exit(0)
