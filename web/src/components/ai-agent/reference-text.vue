<template>
  <template v-for="(part, index) in parts" :key="index">
    <mark v-if="part.type" :class="part.type" :title="part.title">{{ part.text }}</mark>
    <template v-else>{{ part.text }}</template>
  </template>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  text: { type: String, required: true },
  references: { type: Object, required: true }
})

const parts = computed(() => {
  const { text, references } = props
  const parts = []
  let cursor = 0
  for (const { type, id, start, end } of references.referenceSpans || []) {
    if (cursor < start) parts.push({ text: text.slice(cursor, start) })
    const title = type === 'skill' ? '@' + references.skillInvocation.slug
      : references.mentionedHosts.find(host => host.hostId === id)?.address
    parts.push({ type, title, text: text.slice(start, end) })
    cursor = end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) })
  return parts
})
</script>

<style scoped>
mark {
  color: inherit;
  padding: 0;
  border-radius: 3px;
  background-color: color-mix(in srgb, var(--el-color-primary) 22%, transparent);
}
mark.host {
  background-color: color-mix(in srgb, #15b691 23%, transparent);
}
</style>
