// Регрессия: прокладка поднимает движок с урезанным набором инструментов по умолчанию.
// Считаем не настройку, а факт — сколько схем реально отдаёт tools/list через прокладку.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SHIM = join(HERE, '..', 'mcp', 'bin', 'engram-mcp.js')
const dataDir = mkdtempSync(join(tmpdir(), 'engram-tools-'))
const env = { ...process.env, ENGRAM_DATA_DIR: dataDir, ENGRAM_NO_UPDATE_CHECK: '1' }

const EXPECTED = [
  'mem_compare',
  'mem_context',
  'mem_current_project',
  'mem_get_observation',
  'mem_judge',
  'mem_pin',
  'mem_save',
  'mem_search',
  'mem_unpin',
  'mem_update'
]

function ask(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SHIM], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('прокладка не ответила за 30 с'))
    }, 30000)
    child.stdout.on('data', (chunk) => {
      out += chunk.toString()
      const lines = out.split('\n').filter((line) => line.trim() !== '')
      if (lines.length >= messages.length) {
        clearTimeout(timer)
        const done = (code) => resolve(lines.slice(0, messages.length).map((line) => JSON.parse(line)))
        child.on('close', done)
        child.stdin.end()
        child.kill()
      }
    })
    child.on('error', reject)
    for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
  })
}

let failed = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || extra === '' ? '' : ' — ' + extra}`)
  if (!ok) failed += 1
}

const replies = await ask([
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' }
])
const tools = (replies[1].result?.tools ?? []).map((tool) => tool.name).sort()
check('прокладка ответила на initialize', replies[0].result?.serverInfo?.name === 'engram', JSON.stringify(replies[0]).slice(0, 120))
check('по умолчанию десять инструментов', tools.length === 10, String(tools.length))
check('набор совпадает с ожидаемым', JSON.stringify(tools) === JSON.stringify(EXPECTED), JSON.stringify(tools))

const chars = (replies[1].result?.tools ?? []).reduce((sum, tool) => sum + JSON.stringify(tool).length, 0)
check('схемы укладываются в 17 тысяч символов', chars < 17000, String(chars))

try {
  rmSync(dataDir, { recursive: true, force: true })
} catch {
  // движок мог ещё держать базу: каталог в tmp, уборка не влияет на результат
}
console.log(failed === 0 ? '\nвсе проверки прошли' : `\nпровалов: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
