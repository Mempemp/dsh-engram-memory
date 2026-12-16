// Проверки самодостаточности пакета: плагин сам раскладывает MCP-половину в
// харнесс и сам объявляет сервер — один раз, ничего не переписывая у человека.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { currentProjectFile, ensureMcpPackage, harnessDir, mcpVersion, prepareMcp, readCurrentProject, resolveRunner, writeCurrentProject } from '../lib/mcp-setup.js'
import { ensureEngramRow, removeEngramRow, NATIVE_MCP_SERVER_ROW } from '../lib/mcp-row.js'

let failed = 0
function check(title, ok, extra = '') {
  if (ok) console.log(`ок: ${title}`)
  else {
    failed += 1
    console.error(`FAIL ${title}${extra === '' ? '' : ` — ${extra}`}`)
  }
}

// Фикстура: «пакет плагина» с крошечными подделками engram.exe и прокладки.
const root = mkdtempSync(join(tmpdir(), 'engram-mcp-setup-'))
const plugin = join(root, 'plugin')
const bundled = join(plugin, 'mcp')
mkdirSync(join(bundled, 'bin'), { recursive: true })
writeFileSync(join(bundled, 'engram.exe'), 'fake-binary')
writeFileSync(join(bundled, 'bin', 'engram-mcp.js'), '// shim')
writeFileSync(join(bundled, 'VERSION'), '2.1.0\n')
const harness = join(root, 'harness')
mkdirSync(harness, { recursive: true })
const packageDir = join(harness, 'mcp', 'engram', 'package')

console.log('== раскладка MCP-половины ==')
check('версия читается из маркера', mcpVersion(bundled) === '2.1.0', mcpVersion(bundled))
const first = ensureMcpPackage(harness, bundled)
check('половина разложена', first.action === 'copied' && existsSync(join(packageDir, 'engram.exe')), first.action)
check('прокладка легла рядом с engram.exe', existsSync(join(packageDir, 'bin', 'engram-mcp.js')))
check('версия отмечена в копии', mcpVersion(packageDir) === '2.1.0')
check('повторный запуск ничего не копирует', ensureMcpPackage(harness, bundled).action === 'current')

writeFileSync(join(bundled, 'VERSION'), '2.2.0\n')
const upgraded = ensureMcpPackage(harness, bundled)
check('новая версия в пакете заменяет копию', upgraded.action === 'copied' && mcpVersion(packageDir) === '2.2.0')

// Прокладка меняется чаще engram.exe: её копию сверяем по содержимому, иначе
// правка осталась бы в пакете и не доехала до харнесса.
writeFileSync(join(bundled, 'bin', 'engram-mcp.js'), '// shim v2')
const shimOnly = ensureMcpPackage(harness, bundled)
check('правка прокладки доезжает без смены версии', shimOnly.action === 'copied' && readFileSync(join(packageDir, 'bin', 'engram-mcp.js'), 'utf8') === '// shim v2', shimOnly.action)
check('и после правки повтор ничего не копирует', ensureMcpPackage(harness, bundled).action === 'current')

console.log('\n== снимок «где работаем» ==')
const env = { LOCALAPPDATA: join(root, 'localappdata') }
check('путь снимка — в LocalAppData', currentProjectFile(env) === join(env.LOCALAPPDATA, 'DSH-1C', 'engram-current-project.json'), String(currentProjectFile(env)))
check('без LocalAppData снимка нет', currentProjectFile({}) === null && writeCurrentProject('test-project', 'D:/Work/test-project', {}) === null && readCurrentProject({}) === null)
check('снимок пишется и читается', writeCurrentProject('test-project', 'D:/Work/test-project', env) !== null && readCurrentProject(env) === 'test-project')
check('пустое имя проекта не пишется', writeCurrentProject('   ', 'D:/Work/test-project', env) === null && readCurrentProject(env) === 'test-project')
writeFileSync(currentProjectFile(env), 'не json')
check('битый снимок — проекта нет', readCurrentProject(env) === null)
writeCurrentProject('test-project', 'D:/Work/test-project', env)

console.log('\n== прокладка читает снимок и конфиг ==')
const shim = await import('../mcp/bin/engram-mcp.js')
check('проект берётся из снимка', shim.projectFromState([currentProjectFile(env)]) === 'test-project', String(shim.projectFromState([currentProjectFile(env)])))
check('нет файла — проекта нет', shim.projectFromState([join(root, 'нет-такого.json'), undefined, '']) === null)

