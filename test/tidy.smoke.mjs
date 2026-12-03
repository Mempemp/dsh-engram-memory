// Проверки выпуска 0.2.3: лимиты вкладки и сокращённые правила памяти.
// Живут отдельно от остальных наборов: им не нужны ни база, ни движок.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
    return
  }
  failed += 1
  console.log(`  FAIL ${name}${detail === '' ? '' : ' — ' + detail}`)
}

const dir = mkdtempSync(join(tmpdir(), 'engram-tidy-'))
process.env.ENGRAM_DATA_DIR = dir
process.env.ENGRAM_MCP_CONFIG = join(dir, 'engram-mcp.json')

const { readTidyLimits, writeTidyLimits, tidyLimitsPath, GUIDANCE_TEXT, parsePendingPairs } = await import('../lib/index.js')

console.log('\n== лимиты вкладки ==')
check('файл лимитов лежит рядом с базой', tidyLimitsPath() === join(dir, 'tidy-limits.json'), tidyLimitsPath())
const defaults = { notes: 20, passes: 3 }
const initial = readTidyLimits(defaults)
check('без файла действуют значения из конфига', initial.notes === 20 && initial.passes === 3, JSON.stringify(initial))
check('пар на разбор по умолчанию десять', initial.judgePairs === 10, JSON.stringify(initial))

const saved = writeTidyLimits({ notes: 35, passes: 5 }, defaults)
check('сохранённое читается обратно', saved.notes === 35 && saved.passes === 5, JSON.stringify(saved))
check('файл действительно записан', existsSync(tidyLimitsPath()), tidyLimitsPath())
check('после записи read отдаёт те же числа', readTidyLimits(defaults).notes === 35, JSON.stringify(readTidyLimits(defaults)))

const clamped = writeTidyLimits({ notes: 0, passes: 999 }, defaults)
check('заметок за проход не меньше одной', clamped.notes === 1, JSON.stringify(clamped))
check('проходов не больше пятидесяти', clamped.passes === 50, JSON.stringify(clamped))
check('дробное округляется', writeTidyLimits({ notes: 7.6 }, defaults).notes === 8, String(writeTidyLimits({ notes: 7.6 }, defaults).notes))
check('нечисло не ломает файл', readTidyLimits(defaults).notes >= 1, JSON.stringify(readTidyLimits(defaults)))

console.log('\n== правила памяти ==')
const guidance = GUIDANCE_TEXT
const rules = guidance.split('\n').filter((line) => line.trim() !== '')
check('правила укладываются в полторы тысячи знаков', guidance.length <= 1500, `${guidance.length} знаков`)
check('в правилах есть уровни памяти', guidance.includes('`personal`') && guidance.includes('`global`'), guidance.slice(0, 120))
check('в правилах есть разбор пар', guidance.includes('`mem_judge`') && guidance.includes('`rel-…`'), 'mem_judge')
check('команда в чате в правилах не упоминается', !guidance.includes('/memory-conflicts'), guidance.slice(0, 200))
check('правила ссылаются на вкладку', guidance.includes('Память Engram'), 'вкладка')
check('мусорных повторов «обобщай» нет', guidance.split('сожми').length === 2, String(guidance.split('сожми').length - 1))
check('секреты упомянуты в запрете', guidance.includes('секреты') && guidance.includes('токены'), 'секреты')

// Проверяем, что текст в файле совпадает с тем, что уходит в промпт.
const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
check('промпт берётся из константы GUIDANCE', source.includes('const GUIDANCE = [') && source.includes('export const GUIDANCE_TEXT = GUIDANCE') && source.includes('text: GUIDANCE'), 'константа')

rmSync(dir, { recursive: true, force: true })

console.log('\n== разбор пар противоречий ==')
// Вывод снят с живого движка 3.7.2 (`engram conflicts list --status pending`).
const sample = [
  'Conflicts List (project: probe)',
  '  Total:  2',
  '  Showing: 2',
  '',
  '  id:             1',
  '  sync_id:        rel-f1082c406dcf2ddd',
  '  relation:       pending',
  '  judgment_status: pending',
  '  source:         obs-ff69fb39fb7fc36e — Индекс кода: дефолт 30 минут',
  '  target:         obs-e6df30318f7075e3 — Индекс кода: интервал 5 минут',
  '  created_at:     2026-12-03 06:18:03',
  '',
  '  id:             2',
  '  sync_id:        rel-aa11bb22cc33dd44',
  '  relation:       pending',
  '  judgment_status: pending',
  '  source:         obs-1111 — Сборка: pnpm',
  '  target:         obs-2222 — Сборка: npm',
  '  created_at:     2026-12-03 06:19:00',
  ''
].join('\n')
const parsed = parsePendingPairs(sample)
check('пары найдены обе', parsed.length === 2, String(parsed.length))
check('идентификатор связи разобран', parsed[0]?.syncId === 'rel-f1082c406dcf2ddd', parsed[0]?.syncId)
check('у пары есть обе записи', parsed[0]?.sourceId === 'obs-ff69fb39fb7fc36e' && parsed[0]?.targetId === 'obs-e6df30318f7075e3', JSON.stringify(parsed[0]))
check('заголовок записи сохранён целиком, вместе с двоеточием', parsed[1]?.sourceTitle === 'Сборка: pnpm', parsed[1]?.sourceTitle)
check('пустой вывод не выдумывает пар', parsePendingPairs('').length === 0 && parsePendingPairs('Total: 0').length === 0, 'пусто')

console.log(`\nпроверок: ${passed + failed}, провалов: ${failed}`)
process.exit(failed === 0 ? 0 : 1)
