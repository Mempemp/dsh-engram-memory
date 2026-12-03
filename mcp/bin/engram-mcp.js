#!/usr/bin/env node
// Запускает engram.exe как stdio-MCP сервер для DSH.
//
// Зачем прокладка: каталожный сид бандла умеет задавать серверу только
// command/args (McpManagerServerEntry), а окружение санитизируется до
// вайтлиста — ENGRAM_NO_UPDATE_CHECK, ENGRAM_TOOLS и каталог данных так не
// передать. Прокладка ставит их сама и прозрачно прокидывает stdio в дочерний
// процесс.
//
// Проект для записей: без имени engram берёт свой рабочий каталог, а у сервера
// это каталог запуска десктопа — так в базе появлялись `launch-root`, `package`
// и `probe_ws`. Имя берём из снимка, который пишет плагин (там, где человек
// работал последний раз); явная настройка `project` в конфиге важнее.
import { spawn } from 'node:child_process'

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Набор инструментов по умолчанию. Полный agent-профиль движка — 23 инструмента и около 7,7
// тысячи токенов схем в каждом запросе; модели из правил памяти нужны десять: запись, поиск,
// чтение, правка, контекст, проект, закрепление и разбор противоречий (`mem_judge`,
// `mem_compare`). Остальное (сессии, консолидация, судья пачкой) включается настройкой `tools`
// в engram-mcp.json.
const DEFAULT_TOOLS = [
  'mem_save',
  'mem_search',
  'mem_get_observation',
  'mem_update',
  'mem_context',
  'mem_current_project',
  'mem_pin',
  'mem_unpin',
  'mem_judge',
  'mem_compare'
].join(',')

const here = dirname(fileURLToPath(import.meta.url))

/** Конфиг: берём первый существующий путь из списка. */
export function readConfig(candidates) {
  for (const path of candidates) {
    if (typeof path !== 'string' || path === '' || !existsSync(path)) continue
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      process.stderr.write(`engram-mcp: конфиг ${path} не прочитан: ${error.message}\n`)
    }
  }
  return {}
}

/** Проект из снимка хоста: нет файла, битый файл, пустое имя — проекта нет. */
export function projectFromState(paths) {
  for (const path of paths) {
    if (typeof path !== 'string' || path === '' || !existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      const project = parsed?.project
      if (typeof project === 'string' && project.trim() !== '') return project.trim()
    } catch {
      // Битый снимок не повод падать: ниже сервер пойдёт своим путём.
    }
  }
  return null
}

// Записи, где проект — часть самой записи. Чтение не трогаем: модель должна
// искать по всей памяти, а не только по последней рабочей области.
const WRITE_TOOLS = new Set(['mem_save', 'mem_save_prompt'])

// С 3.x `mem_update` требует `expected_project` — имя проекта, которому
// принадлежит запись (движок отвечает «expected_project does not match
// observation owner», если оно чужое). Модель его обычно не знает: проект
// подставлялся сам, поэтому прокладка берёт то же имя, что и для записи.
const UPDATE_TOOLS = new Set(['mem_update'])

/**
 * Подставляет проект в запись памяти, если модель его не назвала, и
 * `expected_project` в правку (`mem_update`) — там он с 3.x обязателен.
 *
 * Переменная окружения тут не помогает: она задана один раз при запуске, а
 * человек за сессию успевает поработать в другой области. Поэтому проект
 * подставляется в каждый вызов — тогда записи не уезжают в каталог запуска
 * приложения.
 */
export function injectProject(line, project) {
  if (typeof line !== 'string' || line === '' || typeof project !== 'string' || project === '') return line
  let message = null
  try {
    message = JSON.parse(line)
  } catch {
    return line
  }
  if (message?.method !== 'tools/call') return line
  const name = message.params?.name
  if (typeof name !== 'string') return line
  const args = message.params?.arguments
  const current = args !== null && typeof args === 'object' ? args : {}
  let next = current
  let changed = false
  if (WRITE_TOOLS.has(name) && (typeof current.project !== 'string' || current.project.trim() === '')) {
    next = { ...next, project }
    changed = true
  }
  // `expected_project` — про запись, а не про место разговора: чужое имя
  // движок отклонит, поэтому без явного значения подставляем текущий проект.
  if (UPDATE_TOOLS.has(name) && (typeof current.expected_project !== 'string' || current.expected_project.trim() === '')) {
    next = { ...next, expected_project: project }
    changed = true
  }
  if (!changed) return line
  return JSON.stringify({ ...message, params: { ...message.params, arguments: next } })
}

function main() {
  const exe = process.env.ENGRAM_BIN || join(here, '..', 'engram.exe')
  if (!existsSync(exe)) {
    process.stderr.write(`engram-mcp: не найден ${exe}\n`)
    process.exit(1)
  }

  // Тот же файл читает плагин, который инжектит память в pre-step, поэтому путь
  // к данным задаётся в одном месте.
  const config = readConfig([
    process.env.ENGRAM_MCP_CONFIG,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'DSH-1C', 'engram-mcp.json') : undefined,
    join(here, '..', 'engram-mcp.json')
  ])

  const env = {
    ...process.env,
    // Апстрим проверяет обновления на api.github.com при каждом запуске; в
    // офлайновой поставке это лишний сетевой вызов и мусор в логе.
    ENGRAM_NO_UPDATE_CHECK: '1'
  }
  if (config.dataDir) env.ENGRAM_DATA_DIR = config.dataDir
  if (config.timezone) env.ENGRAM_TIMEZONE = config.timezone

  const explicit = typeof config.project === 'string' ? config.project.trim() : ''
  // Снимок читается на каждый вызов: человек за сессию переключается между
  // рабочими областями, и записи должны уходить в ту, где он сейчас.
  const statePaths = () => [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'DSH-1C', 'engram-current-project.json') : undefined
  ]
  const projectNow = () => (explicit !== '' ? explicit : projectFromState(statePaths()))

  const first = projectNow()
  if (first !== null) {
    env.ENGRAM_PROJECT = first
    process.stderr.write(`engram-mcp: проект — ${first} (последняя рабочая область)\n`)
  } else {
    process.stderr.write('engram-mcp: проект не назван — engram возьмёт имя своего рабочего каталога\n')
  }

  // Профиль инструментов задаётся аргументом, а не ENGRAM_TOOLS: переменная в
  // engram есть, но на список инструментов не влияет (проверено на v2.0.0).
  // agent — 23 инструмента вместо 27 (в 2.2.x было 19 вместо 23).
  const args = ['mcp', `--tools=${config.tools || DEFAULT_TOOLS}`]
  const child = spawn(exe, args, { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  child.on('error', (error) => {
    process.stderr.write(`engram-mcp: не запустился ${exe}: ${error.message}\n`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill())

  // Запросы идут строками JSON. Свои строки пропускаем как есть, в записи
  // памяти добавляем проект — так просит только тот вызов, где он нужен.
  let pending = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) child.stdin.write(injectProject(line, projectNow()) + '\n')
  })
  process.stdin.on('end', () => {
    if (pending !== '') child.stdin.write(injectProject(pending, projectNow()))
    child.stdin.end()
  })
  child.stdout.pipe(process.stdout)
}

// Запуск только при прямом вызове: тесты берут отсюда чистые функции.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
