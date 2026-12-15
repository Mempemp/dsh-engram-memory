// dsh-engram-memory — память engram в DSH: ведётся сама, без просьб.
//
// Пакет самодостаточен: MCP-половина (engram и прокладка) лежит внутри пакета,
// плагин сам раскладывает её в харнесс и сам объявляет сервер.
//
// Три части, как у рабочих плагинов памяти в DSH:
//   • правила живут в системном промпте (`ctx.systemPrompt.section`) — модель
//     всегда знает, что память есть, куда писать общее правило и как поднять
//     проектную запись в общий слой;
//   • на `agent/pre-step` релевантные записи той же базы
//     (`%USERPROFILE%\.engram\engram.db`) добавляются в ход в жёстком бюджете;
//   • законченный ход, который что-то сделал или что-то выяснил, сохраняется
//     сам — через CLI engram, без модели и без LLM;
//   • по команде `/memory-consolidate` или кнопкой во вкладке «Память» сырые
//     заметки всех проектов сводятся моделью харнесса в карточки-выводы со
//     ссылками на источники — порциями, с прогрессом и предохранителем по числу
//     проходов: обобщение стоит токенов, поэтому запускает его человек.
// Пишет в базу всегда engram: плагин только читает и просит сохранить.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { digestTurn, saveArgs } from './capture.js'
import {
  databasePath,
  formatInjection,
  openStore,
  pickInjectionRows,
  projectFromSessions,
  readSharedConfig,
  searchObservations
} from './engram-store.js'
import { MCP_NAME, bundledMcpDir, ensureMcpServer, harnessDir, mcpVersion, prepareMcp, writeCurrentProject, managerStorePath} from './mcp-setup.js'
import { consolidateAll, estimateRun, renderRunReport } from './consolidate.js'
import { createHostModel } from './host-model.js'
import { SOURCE_KIND } from './source-kind.js'
import { createJob, resolveRoute, scopeStatistics, sendJson, stateHandler } from './panel.js'
import { compactableNotes, hygieneReport, removeArgs } from './hygiene.js'

/**
 * Разбор вывода `engram conflicts list`: блок на пару, поля с отступом. Формат
 * текстовый, поэтому разбор терпим к лишним пробелам и пустым строкам.
 */
export function parsePendingPairs(text) {
  const pairs = []
  let current = null
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim()
    const field = (label) => {
      const match = line.match(new RegExp('^' + label + ':\\s*(.+)$'))
      return match === null ? null : match[1].trim()
    }
    const syncId = field('sync_id')
    if (syncId !== null) {
      current = { syncId, sourceId: '', sourceTitle: '', targetId: '', targetTitle: '' }
      pairs.push(current)
      continue
    }
    if (current === null) continue
    const side = (label) => {
      const value = field(label)
      if (value === null) return null
      const cut = value.indexOf(' — ')
      return cut < 0 ? { id: value, title: '' } : { id: value.slice(0, cut).trim(), title: value.slice(cut + 3).trim() }
    }
    const source = side('source')
    if (source !== null) {
      current.sourceId = source.id
      current.sourceTitle = source.title
    }
    const target = side('target')
    if (target !== null) {
      current.targetId = target.id
      current.targetTitle = target.title
    }
  }
  return pairs.filter((pair) => pair.sourceId !== '' && pair.targetId !== '')
}
/** Где лежат лимиты, изменённые на вкладке: рядом с базой, а не в профиле. */
export function tidyLimitsPath() {
  return join(dirname(databasePath(readSharedConfig())), 'tidy-limits.json')
}

const clampNumber = (value, fallback, min, max) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.round(parsed)))
}

/** Действующие лимиты: файл вкладки поверх значений из конфига плагина. */
export function readTidyLimits(defaults) {
  const base = {
    notes: clampNumber(defaults?.notes, 20, 1, 100),
    passes: clampNumber(defaults?.passes, 3, 1, 50),
    judgePairs: 10
  }
  let raw
  try {
    raw = readFileSync(tidyLimitsPath(), 'utf8')
  } catch {
    return base
  }
  try {
    const parsed = JSON.parse(raw)
    return {
      notes: clampNumber(parsed?.notes, base.notes, 1, 100),
      passes: clampNumber(parsed?.passes, base.passes, 1, 50),
      judgePairs: clampNumber(parsed?.judgePairs, base.judgePairs, 1, 50)
    }
  } catch {
    return base
  }
}

/** Сохранить лимиты с вкладки: ошибка записи не скрывается, вкладка её покажет. */
export function writeTidyLimits(patch, defaults) {
  const current = readTidyLimits(defaults)
  const merged = {
    notes: clampNumber(patch?.notes, current.notes, 1, 100),
    passes: clampNumber(patch?.passes, current.passes, 1, 50),
    judgePairs: clampNumber(patch?.judgePairs, current.judgePairs, 1, 50)
  }
  mkdirSync(dirname(tidyLimitsPath()), { recursive: true })
  writeFileSync(tidyLimitsPath(), JSON.stringify(merged, null, 2) + '\n', 'utf8')
  return merged
}
export const name = 'dsh-engram-memory'

// Служба промпта — единственная незаменимая: без неё правила памяти до модели
// не доедут, а инъекция и запись теряют смысл. Требование в `inject` не
// выключает плагин там, где служба есть (она в базовой поставке), но без него
// `ctx.systemPrompt` молча не существует — проверено живьём. Остальное
// (`commands`, `llm`, `webServer`, `workspaceRegistry`) подключается
// необязательно через `ctx.inject`: в профиле без веб-сервера память обязана
// работать так же, а вкладка настроек там просто не нужна.
export const inject = ['systemPrompt']

/**
 * Правила памяти для модели. Это часть системного промпта, а не скилл:
 * скиллы из файловой системы в этой сборке не загружаются, а секция доходит
 * до модели всегда.
 */
const GUIDANCE = [
  'Память (engram) ведётся сама: нужные записи приходят в ход, ходы сохраняются в проект. Точный поиск — `mem_search`, запись — `mem_save` (`title` обязателен), не больше двух записей на задачу.',
  'Уровни (`scope`): `project` — этот воркспейс (сюда пишет автосохранение), `personal` — про пользователя, `global` — конвенции для любых проектов. `personal` и `global` видны везде; проект подставляется сам.',
  'Общий слой наполняешь только ты: в `global` — оформление README и коммитов, имена, стек, чего не делать в коде, повторяющиеся архитектурные решения; в `personal` — как пользователь предпочитает работать.',
  'Правка записи — `mem_update` (`id`; `expected_project` подставит прокладка, имя подскажет `mem_current_project`). Новое противоречит старому — правь запись, а не клади вторую. Пригодилось второй раз в проекте — подними правило в `global`.',
  'Пары с противоречиями отмечаются на вкладке «Память Engram». Разобрав пару, зафиксируй вердикт `mem_judge` (`judgment_id` вида `rel-…`; вердикты: `supersedes`, `conflicts_with`, `scoped`, `compatible`, `related`, `not_conflict`), устаревшую запись поправь через `mem_update`.',
  'Должно пережить чистку памяти — `mem_pin`.',
  'Закончив работу, сохрани вывод, а не пересказ хода: `What`/`Why`/`Where`/`Learned`, тип `pattern`, `decision` или `architecture`. Тема обновлялась много раз — сожми её в один вывод.',
  'Не сохраняй пересказ чата, приветствия, «делаю сейчас» и секреты (ключи, токены, пароли).'
].join('\n')

/** Тот же текст для проверок: правила читаются как данные, а не как код. */
export const GUIDANCE_TEXT = GUIDANCE

let createUserMessage = null
try {
  ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
} catch {
  createUserMessage = null
}

