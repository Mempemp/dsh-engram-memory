/**
 * Самодостаточность пакета: MCP-половина (engram и прокладка) лежит внутри
 * сам раскладывает её туда, откуда её берёт десктоп, и сам объявляет сервер в
 * хранилище менеджера MCP.
 *
 * Идемпотентно: если файлы уже этой версии и запись сервера рабочая — не
 * делается ничего. Запись, оставшаяся от прежней установки, чинится: путь к
 * узлу, которым запускается сервер, переписывается, если файла по нему больше
 * нет. Так было после перехода десктопа на app.asar — узел переехал, запись
 * осталась прежней, и сервер молча не поднимался («0 инструментов»). С 0.11.0
 * отдельного узла в установке нет вовсе, поэтому по умолчанию сервер поднимает
 * само приложение в режиме узла (`ELECTRON_RUN_AS_NODE`). Всё остальное в
 * записи — настройки человека (каталог данных, профиль инструментов,
 * `enabled`) — остаётся как есть.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const MCP_NAME = 'engram'
const SHIM = join('bin', 'engram-mcp.js')

/** Каталог харнесса десктопа: настройка → DSH_HOME → %APPDATA%\dsh-desktop\harness. */
export function harnessDir(config = {}, env = process.env) {
  const configured = typeof config.harnessDir === 'string' ? config.harnessDir.trim() : ''
  if (configured !== '') return configured
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (home !== '') return home
  const appData = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : ''
  if (appData !== '') return join(appData, 'dsh-desktop', 'harness')
  return null
}

/** Каталог MCP-половины внутри пакета плагина. */
export function bundledMcpDir(pluginDir) {
  return join(pluginDir, 'mcp')
}

/**
 * Снимок «где сейчас работаем». Его пишет хост-половина на каждом ходу, а читает
 * прокладка MCP при запуске. Без него сервер памяти считает проектом свой
 * рабочий каталог — каталог запуска десктопа, — и записи модели уходят в
 * `launch-root` вместо рабочей области.
 */
export function currentProjectFile(env = process.env) {
  const base = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== '' ? env.LOCALAPPDATA.trim() : null
  if (base === null) return null
  return join(base, 'DSH-1C', 'engram-current-project.json')
}

