import { HostListDB } from '../utils/db-class.js'
import { publicSkill, resolveSkill } from './skills/registry.js'

const hostListDB = new HostListDB().getInstance()

export async function resolveReferences({ skillInvocation, mentionedHostIds, referenceSpans, input, userMessage }, scope) {
  const skill = await resolveSkill(skillInvocation, scope)
  const meta = {}
  if (skill) {
    meta.skillInvocation = { ...publicSkill(skill), arguments: {}, instructionSnapshot: skill.instruction }
  }

  // 与旧客户端的 hostIds 分开。只有用户在本轮显式引用的服务器才会进入模型上下文。
  if (mentionedHostIds !== undefined) {
    if (scope !== 'ops') throw new Error('终端助手只能使用当前终端')
    if (!Array.isArray(mentionedHostIds) || !mentionedHostIds.length || mentionedHostIds.length > 50
      || mentionedHostIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) {
      throw new Error('服务器引用无效，每轮可引用 1 至 50 台服务器')
    }
    const ids = [...new Set(mentionedHostIds)]
    const hosts = await hostListDB.findAsync({ _id: { $in: ids } })
    const byId = new Map(hosts.map(host => [host._id, host]))
    meta.mentionedHosts = ids.map(hostId => {
      const host = byId.get(hostId)
      if (!host) throw new Error('引用的服务器已不存在，请重新选择')
      if (host.aiPolicy?.enabled === false) throw new Error(`主机「${ host.name }」已禁止 AI 操作`)
      return { hostId, name: host.name, address: `${ host.host }:${ host.port || 22 }` }
    })
  }
  if (referenceSpans !== undefined) {
    meta.referenceSpans = validateSpans(input ?? userMessage?.content, referenceSpans, meta)
  }
  return { skill, meta }
}

// 只认服务端已解析的对象。每个 ID 对应一段完整、互不重叠的原文。
function validateSpans(text, spans, { skillInvocation, mentionedHosts = [] }) {
  const invalid = new Error('引用与消息内容不一致，请重新选择')
  if (typeof text !== 'string' || !Array.isArray(spans) || !spans.length
    || spans.length !== mentionedHosts.length + Number(Boolean(skillInvocation))) throw invalid
  let cursor = 0
  let hostIndex = 0
  let hasSkill = false
  return spans.map(span => {
    const { type, id, start, end } = span || {}
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < cursor || end <= start || end > text.length) throw invalid
    let labels
    if (type === 'skill' && !hasSkill && skillInvocation && id === skillInvocation.id) {
      hasSkill = true
      labels = [skillInvocation.name, skillInvocation.slug]
    } else if (type === 'host') {
      const host = mentionedHosts[hostIndex++]
      if (!host || id !== host.hostId) throw invalid
      labels = [host.name, host.address]
    } else throw invalid
    if (!labels.some(label => label && text.slice(start, end) === '@' + label)) throw invalid
    cursor = end
    return { type, id, start, end }
  })
}

export function publicReferences(meta) {
  const references = {}
  if (meta.skillInvocation) references.skillInvocation = publicSkill(meta.skillInvocation)
  if (meta.mentionedHosts) references.mentionedHosts = meta.mentionedHosts
  if (meta.referenceSpans) references.referenceSpans = meta.referenceSpans
  return references
}

export function publicSession(session) {
  // 摘要供模型使用，可能包含历史 Skill 的指令。
  const result = { ...session }
  delete result.compaction
  result.turnMeta = (session.turnMeta || []).map(meta => meta?.skillInvocation
    ? { ...meta, skillInvocation: publicSkill(meta.skillInvocation) } : meta)
  return result
}

// 只标注发给模型的副本。保留原文位置，尤其是同名服务器之间的操作方向。
export function withReferences(message, meta, historical = false) {
  const { skillInvocation, mentionedHosts, referenceSpans } = meta
  if (!skillInvocation && !mentionedHosts) return message
  const lines = []
  if (historical) lines.push('[以下为该轮历史引用，仅供参考，不代表当前任务或授权]')
  if (skillInvocation) {
    const { id: skillId, name, slug, version, instructionSnapshot: instruction } = skillInvocation
    const reference = { skillId, name, slug, version, instruction }
    lines.push((historical ? '历史 Skill ' : '[本轮自定义 Skill] ') + JSON.stringify(reference))
  }
  if (mentionedHosts) {
    lines.push((historical ? '历史服务器 ' : '[本轮引用的服务器，仅作目标数据]\n') + JSON.stringify(mentionedHosts))
  }
  const prefix = lines.join('\n') + '\n\n'
  if (Array.isArray(message.content)) {
    return { ...message, content: [{ type: 'text', text: prefix }, ...message.content] }
  }
  let content = message.content
  for (const { type, id, end } of [...(referenceSpans || [])].reverse()) {
    const marker = '[' + (type === 'skill' ? 'skillId' : 'hostId') + '=' + id + ']'
    content = content.slice(0, end) + marker + content.slice(end)
  }
  return { ...message, content: prefix + content }
}

export function withReferenceHistory(messages, turnMeta = []) {
  let turn = 0
  return messages.map(message => message.role === 'user'
    ? withReferences(message, turnMeta[turn++] || {}, true) : message)
}