/**
 * Сообщение-инъекция. Собирается штатной фабрикой ядра, если она доступна:
 * сообщение должно быть полноценным user-сообщением с пометкой плагина,
 * иначе ядро отрисует его как реплику пользователя.
 */
function pluginMessage(text) {
  const source = { kind: SOURCE_KIND, form: 'memory-injection' }
  if (typeof createUserMessage === 'function') {
    return createUserMessage({ content: [{ type: 'text', text }], source })
  }
  return Object.freeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source })
}

/** Текст последнего настоящего сообщения пользователя: по нему строим запрос. */
function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.source?.kind !== 'user') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return null
}

/** Имя проекта: явный настройка → .engram/config.json → имя рабочего каталога. */
export function projectOf(cwd, configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  if (typeof cwd === 'string' && cwd !== '') {
    const configPath = join(cwd, '.engram', 'config.json')
    if (existsSync(configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
        const fromFile = parsed?.project ?? parsed?.name
        if (typeof fromFile === 'string' && fromFile.trim() !== '') return fromFile.trim()
      } catch {
        // Битый файл проекта не повод терять инъекцию: ниже возьмём имя каталога.
      }
    }
    const folder = basename(cwd)
    if (folder !== '') return folder
  }
  return null
}

/**
 * Где лежит engram. Первым идёт свой, из пакета: пакет самодостаточен и
 * не зависит от того, положил ли кто-то engram в приложение. Дальше — настройка,
 * потом копия MCP-сервера в харнессе (её версия может быть старше или новее).
 */
export function engramBinary(configured) {
  const candidates = []
  const here = typeof import.meta.dirname === 'string' ? import.meta.dirname : null
  if (here !== null) {
    candidates.push(join(here, '..', 'mcp', 'engram.exe'))
    candidates.push(join(here, '..', 'mcp', 'engram'))
  }
  if (typeof configured === 'string' && configured.trim() !== '') candidates.push(configured.trim())
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') {
    candidates.push(join(home, 'mcp', 'engram', 'package', 'engram.exe'))
    candidates.push(join(home, 'mcp', 'engram', 'package', 'engram'))
  }
  if (here !== null) {
    candidates.push(join(here, '..', 'engram.exe'))
    candidates.push(join(here, '..', 'vendor', 'engram-mcp', 'engram.exe'))
  }
  return candidates.find((path) => existsSync(path)) ?? null
}

/**
 * Окружение для CLI engram: тот же каталог данных, что читает плагин (иначе
 * запись уедет в другую базу), и выключенная проверка обновлений — запись
 * памяти не должна ходить в сеть.
 */
export function captureEnv(dataDir, base = process.env) {
  return { ...base, ENGRAM_DATA_DIR: dataDir, ENGRAM_NO_UPDATE_CHECK: '1' }
}

/**
 * Разбор аргументов команды `/memory-consolidate`: «черновик» (или `dry`) в любом
 * месте строки включает показ без записи, остальное — имя проекта. Пустой ввод —
 * все проекты базы: команда делает то же, что кнопка во вкладке.
 */
