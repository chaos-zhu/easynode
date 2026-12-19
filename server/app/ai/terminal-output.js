import { stripVTControlCharacters } from 'node:util'
import { redact } from './redact.js'

const RESULT_LIMIT = 256 * 1024
const PREVIEW_LIMIT = 6 * 1024

// 中断、断线或进度快照可能只有私钥的前半段。先处理整段输出，再取尾部。
export function terminalOutput(value, allowSensitive = false) {
  if (typeof value !== 'string') return ''
  const plain = stripVTControlCharacters(value)
  const safe = allowSensitive ? plain : redact(plain).text
    .replace(/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d)[\s\S]*$/, '[已移除不完整私钥]')
  return safe.slice(-RESULT_LIMIT)
}

export function terminalPreview(value) {
  return terminalOutput(value).slice(-PREVIEW_LIMIT)
}

// PTY 可以无限输出。淘汰时按完整行丢弃，避免从凭据值中间开始脱敏。
// 跨越边界的私钥保守地隐藏，直到本次命令结束。
export function createTerminalCapture() {
  let buffer = ''
  let skipping = false
  let truncated = false
  let hidden = false
  return {
    append(value) {
      if (hidden) return
      if (skipping) {
        const newline = value.indexOf('\n')
        if (newline < 0) return
        value = value.slice(newline + 1)
        skipping = false
      }
      buffer += value
      if (buffer.length <= RESULT_LIMIT) return
      truncated = true
      const cut = buffer.indexOf('\n', buffer.length - RESULT_LIMIT)
      const removed = stripVTControlCharacters(cut < 0 ? buffer : buffer.slice(0, cut))
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d/.test(removed)) {
        hidden = true
        buffer = '[已隐藏跨越截断边界的私钥及后续输出]'
        return
      }
      skipping = cut < 0
      buffer = skipping ? '' : buffer.slice(cut + 1)
    },
    get text() { return buffer },
    get truncated() { return truncated }
  }
}