console.log('\n== прокладка называет проект в записях ==')
const writeCall = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mem_save', arguments: { title: 'x', content: 'y' } } })
const injected = JSON.parse(shim.injectProject(writeCall, 'test-project'))
check('проект подставлен в запись', injected.params.arguments.project === 'test-project' && injected.params.arguments.title === 'x', shim.injectProject(writeCall, 'test-project'))
const namedCall = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mem_save', arguments: { project: 'otherproject', content: 'y' } } })
check('названный проект не перебивается', JSON.parse(shim.injectProject(namedCall, 'test-project')).params.arguments.project === 'otherproject')
const searchCall = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mem_search', arguments: { query: 'x' } } })
check('поиск проектом не сужается', shim.injectProject(searchCall, 'test-project') === searchCall)
// 3.x: mem_update без expected_project движок отклоняет, поэтому прокладка
// подставляет туда тот же проект, что и в запись.
const updateCall = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mem_update', arguments: { id: 7, content: 'z' } } })
const updated = JSON.parse(shim.injectProject(updateCall, 'test-project'))
check('expected_project подставлен в правку', updated.params.arguments.expected_project === 'test-project' && updated.params.arguments.id === 7, shim.injectProject(updateCall, 'test-project'))
check('в правку не подмешивается project', !('project' in updated.params.arguments), JSON.stringify(updated.params.arguments))
check('в запись не подмешивается expected_project', !('expected_project' in injected.params.arguments), JSON.stringify(injected.params.arguments))
const namedUpdate = JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mem_update', arguments: { id: 8, expected_project: 'otherproject' } } })
check('названный expected_project не перебивается', JSON.parse(shim.injectProject(namedUpdate, 'test-project')).params.arguments.expected_project === 'otherproject')
check('поиск expected_project не получает', shim.injectProject(searchCall, 'test-project') === searchCall)
check('без проекта правка не меняется', shim.injectProject(updateCall, null) === updateCall)
const listCall = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
check('служебные сообщения проходят как есть', shim.injectProject(listCall, 'test-project') === listCall)
check('строка не из JSON проходит как есть', shim.injectProject('не json', 'test-project') === 'не json')
check('без проекта строка не меняется', shim.injectProject(writeCall, null) === writeCall && shim.injectProject(writeCall, '') === writeCall)
const shimSource = readFileSync(new URL('../mcp/bin/engram-mcp.js', import.meta.url), 'utf8')
check('снимок читается на каждый вызов, а не один раз при запуске', shimSource.includes('injectProject(line, projectNow())'), 'в прокладке нет чтения снимка на вызов')
const shimConfig = join(root, 'shim-config.json')
writeFileSync(shimConfig, JSON.stringify({ dataDir: 'D:/data' }), 'utf8')
check('конфиг читается первым существующим путём', shim.readConfig([join(root, 'нет-такого.json'), shimConfig])?.dataDir === 'D:/data')
check('конфига нет — пустой объект', JSON.stringify(shim.readConfig([join(root, 'нет-такого.json')])) === '{}')

console.log('\n== запись сервера для профиля ==')
const installRoot = join(root, 'desktop-install')
const installExe = join(installRoot, 'DSH Desktop.exe')
mkdirSync(installRoot, { recursive: true })
writeFileSync(installExe, 'x')
const prepared = prepareMcp({}, { pluginDir: plugin, env: { DSH_HOME: harness }, execPath: installExe })
const shimPath = join(packageDir, 'bin', 'engram-mcp.js')
check('prepareMcp вернул stdio-запись', prepared.entry?.transport === 'stdio' && prepared.entry?.command === installExe && prepared.entry?.args?.[0] === shimPath, JSON.stringify(prepared.entry))
check('prepareMcp не создаёт старый mcp.json', !existsSync(join(harness, '@wingsky-1', 'dsh-mcp-manager', 'mcp.json')) && !existsSync(join(harness, 'dsh-mcp.json')))
check('registerMcp: false — тихий отказ', prepareMcp({ registerMcp: false }, { pluginDir: plugin }).action === 'disabled')
check('без харнесса — тихий no-op', prepareMcp({}, { pluginDir: plugin, env: {} }).action === 'no-harness')

class FakeEditor {
  constructor() {
    this.rows = []
    this.inserts = 0
    this.edits = 0
    this.removes = 0
  }
  configuration() {
    return this.rows.map((row) => ({ entry: row, inserted: row.inserted !== false }))
  }
  entries() {
    return this.rows
  }
  async insert({ id, name, config }) {
    this.inserts += 1
    this.rows.push({ options: { id, name, config }, disabled: false })
  }
  async editRow(entry, change) {
    this.edits += 1
    entry.options.config = change(entry.options.config)
  }
  async remove(entry) {
    this.removes += 1
    const index = this.rows.indexOf(entry)
    if (index >= 0) this.rows.splice(index, 1)
  }
}

const editor = new FakeEditor()
let result = await ensureEngramRow(editor, 'engram', prepared.entry)
check('строка engram добавлена', result.ok && result.action === 'added' && result.id === 'mcp-server-engram', JSON.stringify(result))
check('модуль строки — менеджер MCP', editor.rows[0]?.options?.name === NATIVE_MCP_SERVER_ROW)
check('в конфиге serverName, command и args', editor.rows[0]?.options?.config?.serverName === 'engram' && editor.rows[0]?.options?.config?.command === installExe && editor.rows[0]?.options?.config?.args?.[0] === shimPath, JSON.stringify(editor.rows[0]?.options?.config))
check('лишних полей нет', !('enabled' in (editor.rows[0]?.options?.config ?? {})) && !('name' in (editor.rows[0]?.options?.config ?? {})))

