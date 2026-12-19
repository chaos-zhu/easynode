// 设置页和全局助手共用字段约束。部分更新不填充默认值，避免覆盖未修改的字段。
import { z } from 'zod'

export const skillSchema = z.strictObject({
  name: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/),
  slug: z.string().trim().max(64).optional().describe('唯一引用标识，不含 @，仅中文、字母、数字、下划线和连字符'),
  description: z.string().trim().max(200).optional(),
  instruction: z.string().trim().min(1).max(16384).describe('完整任务指令，可用 Markdown，不含凭据'),
  scopes: z.array(z.enum(['ops', 'terminal'])).min(1).max(2).optional().describe('ops 为全局助手，terminal 为终端助手'),
  enabled: z.boolean().optional()
})

export const skillId = z.string().min(1).max(80).describe('本轮 @ 引用或 skill_list 返回的 skillId')
export const skillTarget = z.strictObject({
  skillId,
  version: z.number().int().positive().describe('查询返回的当前版本')
})

export const skillUpdateSchema = skillTarget.extend({
  changes: skillSchema.partial().refine(changes => Object.keys(changes).length > 0, '请指定要修改的字段')
})
