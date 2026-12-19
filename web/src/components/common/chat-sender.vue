<template>
  <div class="chat_sender" :class="{ 'is_dark': isDark, editing }">
    <div class="chat_sender_input" @scroll.capture="syncScroll">
      <el-input
        ref="inputRef"
        v-model="innerValue"
        type="textarea"
        :class="{ message_edit_input: editing }"
        :autosize="editing ? { minRows: 3, maxRows: 10 } : { minRows: 1, maxRows: 6 }"
        resize="none"
        :placeholder="placeholder"
        @keydown="handleKeydown"
      />
      <div
        v-if="$slots.highlight"
        ref="mirror"
        aria-hidden="true"
        class="input_highlight"
      >
        <slot name="highlight" />
      </div>
    </div>
    <div v-if="!editing" class="chat_sender_actions">
      <el-button
        v-if="loading"
        class="action_btn"
        circle
        title="停止生成"
        @click="handleCancel"
      >
        <el-icon><VideoPause /></el-icon>
      </el-button>
      <el-button
        v-else
        class="action_btn"
        type="primary"
        circle
        :disabled="!canSubmit"
        title="发送(Enter)"
        @click="handleSubmit"
      >
        <el-icon><Top /></el-icon>
      </el-button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, getCurrentInstance, onMounted, onBeforeUnmount, watch } from 'vue'
import { Top, VideoPause } from '@element-plus/icons-vue'

const { proxy: { $store } } = getCurrentInstance()

const props = defineProps({
  value: {
    type: String,
    default: ''
  },
  editing: Boolean,
  canSubmit: { type: Boolean, default: undefined },
  loading: {
    type: Boolean,
    default: false
  },
  placeholder: {
    type: String,
    default: '输入问题，Enter 发送，Shift + Enter 换行'
  }
})

const emit = defineEmits(['update:value', 'submit', 'cancel',])

const inputRef = ref(null)
// 只把高亮背景画到透明镜像中，文本、光标、选区和输入法仍由原生 textarea 处理。
const mirror = ref(null)
let observer
function syncScroll() {
  const el = inputRef.value?.textarea
  if (!el || !mirror.value) return
  mirror.value.scrollTop = el.scrollTop
  mirror.value.scrollLeft = el.scrollLeft
}
function syncLayout() {
  const el = inputRef.value?.textarea
  if (!el || !mirror.value) return
  const style = getComputedStyle(el)
  const layer = mirror.value.style
  for (const key of ['font', 'lineHeight', 'letterSpacing', 'wordSpacing', 'padding', 'whiteSpace',
    'overflowWrap', 'wordBreak', 'tabSize', 'textAlign', 'direction',]) {
    layer[key] = style[key]
  }
  layer.width = el.clientWidth + 'px'
  layer.height = el.clientHeight + 'px'
  syncScroll()
}
onMounted(() => {
  if (!mirror.value) return
  observer = new ResizeObserver(syncLayout)
  observer.observe(inputRef.value.textarea)
  syncLayout()
})
watch(() => props.value, syncScroll, { flush: 'post' })
onBeforeUnmount(() => observer?.disconnect())

const isDark = computed(() => $store.isDark)

const innerValue = computed({
  get: () => props.value,
  set: (val) => emit('update:value', val)
})

const canSubmit = computed(() => props.canSubmit ?? Boolean(props.value.trim()))

const handleSubmit = () => {
  if (!canSubmit.value || props.loading) return
  emit('submit', props.value)
}

const handleCancel = () => emit('cancel')

// Enter 发送，Shift/Ctrl/Meta + Enter 换行；输入法组合期间不拦截
const handleKeydown = (event) => {
  if (props.editing || event.key !== 'Enter') return
  if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  handleSubmit()
}

const focus = () => {
  // Element Plus 的 focus 在少数嵌套/teleport 布局里只会聚焦组件包装层；
  // 终端侧栏必须直接把焦点交给原生 textarea，避免 xterm 接走键盘输入。
  inputRef.value?.textarea?.focus?.({ preventScroll: true })
  inputRef.value?.focus?.()
}

// 侧栏从隐藏状态切换到可见时，Element Plus 的 autosize 可能还按 0 宽度量过一次。
// 由宿主在最终宽度生效后调用，重新计算 textarea 的行高和高度。
const refreshLayout = () => inputRef.value?.resizeTextarea?.()

defineExpose({ focus, refreshLayout })
</script>

<style lang="scss" scoped>
.chat_sender {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border: 1px solid #d9d9d9;
  border-radius: 8px;
  background-color: #fff;
  transition: border-color 0.2s;

  &:focus-within {
    border-color: #1677ff;
  }

  &.is_dark {
    border-color: #454242;
    background-color: transparent;
  }

  &.editing {
    padding: 0;
    border: none;
    background: transparent;
  }

  .chat_sender_input {
    position: relative;
    min-width: 0;
    flex: 1;
    .input_highlight {
      position: absolute;
      top: 0;
      left: 0;
      box-sizing: border-box;
      pointer-events: none;
      user-select: none;
      overflow: hidden;
      color: transparent;
      &::after { content: '\200b'; }
    }

    :deep(.el-textarea__inner) {
      padding: 4px 0;
      border: none;
      border-radius: 0;
      box-shadow: none;
      background-color: transparent;
      line-height: 22px;
      scrollbar-width: none;
      &::-webkit-scrollbar { display: none; }
    }
  }

  &.is_dark .chat_sender_input :deep(.el-textarea__inner) {
    color: #bbb;
  }

  .chat_sender_actions {
    display: flex;
    align-items: center;
    padding-bottom: 2px;

    .action_btn {
      width: 28px;
      height: 28px;
    }
  }
}
</style>
