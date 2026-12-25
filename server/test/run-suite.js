import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDirectory = dirname(fileURLToPath(import.meta.url))
const serverDirectory = resolve(testDirectory, '..')

const suites = {
  default: [
    'test-native-rdp-payload.js',
    'test-terminal-lifecycle.js',
    'test-terminal-ai-command.js',
    'test-scheduled-tasks.js',
    'test-order-service.js',
    'test-onekey-execution.js',
    'test-onekey-records.js',
    'test-terminal-settings.js',
    'test-login-attempt-limiter.js',
    'test-login-ip-async.js',
    'test-net-ip-info.js',
    'test-auth-session.js',
    'test-ws-auth.js',
    'test-ip-access.js',
    'test-ping-output.js',
    'test-free-output.js',
    'test-sftp-cache-path.js',
    'test-sftp-favorites.js',
    'test-rsync-command.js',
    'test-cookie-config.js',
    'test-rest-api-auth.js',
    'test-ws-comprehensive.js'
  ],
  security: [
    'test-native-rdp-payload.js',
    'test-login-attempt-limiter.js',
    'test-login-ip-async.js',
    'test-auth-session.js',
    'test-ws-auth.js',
    'test-ip-access.js',
    'test-sftp-cache-path.js',
    'test-rsync-command.js',
    'test-cookie-config.js',
    'test-ssl-cert-persistence.js'
  ],
  api: ['test-rest-api-auth.js'],
  ws: ['test-terminal-lifecycle.js', 'test-terminal-ai-command.js', 'test-ws-auth.js', 'test-ws-comprehensive.js'],
  mobile: ['test-mobile-crypto.js', 'test-mobile-ssh-payload.js'],
  ai: [
    'test-terminal-ai-command.js',
    'test-scheduled-tasks.js',
    'test-ai-config.js',
    'test-ai-session-run-lock.js',
    'test-ai-socket-mode.js',
    'test-ai-safety.js',
    'test-ai-session.js',
    'test-ai-compaction.js',
    'test-ai-access.js',
    'test-ai-global-runtime.js',
    'test-ai-panel-batch.js',
    'test-ai-data.js',
    'test-ai-mcp.js'
  ]
}

const suiteName = process.argv[2] || 'default'
const testFiles = suites[suiteName]

if (!testFiles) {
  console.error(`未知测试套件: ${ suiteName }。可用套件: ${ Object.keys(suites).join(', ') }`)
  process.exit(1)
}

for (const testFile of testFiles) {
  const result = spawnSync(process.execPath, [resolve(testDirectory, testFile)], {
    cwd: serverDirectory,
    env: process.env,
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
