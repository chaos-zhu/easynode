<template>
  <div
    class="agent_sender"
    :class="{ editing }"
    @keydown.capture="handleKey"
    @beforeinput.capture="captureSelection"
    @input.capture="handleInput"
    @click="updateQuery"
    @keyup.left="updateQuery"
    @keyup.right="updateQuery"
    @keyup.home="updateQuery"
    @keyup.end="updateQuery"
    @focusout="closeMenu"
    @compositionstart.capture="startComposition"
    @compositionend.capture="endComposition"
  >
    <div
      v-if="query && !loading"
      ref="menu"
      class="reference_menu"
      role="listbox"
      aria-label="选择引用"
      @mousedown.prevent
    >
      <div v-if="!query.query && !hasSkills" class="group_title">在「设置 → AI 助手 → Skills」中添加自定义 Skill</div>
      <template v-for="(row, index) in rows" :key="row.key">
        <div v-if="row.type !== rows[index - 1]?.type" class="group_title">
          {{ row.type === 'skill' ? (references.skillInvocation ? '替换 Skill' : 'Skills') : '服务器' }}
        </div>
        <button
          type="button"
          role="option"
          tabindex="-1"
          :disabled="!!row.disabled"
          :aria-selected="active === index"
          :class="{ active: active === index }"
          @mousemove="!row.disabled && (active = index)"
          @click.stop="choose(row)"
        >
          <el-icon><MagicStick v-if="row.type === 'skill'" /><Monitor v-else /></el-icon>
          <span>
            <strong>{{ row.name }}</strong>
            <small>{{ row.hint }}</small>
          </span>
          <small v-if="row.type === 'skill'">@{{ row.value.slug }}</small>
          <small v-else-if="row.disabled">{{ row.disabled }}</small>
        </button>
      </template>
      <div v-if="!rows.length && (query.query || hasSkills)" class="group_title">没有匹配项，按 Esc 关闭</div>
    </div>
    <div v-if="staleSkill" class="reference_hint">Skill 已更新或不可用，请删除高亮文字或输入 @ 重新选择</div>
    <ChatSender
      ref="input"
      v-model:value="text"
      :editing="editing"
      :loading="loading"
      :can-submit="canSubmit"
      :placeholder="placeholder"
      @submit="submit"
      @cancel="emit('cancel')"
    >
      <template #highlight><ReferenceText :text="text" :references="references" /></template>
    </ChatSender>
  </div>
</template>

<script setup>
import { computed, getCurrentInstance, nextTick, ref, watch } from 'vue'
import { MagicStick, Monitor } from '@element-plus/icons-vue'
import ChatSender from '../common/chat-sender.vue'
import ReferenceText from './reference-text.vue'
import { mentionAt, referenceOptions, insertReference, updateReferences, trimMessage } from '@/composables/agentReferences'

const { proxy: { $store } } = getCurrentInstance()
const props = defineProps({
  scope: { type: String, default: 'ops' },
  skills: { type: Array, required: true },
  editing: Boolean,
  loading: Boolean
})
const text = defineModel('value', { type: String, required: true })
const references = defineModel('references', { type: Object, required: true })
const emit = defineEmits(['submit', 'cancel',])
const input = ref(null)
const menu = ref(null)
const query = ref(null)
const active = ref(-1)
const composing = ref(false)
const skill = computed(() => references.value.skillInvocation)
const spans = computed(() => references.value.referenceSpans || [])
const hasSkills = computed(() => props.skills.some(item => item.scopes.includes(props.scope)))
const currentSkill = computed(() => skill.value && props.skills.find(item =>
  item.id === skill.value.id && item.version === skill.value.version && item.scopes.includes(props.scope)))
const staleSkill = computed(() => skill.value && !currentSkill.value)
const canSubmit = computed(() => !query.value && !staleSkill.value && Boolean(text.value.trim()))
const placeholder = computed(() => {
  if (props.editing) return '编辑消息内容，输入 @ 引用'
  return props.scope === 'ops' ? '输入问题，@ 引用 Skill 或服务器' : '输入问题，@ 引用 Skill'
})
const rows = computed(() => query.value ? referenceOptions({
  query: query.value.query, scope: props.scope, skills: props.skills,
  hosts: $store.hostList, groups: $store.groupList, references: references.value
}) : [])

watch(rows, items => {
  active.value = items.findIndex(item => !item.disabled)
  if (menu.value) menu.value.scrollTop = 0
})
watch(() => props.loading, closeMenu)
watch(text, value => {
  if (query.value && value.slice(query.value.start, query.value.end) !== '@' + query.value.query) closeMenu()
})

