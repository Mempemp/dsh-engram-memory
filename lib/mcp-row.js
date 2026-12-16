// Строка MCP-сервера engram в профиле DSH 0.3.
//
// Нативный менеджер хранит серверы строками профиля
// `@deepseek-ai/dsh-mcp-manager/server` в cordis.patch.yml — только их видит
// вкладка «Коннекторы». Плагин создаёт строку через штатный ConfigEditor.
export const NATIVE_MCP_SERVER_ROW = '@deepseek-ai/dsh-mcp-manager/server'

const EDITABLE_KEYS = ['transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs', 'toolLoading']

function pickFields(source) {
  const out = {}
  if (!source || typeof source !== 'object') return out
  for (const key of EDITABLE_KEYS) if (source[key] !== undefined) out[key] = source[key]
  return out
}

function configOf(entry) {
  const raw = entry?.options?.config
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
}

function rowsOf(editor) {
  try {
    if (typeof editor.configuration === 'function') return editor.configuration().map((item) => ({ entry: item.entry, inserted: item.inserted === true }))
    if (typeof editor.entries === 'function') return editor.entries().map((entry) => ({ entry, inserted: true }))
  } catch {
    // редактор недоступен — строк нет
  }
  return []
}

function findRow(editor, name) {
  return rowsOf(editor).find(({ entry }) => entry?.options?.name === NATIVE_MCP_SERVER_ROW && configOf(entry)?.serverName === name) ?? null
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function rowMatches(entry, desired) {
  const current = configOf(entry) ?? {}
  if (current.serverName !== desired.serverName) return false
  for (const [key, value] of Object.entries(pickFields(desired))) {
    if (!sameValue(current[key], value)) return false
  }
  return true
}

function uniqueRowId(editor, base) {
  const used = new Set(rowsOf(editor).map(({ entry }) => entry?.options?.id).filter((id) => typeof id === 'string'))
  if (!used.has(base)) return base
  let index = 2
  while (used.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

/**
 * Создать или обновить строку сервера в профиле. Выключенную человеком строку
 * не включаем — правим только конфигурацию.
 * @returns {Promise<{ok: boolean, action: string, id?: string, error?: string}>}
 */
export async function ensureEngramRow(editor, name, entry) {
  if (!editor || typeof editor.insert !== 'function') return { ok: false, action: 'unavailable', error: 'редактор конфигурации профиля недоступен' }
  const desired = { serverName: name, ...pickFields(entry) }
  try {
    const existing = findRow(editor, name)
    if (existing !== null) {
      if (rowMatches(existing.entry, desired)) return { ok: true, action: 'unchanged' }
      await editor.editRow(existing.entry, (current) => ({ ...pickFields(current), ...pickFields(desired), serverName: name }))
      return { ok: true, action: 'updated', id: existing.entry.options.id }
    }
    const id = uniqueRowId(editor, `mcp-server-${name}`)
    await editor.insert({ id, name: NATIVE_MCP_SERVER_ROW, config: desired })
    return { ok: true, action: 'added', id }
  } catch (error) {
    return { ok: false, action: 'error', error: String(error?.message ?? error) }
  }
}

/** Удалить строку, если она есть у профиля (для registerMcp: false). */
export async function removeEngramRow(editor, name) {
  if (!editor || typeof editor.remove !== 'function') return { ok: false, action: 'unavailable' }
  try {
    const found = findRow(editor, name)
    if (found === null) return { ok: true, action: 'absent' }
    if (!found.inserted) return { ok: true, action: 'inherited' }
    await editor.remove(found.entry)
    return { ok: true, action: 'removed' }
  } catch (error) {
    return { ok: false, action: 'error', error: String(error?.message ?? error) }
  }
}