/** Записать снимок. Пустое имя проекта — не снимок: файл не трогаем. */
export function writeCurrentProject(project, workspace, env = process.env) {
  const path = currentProjectFile(env)
  if (path === null) return null
  if (typeof project !== 'string' || project.trim() === '') return null
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ project: project.trim(), workspace: typeof workspace === 'string' ? workspace : '', at: new Date().toISOString() }, null, 2)}\n`, 'utf8')
    return path
  } catch {
    return null
  }
}

/** Прочитать снимок: нет файла или он битый — проекта нет. */
export function readCurrentProject(env = process.env) {
  const path = currentProjectFile(env)
  if (path === null || !existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const project = parsed?.project
    return typeof project === 'string' && project.trim() !== '' ? project.trim() : null
  } catch {
    return null
  }
}

/** Версия MCP-половины: файл-маркер рядом с engram.exe. */
export function mcpVersion(dir) {
  try {
    return readFileSync(join(dir, 'VERSION'), 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * Узлы в установке десктопа. До 0.11.0 приложение держало рядом распакованный
 * узел в `app.asar.unpacked`; с 0.11.0 отдельного узла в установке нет, и
 * единственный, который по ней остаётся, — само приложение. Эти пути держим
 * для прежних установок: там отдельный узел есть, и он легче приложения.
 */
function desktopNodes(execPath) {
  if (typeof execPath !== 'string' || execPath === '') return []
  const root = dirname(execPath)
  return [
    join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node', 'bin', 'node.exe'),
    join(root, 'resources', 'app', 'node_modules', 'node', 'bin', 'node.exe')
  ]
}

/**
 * Чем запускать прокладку: `{ command, env }`. Приложение — сам Electron, и с
 * `ELECTRON_RUN_AS_NODE=1` он работает узлом; это единственный узел, который
 * остаётся в установке 0.11.0. Отдельный узел ищется раньше — для прежних
 * установок — и запускается без флагов.
 */
export function resolveRunner(config = {}, { env = process.env, execPath = process.execPath } = {}) {
  const configured = typeof config.nodePath === 'string' ? config.nodePath.trim() : ''
  if (configured !== '') return { command: configured, env: {} }
  const name = basename(execPath || '').toLowerCase()
  if (name.startsWith('node')) return { command: execPath, env: {} }
  for (const candidate of desktopNodes(execPath)) {
    if (existsSync(candidate)) return { command: candidate, env: {} }
  }
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME : ''
  if (home !== '') {
    const shared = join(home, 'node.exe')
    if (existsSync(shared)) return { command: shared, env: {} }
  }
  if (typeof execPath === 'string' && execPath !== '' && existsSync(execPath)) {
    return { command: execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return { command: 'node', env: {} }
}

/**
 * Раскладывает engram и прокладку в `<harness>/mcp/engram/package`. Версия помечена
 * файлом VERSION: совпала — копирования нет.
 *
 * Запертый engram.exe (сервер уже запущен и держит файл) — не ошибка: копия
 * заменится при следующем запуске, а работающая половина остаётся рабочей.
 */
export function ensureMcpPackage(harness, bundled, { log = () => {} } = {}) {
  const target = join(harness, 'mcp', MCP_NAME, 'package')
  const wanted = mcpVersion(bundled)
  for (const file of [join(target, 'engram.exe'), join(target, SHIM)]) {
    if (!existsSync(join(bundled, file.slice(target.length + 1)))) return { action: 'absent' }
  }
  if (existsSync(join(target, 'engram.exe')) && mcpVersion(target) === wanted && wanted !== '' && sameText(join(target, SHIM), join(bundled, SHIM))) {
    return { action: 'current', target }
  }
  try {
    mkdirSync(join(target, 'bin'), { recursive: true })
    copyFileSync(join(bundled, 'engram.exe'), join(target, 'engram.exe'))
    copyFileSync(join(bundled, SHIM), join(target, SHIM))
    writeFileSync(join(target, 'VERSION'), `${wanted}\n`, 'utf8')
    log(`MCP-половина разложена в ${target} (engram ${wanted})`)
    return { action: 'copied', target }
  } catch (error) {
    log(`MCP-половину не удалось обновить (${error.message}) — повторим при следующем запуске`)
    return { action: 'locked', target, error: error.message }
  }
}

/**
 * Одинаковое содержимое. Прокладка меняется чаще engram.exe, поэтому её копию
 * сверяем по содержимому: иначе правка прокладки не доехала бы до харнесса.
 */
function sameText(left, right) {
  try {
    return readFileSync(left, 'utf8') === readFileSync(right, 'utf8')
  } catch {
    return false
  }
}

/**
 * Хранилище менеджера MCP `@wingsky-1/dsh-mcp-manager`: с 0.2.5 список серверов
 * лежит в его собственной папке, раньше менеджер читал файл в корне харнесса.
 */
const MANAGER_PACKAGE = join('@wingsky-1', 'dsh-mcp-manager')
const MANAGER_STORE = join(MANAGER_PACKAGE, 'mcp.json')
const LEGACY_MANAGER_STORE = 'dsh-mcp.json'

const MANAGER_LAYOUT_SINCE = [0, 2, 5]

function managerDirs(harness) {
  const profiles = join(harness, 'profiles')
  const candidates = [join(profiles, 'node_modules', MANAGER_PACKAGE)]
  try {
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        candidates.push(join(profiles, entry.name, 'node_modules', MANAGER_PACKAGE))
      }
    }
  } catch {
    // профилей ещё нет
  }
  return candidates.filter((dir) => existsSync(dir))
}

/** Версия установленного менеджера: до 0.2.5 список лежал в файле-предшественнике. */
function managerVersion(harness) {
  for (const dir of managerDirs(harness)) {
    try {
      const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
      if (typeof version === 'string') return version
    } catch {
      // недоступный package.json — смотрим следующий профиль
    }
  }
  return ''
}

/** Версия не старше 0.2.5 — раскладка хранилища актуальная. */
function layoutIsCurrent(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return true
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== MANAGER_LAYOUT_SINCE[index]) return parts[index] > MANAGER_LAYOUT_SINCE[index]
  }
  return true
}

/**
 * Файл, который менеджер читает сейчас: его папка или её файл — актуальная
 * раскладка; файл-предшественник на диске — старая (его переносит сам менеджер);
 * нет ни того ни другого — смотрим версию установленного пакета.
 */
export function managerStorePath(harness) {
  const current = join(harness, MANAGER_STORE)
  if (existsSync(current) || existsSync(dirname(current))) return current
  const legacy = join(harness, LEGACY_MANAGER_STORE)
  if (existsSync(legacy)) return legacy
  return layoutIsCurrent(managerVersion(harness)) ? current : legacy
}

/** Рабочая ли запись сервера: файла по узлу или по прокладке может уже не быть. */
function launchMissing(server) {
  const command = typeof server?.command === 'string' ? server.command : ''
  if (command === '' || !existsSync(command)) return true
  const args = Array.isArray(server?.args) ? server.args : []
  const program = typeof args[0] === 'string' ? args[0] : ''
  return program === '' || !existsSync(program)
}

/** Чем запускать сервер: принимаем и пару `{ command, env }`, и прежний путь строкой. */
function normalizeRunner(input) {
  if (typeof input === 'string') return { command: input, env: {} }
  const command = typeof input?.command === 'string' ? input.command : ''
  const env = input?.env !== null && typeof input?.env === 'object' ? input.env : {}
  return { command, env }
}

/**
 * Запись сервера в хранилище менеджера: добавляется, если её нет, и чинится, если
 * она осталась от прежней установки и запуск по ней больше невозможен.
 */
export function ensureMcpServer(harness, { runner, nodePath, shimPath, log = () => {} } = {}) {
  const { command, env } = normalizeRunner(runner ?? nodePath)
  const configPath = managerStorePath(harness)
  const label = basename(configPath)
  let document = { version: 1, servers: [] }
  if (existsSync(configPath)) {
    try {
      document = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      log(`${label} не прочитан (${error.message}) — сервер не объявляю`)
      return { action: 'failed' }
    }
  }
  const servers = Array.isArray(document.servers) ? document.servers : []
  const existing = servers.find((server) => server?.name === MCP_NAME)
  // Чиним только тогда, когда предлагаем заведомо рабочую замену: иначе прежняя
  // запись остаётся как есть, и мы не трогаем её на каждом старте.
  const canRepair = command !== '' && existsSync(command) && typeof shimPath === 'string' && existsSync(shimPath)
  if (existing !== undefined && !(launchMissing(existing) && canRepair)) return { action: 'present' }
  // Чиним только запуск: остальные поля записи — настройка человека (enabled,
  // свой профиль инструментов, дополнительные аргументы и переменные) — остаются
  // как есть.
  const mergedEnv = { ...(existing?.env !== null && typeof existing?.env === 'object' ? existing.env : {}), ...env }
  const envField = Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}
  const entry = existing === undefined
    ? { name: MCP_NAME, transport: 'stdio', command, args: [shimPath], ...envField, enabled: true }
    : {
        ...existing,
        transport: 'stdio',
        command,
        args: [shimPath, ...(Array.isArray(existing.args) ? existing.args.slice(1) : [])],
        ...envField
      }
  const action = existing === undefined ? 'added' : 'repaired'
  const next = existing === undefined ? [...servers, entry] : servers.map((server) => (server === existing ? entry : server))
  try {
    if (existsSync(configPath)) {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13)
      renameSync(configPath, `${configPath}.bak-${stamp}`)
    } else {
      mkdirSync(dirname(configPath), { recursive: true })
    }
    writeFileSync(configPath, `${JSON.stringify({ ...document, version: document.version ?? 1, servers: next }, null, 2)}\n`, 'utf8')
    log(action === 'added'
      ? `MCP-сервер ${MCP_NAME} объявлен в ${configPath} (нужен перезапуск десктопа)`
      : `MCP-сервер ${MCP_NAME}: путь запуска в ${label} обновлён на ${command} (нужен перезапуск десктопа)`)
    return { action }
  } catch (error) {
    log(`MCP-сервер не объявлен (${error.message})`)
    return { action: 'failed', error: error.message }
  }
}

/** Подготовить MCP-половину и вернуть запись сервера для нативного менеджера. */
export function prepareMcp(config = {}, { log = () => {}, pluginDir = '', env = process.env, execPath = process.execPath } = {}) {
  if (config.registerMcp === false) return { action: 'disabled' }
  const harness = harnessDir(config, env)
  if (harness === null) return { action: 'no-harness' }
  const bundled = bundledMcpDir(pluginDir)
  const runner = resolveRunner(config, { env, execPath })
  const shimPath = join(harness, 'mcp', MCP_NAME, 'package', SHIM)
  const entry = { transport: 'stdio', command: runner.command, args: [shimPath] }
  if (Object.keys(runner.env).length > 0) entry.env = runner.env
  return {
    package: ensureMcpPackage(harness, bundled, { log }),
    entry,
    harness,
    runner,
    shimPath
  }
}

/** Оркестратор: разложить половину и объявить сервер. Ошибки наружу не летят. */
export function setupMcp(config = {}, { log = () => {}, pluginDir = '', env = process.env, execPath = process.execPath } = {}) {
  if (config.registerMcp === false) return { action: 'disabled' }
  const harness = harnessDir(config, env)
  if (harness === null) return { action: 'no-harness' }
  const bundled = bundledMcpDir(pluginDir)
  const runner = resolveRunner(config, { env, execPath })
  const shimPath = join(harness, 'mcp', MCP_NAME, 'package', SHIM)
  return {
    package: ensureMcpPackage(harness, bundled, { log }),
    server: ensureMcpServer(harness, { runner, shimPath, log })
  }
}