result = await ensureEngramRow(editor, 'engram', prepared.entry)
check('повтор без изменений ничего не пишет', result.ok && result.action === 'unchanged' && editor.edits === 0, JSON.stringify(result))

editor.rows[0].disabled = true
const moved = { ...prepared.entry, command: 'D:/new/DSH Desktop.exe' }
result = await ensureEngramRow(editor, 'engram', moved)
check('смена пути обновляет строку', result.ok && result.action === 'updated' && editor.rows[0]?.options?.config?.command === 'D:/new/DSH Desktop.exe', JSON.stringify(result))
check('выключенная человеком строка остаётся выключенной', editor.rows[0]?.disabled === true)

editor.rows.push({ options: { id: 'mcp-server-engram', name: NATIVE_MCP_SERVER_ROW, config: { serverName: 'other', transport: 'stdio', command: 'x', args: [] } }, disabled: false })
result = await ensureEngramRow(editor, 'other2', { transport: 'stdio', command: 'y', args: [] })
check('занятый id обходится суффиксом', result.ok && result.id === 'mcp-server-other2', JSON.stringify(result))

editor.rows.push({ options: { id: 'bundle-row', name: NATIVE_MCP_SERVER_ROW, config: { serverName: 'bundle-srv', transport: 'stdio', command: 'x', args: [] } }, disabled: false, inserted: false })
result = await removeEngramRow(editor, 'bundle-srv')
check('унаследованная строка не удаляется', result.ok && result.action === 'inherited' && editor.rows.some((row) => row.options.id === 'bundle-row'), JSON.stringify(result))

result = await removeEngramRow(editor, 'engram')
check('строка engram удаляется', result.ok && result.action === 'removed' && !editor.rows.some((row) => row.options.config.serverName === 'engram'), JSON.stringify(result))

console.log('\n== выключатели и поиск каталогов ==')
check('каталог харнесса из APPDATA', harnessDir({}, { APPDATA: 'C:/Users/u/AppData/Roaming' }) === join('C:/Users/u/AppData/Roaming', 'dsh-desktop', 'harness'))
check('DSH_HOME важнее APPDATA', harnessDir({}, { DSH_HOME: 'D:/harness', APPDATA: 'C:/x' }) === 'D:/harness')
check('настройка важнее всего', harnessDir({ harnessDir: 'D:/mine' }, { DSH_HOME: 'D:/harness' }) === 'D:/mine')
check('узел берётся из своей установки', resolveRunner({}, { execPath: 'C:/dsh/node.exe' }).command === 'C:/dsh/node.exe')
check('узел можно задать настройкой', resolveRunner({ nodePath: 'C:/custom/node.exe' }, { execPath: 'C:/DSH Desktop.exe' }).command === 'C:/custom/node.exe')

const packedRoot = join(root, 'desktop-packed')
const packedExe = join(packedRoot, 'DSH Desktop.exe')
const packedNode = join(packedRoot, 'resources', 'app.asar.unpacked', 'node_modules', 'node', 'bin', 'node.exe')
mkdirSync(dirname(packedNode), { recursive: true })
writeFileSync(packedExe, 'x')
writeFileSync(packedNode, 'x')
check('узел берётся из app.asar.unpacked', resolveRunner({}, { execPath: packedExe }).command === packedNode, String(resolveRunner({}, { execPath: packedExe }).command))

const bareRoot = join(root, 'desktop-bare')
const bareExe = join(bareRoot, 'DSH Desktop.exe')
mkdirSync(bareRoot, { recursive: true })
writeFileSync(bareExe, 'x')
const bareRunner = resolveRunner({}, { execPath: bareExe })
check('без отдельного узла сервер поднимает приложение', bareRunner.command === bareExe, JSON.stringify(bareRunner))
check('приложение запускается в режиме узла', bareRunner.env?.ELECTRON_RUN_AS_NODE === '1', JSON.stringify(bareRunner))

console.log('\n== полный проход ==')
const freshHarness = join(root, 'harness-fresh')
mkdirSync(freshHarness, { recursive: true })
const full = prepareMcp({}, { pluginDir: plugin, env: { DSH_HOME: freshHarness }, execPath: bareExe })
check('prepareMcp раскладывает половину и отдаёт запись', full.package?.action === 'copied' && full.entry?.command === bareExe && full.entry?.env?.ELECTRON_RUN_AS_NODE === '1', JSON.stringify(full.entry))
const second = prepareMcp({}, { pluginDir: plugin, env: { DSH_HOME: freshHarness }, execPath: bareExe })
check('на втором проходе пакет не копируется', second.package?.action === 'current')

console.log(failed === 0 ? '\nвсе проверки прошли' : `\nпровалено проверок: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
