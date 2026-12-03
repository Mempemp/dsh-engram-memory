// Проверки самодостаточности пакета: плагин сам раскладывает MCP-половину в
// харнесс и сам объявляет сервер — один раз, ничего не переписывая у человека.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { currentProjectFile, ensureMcpPackage, ensureMcpServer, harnessDir, mcpVersion, readCurrentProject, resolveRunner, setupMcp, writeCurrentProject } from '../lib/mcp-setup.js'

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

console.log('\n== объявление сервера ==')
const managerStore = (base) => join(base, '@wingsky-1', 'dsh-mcp-manager', 'mcp.json')
const legacyStore = (base) => join(base, 'dsh-mcp.json')
const withManager = (base, version) => {
  const dir = join(base, 'profiles', 'node_modules', '@wingsky-1', 'dsh-mcp-manager')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@wingsky-1/dsh-mcp-manager', version }))
}
const shimPath = join(packageDir, 'bin', 'engram-mcp.js')
check('сервер объявлен', ensureMcpServer(harness, { nodePath: 'C:/node/node.exe', shimPath }).action === 'added')
const configPath = managerStore(harness)
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const entry = config.servers[0]
check(
  'запись полная и включена',
  entry.name === 'engram' && entry.transport === 'stdio' && entry.command === 'C:/node/node.exe' && entry.args[0] === shimPath && entry.enabled === true,
  JSON.stringify(entry)
)
check('запись легла туда, где её читает менеджер 0.2.5+', existsSync(configPath) && !existsSync(legacyStore(harness)))
const before = readFileSync(configPath, 'utf8')
check('повтор ничего не меняет', ensureMcpServer(harness, { nodePath: 'другой', shimPath: 'другой' }).action === 'present' && readFileSync(configPath, 'utf8') === before)

writeFileSync(
  configPath,
  JSON.stringify({ version: 1, servers: [{ name: 'engram', transport: 'stdio', command: 'C:/mine/node.exe', args: ['C:/mine/shim.js'], enabled: false }] }, null, 2)
)
const mine = readFileSync(configPath, 'utf8')
check('настройка человека не переписывается', ensureMcpServer(harness, { nodePath: 'чужой', shimPath: 'чужой' }).action === 'present' && readFileSync(configPath, 'utf8') === mine)
check('и в ней не появилось наших путей', !readFileSync(configPath, 'utf8').includes('чужой'))

// Запись, оставшаяся от прежней установки: узел лежал внутри app.asar, файла по
// этому пути больше нет — сервер не поднимался, а в списке он «есть». Запуск
// чиним, остальные поля записи (выключенность, свой профиль инструментов) — нет.
const realNode = join(root, 'node.exe')
const realShim = join(root, 'shim.js')
writeFileSync(realNode, 'fake-node')
writeFileSync(realShim, 'fake-shim')
writeFileSync(
  configPath,
  JSON.stringify({ version: 1, servers: [{ name: 'engram', transport: 'stdio', command: 'C:/DSH Desktop/resources/app/node_modules/node/bin/node.exe', args: ['C:/old/shim.js'], enabled: false, env: { ENGRAM_TOOLS: 'agent' } }] }, null, 2)
)
const repaired = ensureMcpServer(harness, { nodePath: realNode, shimPath: realShim })
const fixed = JSON.parse(readFileSync(configPath, 'utf8')).servers[0]
check('протухший путь запуска починен', repaired.action === 'repaired' && fixed.command === realNode && fixed.args[0] === realShim, JSON.stringify(repaired))
check('остальные поля записи сохранены', fixed.enabled === false && fixed.env?.ENGRAM_TOOLS === 'agent', JSON.stringify(fixed))
check('после починки запись считается рабочей', ensureMcpServer(harness, { nodePath: realNode, shimPath: realShim }).action === 'present')

writeFileSync(configPath, JSON.stringify({ version: 1, servers: [{ name: 'engram', transport: 'stdio', command: 'C:/нет/узла.exe', args: ['C:/нет/шим.js'], enabled: true }] }, null, 2))
const untouched = readFileSync(configPath, 'utf8')
check('без рабочей замены запись не трогается', ensureMcpServer(harness, { nodePath: 'чужой', shimPath: 'чужой' }).action === 'present' && readFileSync(configPath, 'utf8') === untouched)

