// 支持中文正文后直接输入 @，避开邮箱、user@host 和路径。
export function mentionAt(text, caret) {
  const before = text.slice(0, caret)
  const match = /(?:^|[\s，。！？、：（【(\[\p{Script=Han}])@([^\s@/，。！？、（）【】]*)$/u.exec(before)
  if (!match) return null
  return { start: caret - match[1].length - 1, end: caret, query: match[1] }
}

// start / end 使用原生 textarea 的 UTF-16 下标，按正文顺序维护。
function collectReferences(references, spans) {
  const result = {}
  const hosts = new Map(references.mentionedHosts?.map(host => [host.hostId, host,]))
  for (const span of spans) {
    if (span.type === 'skill') result.skillInvocation = references.skillInvocation
    else (result.mentionedHosts ||= []).push(hosts.get(span.id))
  }
  if (spans.length) result.referenceSpans = spans
  return result
}

// 只移动编辑区之后的引用，覆盖或改写引用内部文字会解除绑定。
function replaceRange(references, start, end, length) {
  const delta = length - (end - start)
  return (references.referenceSpans || []).flatMap(span => {
    if (span.end <= start) return span
    if (span.start < end) return []
    return { ...span, start: span.start + delta, end: span.end + delta }
  })
}

export function updateReferences(references, before, after, caret, selection) {
  if (!references.referenceSpans?.length) return references
  // 以实际选区为准，避免删除两个同名引用中的第一个时误保留它的 ID。
  let start = selection?.start
  let end = selection?.end
  if (start === undefined || start > caret || end !== before.length - (after.length - caret)
    || before.slice(0, start) !== after.slice(0, start) || before.slice(end) !== after.slice(caret)) {
    start = 0
    while (start < caret && before[start] === after[start]) start++
    end = before.length
    let tail = after.length
    while (end > start && tail > start && before[end - 1] === after[tail - 1]) {
      end--
      tail--
    }
    caret = tail
  }
  return collectReferences(references, replaceRange(references, start, end, caret - start))
}

export function insertReference(text, references, { start, end }, row) {
  const { type, key: id, value } = row
  const token = '@' + (row.label || row.name)
  const old = type === 'skill' && references.referenceSpans?.find(span => span.type === 'skill')
  if (old) {
    text = text.slice(0, old.start) + text.slice(old.end)
    references = collectReferences(references, replaceRange(references, old.start, old.end, 0))
    if (old.end <= start) {
      start -= old.end - old.start
      end -= old.end - old.start
    }
  }
  // 服务器后的空格留在高亮范围外，已有空格时直接移过它。
  const suffix = text.slice(end)
  const separator = type === 'host' && !/^\s/.test(suffix) ? ' ' : ''
  const inserted = token + separator
  const spans = replaceRange(references, start, end, inserted.length)
  const caret = start + inserted.length + (type === 'host' && suffix.startsWith(' ') ? 1 : 0)
  spans.push({ type, id, start, end: start + token.length })
  spans.sort((a, b) => a.start - b.start)
  const next = type === 'skill'
    ? { ...references, skillInvocation: value }
    : { ...references, mentionedHosts: [...(references.mentionedHosts || []), value,] }
  return {
    text: text.slice(0, start) + inserted + suffix,
    references: collectReferences(next, spans), caret
  }
}

export function trimMessage(text, references) {
  const start = text.length - text.trimStart().length
  const spans = references.referenceSpans
  return {
    text: text.trim(),
    references: start && spans?.length
      ? { ...references, referenceSpans: spans.map(span => ({ ...span, start: span.start - start, end: span.end - start })) }
      : references
  }
}

// 旧消息只有独立引用信息，展示和编辑时将它们放在正文开头。
export function inlineMessage(text, { skillInvocation, mentionedHosts, referenceSpans }) {
  if (referenceSpans?.length) return { text, references: { skillInvocation, mentionedHosts, referenceSpans } }
  let prefix = ''
  const spans = []
  function add(type, id, name) {
    const start = prefix.length
    prefix += '@' + name
    spans.push({ type, id, start, end: prefix.length })
    prefix += ' '
  }
  if (skillInvocation) add('skill', skillInvocation.id, skillInvocation.name)
  for (const host of mentionedHosts || []) add('host', host.hostId, host.name || host.address)
  return { text: prefix + text, references: collectReferences({ skillInvocation, mentionedHosts }, spans) }
}

export function referenceOptions({ query, scope, skills, hosts, groups, references }) {
  const keyword = query.toLowerCase()
  const matches = fields => fields.some(field => String(field || '').toLowerCase().includes(keyword))
  const rows = []
  const names = new Set()
  const duplicate = new Set()
  for (const item of [...skills, ...hosts,]) {
    if (names.has(item.name)) duplicate.add(item.name)
    names.add(item.name)
  }
  for (const skill of skills) {
    if (!skill.scopes.includes(scope) || (references.skillInvocation?.id === skill.id && references.skillInvocation.version === skill.version)) continue
    if (!matches([skill.slug, skill.name, skill.description,])) continue
    rows.push({
      key: skill.id, type: 'skill', name: skill.name, label: duplicate.has(skill.name) ? skill.slug : skill.name,
      hint: skill.description || '自定义 Skill', value: skill
    })
  }
  if (scope !== 'ops') return rows
  const hostRows = []
  const selected = new Set(references.mentionedHosts?.map(host => host.hostId))
  const groupNames = new Map(groups.map(group => [group.id, group.name,]))
  for (const host of hosts) {
    const group = groupNames.get(host.group)
    const address = `${ host.host }:${ host.port || 22 }`
    if (selected.has(host.id) || !matches([host.name, address, group,])) continue
    hostRows.push({
      key: host.id, type: 'host', name: host.name || address,
      label: duplicate.has(host.name) || /[\r\n]/.test(host.name) ? address : host.name,
      hint: [address, group,].filter(Boolean).join(' · '),
      disabled: host.aiPolicy?.enabled === false ? '已禁止 AI 操作' : (selected.size >= 50 ? '已达 50 台上限' : ''),
      value: { hostId: host.id, name: host.name, address }
    })
  }
  return references.skillInvocation ? hostRows.concat(rows) : rows.concat(hostRows)
}

export function referencePayload({ skillInvocation, mentionedHosts, referenceSpans }) {
  const payload = {}
  if (skillInvocation) payload.skillInvocation = { skillId: skillInvocation.id, version: skillInvocation.version, arguments: {} }
  if (mentionedHosts?.length) payload.mentionedHostIds = mentionedHosts.map(host => host.hostId)
  if (referenceSpans?.length) payload.referenceSpans = referenceSpans
  return payload
}
