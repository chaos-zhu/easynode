import { writeAudit, ACTION } from '../audit.js'
import { deleteSkill, getSkillSettings, listSkillSettings, normalizeSkill, saveSkill } from './registry.js'

export const skillMutations = ['skill_create', 'skill_update', 'skill_delete']

function summary({ id, name, slug, description, scopes, enabled, version }) {
  return { skillId: id, name, slug, description, scopes, enabled, version }
}

export async function querySkills(ctx, { keyword = '', enabled }) {
  if (ctx.scope !== 'ops') throw new Error('仅全局助手可管理 Skill')
  const query = keyword.trim().replace(/^@/, '').toLowerCase()
  const skills = (await listSkillSettings())
    .filter(skill => enabled === undefined || skill.enabled === enabled)
    .filter(skill => [skill.name, skill.slug, skill.description].some(field => field.toLowerCase().includes(query)))
    .map(summary)
  return { ok: true, data: { total: skills.length, skills } }
}

export async function readSkill(ctx, { skillId }) {
  if (ctx.scope !== 'ops') throw new Error('仅全局助手可管理 Skill')
  const skill = await getSkillSettings(skillId)
  return { ok: true, data: { ...summary(skill), instruction: skill.instruction } }
}

// 审批展示实际目标与本次变更，未修改的指令只保留在服务端。
export async function prepareSkillChange(tool, input) {
  if (tool === 'skill_create') {
    const fields = normalizeSkill({ enabled: true, ...input })
    return { tool, fields, preview: fields }
  }
  const { skillId, version } = input
  const current = await getSkillSettings(skillId, version)
  const { id, name, slug } = current
  const preview = { name, slug, version }
  if (tool === 'skill_delete') return { tool, id, version, preview }
  const fields = normalizeSkill({
    name, slug, description: current.description, instruction: current.instruction,
    scopes: current.scopes, enabled: current.enabled, ...input.changes
  })
  preview.changes = Object.fromEntries(Object.keys(input.changes).map(key => [key, fields[key]]))
  return { tool, id, version, fields, preview }
}

export async function executeSkillChange(ctx, tool, toolCallId) {
  const change = ctx.authorizedSkillChanges?.get(toolCallId)
  ctx.authorizedSkillChanges?.delete(toolCallId)
  if (ctx.scope !== 'ops' || change?.tool !== tool) throw new Error('缺少本次 Skill 操作的有效授权')
  const { id, version, fields, preview } = change
  let data
  if (tool === 'skill_delete') {
    await deleteSkill(id, version)
    data = { skillId: id, ...preview, deleted: true }
  } else {
    const { skill } = await saveSkill({ ...fields, version }, id)
    data = summary(skill)
  }
  writeAudit({
    action: ACTION.EXEC, sessionId: ctx.sessionId, userId: ctx.userId, mode: ctx.sessionMode,
    tool, toolCallId, skillId: data.skillId, version: data.version
  })
  return { ok: true, data }
}
