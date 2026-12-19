import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { parse } from '@vue/compiler-sfc'
import { computed, effectScope, nextTick, reactive, ref, watch } from 'vue'

const file = new URL('../src/components/ai-agent/tool-call-card.vue', import.meta.url)
const setup = parse(readFileSync(file, 'utf8')).descriptor.scriptSetup.content.replace(/^import .+$/gm, '')
const part = reactive({ tool: 'terminal_command', requestId: 'cmd', status: 'running', terminalPhase: 'submitted' })
const scope = effectScope()
let tick
let now = 1000
const card = scope.run(() => runInNewContext(`${ setup }\n;({ canInterrupt, terminalStatus, elapsed })`, {
  computed, ref, watch,
  getCurrentInstance: () => ({ proxy: { $store: {} } }),
  defineProps: () => ({ part }), defineEmits: () => () => {},
  Date: { now: () => now },
  setInterval: fn => { tick = fn; return 1 },
  clearInterval: () => { tick = undefined }
}))
try {
  assert.match(card.terminalStatus.value, /等待命令启动/)
  assert.equal(tick, undefined)
  Object.assign(part, { terminalPhase: 'running', durationMs: 0, startedAt: now })
  await nextTick()
  now += 29999
  tick()
  assert.equal(card.canInterrupt.value, false)
  now++
  tick()
  assert.equal(card.elapsed.value, '00:30')
  assert.equal(card.canInterrupt.value, true)
  part.terminalPhase = 'interrupting'
  assert.equal(card.canInterrupt.value, false)
  assert.match(card.terminalStatus.value, /等待退出确认/)
  Object.assign(part, { status: 'error', output: { outcome: 'interrupt_unconfirmed' }, durationMs: 40000 })
  await nextTick()
  assert.equal(tick, undefined)
  assert.equal(card.elapsed.value, '00:40')
  assert.match(card.terminalStatus.value, /未确认/)
} finally {
  scope.stop()
}
console.log('终端工具卡片静默计时、中断阈值和退出状态测试通过')