writeFileSync(configPath, JSON.stringify({ version: 1, servers: [{ name: 'rlm', transport: 'streamable-http', url: 'http://127.0.0.1:9330/mcp' }] }, null, 2))
check('к чужому конфигу сервер добавляется', ensureMcpServer(harness, { nodePath: 'n', shimPath: 's' }).action === 'added')
check('бэкап конфига сделан', readdirSync(join(harness, '@wingsky-1', 'dsh-mcp-manager')).some((file) => file.startsWith('mcp.json.bak-')), readdirSync(join(harness, '@wingsky-1', 'dsh-mcp-manager')).join(', '))
const merged = JSON.parse(readFileSync(configPath, 'utf8'))
check('чужой сервер на месте', merged.servers.length === 2 && merged.servers[0].name === 'rlm' && merged.servers[1].name === 'engram')

console.log('\n== раскладка хранилища менеджера ==')
const legacyHarness = join(root, 'harness-legacy')
mkdirSync(legacyHarness, { recursive: true })
writeFileSync(legacyStore(legacyHarness), JSON.stringify({ version: 1, servers: [{ name: 'чужой', transport: 'stdio', command: 'x' }] }, null, 2))
check('файл-предшественник на диске: пишем в него', ensureMcpServer(legacyHarness, { nodePath: 'n', shimPath: 's' }).action === 'added' && readFileSync(legacyStore(legacyHarness), 'utf8').includes('engram') && !existsSync(managerStore(legacyHarness)))
check('чужая запись в нём сохранена', JSON.parse(readFileSync(legacyStore(legacyHarness), 'utf8')).servers.some((item) => item.name === 'чужой'))

const movedHarness = join(root, 'harness-moved')
mkdirSync(join(movedHarness, '@wingsky-1', 'dsh-mcp-manager'), { recursive: true })
writeFileSync(managerStore(movedHarness), JSON.stringify({ version: 1, servers: [] }, null, 2))
writeFileSync(legacyStore(movedHarness), JSON.stringify({ version: 1, servers: [{ name: 'остаток', transport: 'stdio', command: 'x' }] }, null, 2))
check('менеджер уже перенёс список: пишем в его файл', ensureMcpServer(movedHarness, { nodePath: 'n', shimPath: 's' }).action === 'added' && readFileSync(managerStore(movedHarness), 'utf8').includes('engram'))
check('файл-предшественник не тронут', readFileSync(legacyStore(movedHarness), 'utf8').includes('остаток'))

const oldManagerHarness = join(root, 'harness-old-manager')
mkdirSync(oldManagerHarness, { recursive: true })
withManager(oldManagerHarness, '0.2.4')
check('менеджер 0.2.4: пишем в файл, который он читает', ensureMcpServer(oldManagerHarness, { nodePath: 'n', shimPath: 's' }).action === 'added' && readFileSync(legacyStore(oldManagerHarness), 'utf8').includes('engram') && !existsSync(managerStore(oldManagerHarness)))

const newManagerHarness = join(root, 'harness-new-manager')
mkdirSync(newManagerHarness, { recursive: true })
withManager(newManagerHarness, '0.2.7')
check('менеджер 0.2.7 без своей папки: пишем в новую раскладку', ensureMcpServer(newManagerHarness, { nodePath: 'n', shimPath: 's' }).action === 'added' && readFileSync(managerStore(newManagerHarness), 'utf8').includes('engram') && !existsSync(legacyStore(newManagerHarness)))

console.log('\n== выключатели и поиск каталогов ==')
check('registerMcp: false — тихий отказ', setupMcp({ registerMcp: false }, { pluginDir: plugin }).action === 'disabled')
check('без харнесса — тихий no-op', setupMcp({}, { pluginDir: plugin, env: {} }).action === 'no-harness')
check('каталог харнесса из APPDATA', harnessDir({}, { APPDATA: 'C:/Users/u/AppData/Roaming' }) === join('C:/Users/u/AppData/Roaming', 'dsh-desktop', 'harness'))
check('DSH_HOME важнее APPDATA', harnessDir({}, { DSH_HOME: 'D:/harness', APPDATA: 'C:/x' }) === 'D:/harness')
check('настройка важнее всего', harnessDir({ harnessDir: 'D:/mine' }, { DSH_HOME: 'D:/harness' }) === 'D:/mine')
check('узел берётся из своей установки', resolveRunner({}, { execPath: 'C:/dsh/node.exe' }).command === 'C:/dsh/node.exe')
check('узел можно задать настройкой', resolveRunner({ nodePath: 'C:/custom/node.exe' }, { execPath: 'C:/DSH Desktop.exe' }).command === 'C:/custom/node.exe')

