// MCP-половина engram внутри пакета: движок и прокладка для stdio-сервера.
// Плагин раскладывает её в харнесс, а строку сервера в профиле создаёт через
// ConfigEditor (lib/mcp-row.js). Старый mcp.json не используется.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
