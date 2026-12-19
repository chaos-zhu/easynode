<template>
  <section v-loading="loading" class="settings_section skill_settings">
    <header>
      <div>
        <h3>自定义 Skills</h3>
        <p>保存常用任务指令，在助手输入框中输入 @ 即可选择。每轮可使用一个 Skill。</p>
      </div>
      <el-button
        type="primary"
        :icon="Plus"
        :disabled="loading"
        @click="openEditor()"
      >
        新建 Skill
      </el-button>
    </header>
    <el-empty v-if="!loading && !skills.length" :image-size="72" description="还没有自定义 Skill" />
    <article v-for="skill in skills" :key="skill.id">
      <div class="summary">
        <div class="name">
          <strong>{{ skill.name }}</strong>
          <code>@{{ skill.slug }}</code>
        </div>
        <p v-if="skill.description">{{ skill.description }}</p>
        <div class="details">
          <span v-for="scope in skill.scopes" :key="scope">{{ scopeNames[scope] }}</span>
        </div>
      </div>
      <div class="actions">
        <el-switch
          :model-value="skill.enabled"
          :aria-label="`启用 ${ skill.name }`"
          :loading="savingId === skill.id"
          :disabled="saving"
          @change="toggle(skill, $event)"
        />
        <el-button
          link
          type="primary"
          :disabled="saving"
          @click="openEditor(skill)"
        >
          编辑
        </el-button>
        <el-button
          link
          type="danger"
          :disabled="saving"
          @click="remove(skill)"
        >
          删除
        </el-button>
      </div>
    </article>

    <el-dialog
      v-model="visible"
      :title="editingId ? '编辑 Skill' : '新建 Skill'"
      width="min(660px, 94vw)"
      top="5vh"
      append-to-body
      destroy-on-close
      :close-on-click-modal="false"
    >
      <el-form
        ref="formRef"
        :model="form"
        :rules="rules"
        label-position="top"
        class="skill_form"
      >
        <div class="pair">
          <el-form-item label="名称" prop="name">
            <el-input v-model="form.name" maxlength="64" placeholder="例如 变更摘要" />
          </el-form-item>
          <el-form-item label="引用标识" prop="slug">
            <el-input v-model="form.slug" maxlength="64" placeholder="留空时使用名称">
              <template #prepend>@</template>
            </el-input>
          </el-form-item>
        </div>
        <el-form-item label="描述">
          <el-input v-model="form.description" maxlength="200" placeholder="简要说明使用场景，显示在 @ 菜单中" />
        </el-form-item>
        <el-form-item label="任务指令" prop="instruction">
          <el-input
            v-model="form.instruction"
            type="textarea"
            :rows="6"
            maxlength="16384"
            show-word-limit
            placeholder="描述任务步骤、注意事项和输出格式，支持 Markdown 文本"
          />
          <p>引用时，指令会随消息发送给模型并保存在会话中。请勿填写密码或密钥。</p>
        </el-form-item>
        <el-form-item label="适用助手" prop="scopes">
          <el-checkbox-group v-model="form.scopes">
            <el-checkbox v-for="(label, key) in scopeNames" :key="key" :value="key">{{ label }}</el-checkbox>
          </el-checkbox-group>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="saving" @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup>
import { getCurrentInstance, onMounted, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Plus } from '@element-plus/icons-vue'

const { proxy: { $api, $message, $store } } = getCurrentInstance()
const scopeNames = { ops: '全局助手', terminal: '终端助手' }
const skills = ref([])
const loading = ref(true)
const saving = ref(false)
const savingId = ref('')
const visible = ref(false)
const editingId = ref('')
const formRef = ref()
const form = ref({})
const rules = {
  name: [{ required: true, whitespace: true, message: '请输入名称', trigger: 'blur' },],
  slug: [{ pattern: /^[\p{L}\p{N}_-]*$/u, message: '仅支持中文、字母、数字、下划线和连字符', trigger: 'blur' },],
  instruction: [{ required: true, whitespace: true, message: '请输入任务指令', trigger: 'blur' },],
  scopes: [{ type: 'array', required: true, min: 1, message: '请至少选择一个助手', trigger: 'change' },]
}

function applySettings({ data }) {
  skills.value = data.skills
}

let loadId = 0
async function load() {
  const id = ++loadId
  loading.value = true
  try {
    const response = await $api.getAgentSkills()
    if (id === loadId) applySettings(response)
  } catch {
    // 网络错误由请求拦截器统一提示。
  } finally {
    if (id === loadId) loading.value = false
  }
}

function fields(skill = {}) {
  return {
    version: skill.version,
    name: skill.name || '',
    slug: skill.slug || '',
    description: skill.description || '',
    instruction: skill.instruction || '',
    scopes: skill.scopes ? [...skill.scopes,] : ['ops', 'terminal',],
    enabled: skill.enabled !== false
  }
}

function openEditor(skill) {
  editingId.value = skill?.id || ''
  form.value = fields(skill)
  visible.value = true
}

async function mutate(id, request) {
  if (saving.value) return
  saving.value = true
  savingId.value = id
  try {
    applySettings(await request())
    return true
  } catch {
    await load()
    return false
  } finally {
    saving.value = false
    savingId.value = ''
  }
}

async function save() {
  if (!await formRef.value.validate().catch(() => false)) return
  const data = form.value
  const id = editingId.value
  if (await mutate(id, () => id ? $api.updateAgentSkill(id, data) : $api.addAgentSkill(data))) {
    visible.value = false
    $message.success('Skill 已保存')
  }
}

function toggle(skill, enabled) {
  return mutate(skill.id, () => $api.updateAgentSkill(skill.id, { ...fields(skill), enabled }))
}

async function remove(skill) {
  const confirmed = await ElMessageBox.confirm(
    `删除「${ skill.name }」后将无法再次引用，已有会话记录会保留。`, '删除 Skill',
    { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' }
  ).catch(() => false)
  if (confirmed) await mutate(skill.id, () => $api.deleteAgentSkill(skill.id, skill.version))
}

// 助手只广播可引用的摘要。重新拉取完整列表，保持正在编辑的草稿与版本不变。
watch(() => $store.panelSkillRevision, () => {
  if (!saving.value) load()
})
onMounted(load)
</script>

<style scoped lang="scss">
.skill_settings {
  padding: 24px;
  background: var(--el-bg-color);
  header, article, .actions, .name, .details { display: flex; align-items: center; gap: 12px; }
  header, article { justify-content: space-between; }
  header { margin-bottom: 20px; }
  h3 { font-size: 16px; margin: 0 0 6px; }
  article { padding: 16px 0; border-top: 1px solid var(--el-border-color-lighter); }
  .summary { min-width: 0; overflow-wrap: anywhere; }
  .name, .details { flex-wrap: wrap; gap: 6px 10px; }
  .name { font-size: 14px; }
  code { color: var(--el-color-primary); }
  .details { margin-top: 8px; font-size: 12px; color: var(--el-text-color-secondary); }
  .actions { flex-shrink: 0; }
  .actions .el-button { margin: 0; }
}
.skill_form {
  max-height: 66vh;
  padding: 2px 10px 2px 2px;
  overflow-y: auto;
  scrollbar-width: none;
  &::-webkit-scrollbar { display: none; }
  .pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
}
.skill_settings p, .skill_form p {
  margin: 4px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.6;
}
@media (max-width: 600px) {
  .skill_settings { padding: 16px; }
  .skill_settings article { flex-direction: column; align-items: stretch; }
  .skill_settings .actions { justify-content: flex-end; }
  .skill_form .pair { grid-template-columns: 1fr; gap: 0; }
}
</style>