// Раскладка установки десктопа: с 0.10.0 узел лежит в app.asar.unpacked, прежний
// путь внутрь архива ведёт в пустоту (по нему MCP-сервер не запускался).
const packedRoot = join(root, 'desktop-packed')
const packedExe = join(packedRoot, 'DSH Desktop.exe')
const packedNode = join(packedRoot, 'resources', 'app.asar.unpacked', 'node_modules', 'node', 'bin', 'node.exe')
mkdirSync(dirname(packedNode), { recursive: true })
writeFileSync(packedExe, 'x')
writeFileSync(packedNode, 'x')
check('узел берётся из app.asar.unpacked', resolveRunner({}, { execPath: packedExe }).command === packedNode, String(resolveRunner({}, { execPath: packedExe }).command))
const oldRoot = join(root, 'desktop-old')
const oldExe = join(oldRoot, 'DSH Desktop.exe')
const oldNode = join(oldRoot, 'resources', 'app', 'node_modules', 'node', 'bin', 'node.exe')
mkdirSync(dirname(oldNode), { recursive: true })
writeFileSync(oldExe, 'x')
writeFileSync(oldNode, 'x')
check('прежняя установка без asar работает по-старому', resolveRunner({}, { execPath: oldExe }).command === oldNode, String(resolveRunner({}, { execPath: oldExe }).command))
check('ничего не нашлось — общий node из PATH', resolveRunner({}, { execPath: join(root, 'desktop-empty', 'DSH Desktop.exe') }).command === 'node')

// С 0.11.0 отдельного узла в установке нет. Единственный узел — само приложение:
// с ELECTRON_RUN_AS_NODE=1 оно работает узлом, поэтому флаг едет вместе с путём.
const bareRoot = join(root, 'desktop-bare')
const bareExe = join(bareRoot, 'DSH Desktop.exe')
mkdirSync(bareRoot, { recursive: true })
writeFileSync(bareExe, 'x')
const bareRunner = resolveRunner({}, { execPath: bareExe })
check('без отдельного узла сервер поднимает приложение', bareRunner.command === bareExe, JSON.stringify(bareRunner))
check('приложение запускается в режиме узла', bareRunner.env?.ELECTRON_RUN_AS_NODE === '1', JSON.stringify(bareRunner))

const bareHarness = join(root, 'harness-bare')
mkdirSync(bareHarness, { recursive: true })
check('запись с флагом легла в хранилище', ensureMcpServer(bareHarness, { runner: bareRunner, shimPath: realShim }).action === 'added')
const bareEntry = JSON.parse(readFileSync(managerStore(bareHarness), 'utf8')).servers[0]
check('флаг режима узла в записи сервера', bareEntry.command === bareExe && bareEntry.env?.ELECTRON_RUN_AS_NODE === '1', JSON.stringify(bareEntry))
check('повтор с тем же узлом — ничего', ensureMcpServer(bareHarness, { runner: bareRunner, shimPath: realShim }).action === 'present')

// Переход с 0.10.0 на 0.11.0: запись указывает на исчезнувший узел — она чинится
// на приложение в режиме узла, а настройки человека (переменные, выключенность)
// остаются.
const movedStore = managerStore(bareHarness)
writeFileSync(
  movedStore,
  JSON.stringify({ version: 1, servers: [{ name: 'engram', transport: 'stdio', command: join(root, 'desktop-gone', 'node.exe'), args: [realShim], enabled: false, env: { ENGRAM_TOOLS: 'agent' } }] }, null, 2)
)
check('запись с исчезнувшим узлом починена', ensureMcpServer(bareHarness, { runner: bareRunner, shimPath: realShim }).action === 'repaired')
const movedEntry = JSON.parse(readFileSync(movedStore, 'utf8')).servers[0]
check('чинится на приложение с флагом', movedEntry.command === bareExe && movedEntry.env?.ELECTRON_RUN_AS_NODE === '1', JSON.stringify(movedEntry))
check('переменные человека сохранены', movedEntry.env?.ENGRAM_TOOLS === 'agent' && movedEntry.enabled === false, JSON.stringify(movedEntry))

console.log('\n== полный проход ==')
const freshHarness = join(root, 'harness-full')
mkdirSync(freshHarness, { recursive: true })
const full = setupMcp({}, { pluginDir: plugin, env: { DSH_HOME: freshHarness }, execPath: 'C:/dsh/node.exe' })
check('полный проход раскладывает половину и объявляет сервер', full.server.action === 'added' && full.package.action === 'copied', JSON.stringify(full))
check('на втором проходе — ничего', setupMcp({}, { pluginDir: plugin, env: { DSH_HOME: freshHarness }, execPath: 'C:/dsh/node.exe' }).server.action === 'present')

console.log(failed === 0 ? '\nвсе проверки прошли' : `\nпровалено проверок: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