export function parseConsolidateInput(raw) {
  const text = String(raw ?? '').trim()
  const dryRun = /(^|\s)(dry|dry-run|черновик)(\s|$)/i.test(text)
  const project = text.replace(/(^|\s)(dry|dry-run|черновик)(\s|$)/gi, ' ').trim().toLowerCase()
  return { dryRun, project: project === '' ? null : project }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const settings = {
    budget: Number.isFinite(config.budget) ? Number(config.budget) : 1200,
    topK: Number.isFinite(config.topK) ? Number(config.topK) : 2,
    project: typeof config.project === 'string' ? config.project : '',
    capture: config.capture !== false,
    captureMinChars: Number.isFinite(config.captureMinChars) ? Number(config.captureMinChars) : 200,
    captureMaxChars: Number.isFinite(config.captureMaxChars) ? Number(config.captureMaxChars) : 2000,
    // Заголовок заметки: по нему её узнают в поиске и в подаче, поэтому он
    // длиннее строки-метки. Ограничение сверху, а не цель: режется по границе.
    captureTitleChars: Number.isFinite(config.captureTitleChars) ? Number(config.captureTitleChars) : 200,
    // Сколько дней заметка должна отлежаться усвоенной, прежде чем её можно
    // убрать из обращения: свежий вывод ещё может оказаться неполным.
    hygieneAfterDays: Number.isFinite(config.hygieneAfterDays) ? Number(config.hygieneAfterDays) : 30,
    // Бюджет списков внутри записи: пути и команды — машинный факт, который
    // заново не выдумать, поэтому они не должны пропадать из-за длинного итога.
    captureListChars: Number.isFinite(config.captureListChars) ? Number(config.captureListChars) : 600,
    // По умолчанию запоминаем и работу, и разбор: исследовательский ход потом
    // экономит работу не меньше правки. `captureRequireChange: true` оставляет
    // только ходы с изменениями.
    captureRequireChange: config.captureRequireChange === true,
    captureResearch: config.captureResearch !== false,
    captureReadMin: Number.isFinite(config.captureReadMin) ? Number(config.captureReadMin) : 3,
    captureType: typeof config.captureType === 'string' ? config.captureType : 'discovery',
    engramPath: typeof config.engramPath === 'string' ? config.engramPath : '',
    // Самодостаточность пакета: плагин сам раскладывает MCP-половину в харнесс и
    // сам объявляет сервер. `registerMcp: false` выключает оба шага.
    registerMcp: config.registerMcp !== false,
    harnessDir: typeof config.harnessDir === 'string' ? config.harnessDir : '',
    nodePath: typeof config.nodePath === 'string' ? config.nodePath : '',
    // Подсказка об обобщении: тема, которую запись обновляла много раз, — это
    // работа, которая тянется. Напоминание стоит символов, а вывод из памяти
    // потом искать не надо.
    consolidateHint: config.consolidateHint !== false,
    consolidateMinRevisions: Number.isFinite(config.consolidateMinRevisions) ? Number(config.consolidateMinRevisions) : 3,
    // Обобщение по команде и кнопке: сколько сырых заметок берём за проход,
    // сколько знаков отдаём модели, сколько ждём ответа и каким типом помечаем
    // вывод.
    consolidate: config.consolidate !== false,
    consolidateNotes: Number.isFinite(config.consolidateNotes) ? Number(config.consolidateNotes) : 20,
    consolidateInputChars: Number.isFinite(config.consolidateInputChars) ? Number(config.consolidateInputChars) : 12000,
    // Сколько знаков одной заметки видит модель на проходе: запрос и ключи идут
    // целиком, проза — началом и концом. Так цена прохода не зависит от длины
    // ответов в заметках, а пересказ середины модель всё равно не читает.
    consolidateNoteChars: Number.isFinite(config.consolidateNoteChars) ? Number(config.consolidateNoteChars) : 1400,
    // Сколько проходов делает одно нажатие: проход — это порция заметок, и за
    // каждый платит пользователь. Предел ограничивает цену за клик, остаток
    // обрабатывается следующим нажатием.
    consolidateMaxPasses: Number.isFinite(config.consolidateMaxPasses)
      ? Math.max(1, Math.min(50, Number(config.consolidateMaxPasses)))
      : 3,
    // Проход идёт вне разговора, его можно отменить и он не мешает работе —
    // поэтому предел времени щедрый: модели и каналы бывают медленными.
    consolidateTimeoutMs: Number.isFinite(config.consolidateTimeoutMs) ? Number(config.consolidateTimeoutMs) : 300000,
    consolidateType: typeof config.consolidateType === 'string' ? config.consolidateType : 'pattern',
    // Явная модель для обработки. Пусто — берём модель по умолчанию из настроек DSH.
    consolidateProvider: typeof config.consolidateProvider === 'string' ? config.consolidateProvider : '',
    consolidateModel: typeof config.consolidateModel === 'string' ? config.consolidateModel : ''
  }

  const manager = { path: null, db: null }
  const seenBySession = new Map()
  // Темы, уже записанные в этой сессии: работа запоминается один раз, а не на
  // каждом шаге. Между сессиями повтор безвреден — engram обновляет запись по
  // теме (проверено: три записи с одной темой дают одну строку, revision_count 3).
  const capturedBySession = new Map()
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`${name}: ${message}`)
    } catch {
      // Логирование не должно ломать ход.
    }
  }

  // Самодостаточность: свою копию MCP-половины раскладываем в харнесс. Как
  // объявлять сервер, решаем по менеджеру, который есть в этой версии DSH:
  // нативный (0.3+) получает запись через register() на время жизни плагина,
  // прежний — строку в своём mcp.json. Здесь только раскладка файлов.
  let mcpPreparation = null
  try {
    const here = typeof import.meta.dirname === 'string' ? import.meta.dirname : ''
    mcpPreparation = prepareMcp(settings, {
      log: (message) => ctx.logger?.info?.(`${name}: ${message}`),
      pluginDir: here === '' ? '' : join(here, '..')
    })
    if (mcpPreparation?.package?.action === 'locked') warn('MCP-половина обновится после остановки сервера engram')
  } catch (error) {
    warn(`подготовка MCP-половины не удалась: ${error.message}`)
  }

  // Обобщение памяти. Модель для прохода — та же модель харнесса: маршрут
  // берётся у агента, который получил команду, своих ключей плагин не заводит.
  // Проход не привязан к разговору, поэтому им же позже сможет управлять крон.
  //
  // Служба `llm` достаётся в своём скоупе: на голом контексте ядро её не даёт
  // («cannot get property "llm" without inject»), а объявлять её обязательной в
  // `inject` нельзя — без модели память обязана работать как прежде.
  let llmScope = null
  let completeOnce = null
  const complete = (messages, options) => {
    if (completeOnce === null) {
      completeOnce = createHostModel(llmScope ?? ctx, {
        defaultTimeoutMs: settings.consolidateTimeoutMs,
        log: (message) => ctx.logger?.info?.(`${name}: ${message}`)
      })
    }
    return completeOnce(messages, options)
  }
  const completeFor = (route) => (messages, options) => complete(messages, { ...options, route })

  /** Запись карточки тем же путём, что и автосохранение: через CLI engram. */
  const saveCard = (args) =>
    new Promise((resolve, reject) => {
      const binary = engramBinary(settings.engramPath)
      if (binary === null) {
        reject(new Error('engram не найден'))
        return
      }
      const dataDir = dirname(store()?.path ?? databasePath(readSharedConfig()))
      try {
        const child = spawn(binary, args, { windowsHide: true, stdio: 'ignore', env: captureEnv(dataDir) })
        child.on('error', reject)
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`engram завершился с кодом ${code}`))))
      } catch (error) {
        reject(error)
      }
    })

  /**
   * Обработка заметок: все проекты базы (или перечисленные) порциями, не больше
   * `consolidateMaxPasses` проходов за одно нажатие. Путь один и для кнопки во
   * вкладке, и для команды — расходиться им нельзя.
   */
  const runConsolidation = ({ projects, dryRun, route, signal, report }) =>
    consolidateAll({
      store: store(),
      projects,
      dryRun,
      signal,
      complete: completeFor(route),
      save: saveCard,
      limit: settings.consolidateNotes,
      maxChars: settings.consolidateInputChars,
      noteChars: settings.consolidateNoteChars,
      kind: settings.consolidateType,
      timeoutMs: settings.consolidateTimeoutMs,
      maxPasses: settings.consolidateMaxPasses,
      onProgress: report,
      log: (message) => ctx.logger?.info?.(`${name}: ${message}`)
    })

  // Лимиты обработки, изменённые на вкладке, живут рядом с базой: конфиг плагина
  // правит установщик, а человеку нужен способ менять порцию без правки профиля.
  let limits = readTidyLimits({ notes: settings.consolidateNotes, passes: settings.consolidateMaxPasses })

  /** Запись одной заметки по её sync-идентификатору: пары связей ссылаются на них. */
  const noteBySync = (syncId) => {
    const db = store()
    if (db === null || typeof syncId !== 'string' || syncId === '') return null
    try {
      const row = db.prepare('SELECT id, title, content, project FROM observations WHERE sync_id = ? AND deleted_at IS NULL').get(syncId)
      return row ?? null
    } catch {
      return null
    }
  }

  /**
   * Вызов MCP-инструмента движка. Нужен для разбора пар: `mem_judge` живёт только
   * в MCP, в командной строке его нет. Аргументы проверяет сам движок, поэтому
   * словарь вердиктов здесь не дублируется.
   */
  const callMcpTool = (tool, args, { signal } = {}) =>
    new Promise((resolve) => {
      const binary = engramBinary(settings.engramPath)
      if (binary === null) {
        resolve({ ok: false, error: 'engram не найден' })
        return
      }
      const dataDir = dirname(store()?.path ?? databasePath(readSharedConfig()))
      let child
      try {
        child = spawn(binary, ['mcp', `--tools=${tool}`], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: captureEnv(dataDir)
        })
      } catch (error) {
        resolve({ ok: false, error: error?.message ?? String(error) })
        return
      }
      let buffer = ''
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener?.('abort', stop)
        try { child.kill() } catch {}
        resolve(value)
      }
      const stop = () => finish({ ok: false, error: 'отменено' })
      signal?.addEventListener?.('abort', stop, { once: true })
      const send = (message) => {
        try { child.stdin.write(JSON.stringify(message) + '\n') } catch (error) { finish({ ok: false, error: error?.message ?? String(error) }) }
      }
      child.stdout?.on('data', (chunk) => {
        buffer += chunk.toString()
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line === '') continue
          let message
          try { message = JSON.parse(line) } catch { continue }
          if (message?.id === 1) {
            send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } })
            continue
          }
          if (message?.id !== 2) continue
          const text = message.result?.content?.[0]?.text ?? ''
          if (message.result?.isError === true) finish({ ok: false, error: text })
          else finish({ ok: true, text })
        }
      })
      child.on('error', (error) => finish({ ok: false, error: error.message }))
      child.on('close', (code) => finish({ ok: false, error: `движок закрылся с кодом ${code}` }))
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name, version: '0.2.3' } }
      })
    })

  /** Пары, отмеченные движком и ждущие вердикта. */
  const pendingPairs = async (limit, { signal } = {}) => {
    const result = await runEngramCapture(['conflicts', 'list', '--all', '--status', 'pending', '--limit', String(limit)], { signal })
    if (!result.ok) return { ok: false, error: result.error ?? 'движок не ответил', pairs: [] }
    return { ok: true, pairs: parsePendingPairs(result.out) }
  }

  /** Сколько пар ждёт вердикта и сколько заметок пора убирать — для строки на вкладке. */
  const tidyCounts = () => {
    const db = store()
    let pending = 0
    try {
      const row = db.prepare("SELECT COUNT(*) AS n FROM memory_relations WHERE judgment_status = 'pending'").get()
      pending = Number(row?.n ?? 0)
    } catch {
      pending = 0
    }
    let stale = 0
    try {
      stale = compactableNotes(db, { days: settings.hygieneAfterDays }).length
    } catch {
      stale = 0
    }
    return { pending, stale }
  }
  // Команду объявляет сам плагин: интерфейс показывает её в списке команд вместе
  // со описанием. Основной путь для человека — вкладка настроек, команда остаётся
  // для тех, кто привык работать строкой.
  /**
   * Один вызов CLI engram. Служебная уборка идёт тем же путём, что
   * автосохранение: тот же engram, тот же каталог данных.
   */
  const runEngram = (args, { signal } = {}) =>
    new Promise((resolve) => {
      const binary = engramBinary(settings.engramPath)
      if (binary === null) {
        resolve({ ok: false, error: 'engram не найден' })
        return
      }
      const handle = store()
      const dataDir = dirname(handle?.path ?? databasePath(readSharedConfig()))
      let child
      try {
        child = spawn(binary, args, { windowsHide: true, stdio: 'ignore', env: captureEnv(dataDir) })
      } catch (error) {
        resolve({ ok: false, error: error?.message ?? String(error) })
        return
      }
      const stop = () => child.kill()
      signal?.addEventListener?.('abort', stop, { once: true })
      child.on('error', (error) => {
        signal?.removeEventListener?.('abort', stop)
        resolve({ ok: false, error: error.message })
      })
      child.on('close', (code) => {
        signal?.removeEventListener?.('abort', stop)
        resolve({ ok: code === 0, code })
      })
    })

  /** Тот же запуск, но с выводом: `conflicts scan` отвечает цифрами, а не кодом возврата. */
  const runEngramCapture = (args, { signal } = {}) =>
    new Promise((resolve) => {
      const binary = engramBinary(settings.engramPath)
      if (binary === null) {
        resolve({ ok: false, error: 'engram не найден', out: '' })
        return
      }
      const handle = store()
      const dataDir = dirname(handle?.path ?? databasePath(readSharedConfig()))
      let child
      try {
        child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: captureEnv(dataDir) })
      } catch (error) {
        resolve({ ok: false, error: error?.message ?? String(error), out: '' })
        return
      }
      let out = ''
      let err = ''
      child.stdout?.on('data', (chunk) => { out += chunk.toString() })
      child.stderr?.on('data', (chunk) => { err += chunk.toString() })
      const stop = () => child.kill()
      signal?.addEventListener?.('abort', stop, { once: true })
      child.on('error', (error) => {
        signal?.removeEventListener?.('abort', stop)
        resolve({ ok: false, error: error.message, out })
      })
      child.on('close', (code) => {
        signal?.removeEventListener?.('abort', stop)
        resolve({ ok: code === 0, code, out, error: code === 0 ? null : (err.trim() || out.trim()) })
      })
    })

  /** Отчёт по базе словами: ничего не меняет, считает по тем же правилам, что уборка. */
  const hygieneText = () => {
    const report = hygieneReport(store(), { days: settings.hygieneAfterDays })
    const oldest = report.oldestQueuedAt === null ? '' : `, самая старая ${String(report.oldestQueuedAt).slice(0, 10)}`
    return [
      `Записей в базе: ${report.total} — заметок в обращении ${report.raw}, уже убрано из поиска ${report.removed}`,
      `Сведены в выводы: ${report.consumed}`,
      `Ждут сведения в выводы: ${report.queued}${oldest}`,
      `Помечено вручную: ${report.pinned}, в общем слое: ${report.shared}, дублей: ${report.duplicates}`,
      `Связей между записями: ${report.relations.total} — заменено новыми ${report.relations.supersedes}, ждут разбора ${report.relations.pending}, противоречий ${report.relations.contradicts}`,
      `Можно убрать из обращения (сведены в выводы и старше ${report.days} дней): ${report.compactable}`,
      'Плагин не удаляет ничего сам: уборка — командой /memory-cleanup, и это мягкое удаление.'
    ].join('\n')
  }

  const registerCommands = (commands) => {
    if (typeof commands?.register !== 'function') return
    try {
      const disposeHygiene = commands.register({
        name: 'memory-hygiene',
        description: 'Показать состояние памяти: что сведено в выводы, что ждёт сведения, что дублируется',
        input: { hint: 'аргументов не нужно' },
        handler: async () => ({ kind: 'success', text: hygieneText() })
      })
      // Противоречия ищет сам движок: текстовый скан по базе FTS5 дешёвый и локальный.
      // Накладывает только pending-связи — разбор остаётся за моделью (`mem_judge`,
      // `mem_compare`) или за человеком в панели, записи скан не меняет.
      const disposeConflicts = commands.register({
        name: 'memory-conflicts',
        description: 'Найти противоречия между записями памяти: текстовый скан движка, только новые пары (записи не меняются)',
        input: { hint: 'аргументов не нужно; разбор пар — дальше в разговоре или в панели' },
        handler: async (invocation) => {
          const started = Date.now()
          const result = await runEngramCapture(['conflicts', 'scan', '--all', '--limit', '100', '--apply'], {
            signal: invocation?.signal
          })
          if (!result.ok) {
            const reason = (result.error ?? '').split('\n')[0] || 'движок не ответил'
            return { kind: 'error', text: `Скан противоречий не прошёл: ${reason}` }
          }
          const number = (label) => {
            const match = result.out.match(new RegExp(label + '\\s*:\\s*(\\d+)'))
            return match ? Number(match[1]) : null
          }
          const inspected = number('inspected')
          const candidates = number('candidates_found')
          const inserted = number('inserted')
          const seconds = ((Date.now() - started) / 1000).toFixed(1)
          if (inserted === null) {
            return { kind: 'success', text: `Скан прошёл за ${seconds} с, но движок не назвал цифры:\n${result.out.trim()}` }
          }
          if (inserted === 0) {
            return {
              kind: 'success',
              text: `Проверено записей: ${inspected ?? '?'} — новых противоречий нет (${seconds} с).`
            }
          }
          return {
            kind: 'success',
            text: [
              `Проверено записей: ${inspected ?? '?'} — кандидатов ${candidates ?? '?'}, новых пар ${inserted} (${seconds} с).`,
              'Эти пары только отмечены: записи не тронуты. Попросите разобрать их в разговоре — модель прочитает обе записи и зафиксирует вывод (`mem_judge`), либо посмотрите в панели.',
              'Полуавтоматический разбор движком (`--semantic`) требует установленного CLI claude или opencode — в этой поставке их нет, поэтому скан текстовый.'
            ].join('\n')
          }
        }
      })
      const disposeCleanup = commands.register({
        name: 'memory-cleanup',
        description: `Убрать из обращения заметки, которые уже сведены в выводы и старше ${settings.hygieneAfterDays} дней (мягко: строки остаются в базе)`,
        input: { hint: 'аргументов не нужно; знание остаётся в выводе-карточке, которая ссылается на заметку' },
        handler: async (invocation) => {
          const stale = compactableNotes(store(), { days: settings.hygieneAfterDays })
          if (stale.length === 0) {
            return { kind: 'success', text: `Убирать нечего: усвоенных заметок старше ${settings.hygieneAfterDays} дней нет.` }
          }
          const failed = []
          let done = 0
          for (const note of stale) {
            if (invocation?.signal?.aborted) break
            const result = await runEngram(removeArgs(note.id), { signal: invocation?.signal })
            if (result.ok) done += 1
            else failed.push(`#${note.id} (${result.error ?? `код ${result.code}`})`)
          }
          const head = `Убрано из обращения: ${done} из ${stale.length} — знание осталось в выводах, на которые они ссылаются.`
          return failed.length === 0
            ? { kind: 'success', text: head }
            : { kind: 'error', text: `${head}\nНе получилось: ${failed.join(', ')}` }
        }
      })
      ctx.on('dispose', () => {
        disposeHygiene?.()
        disposeCleanup?.()
        disposeConflicts?.()
      })
    } catch (error) {
      warn(`команды гигиены объявить не удалось: ${error.message}`)
    }
    registerCommand(commands)
  }

  const registerCommand = (commands) => {
    if (!settings.consolidate || typeof commands?.register !== 'function') return
    try {
      const disposeCommand = commands.register({
        name: 'memory-consolidate',
        description: 'Обработать заметки: свести сырые заметки проектов в карточки-выводы со ссылками на источники',
        input: { hint: 'пусто — все проекты порциями; имя проекта — только он; «черновик» — показать вывод, ничего не записывая' },
        handler: async (invocation) => {
          const { dryRun, project } = parseConsolidateInput(invocation?.rawInput)
          const route = processingRoute()
          if (route === undefined) {
            return { kind: 'error', text: 'Не выбрана модель: укажите модель по умолчанию в настройках DSH — ею обрабатываются заметки.' }
          }
          const projects = project === null ? null : [project]
          if (scopeStatistics(store(), { projects }).unprocessed === 0) {
            return {
              kind: 'success',
              text: project === null ? 'Обрабатывать нечего: несведённых заметок нет.' : `В проекте ${project} несведённых заметок нет.`
            }
          }
          try {
            const result = await runConsolidation({ projects, dryRun, route, signal: invocation?.signal })
            return { kind: 'success', text: renderRunReport(result) }
          } catch (error) {
            return { kind: 'error', text: `Обработать заметки не удалось: ${error?.message ?? error}` }
          }
        }
      })
      ctx.on('dispose', () => disposeCommand?.())
    } catch (error) {
      warn(`команду объявить не удалось: ${error.message}`)
    }
  }

  // ── вкладка настроек ───────────────────────────────────────────────────────
  // Клиентской половине нужны три вещи: сколько заметок не обработано, кнопка
  // запуска и состояние подключения MCP. Всё считает хост — база у него под рукой.

  const pluginDir = typeof import.meta.dirname === 'string' ? join(import.meta.dirname, '..') : ''

  /** Живое состояние сервера у менеджера MCP: служба необязательна. */
  let mcpManagerService = null
  /** Нативная регистрация (DSH 0.3+): сервер живёт, пока жив плагин. */
  const mcpNative = { registered: false, configured: false, dispose: null, error: '' }

  /** Менеджер 0.3: register(name, entry) + list(), без прежних registerServer/getStatus. */
  const isNativeMcpManager = (service) => Boolean(service)
    && typeof service.register === 'function'
    && typeof service.list === 'function'
    && typeof service.registerServer !== 'function'
    && typeof service.getStatus !== 'function'

  const registerNativeMcp = (service) => {
    if (mcpPreparation?.entry === undefined || service === null) return
    try {
      const dispose = service.register(MCP_NAME, mcpPreparation.entry)
      mcpNative.registered = true
      mcpNative.dispose = typeof dispose === 'function' ? dispose : null
      mcpNative.error = ''
      ctx.on?.('dispose', () => {
        try {
          mcpNative.dispose?.()
        } catch {
          // снятие регистрации не должно ломать остановку плагина
        }
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      // Строка в профиле с тем же именем уже объявляет сервер — не дублируем.
      if (/already configured or registered/i.test(message)) {
        mcpNative.configured = true
        mcpNative.error = ''
        return
      }
      mcpNative.error = message
      warn(`MCP-сервер не зарегистрирован: ${message}`)
    }
  }

  /** Состояние подключения MCP: объявлен ли сервер, какая копия бинаря в харнессе и жива ли связь. */
  const mcpStatus = () => {
    const empty = { declared: false, harnessVersion: null, packageVersion: null, needsRestart: false, status: null, tools: null, error: null }
    try {
      const harness = harnessDir(settings)
      if (harness === null) return empty
      let declared = mcpNative.registered || mcpNative.configured
      // Прежний менеджер держит список в своём файле; нативный — в list(), и
      // туда же попадает строка профиля, если сервер объявлен не плагином.
      if (!declared) {
        const configPath = managerStorePath(harness)
        if (existsSync(configPath)) {
          try {
            const document = JSON.parse(readFileSync(configPath, 'utf8'))
            declared = (Array.isArray(document.servers) ? document.servers : []).some((server) => server?.name === MCP_NAME)
          } catch {
            declared = false
          }
        }
      }
      // Строка в списке и работающий сервер — разные вещи: путь к узлу в записи
      // мог устареть, и тогда сервер не поднимается, а вкладка бодро говорит
      // «подключён». Живое состояние спрашиваем у менеджера MCP; службы нет —
      // остаётся только факт объявления, как раньше.
      let live = null
      try {
        if (isNativeMcpManager(mcpManagerService) && typeof mcpManagerService.list === 'function') {
          const view = mcpManagerService.list().find((item) => item?.name === MCP_NAME) ?? null
          if (view !== null) {
            declared = true
            const state = view.status?.state
            live = {
              status: typeof state === 'string' ? state : (view.configured === true ? 'configured' : 'registered'),
              tools: Array.isArray(view.status?.tools) ? view.status.tools.length : undefined,
              error: typeof view.status?.error === 'string' ? view.status.error : undefined
            }
          }
        } else {
          live = mcpManagerService?.getStatus?.(MCP_NAME) ?? null
        }
      } catch (error) {
        warn(`состояние MCP у менеджера не прочитано: ${error.message}`)
      }
      const harnessVersion = mcpVersion(join(harness, 'mcp', MCP_NAME, 'package'))
      const packageVersion = mcpVersion(bundledMcpDir(pluginDir))
      return {
        declared,
        status: typeof live?.status === 'string' ? live.status : null,
        tools: Array.isArray(live?.tools) ? live.tools.length : null,
        error: typeof live?.error === 'string' && live.error.trim() !== '' ? live.error.trim() : null,
        harnessVersion,
        packageVersion,
        needsRestart: harnessVersion !== null && packageVersion !== null && harnessVersion !== packageVersion
      }
    } catch (error) {
      warn(`состояние MCP не прочитано: ${error.message}`)
      return empty
    }
  }

  // Воркспейс, где сейчас идёт работа: им подписывается и вкладка, и снимок для
  // прокладки MCP — она берёт отсюда проект, когда модель его не назвала.
  let lastWorkspace = ''
  let lastSavedProject = ''
  let defaultSelection = () => undefined

  /**
   * Модель обработки: настройка плагина → модель по умолчанию из настроек DSH.
   * Модель разговора здесь не участвует: вкладка и команда живут вне сессии.
   */
  const processingRoute = () =>
    resolveRoute({
      override: { provider: settings.consolidateProvider, model: settings.consolidateModel },
      defaultSelection: defaultSelection()
    })

  // ── модели для вкладки ────────────────────────────────────────────────────
  // Список спрашиваем у службы llm и держим в кэше: перечисление ходит к
  // провайдерам, а вкладка опрашивает состояние часто. Выбор модели обработки
  // пишем в настройку DSH «модель по умолчанию» — это тот же выбор, которым
  // DSH отвечает в разговоре, отдельного списка моделей у плагина нет.
  let defaultModelService = null
  let modelCache = { at: 0, list: [] }

  const withTimeout = (work, ms) =>
    Promise.race([work, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])

  const modelOptions = async () => {
    // Службу берём в её скоупе (см. `inject` ниже): с голого контекста её не достать.
    const service = llmScope === null ? null : llmScope.llm
    if (service === null || service === undefined) return []
    if (modelCache.list.length > 0 && Date.now() - modelCache.at < 600000) return modelCache.list
    const list = []
    try {
      const providers = await withTimeout(Promise.resolve(service.listProviders()), 3000)
      for (const entry of Array.isArray(providers) ? providers : []) {
        const provider = typeof entry === 'string' ? entry : (entry?.provider ?? entry?.id ?? entry?.name)
        if (typeof provider !== 'string' || provider === '') continue
        try {
          const models = await withTimeout(Promise.resolve(service.listModels(provider)), 3000)
          for (const model of Array.isArray(models) ? models : []) {
            if (typeof model?.id !== 'string' || model.id === '') continue
            list.push({ provider, model: model.id })
          }
        } catch (error) {
          warn(`модели провайдера ${provider} не прочитаны: ${error.message}`)
        }
      }
    } catch (error) {
      warn(`список моделей не прочитан: ${error.message}`)
    }
    if (list.length > 0) modelCache = { at: Date.now(), list }
    return list
  }

  /** Тело POST-запроса как объект: пустое, битое или отсутствующее тело — пустой объект. */
  const readJsonBody = (req) => {
    if (typeof req?.on !== 'function') return Promise.resolve({})
    return new Promise((resolve) => {
      let text = ''
      req.on('data', (chunk) => {
        text += chunk
      })
      req.on('end', () => {
        if (text.trim() === '') {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(text))
        } catch {
          resolve({})
        }
      })
      req.on('error', () => resolve({}))
    })
  }

  /** Что показывает вкладка: очередь по проектам, модель обработки, цена и состояние прохода. */
  const panelState = async () => {
    const db = store()
    const stats = scopeStatistics(db)
    const pending = stats.projects
      .filter((bucket) => bucket.unprocessed > 0)
      .sort((left, right) => right.unprocessed - left.unprocessed)
    const route = processingRoute()
    const current = job.status()
    const counts = tidyCounts()
    return {
      projects: pending,
      notes: {
        total: stats.total,
        processed: stats.processed,
        unprocessed: stats.unprocessed,
        cards: stats.cards,
        bar: stats.bar
      },
      tidy: {
        ...counts,
        limits,
        days: settings.hygieneAfterDays
      },
      estimate: current.running
        ? null
        : {
            ...estimateRun({
              store: db,
              projects: pending.map((bucket) => bucket.project),
              limit: limits.notes,
              maxChars: settings.consolidateInputChars,
              maxPasses: limits.passes
            }),
            judge: {
              pairs: Math.min(counts.pending, limits.judgePairs),
              tokens: Math.min(counts.pending, limits.judgePairs) * 1700
            }
          },
      model: route === undefined ? null : { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort ?? null },
      mcp: mcpStatus(),
      job: current
    }
  }

  /** Вердикт модели по паре: одна JSON-строка, разбор терпимый к обёрткам. */
  const askVerdict = async ({ source, target, route, signal }) => {
    const cut = (value, limit) => {
      const text = String(value ?? '')
      return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
    }
    const messages = [
      {
        role: 'system',
        content: [
          'Сравни две записи памяти одного проекта и реши, спорят ли они.',
          'Ответь одной строкой JSON без пояснений:',
          '{"relation":"...","retire":"source|target|none","reason":"кратко","confidence":0.0}',
          'relation — одно из related, compatible, scoped, conflicts_with, supersedes, not_conflict.',
          'supersedes — одна запись заменяет другую (новая отменяет старую); conflicts_with — обе верны, но несовместимы;',
          'scoped — верны в разных условиях; not_conflict — про разное. retire — какая запись устарела и должна уйти из обращения.',
          'Сомневаешься — not_conflict и retire none.'
        ].join(' '),
      },
      {
        role: 'user',
        content: [
          `Запись A (source): ${cut(source?.title, 200)}`,
          cut(source?.content, 1400),
          '',
          `Запись B (target): ${cut(target?.title, 200)}`,
          cut(target?.content, 1400)
        ].join('\n'),
      }
    ]
    let answer
    try {
      answer = await completeFor(route)(messages, { signal })
    } catch (error) {
      ctx.logger?.info?.(`${name}: вердикт по паре не получен — ${error?.message ?? error}`)
      return null
    }
    const text = String(answer?.text ?? answer ?? '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    let parsed
    try {
      parsed = JSON.parse(text.slice(start, end + 1))
    } catch {
      return null
    }
    const allowed = ['related', 'compatible', 'scoped', 'conflicts_with', 'supersedes', 'not_conflict']
    const relation = String(parsed?.relation ?? '').toLowerCase()
    if (!allowed.includes(relation)) return null
    const retire = ['source', 'target'].includes(String(parsed?.retire ?? '').toLowerCase())
      ? String(parsed.retire).toLowerCase()
      : (relation === 'supersedes' || relation === 'conflicts_with' ? 'none' : 'none')
    const confidence = Number(parsed?.confidence)
    return {
      relation,
      retire,
      reason: typeof parsed?.reason === 'string' && parsed.reason.trim() !== '' ? parsed.reason.trim() : 'без пояснения',
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5
    }
  }

  /**
   * Один проход «навести порядок»: убрать усвоенное, свести заметки, найти пары,
   * разобрать их моделью. Кнопка вкладки и есть этот проход — отдельных действий нет.
   */
  const runTidy = async ({ projects, route, signal, report }) => {
    const summary = { retired: 0, noted: 0, cards: 0, judged: 0, marked: 0, pairsLeft: 0, stageStopped: null }
    const say = (patch) => report({ stageTotal: 4, ...patch })
    const stopped = () => (signal?.aborted === true ? 'cancelled' : null)

    say({ stage: 1, stageText: 'убираю усвоенные заметки' })
    let stale = []
    try {
      stale = compactableNotes(store(), { days: settings.hygieneAfterDays })
    } catch {
      stale = []
    }
    for (const note of stale) {
      if (stopped() !== null) break
      const result = await runEngram(removeArgs(note.id), { signal })
      if (result.ok) summary.retired += 1
    }
    if (stopped() !== null) return { status: 'cancelled', ...summary }

    say({ stage: 2, stageText: 'свожу заметки в карточки' })
    let consolidated = { status: 'empty', notes: 0, cards: [], saved: [] }
    if (route !== undefined) {
      consolidated = await runConsolidation({
        projects,
        dryRun: false,
        route,
        signal,
        report: (patch) => say({ stage: 2, ...patch })
      })
    }
    summary.noted = Number(consolidated.notes ?? 0)
    summary.cards = Array.isArray(consolidated.cards) ? consolidated.cards.length : 0
    if (stopped() !== null) return { status: 'cancelled', ...summary }

    say({ stage: 3, stageText: 'ищу противоречия' })
    const scope = Array.isArray(projects) && projects.length === 1 ? ['--project', projects[0]] : ['--all']
    const scan = await runEngramCapture(['conflicts', 'scan', ...scope, '--limit', '100', '--apply'], { signal })
    if (scan.ok) {
      const match = scan.out.match(/inserted:\s*(\d+)/)
      summary.marked = match === null ? 0 : Number(match[1])
    }
    if (stopped() !== null) return { status: 'cancelled', ...summary }

    say({ stage: 4, stageText: 'разбираю отмеченные пары' })
    if (route !== undefined) {
      const list = await pendingPairs(limits.judgePairs, { signal })
      for (const pair of list.pairs ?? []) {
        if (stopped() !== null) break
        const source = noteBySync(pair.sourceId)
        const target = noteBySync(pair.targetId)
        if (source === null || target === null) continue
        const verdict = await askVerdict({ source, target, route, signal })
        if (verdict === null) continue
        const judged = await callMcpTool(
          'mem_judge',
          { judgment_id: pair.syncId, relation: verdict.relation, reason: verdict.reason, confidence: verdict.confidence },
          { signal }
        )
        if (!judged.ok) continue
        summary.judged += 1
        const retire = verdict.retire === 'source' ? source : verdict.retire === 'target' ? target : null
        if (retire !== null) {
          const result = await runEngram(removeArgs(retire.id), { signal })
          if (result.ok) summary.retired += 1
        }
      }
      const after = await pendingPairs(limits.judgePairs, { signal })
      summary.pairsLeft = (after.pairs ?? []).length
    }
    summary.stageStopped = stopped()
    return {
      status: summary.stageStopped === 'cancelled' ? 'cancelled' : 'ok',
      notes: summary.noted,
      cards: summary.cards,
      saved: Array.isArray(consolidated.saved) ? consolidated.saved : [],
      ...summary
    }
  }

  /** Отчёт после кнопки: по шагам, без обещаний. */
  const renderTidyReport = (result) => {
    const plural = (count, one, few, many) => {
      const tail = count % 100
      if (tail >= 11 && tail <= 14) return many
      const last = count % 10
      if (last === 1) return one
      if (last >= 2 && last <= 4) return few
      return many
    }
    const lines = []
    lines.push(`Сведено заметок: ${result.noted ?? 0} → карточек ${result.cards ?? 0}.` + ((result.cards ?? 0) === 0 ? ' Новых выводов не появилось: либо всё сведено, либо модель не предложила карточку.' : ''))
    lines.push(`Убрано из обращения: ${result.retired ?? 0} ${plural(result.retired ?? 0, 'заметка', 'заметки', 'заметок')}. Знание осталось в выводах и карточках.`)
    lines.push(`Отмечено пар с противоречиями: ${result.marked ?? 0}; разобрано моделью: ${result.judged ?? 0}.`
      + (result.pairsLeft > 0 ? ` Осталось на разбор: ${result.pairsLeft} — нажмите ещё раз.` : ''))
    if (result.stageStopped === 'cancelled') lines.push('Остановлено нажатием «Отменить»: сделанное сохранено.')
    return lines.join('\n')
  }
  // Общий проход по проектам и три способа его запустить (кнопка, команда, позже
  // крон). Интерфейс не держит запрос открытым: проход ждёт модель, а состояние
  // он опрашивает — поэтому минута ожидания не выглядит зависанием.
  const job = createJob(
    async (signal, report, projects) => {
      const route = processingRoute()
      const result = await runTidy({ projects: projects ?? null, route, signal, report })
      return { ...result, report: renderTidyReport(result) }
    },
    { log: (message) => ctx.logger?.info?.(`${name}: ${message}`) }
  )

  const registerRoutes = (webServer) => {
    if (typeof webServer?.register !== 'function') return
    const disposers = [
      webServer.register({ kind: 'exact', path: '/engram-memory/state', handler: stateHandler(panelState) }),
      webServer.register({
        kind: 'exact',
        path: '/engram-memory/run',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'нужен POST' })
            return
          }
          // Сужение до одного проекта — необязательное: без параметра кнопка
          // закрывает всё, что есть в базе.
          const url = new URL(req.url, 'http://localhost')
          const project = (url.searchParams.get('project') ?? '').trim()
          const started = await job.start(project === '' ? null : [project])
          sendJson(res, started.started ? 202 : 409, { ok: true, ...started })
        }
      }),
      webServer.register({
        kind: 'exact',
        path: '/engram-memory/models',
        handler: async (req, res) => {
          sendJson(res, 200, { ok: true, models: await modelOptions(), current: processingRoute() ?? null })
        }
      }),
      webServer.register({
        kind: 'exact',
        path: '/engram-memory/model',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'нужен POST' })
            return
          }
          const body = await readJsonBody(req)
          const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
          const model = typeof body?.model === 'string' ? body.model.trim() : ''
          if (provider === '' || model === '') {
            sendJson(res, 400, { ok: false, error: 'нужны provider и model' })
            return
          }
          if (defaultModelService === null) {
            sendJson(res, 409, { ok: false, error: 'настройки DSH недоступны: модель не сохранить' })
            return
          }
          try {
            // Остальные поля выбора (усилие рассуждений и прочее) оставляем как были.
            let current = undefined
            try {
              current = defaultModelService.currentSelection()
            } catch {
              current = undefined
            }
            await defaultModelService.saveSelection({ ...(current ?? {}), provider, model })
            modelCache = { at: 0, list: [] }
            sendJson(res, 200, { ok: true, model: { provider, model } })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: `модель не сохранена: ${error?.message ?? error}` })
          }
        }
      }),
      webServer.register({
        kind: 'exact',
        path: '/engram-memory/limits',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 200, { ok: true, limits })
            return
          }
          const body = await readJsonBody(req)
          try {
            limits = writeTidyLimits(body, { notes: settings.consolidateNotes, passes: settings.consolidateMaxPasses })
            sendJson(res, 200, { ok: true, limits })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: `лимиты не сохранены: ${error?.message ?? error}` })
          }
        }
      }),      webServer.register({
        kind: 'exact',
        path: '/engram-memory/cancel',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'нужен POST' })
            return
          }
          sendJson(res, 200, { ok: true, ...job.cancel() })
        }
      })
    ]
    ctx.on?.('dispose', () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          // Снятие маршрута не должно ломать остановку плагина.
        }
      }
    })
  }

  // Необязательные службы: в профиле без них память работает как прежде, просто
  // без вкладки и без команды. Обязательный список `inject` из-за них не трогаем.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands', 'llm'], (injected) => {
      llmScope = injected
      registerCommands(injected.commands)
    })
    ctx.inject(['webServer'], (injected) => registerRoutes(injected.webServer))
    // Менеджер MCP — источник правды о том, жива ли связь с сервером: по его
    // состоянию вкладка отличает «объявлен» от «работает». Нативному отдаём
    // сервер на время жизни плагина, прежнему — строку в его файл.
    ctx.inject(['mcpManager'], (injected) => {
      mcpManagerService = injected.mcpManager ?? null
      if (mcpManagerService !== null && isNativeMcpManager(mcpManagerService)) {
        registerNativeMcp(mcpManagerService)
        return
      }
      if (mcpManagerService !== null && mcpPreparation?.runner !== undefined && mcpPreparation?.shimPath !== undefined) {
        try {
          const result = ensureMcpServer(mcpPreparation.harness, {
            runner: mcpPreparation.runner,
            shimPath: mcpPreparation.shimPath,
            log: (message) => ctx.logger?.info?.(`${name}: ${message}`)
          })
          if (result?.action === 'added') warn('MCP-сервер объявлен заново — понадобится перезапуск десктопа')
        } catch (error) {
          warn(`MCP-сервер не объявлен: ${error.message}`)
        }
      }
    })
    // Модель по умолчанию из настроек DSH — тот же выбор, что виден в разделе
    // «Модели». Вкладка живёт вне разговора, поэтому берёт модель отсюда.
    ctx.inject(['agentDefaultModel'], (injected) => {
      defaultModelService = injected.agentDefaultModel ?? null
      defaultSelection = () => {
        try {
          return injected.agentDefaultModel.currentSelection()
        } catch (error) {
          warn(`модель по умолчанию не прочитана: ${error.message}`)
          return undefined
        }
      }
    })
  } else {
    registerCommands(ctx.commands)
    if (ctx.webServer) registerRoutes(ctx.webServer)
  }

  const store = () => {
    const path = databasePath(readSharedConfig())
    if (manager.db !== null && manager.path === path) return manager.db
    try {
      manager.db?.close?.()
    } catch {
      // Закрытие старого стора не критично.
    }
    manager.path = path
    manager.db = openStore(path)
    return manager.db
  }

  const seen = (sessionId) => {
    let set = seenBySession.get(sessionId)
    if (set === undefined) {
      set = new Set()
      seenBySession.set(sessionId, set)
      if (seenBySession.size > 200) {
        const oldest = seenBySession.keys().next().value
        seenBySession.delete(oldest)
      }
    }
    return set
  }

  /** Темы, уже записанные в этой сессии. */
  const capturedTopics = (sessionId) => {
    let set = capturedBySession.get(sessionId)
    if (set === undefined) {
      set = new Set()
      capturedBySession.set(sessionId, set)
      if (capturedBySession.size > 200) {
        const oldest = capturedBySession.keys().next().value
        capturedBySession.delete(oldest)
      }
    }
    return set
  }

  /**
   * Имя проекта для записи и поиска. Явные настройки уважаем как есть; иначе
   * берём имя, которым engram зовёт этот рабочий каталог (так его зовут
   * инструменты MCP), и лишь затем имя папки. Регистр не важен: engram хранит
   * проекты в нижнем.
   */
  const projectFor = (cwd, db) => {
    const fallback = projectOf(cwd, settings.project)
    if (fallback === null) return null
    return (settings.project.trim() !== '' ? fallback : projectFromSessions(db, cwd) ?? fallback).toLowerCase()
  }

  /**
   * Что нужно обеим половинам: история хода, проект и открытая база.
   * Пока это не собралось — ход идёт как есть.
   */
  const stepContext = ({ agent }, decision) => {
    if (decision === undefined || decision === null || decision.kind !== 'enter') return null
    const messages = Array.isArray(decision.messages) ? decision.messages : null
    if (messages === null || messages.length === 0) return null
    const header = agent?.session?.header
    if (header?.origin === 'subagent') return null

    // Вкладка настроек открывается вне разговора, поэтому рабочий каталог
    // запоминаем здесь: это единственное место, где он виден.
    if (typeof header?.cwd === 'string' && header.cwd !== '') lastWorkspace = header.cwd

    const sessionId = typeof header?.id === 'string' && header.id !== '' ? header.id : 'unknown'
    const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
    const db = store()
    if (db === null) return null
    const project = projectFor(cwd, db)
    if (project === null) return null

    return { messages, sessionId, cwd, project, db }
  }

  /**
   * Автосохранение хода. Числа и текст берутся из истории, а не из модели:
   * если в ходе менялись файлы или выполнялись команды и есть содержательный
   * итог — запись уходит в engram через CLI, вне хода.
   *
   * `turn` — какой ход разбираем: `previous` (всё до последней реплики
   * пользователя: так видно на pre-step) или `current` (ход целиком: так видно
   * на `turn/end`, когда разбирать больше нечего).
   */
  const captureTurn = (state, turn = 'previous') => {
    if (!settings.capture) return
    const record = digestTurn(state.messages, {
      minSummary: settings.captureMinChars,
      maxChars: settings.captureMaxChars,
      listMaxChars: settings.captureListChars,
      titleMax: settings.captureTitleChars,
      requireChange: settings.captureRequireChange,
      research: settings.captureResearch,
      readMin: settings.captureReadMin,
      project: state.project,
      type: settings.captureType,
      turn
    })
    if (record === null) return

    const topics = capturedTopics(state.sessionId)
    if (topics.has(record.topic)) return

    const binary = engramBinary(settings.engramPath)
    if (binary === null) {
      settings.capture = false
      warn('engram не найден — автосохранение выключено')
      return
    }

    topics.add(record.topic)

    // Тот же каталог данных, что читает плагин: иначе запись уедет в другую базу.
    const dataDir = dirname(state.db?.path ?? databasePath(readSharedConfig()))
    try {
      const child = spawn(binary, saveArgs(record), {
        windowsHide: true,
        stdio: 'ignore',
        env: captureEnv(dataDir)
      })
      child.on('error', (error) => warn(`автосохранение не удалось: ${error.message}`))
      child.unref?.()
    } catch (error) {
      warn(`автосохранение не удалось: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Инъекция памяти в ход: релевантные записи перед последней репликой. */
  const injectMemory = (state, decision) => {
    const prompt = lastUserText(state.messages)
    if (prompt === null) return decision

    const already = seen(state.sessionId)
    const rows = searchObservations(state.db, { query: prompt, project: state.project, limit: settings.topK * 6 })
      .filter((row) => !already.has(row.id))
    const picked = pickInjectionRows(rows, settings.topK)
    const text = formatInjection(picked, {
      budget: settings.budget,
      topK: settings.topK,
      cue: settings.consolidateHint,
      cueMinRevisions: settings.consolidateMinRevisions
    })
    if (text === null) return decision

    for (const row of picked) already.add(row.id)

    const lastUserIndex = state.messages.findLastIndex((message) => message?.source?.kind === 'user')
    const rewritten = [...state.messages]
    rewritten.splice(lastUserIndex < 0 ? rewritten.length : lastUserIndex, 0, pluginMessage(text))
    return { ...decision, messages: rewritten }
  }

  // Правила памяти: секция системного промпта. Нет службы — нет секции,
  // плагин продолжает работать.
  try {
    ctx.systemPrompt?.section?.({
      name: `tool:${name}`,
      order: 116,
      text: GUIDANCE
    })
  } catch (error) {
    warn(`секция промпта не подключилась: ${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    let state = null
    try {
      state = stepContext(payload, decision)
    } catch (error) {
      warn(`контекст хода не собрался: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
    if (state === null) return decision

    // Снимок «где работаем» для прокладки MCP: пишем только при смене проекта.
    if (state.project !== lastSavedProject) {
      try {
        writeCurrentProject(state.project, state.cwd)
        lastSavedProject = state.project
      } catch (error) {
        warn(`снимок проекта не записан: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    try {
      captureTurn(state)
    } catch (error) {
      warn(`автосохранение не удалось: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      return injectMemory(state, decision)
    } catch (error) {
      warn(`инъекция не удалась, ход идёт без неё: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  // Ход по событиям сессии: `turn/end` — единственный момент, когда ход
  // закончился и его ещё есть из чего собрать. Без этого последняя работа в
  // сессии не запоминалась бы никогда: pre-step видит только прошлый ход.
  const turnBuffers = new Map()

  ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type
      if (type !== 'user/message' && type !== 'assistant/message' && type !== 'turn/end') return
      const sessionId = typeof session?.id === 'string' && session.id !== '' ? session.id : null
      if (sessionId === null) return

      if (type === 'user/message') {
        // Реплика пользователя начинает ход; инъекция плагина и служебные
        // напоминания ход не начинают.
        if (event.data?.source?.kind !== 'user') return
        turnBuffers.set(sessionId, [event.data])
        if (turnBuffers.size > 200) {
          const oldest = turnBuffers.keys().next().value
          turnBuffers.delete(oldest)
        }
        return
      }

      const buffer = turnBuffers.get(sessionId)
      if (buffer === undefined) return
      if (type === 'assistant/message') {
        const message = event.data?.message
        if (message?.role === 'assistant') buffer.push(message)
        return
      }

      turnBuffers.delete(sessionId)
      const header = session?.header
      if (header?.origin === 'subagent') return
      const db = store()
      if (db === null) return
      const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
      const project = projectFor(cwd, db)
      if (project === null) return
      captureTurn({ messages: buffer, sessionId, cwd, project, db }, 'current')
    } catch (error) {
      warn(`разбор хода не удался: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('session/disposed', (session) => {
    if (typeof session?.id === 'string') turnBuffers.delete(session.id)
  })

  ctx.on('dispose', () => {
    try {
      manager.db?.close?.()
    } catch {
      // Ничего осмысленного здесь уже не сделать.
    }
  })
}
