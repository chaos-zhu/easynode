import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { skillSchema, skillTarget } from './schema.js'
import { AgentSkillDB } from '../../utils/db-class.js'

const db = new AgentSkillDB().getInstance()
export const skillEvents = new EventEmitter()

export function normalizeSkill(input) {
  const result = skillSchema.safeParse(input)
  if (!result.success) throw new Error('请检查 Skill 名称、指令和适用助手')
  const skill = { description: '', scopes: ['ops', 'terminal'], ...result.data }
  skill.slug = (skill.slug || skill.name.replace(/\s+/g, '-')).toLowerCase()
  if (!/^[\p{L}\p{N}_-]+$/u.test(skill.slug)) throw new Error('请填写引用标识，仅支持中文、字母、数字、下划线和连字符')
  skill.scopes = [...new Set(skill.scopes)]
  return skill
}

export function publicSkill({ id, slug, name, version }) {
  return { id, slug, name, version }
}

function skillCatalog(skills) {
  return skills.filter(skill => skill.enabled).map(skill => ({
    ...publicSkill(skill),
    description: skill.description,
    scopes: skill.scopes
  }))
}

function settings({ _id, name, slug, description, instruction, scopes, enabled, version }) {
  return { id: _id, name, slug, description, instruction, scopes, enabled, version }
}

export async function listSkillSettings() {
  const records = await db.findAsync({}).sort({ createdAt: 1 })
  return records.map(settings)
}

export async function getSkillSettings(id, version) {
  const record = await db.findOneAsync({ _id: id })
  if (!record || (version !== undefined && record.version !== version)) throw new Error(stale)
  return settings(record)
}

async function publishChange(record) {
  const skills = await listSkillSettings()
  skillEvents.emit('change', skillCatalog(skills))
  return { skills, skill: record && settings(record) }
}

export async function listSkills() {
  return skillCatalog(await listSkillSettings())
}

const stale = 'Skill 已更新或删除，请刷新后重试'

export async function saveSkill(input, id) {
  const { version, ...fields } = input || {}
  const skill = normalizeSkill(fields)
  // 等待 NeDB 自动加载完成后再建立索引，并发创建同一标识也只能成功一次。
  await db.autoloadPromise
  await db.ensureIndexAsync({ fieldName: 'slug', unique: true })
  try {
    if (!id) {
      const record = await db.insertAsync({ ...skill, enabled: skill.enabled ?? true, version: 1, createdAt: Date.now() })
      return publishChange(record)
    }
    if (!Number.isSafeInteger(version) || version < 1) throw new Error(stale)
    const { affectedDocuments } = await db.updateAsync(
      { _id: id, version }, { $set: skill, $inc: { version: 1 } }, { returnUpdatedDocs: true }
    )
    if (!affectedDocuments) throw new Error(stale)
    return publishChange(affectedDocuments)
  } catch (error) {
    if (error.errorType === 'uniqueViolated') throw new Error('引用标识已存在，请使用其他标识')
    throw error
  }
}

export async function deleteSkill(id, version) {
  if (!Number.isSafeInteger(version) || version < 1 || !await db.removeAsync({ _id: id, version }, {})) {
    throw new Error(stale)
  }
  return publishChange()
}

const invocationSchema = skillTarget.extend({
  arguments: z.strictObject({}).optional()
})

export async function resolveSkill(invocation, scope) {
  if (invocation === undefined) return
  const parsed = invocationSchema.safeParse(invocation)
  if (!parsed.success) throw new Error('Skill 引用格式无效')
  const skill = await db.findOneAsync({ _id: parsed.data.skillId })
  if (!skill?.enabled || !skill.scopes.includes(scope)) throw new Error('当前助手无法使用该 Skill，请移除或重新选择')
  if (skill.version !== parsed.data.version) throw new Error('Skill 版本已变更，请重新选择')
  return { id: skill._id, ...skill }
}