function closeMenu() {
  query.value = null
}

let selection
function captureSelection({ target }) {
  if (target.tagName !== 'TEXTAREA' || composing.value) return
  selection = { start: target.selectionStart, end: target.selectionEnd }
}

function updateQuery(event, ranges = spans.value) {
  const el = event.target
  if (el.tagName !== 'TEXTAREA' || composing.value || props.loading) return
  const caret = el.selectionStart
  const last = ranges.findLast(span => span.start < caret)
  if (el.selectionEnd !== caret || last?.end >= caret) return closeMenu()
  const offset = last?.end || 0
  const match = mentionAt(el.value.slice(offset), caret - offset)
  query.value = match ? { ...match, start: offset + match.start, end: caret } : null
}

function handleInput(event) {
  const el = event.target
  if (el.tagName !== 'TEXTAREA' || composing.value || event.isComposing) return
  const next = updateReferences(references.value, text.value, el.value, el.selectionStart, selection)
  selection = null
  if (next !== references.value) references.value = next
  if (event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop') return closeMenu()
  updateQuery(event, next.referenceSpans || [])
}

function startComposition(event) {
  captureSelection(event)
  composing.value = true
  closeMenu()
}

function endComposition(event) {
  composing.value = false
  handleInput(event)
}

function focus() {
  input.value?.focus()
}

function choose(row) {
  if (!query.value || !row || row.disabled) return
  const next = insertReference(text.value, references.value, query.value, row)
  references.value = next.references
  text.value = next.text
  closeMenu()
  nextTick(() => {
    focus()
    const textarea = input.value?.$el.querySelector('textarea')
    textarea?.setSelectionRange(next.caret, next.caret)
  })
}

function submit() {
  if (!canSubmit.value || composing.value || props.loading) return
  closeMenu()
  const message = trimMessage(text.value, references.value)
  emit('submit', message.text, message.references)
}

function handleKey(event) {
  if (event.target.tagName !== 'TEXTAREA') return
  if (event.isComposing || composing.value || event.keyCode === 229) {
    event.stopPropagation()
    return
  }
  const key = event.key
  if (props.editing && key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    submit()
    return
  }
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
  const el = event.target
  if (el.selectionStart === el.selectionEnd && (key === 'Backspace' || key === 'Delete')) {
    const edge = key === 'Backspace' ? 'end' : 'start'
    const span = spans.value.find(item => item[edge] === el.selectionStart)
    // 让浏览器执行删除，以保留原生输入事件和撤销行为。
    if (span) el.setSelectionRange(span.start, span.end)
    return
  }
  if (query.value && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape',].includes(key)) {
    event.preventDefault()
    event.stopPropagation()
    if (key === 'Escape') return closeMenu()
    if (key === 'Enter' || key === 'Tab') return choose(rows.value[active.value])
    if (active.value < 0) return
    const step = key === 'ArrowDown' ? 1 : -1
    const count = rows.value.length
    do {
      active.value = (active.value + step + count) % count
    } while (rows.value[active.value].disabled)
    nextTick(() => menu.value?.querySelector('.active')?.scrollIntoView({ block: 'nearest' }))
  } else if (props.editing && key === 'Escape') {
    event.stopPropagation()
    emit('cancel')
  }
}

defineExpose({ focus, submit, canSubmit, refreshLayout: () => input.value?.refreshLayout?.() })
</script>

<style scoped lang="scss">
.agent_sender { position: relative; min-width: 0; }
.reference_hint { margin: 0 0 6px; font-size: 12px; color: var(--el-color-warning); }
.reference_menu {
  position: absolute;
  z-index: 5;
  bottom: calc(100% + 6px);
  width: 100%;
  max-height: min(36vh, 256px);
  overflow-y: auto;
  scrollbar-width: none;
  overscroll-behavior: contain;
  box-sizing: border-box;
  padding: 5px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);

  &::-webkit-scrollbar { display: none; }
  .group_title, small { color: var(--el-text-color-secondary); font-size: 12px; }
  .group_title { padding: 6px 8px; }
  button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 6px 9px;
    text-align: left;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--el-text-color-primary);
    cursor: pointer;
    &.active { background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
    &:disabled { opacity: .55; cursor: not-allowed; }
    span { min-width: 0; flex: 1; }
    strong, small { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    strong { font-weight: 500; font-size: 14px; line-height: 21px; }
    small { line-height: 18px; }
  }
}
.editing .reference_menu { position: static; margin-bottom: 6px; }
</style>
