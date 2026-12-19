import { deleteSkill, listSkillSettings, saveSkill } from '../ai/skills/registry.js'

// 设置页读取完整定义，变更广播仅包含引用菜单需要的字段。
async function respond(res, mutate) {
  try {
    const skills = mutate ? (await mutate()).skills : await listSkillSettings()
    res.success({ data: { skills } })
  } catch (error) {
    res.fail({ msg: error.message || '操作 Skill 失败' })
  }
}

export function getAgentSkills({ res }) {
  return respond(res)
}

export function addAgentSkill({ res, request }) {
  return respond(res, () => saveSkill(request.body))
}

export function editAgentSkill({ res, request }) {
  return respond(res, () => saveSkill(request.body, request.params.id))
}

export function removeAgentSkill({ res, request }) {
  return respond(res, () => deleteSkill(request.params.id, Number(request.query.version)))
}
