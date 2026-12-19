// 与终端浏览器测试共用本地 Playwright 和 Chromium，不连接真实服务器。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const { chromium } = createRequire(import.meta.url)('playwright')
const root = fileURLToPath(new URL('../', import.meta.url))
const cacheDir = await mkdtemp(resolve(tmpdir(), 'easynode-agent-'))
const server = await createServer({
  configFile: false, root, cacheDir, plugins: [vue(),],
  resolve: { alias: { '@': resolve(root, 'src') } },
  optimizeDeps: { entries: ['test/browser/agent-sender.html',] },
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error'
})
let browser
try {
  await server.listen()
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || (existsSync(chrome) ? chrome : undefined) })
  const page = await browser.newPage({ viewport: { width: 340, height: 600 }, hasTouch: true })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message) })
  await page.goto(`http://127.0.0.1:${ server.httpServer.address().port }/test/browser/agent-sender.html`)
  const input = page.locator('.agent_sender textarea')
  const options = page.getByRole('option')
  const marks = page.locator('.agent_sender .input_highlight mark')
  const sent = () => page.evaluate(() => window.fixture.sent)
  await input.fill('@')
  await options.first().waitFor()
  assert.equal(await options.count(), 2)
  await input.press('Escape')
  const dialog = page.locator('.el-dialog')
  const create = async (name, slug, globalOnly) => {
    await page.getByRole('button', { name: '新建 Skill' }).click()
    await dialog.getByPlaceholder('例如 变更摘要').fill(name)
    await dialog.getByPlaceholder('留空时使用名称').fill(slug)
    await dialog.locator('textarea').fill('请提取重点，逐项说明。')
    assert.equal(await dialog.getByRole('switch').count(), 0)
    assert.equal(await dialog.getByRole('radio').count(), 0)
    assert.doesNotMatch(await dialog.innerText(), /工具范围|必须 @ 引用服务器|启用 Skill/)
    if (globalOnly) await dialog.getByText('终端助手').click()
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  await create('校对文稿', 'proofread', true)
  await create('交接报告', 'report', false)
  await page.evaluate(() => window.fixture.changeSkill('全局助手刚刚修改了描述'))
  await page.locator('article').getByText('全局助手刚刚修改了描述').waitFor()
  await input.fill('检查@')
  await options.first().waitFor()
  assert.equal(await options.count(), 4)
  assert.ok(await page.locator('.action_btn').isDisabled())
  await input.press('ArrowUp')
  await input.press('ArrowUp')
  await input.press('Enter')
  assert.equal(await input.inputValue(), '检查@交接报告')
  assert.equal(await marks.innerText(), '@交接报告')
  assert.equal((await sent()).length, 0)
  assert.ok(await page.locator('.action_btn').isEnabled())
  await input.pressSequentially('@10.0.0.2')
  await options.first().tap()
  assert.equal(await marks.count(), 2)
  if (process.env.AGENT_SCREENSHOT) {
    await page.locator('.agent_sender').screenshot({ path: process.env.AGENT_SCREENSHOT })
  }
  assert.ok(await input.evaluate(el => document.activeElement === el))
  await page.locator('.action_btn').click()
  const first = (await sent())[0]
  assert.equal(first.text, '检查@交接报告@上海生产')
  assert.equal(first.references.mentionedHosts[0].hostId, 'server-a')
  assert.deepEqual(first.references.referenceSpans.map(({ start, end }) => first.text.slice(start, end)), ['@交接报告', '@上海生产',])
  await input.focus()
  await input.press('End')
  await input.press('Backspace')
  await marks.nth(1).waitFor({ state: 'detached' })
  assert.equal(await marks.count(), 1)
  await input.press('Backspace')
  assert.equal(await marks.count(), 0)
  await input.fill('检查 运行情况')
  await input.evaluate(el => el.setSelectionRange(2, 2))
  await input.pressSequentially('@proofread')
  await input.press('Enter')
  assert.equal(await input.inputValue(), '检查@校对文稿 运行情况')
  assert.equal(await input.evaluate(el => el.selectionStart), 7)
  assert.ok(await page.locator('.action_btn').isEnabled())
  const article = page.locator('article').filter({ hasText: '校对文稿' })
  const enabled = article.getByRole('switch')
  assert.equal(await enabled.getAttribute('aria-checked'), 'true')
  await article.getByText('编辑').click()
  await dialog.locator('textarea').fill('只列出需要修改的句子')
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.ok(await page.locator('.action_btn').isDisabled())
  await input.fill('@proofread')
  await input.press('Enter')
  assert.ok(await page.locator('.action_btn').isEnabled())
  await article.locator('.el-switch').click()
  assert.equal(await enabled.getAttribute('aria-checked'), 'false')
  await article.getByText('编辑').click()
  await dialog.locator('textarea').fill('保留原文并附修改说明')
  assert.equal(await dialog.getByRole('switch').count(), 0)
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await enabled.getAttribute('aria-checked'), 'false')
  assert.ok(await page.locator('.action_btn').isDisabled())
  await input.press('Backspace')
  await article.getByText('删除').click()
  await page.locator('.el-message-box').getByRole('button', { name: '删除' }).click()
  await article.waitFor({ state: 'detached' })
  await input.fill('ssh user@example.com')
  assert.equal(await options.count(), 0)
  await input.fill('@')
  await input.press('Escape')
  assert.equal(await options.count(), 0)
  assert.equal(await input.inputValue(), '@')
  await input.press('Shift+Enter')
  assert.equal(await input.inputValue(), '@\n')
  await page.evaluate(() => {
    window.fixture.scope = 'terminal'
    document.documentElement.classList.add('dark')
  })
  await input.fill('@')
  assert.equal(await options.count(), 1)
  await input.dispatchEvent('compositionstart')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert.equal((await sent()).length, 1)
  await input.dispatchEvent('compositionend')
  await input.press('Tab')
  assert.equal(await marks.innerText(), '@交接报告')
  await input.press('Enter')
  assert.equal((await sent())[1].text, '@交接报告')
  await page.evaluate(() => { window.fixture.editing = true })
  await input.evaluate(el => el.setSelectionRange(0, 0))
  await page.keyboard.insertText('请用')
  assert.equal(await marks.innerText(), '@交接报告')
  await input.press('Control+Enter')
  assert.equal((await sent())[2].text, '请用@交接报告')
  assert.equal((await sent())[2].references.referenceSpans[0].start, 2)
  await input.fill('nginx')
  await input.press('Control+Enter')
  assert.equal((await sent())[3].text, 'nginx')
  assert.deepEqual((await sent())[3].references, {})
  await page.evaluate(() => {
    window.fixture.scope = 'ops'
    window.fixture.editing = false
    window.fixture.addHost()
  })
  await input.fill('  把的配置同步到')
  await input.pressSequentially('@10.0.0.2')
  await input.press('Enter')
  await input.evaluate(el => el.setSelectionRange(3, 3))
  await input.pressSequentially('@10.0.0.3')
  await input.press('Enter')
  await input.press('Enter')
  const ordered = (await sent()).at(-1)
  assert.equal(ordered.text, '把@北京测试的配置同步到@上海生产')
  assert.deepEqual(ordered.references.mentionedHosts.map(host => host.hostId), ['server-b', 'server-a',])
  assert.deepEqual(ordered.references.referenceSpans.map(({ start, end }) => ordered.text.slice(start, end)), ['@北京测试', '@上海生产',])
  assert.equal(await page.locator('.agent_sender .el-tag').count(), 0)
  await input.evaluate(el => el.setSelectionRange(3, 8))
  await input.press('Delete')
  assert.deepEqual(await marks.allTextContents(), ['@上海生产',])
  await input.evaluate(el => el.setSelectionRange(0, 0))
  await page.keyboard.insertText('多行测试\n'.repeat(10))
  await input.press('Control+End')
  await input.evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.waitForFunction(() => {
    const el = document.querySelector('.agent_sender textarea')
    const mirror = document.querySelector('.input_highlight')
    return el.scrollTop > 0 && el.scrollTop === mirror.scrollTop && el.clientWidth === mirror.clientWidth
  })
  assert.deepEqual(await marks.allTextContents(), ['@上海生产',])
  await page.evaluate(() => {
    window.fixture.approval = {
      tool: 'skill_update', toolInfo: { displayName: '修改 Skill' }, effect: 'write',
      input: { changes: { instruction: '按服务分组\n<em>保留原文</em>', enabled: false, scopes: ['ops',] } },
      targets: ['交接报告 (@report)',], grantable: false
    }
  })
  const approval = page.locator('.approval_prompt')
  await approval.waitFor()
  assert.match(await approval.innerText(), /修改 Skill/)
  assert.match(await approval.innerText(), /交接报告 \(@report\)/)
  const detail = await approval.locator('.prompt_detail').innerText()
  assert.match(detail, /全局助手/)
  assert.match(detail, /停用/)
  assert.match(detail, /<em>保留原文<\/em>/)
  assert.deepEqual(errors, [])
  console.log('AI 引用浏览器交互测试通过')
} finally {
  await browser?.close()
  await server.close()
  await rm(cacheDir, { recursive: true, force: true })
}
