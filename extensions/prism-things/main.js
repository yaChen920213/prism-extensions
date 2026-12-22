/**
 * Prism Things 扩展主逻辑（运行于 Chromium 沙箱，仅通过 globalThis.prism 宿主 API 通信）。
 * - 混合双层存储：业务真源落主空间 Vault（Things/tasks.json + 双向 Things.md + Things.base + Things.ics），
 *   同步游标与外部映射表存 prism.storage（绝不污染手机提醒事项备注正文）。
 * - 三栏时间地平线：today（逾期或今日） / week（本周内） / later（稍后/待办池）。
 * - 跨设备同步：macOS 原生 Apple EventKit（提醒双向 + 日历时间块回写）+ 跨平台标准 CalDAV Adapter。
 */
import {
  deleteCalDavVTodo,
  pullCalDavCollection,
  pushCalDavVTodo,
  serializeIcsFeed
} from './caldav.js'
import {
  reconcileMarkdownEdits,
  renderTaskCardMarkdown,
  renderThingsBaseYaml,
  renderThingsMarkdown
} from './markdownMirror.js'
import {
  normalizeTrigger,
  removeItemTriggerInfra,
  syncItemTriggerInfra
} from './reactive.js'
import { handleThingsCapture } from './capture.js'
import {
  computeNextOccurrence,
  describeRRule,
  formatSchedulePreview,
  normalizeRRule,
  toHostScheduleRrule
} from './recurrence.js'

const prism = globalThis.prism

const TASKS_FILE = 'tasks.json'
const MARKDOWN_FILE = 'Things.md'
const BASE_FILE = 'Things.base'
const ICS_FILE = 'Things.ics'
const STORAGE_FALLBACK_KEY = 'things_data_v1'
const SYNC_META_KEY = 'things_sync_meta_v1'
const CALENDAR_CACHE_KEY = 'things_calendar_today_v1'
const CALDAV_CONFIG_KEY = 'things_caldav_cfg_v1'
const MD_SIG_KEY = 'things_md_sig_v1'
const UI_PREFS_KEY = 'things_ui_prefs_v1'
const ALL_COLUMNS = ['later', 'year', 'quarter', 'month', 'week', 'today', 'done']
const DEFAULT_VISIBLE_COLUMNS = ['later', 'week', 'today', 'done']
const ACTIVE_BUCKETS = new Set(['later', 'year', 'quarter', 'month', 'week', 'today'])
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000

const DEFAULT_LISTS = [
  { id: 'list-personal', title: 'Personal', color: '#22c55e', externalId: null },
  { id: 'list-work', title: 'Work', color: '#3b82f6', externalId: null }
]

// ---- 日期与时间桶纯函数 ----

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatDateLocal(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function todayDateStr(now = new Date()) {
  return formatDateLocal(now)
}

function endOfThisWeekStr(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const dow = d.getDay() // 0=Sun..6=Sat
  const daysToSun = dow === 0 ? 0 : 7 - dow
  d.setDate(d.getDate() + daysToSun)
  return formatDateLocal(d)
}

function endOfThisMonthStr(now = new Date()) {
  return formatDateLocal(new Date(now.getFullYear(), now.getMonth() + 1, 0))
}

function endOfThisQuarterStr(now = new Date()) {
  const qEndMonth = (Math.floor(now.getMonth() / 3) + 1) * 3
  return formatDateLocal(new Date(now.getFullYear(), qEndMonth, 0))
}

function endOfThisYearStr(now = new Date()) {
  return formatDateLocal(new Date(now.getFullYear(), 12, 0))
}

function addDaysStr(baseStr, delta) {
  const parts = baseStr.split('-').map(Number)
  const d = new Date(parts[0], parts[1] - 1, parts[2] + delta)
  return formatDateLocal(d)
}

function normalizeDateStr(raw) {
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const parsed = new Date(s)
  if (!Number.isNaN(parsed.getTime())) return formatDateLocal(parsed)
  return undefined
}

function normalizeRemindAt(raw, fallbackDate) {
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return null
  if (/^\d{1,2}:\d{2}$/.test(s)) {
    const [hh, mm] = s.split(':').map(Number)
    const base = fallbackDate || todayDateStr()
    const [y, m, d] = base.split('-').map(Number)
    const dt = new Date(y, m - 1, d, hh, mm, 0, 0)
    return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString()
  }
  const dt = new Date(s)
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString()
}

function normalizeEndTime(raw) {
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(s)
  if (!m) return undefined
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return undefined
  return `${pad2(hh)}:${pad2(mm)}`
}

function normalizePriority(raw) {
  const n = Number(raw)
  if (n === 1 || n === 5 || n === 9) return n
  return 0
}

function priorityRank(p) {
  if (p === 1) return 3
  if (p === 5) return 2
  if (p === 9) return 1
  return 0
}

function normalizeSubtasks(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw.slice(0, 50)) {
    if (!entry || typeof entry !== 'object') continue
    const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 240) : ''
    if (!title) continue
    out.push({
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : uid('st'),
      title,
      completed: Boolean(entry.completed)
    })
  }
  return out
}

function deriveBucket(item, now = new Date()) {
  const today = todayDateStr(now)
  const weekEnd = endOfThisWeekStr(now)
  const monthEnd = endOfThisMonthStr(now)
  const quarterEnd = endOfThisQuarterStr(now)
  const yearEnd = endOfThisYearStr(now)
  const start = item.startDate || null
  const due = item.dueDate || null
  if (start && due) {
    // 跨天时间段：只要已进入开始日（含逾期）即归「今天」，未开始按开始日归入对应时间地平线
    if (start <= today) return 'today'
    if (start <= weekEnd) return 'week'
    if (start <= monthEnd) return 'month'
    if (start <= quarterEnd) return 'quarter'
    if (start <= yearEnd) return 'year'
    return ACTIVE_BUCKETS.has(item.manualBucket) ? item.manualBucket : 'later'
  }
  const anchor = due || start
  if (anchor) {
    if (anchor <= today) return 'today'
    if (anchor <= weekEnd) return 'week'
    if (anchor <= monthEnd) return 'month'
    if (anchor <= quarterEnd) return 'quarter'
    if (anchor <= yearEnd) return 'year'
    return ACTIVE_BUCKETS.has(item.manualBucket) ? item.manualBucket : 'later'
  }
  if (ACTIVE_BUCKETS.has(item.manualBucket)) return item.manualBucket
  return 'later'
}

async function loadUiPrefs() {
  try {
    const raw = await prism.storage.get(UI_PREFS_KEY)
    if (raw && Array.isArray(raw.visibleColumns)) {
      const cleaned = ALL_COLUMNS.filter((c) => raw.visibleColumns.includes(c))
      if (cleaned.length > 0) return { visibleColumns: cleaned }
    }
  } catch {
    /* ignore */
  }
  return { visibleColumns: DEFAULT_VISIBLE_COLUMNS.slice() }
}

async function saveUiPrefs(cols) {
  const arr = Array.isArray(cols) ? cols.map(String) : DEFAULT_VISIBLE_COLUMNS
  const cleaned = ALL_COLUMNS.filter((c) => arr.includes(c))
  const finalCols = cleaned.length > 0 ? cleaned : DEFAULT_VISIBLE_COLUMNS.slice()
  const prefs = { visibleColumns: finalCols }
  await prism.storage.set(UI_PREFS_KEY, prefs).catch(() => undefined)
  return prefs
}

function isItemOverdue(item, now = new Date()) {
  if (item.completed) return false
  if (item.remindAt) {
    const t = Date.parse(item.remindAt)
    if (!Number.isNaN(t) && t < now.getTime()) return true
  }
  if (item.dueDate && item.dueDate < todayDateStr(now)) return true
  return false
}

function uid(prefix = 'th') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function syncHashOf(item) {
  return JSON.stringify([
    item.title || '',
    item.notes || '',
    item.dueDate || '',
    item.remindAt || '',
    Boolean(item.completed),
    item.priority || 0,
    item.listId || '',
    item.spaceRef || ''
  ])
}

// ---- 双层持久化（Vault 可读真源 + Storage 同步元数据） ----

function emptyStore() {
  return {
    version: 1,
    lists: DEFAULT_LISTS.map((l) => ({ ...l })),
    items: [],
    updatedAt: new Date().toISOString()
  }
}

function quickSig(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${text.length}:${(h >>> 0).toString(16)}`
}

const MD_HELPERS = { deriveBucket, formatDateLocal, todayDateStr, uid, describeRRule }

async function loadData() {
  let loaded = null
  let storageKind = 'vault'
  try {
    const res = await prism.vault.read(TASKS_FILE)
    if (res && res.ok && res.exists && typeof res.content === 'string' && res.content.trim()) {
      const parsed = JSON.parse(res.content)
      if (parsed && Array.isArray(parsed.items)) {
        if (!Array.isArray(parsed.lists) || parsed.lists.length === 0) {
          parsed.lists = DEFAULT_LISTS.map((l) => ({ ...l }))
        }
        loaded = parsed
      }
    }
  } catch {
    /* 无可写 Vault 或首次初始化，回退 storage */
  }
  if (!loaded) {
    try {
      const cached = await prism.storage.get(STORAGE_FALLBACK_KEY)
      if (cached && Array.isArray(cached.items)) {
        if (!Array.isArray(cached.lists) || cached.lists.length === 0) {
          cached.lists = DEFAULT_LISTS.map((l) => ({ ...l }))
        }
        loaded = cached
        storageKind = 'storage'
      }
    } catch {
      /* ignore */
    }
  }
  const data = loaded || emptyStore()

  // 双向 Things.md 反向吸收：若用户在 Obsidian/Prism 文档内编辑了 Things.md，自动吸收回 tasks.json
  if (storageKind === 'vault') {
    try {
      const mdRes = await prism.vault.read(MARKDOWN_FILE)
      if (mdRes && mdRes.ok && mdRes.exists && typeof mdRes.content === 'string' && mdRes.content.trim()) {
        const curSig = quickSig(mdRes.content)
        const lastSig = await prism.storage.get(MD_SIG_KEY).catch(() => null)
        if (lastSig && curSig !== lastSig) {
          const rec = reconcileMarkdownEdits(data, mdRes.content, MD_HELPERS)
          if (rec.changed) {
            await saveData(data)
            prism.log(`absorbed Things.md edits: toggled=${rec.toggled}, added=${rec.added}`)
          } else {
            await prism.storage.set(MD_SIG_KEY, curSig).catch(() => undefined)
          }
        }
      }
    } catch {
      /* 静默容错 */
    }
  }

  return { data, storageKind }
}

async function saveData(data) {
  data.updatedAt = new Date().toISOString()
  let savedToVault = false
  try {
    const r1 = await prism.vault.write(TASKS_FILE, JSON.stringify(data, null, 2))
    if (r1 && r1.ok) {
      savedToVault = true
      const md = renderThingsMarkdown(data, MD_HELPERS)
      await prism.vault.write(MARKDOWN_FILE, md).catch(() => undefined)
      await prism.storage.set(MD_SIG_KEY, quickSig(md)).catch(() => undefined)
      await prism.vault.write(ICS_FILE, serializeIcsFeed(data)).catch(() => undefined)
      await prism.vault.write(BASE_FILE, renderThingsBaseYaml()).catch(() => undefined)
    }
  } catch {
    /* 写 Vault 失败回退 storage */
  }
  if (!savedToVault) {
    await prism.storage.set(STORAGE_FALLBACK_KEY, data)
  }
  return { savedToVault }
}

async function materializeBaseCards(data) {
  const now = new Date()
  const listById = new Map((data.lists || []).map((l) => [l.id, l.title]))
  const active = (data.items || []).filter((i) => !i.completed).slice(0, 60)
  let written = 0
  for (const item of active) {
    const bucket = deriveBucket(item, now)
    const md = renderTaskCardMarkdown(item, bucket, item.listId ? listById.get(item.listId) : '')
    const r = await prism.vault.write(`cards/${item.id}.md`, md).catch(() => null)
    if (r && r.ok) written += 1
  }
  await prism.vault.write(BASE_FILE, renderThingsBaseYaml()).catch(() => undefined)
  return { written, baseFile: BASE_FILE }
}

async function loadSyncMeta() {
  try {
    const meta = await prism.storage.get(SYNC_META_KEY)
    if (meta && typeof meta === 'object') {
      return {
        externalMap: meta.externalMap || {},
        listExternalMap: meta.listExternalMap || {},
        tombstones: Array.isArray(meta.tombstones) ? meta.tombstones : [],
        lastSyncAt: meta.lastSyncAt || null,
        lastSyncSummary: meta.lastSyncSummary || null,
        lastError: meta.lastError || null
      }
    }
  } catch {
    /* ignore */
  }
  return {
    externalMap: {},
    listExternalMap: {},
    tombstones: [],
    lastSyncAt: null,
    lastSyncSummary: null,
    lastError: null
  }
}

async function saveSyncMeta(meta) {
  const cutoff = Date.now() - TOMBSTONE_TTL_MS
  meta.tombstones = (meta.tombstones || []).filter((t) => t && t.deletedAt >= cutoff).slice(-500)
  await prism.storage.set(SYNC_META_KEY, meta)
}

function resolveListId(data, listRef) {
  if (listRef === null || listRef === '') return null
  if (!listRef) return undefined
  const s = String(listRef).trim()
  const byId = data.lists.find((l) => l.id === s || l.externalId === s)
  if (byId) return byId.id
  const byTitle = data.lists.find((l) => l.title.toLowerCase() === s.toLowerCase())
  if (byTitle) return byTitle.id
  return undefined
}

// ---- 收件箱定时执行同步（assignee === 'agent' ⇄ InboxScheduleService） ----

function computeScheduleRunAt(item, now = new Date()) {
  if (item.remindAt) {
    const t = Date.parse(item.remindAt)
    if (!Number.isNaN(t)) return Math.max(t, now.getTime() + 30_000)
  }
  if (item.dueDate) {
    const parts = item.dueDate.split('-').map(Number)
    if (parts.length === 3) {
      const dt = new Date(parts[0], parts[1] - 1, parts[2], 9, 0, 0, 0)
      if (!Number.isNaN(dt.getTime())) return Math.max(dt.getTime(), now.getTime() + 30_000)
    }
  }
  return now.getTime() + 60_000
}

function buildAgentSchedulePrompt(item) {
  const lines = [
    `你正在执行 Prism Things 委托待办（id: ${item.id}）：「${item.title}」`,
    item.agentPrompt ? `委托指令：${item.agentPrompt}` : '',
    item.notes ? `待办备注：\n${item.notes}` : '',
    item.spaceRef ? `关联空间路径：${item.spaceRef}` : '',
    `执行完成后，请调用 thingsMutate({ action: "update", id: "${item.id}", agentStatus: "review", notes: "<原备注 + 简明结果摘要>" }) 回写结果，方便用户审阅打勾。`
  ].filter(Boolean)
  return lines.join('\n')
}

async function syncItemSchedule(item, now = new Date()) {
  if (!prism.schedules) return
  const shouldSchedule =
    item.assignee === 'agent' &&
    !item.completed &&
    item.agentStatus !== 'review' &&
    item.agentStatus !== 'done' &&
    Boolean(item.remindAt || item.dueDate || item.rrule)

  if (!shouldSchedule) {
    if (item.scheduleId) {
      await prism.schedules.remove(item.scheduleId).catch(() => undefined)
      item.scheduleId = null
    }
    if (item.assignee === 'agent' && item.completed) {
      item.agentStatus = 'done'
    } else if (item.assignee !== 'agent') {
      item.agentStatus = 'idle'
    }
    return
  }

  if (item.scheduleId) {
    await prism.schedules.remove(item.scheduleId).catch(() => undefined)
    item.scheduleId = null
  }
  try {
    let timeHHMM = '09:00'
    if (item.remindAt) {
      const rd = new Date(item.remindAt)
      if (!Number.isNaN(rd.getTime())) timeHHMM = `${pad2(rd.getHours())}:${pad2(rd.getMinutes())}`
    }
    const hostRrule = toHostScheduleRrule(item.rrule, timeHHMM, item.dueDate || item.startDate || '')
    const res = await prism.schedules.create({
      title: `[Things] ${item.title}`,
      prompt: buildAgentSchedulePrompt(item),
      mode: 'run',
      ...(hostRrule ? { rrule: hostRrule } : { runAt: computeScheduleRunAt(item, now) }),
      ...(item.spaceMountId ? { mountId: item.spaceMountId } : {}),
      ...(item.spaceRef ? { relPaths: [item.spaceRef] } : {})
    })
    if (res && res.ok && res.schedule && res.schedule.id) {
      item.scheduleId = res.schedule.id
      item.agentStatus = 'scheduled'
    }
  } catch (err) {
    prism.log('syncItemSchedule failed:', err instanceof Error ? err.message : String(err))
  }
}

async function removeItemSchedule(item) {
  if (!prism.schedules || !item || !item.scheduleId) return
  await prism.schedules.remove(item.scheduleId).catch(() => undefined)
  item.scheduleId = null
}

// ---- 日历时间块回写（Prism Things 专属子日历，不污染主日历） ----

async function syncItemTimeBlock(item) {
  if (!prism.calendar || !prism.calendar.upsertEvent) return
  const mins = typeof item.timeBlockMinutes === 'number' && item.timeBlockMinutes > 0 ? Math.min(480, Math.round(item.timeBlockMinutes)) : 0
  const startIso = item.remindAt || null
  if (!mins || !startIso || item.completed) {
    if (item.calendarEventId) {
      await prism.calendar.removeEvent(item.calendarEventId).catch(() => undefined)
      item.calendarEventId = null
    }
    item.timeBlockStart = null
    return
  }
  const start = new Date(startIso)
  if (Number.isNaN(start.getTime())) return
  const end = new Date(start.getTime() + mins * 60_000)
  item.timeBlockStart = start.toISOString()
  try {
    const res = await prism.calendar.upsertEvent({
      ...(item.calendarEventId ? { id: item.calendarEventId } : {}),
      title: item.title,
      start: start.toISOString(),
      end: end.toISOString(),
      notes: item.notes || '',
      url: item.spaceRef ? `prism://space/${encodeURI(item.spaceRef)}` : null,
      calendarTitle: 'Prism Things'
    })
    if (res && res.ok && res.event && res.event.id) {
      item.calendarEventId = res.event.id
    }
  } catch {
    /* 非 macOS 或未授权日历写入时静默保留本地 timeBlockStart（Things.ics 仍会包含该 VEVENT） */
  }
}

async function removeItemTimeBlock(item) {
  if (!prism.calendar || !prism.calendar.removeEvent || !item || !item.calendarEventId) return
  await prism.calendar.removeEvent(item.calendarEventId).catch(() => undefined)
  item.calendarEventId = null
}

// ---- 跨平台 CalDAV 配置与双向同步 ----

async function loadCalDavConfig() {
  try {
    const cfg = await prism.storage.get(CALDAV_CONFIG_KEY)
    if (cfg && typeof cfg === 'object') {
      return {
        enabled: cfg.enabled === true,
        url: typeof cfg.url === 'string' ? cfg.url : '',
        username: typeof cfg.username === 'string' ? cfg.username : '',
        password: typeof cfg.password === 'string' ? cfg.password : ''
      }
    }
  } catch {
    /* ignore */
  }
  return { enabled: false, url: '', username: '', password: '' }
}

async function syncWithCalDav() {
  const cfg = await loadCalDavConfig()
  if (!cfg.enabled || !cfg.url) return { ok: false, skipped: true, reason: '未启用 CalDAV 同步' }
  const { data } = await loadData()
  const listById = new Map((data.lists || []).map((l) => [l.id, l.title]))
  const pulled = await pullCalDavCollection(prism, cfg, { component: 'VTODO' })
  if (!pulled.ok) return pulled

  const stats = { pulled: 0, pushed: 0, updatedFromRemote: 0 }
  const localById = new Map((data.items || []).map((i) => [i.id, i]))

  for (const rt of pulled.todos || []) {
    const cleanId = String(rt.id || '').replace(/@prism-things$/, '')
    const local = localById.get(cleanId)
    if (!local) {
      const listMatch = rt.listTitle
        ? data.lists.find((l) => l.title.toLowerCase() === rt.listTitle.toLowerCase())
        : null
      const created = {
        id: cleanId || uid('th'),
        title: rt.title || '(无标题)',
        notes: rt.notes || '',
        dueDate: rt.dueDate || null,
        remindAt: rt.remindAt || null,
        manualBucket: null,
        listId: listMatch ? listMatch.id : null,
        completed: Boolean(rt.completed),
        completedAt: rt.completedAt || null,
        priority: rt.priority || 0,
        assignee: 'human',
        agentPrompt: '',
        agentStatus: 'idle',
        rrule: null,
        scheduleId: null,
        createdAt: rt.lastModified || new Date().toISOString(),
        updatedAt: rt.lastModified || new Date().toISOString()
      }
      data.items.push(created)
      localById.set(created.id, created)
      stats.pulled += 1
    } else {
      const rTs = Date.parse(rt.lastModified || '') || 0
      const lTs = Date.parse(local.updatedAt || '') || 0
      if (rTs > lTs) {
        local.title = rt.title || local.title
        local.notes = rt.notes || ''
        local.dueDate = rt.dueDate || null
        local.remindAt = rt.remindAt || null
        local.completed = Boolean(rt.completed)
        local.completedAt = rt.completedAt || null
        local.updatedAt = rt.lastModified || new Date().toISOString()
        stats.updatedFromRemote += 1
      }
    }
  }

  for (const item of data.items || []) {
    if (!item.completed) {
      const p = await pushCalDavVTodo(prism, cfg, item, item.listId ? listById.get(item.listId) : undefined).catch(() => null)
      if (p && p.ok) stats.pushed += 1
    }
  }

  await saveData(data)
  // 拉取今日 CalDAV 日历事件作为非 macOS 日历补充
  const now = new Date()
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).toISOString()
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59).toISOString()
  const evRes = await pullCalDavCollection(prism, cfg, { component: 'VEVENT', start, end }).catch(() => null)
  if (evRes && evRes.ok && Array.isArray(evRes.events) && evRes.events.length > 0) {
    await prism.storage
      .set(CALENDAR_CACHE_KEY, { date: todayDateStr(now), fetchedAt: new Date().toISOString(), events: evRes.events })
      .catch(() => undefined)
  }
  return { ok: true, adapter: 'caldav', stats }
}

// ---- Apple EventKit 同步适配器（SyncAdapter 抽象） ----

async function pushSingleItemToApple(data, meta, item) {
  try {
    const status = await prism.reminders.status()
    if (!status || !status.supported || status.remindersAuth === 'denied' || status.remindersAuth === 'restricted') {
      return
    }
    const mapping = meta.externalMap[item.id]
    const listObj = item.listId ? data.lists.find((l) => l.id === item.listId) : null
    const payload = {
      ...(mapping && mapping.externalId ? { id: mapping.externalId } : {}),
      title: item.title,
      notes: item.notes || '',
      ...(listObj && listObj.externalId ? { listId: listObj.externalId } : listObj ? { listId: listObj.title } : {}),
      dueDate: item.dueDate || null,
      remindAt: item.remindAt || null,
      completed: Boolean(item.completed),
      priority: item.priority || 0,
      url: item.spaceRef ? `prism://space/${encodeURI(item.spaceRef)}` : null
    }
    const res = await prism.reminders.upsert(payload)
    if (res && res.ok && res.reminder && res.reminder.id) {
      meta.externalMap[item.id] = {
        externalId: res.reminder.id,
        lastHash: syncHashOf(item),
        lastSyncedAt: new Date().toISOString()
      }
      await saveSyncMeta(meta)
    }
  } catch {
    /* 异步回写失败不阻断本地保存，留待下次增量同步补偿 */
  }
}

async function deleteSingleItemFromApple(meta, localId) {
  const mapping = meta.externalMap[localId]
  if (!mapping || !mapping.externalId) return
  meta.tombstones.push({ externalId: mapping.externalId, deletedAt: Date.now() })
  delete meta.externalMap[localId]
  await saveSyncMeta(meta)
  try {
    await prism.reminders.remove(mapping.externalId)
  } catch {
    /* 留墓碑下次同步补删 */
  }
}

async function fetchTodayCalendarEvents() {
  try {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0)
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59)
    const res = await prism.calendar.events(start.toISOString(), end.toISOString())
    if (res && res.ok && Array.isArray(res.events)) {
      const payload = { date: todayDateStr(now), fetchedAt: new Date().toISOString(), events: res.events }
      await prism.storage.set(CALENDAR_CACHE_KEY, payload).catch(() => undefined)
      return { ok: true, events: res.events }
    }
    return { ok: false, events: [], error: res && res.error ? res.error : '日历暂不可用' }
  } catch (err) {
    return { ok: false, events: [], error: err instanceof Error ? err.message : String(err) }
  }
}

async function getCachedTodayCalendar() {
  try {
    const cached = await prism.storage.get(CALENDAR_CACHE_KEY)
    if (cached && cached.date === todayDateStr() && Array.isArray(cached.events)) {
      return cached.events
    }
  } catch {
    /* ignore */
  }
  return []
}

async function syncWithAppleReminders() {
  const status = await prism.reminders.status().catch((err) => ({
    ok: false,
    supported: false,
    error: err instanceof Error ? err.message : String(err)
  }))

  const meta = await loadSyncMeta()
  if (!status || !status.supported) {
    return {
      ok: false,
      supported: false,
      status,
      note: '当前平台不支持 macOS EventKit，已运行在主空间本地文件模式。'
    }
  }

  const listsRes = await prism.reminders.lists()
  if (!listsRes || !listsRes.ok) {
    meta.lastError = listsRes && listsRes.error ? listsRes.error : '无法读取系统提醒清单'
    await saveSyncMeta(meta)
    return { ok: false, supported: true, status, code: listsRes && listsRes.code, error: meta.lastError }
  }

  const remRes = await prism.reminders.list({ includeCompleted: true })
  if (!remRes || !remRes.ok) {
    meta.lastError = remRes && remRes.error ? remRes.error : '无法读取系统提醒事项'
    await saveSyncMeta(meta)
    return { ok: false, supported: true, status, code: remRes && remRes.code, error: meta.lastError }
  }

  const { data } = await loadData()
  const stats = { pulled: 0, pushed: 0, updatedFromRemote: 0, updatedToRemote: 0, deletedRemote: 0, listsMerged: 0 }

  // 1. 合并清单（系统清单为主，按 externalId 或同名匹配）
  const remoteLists = Array.isArray(listsRes.lists) ? listsRes.lists : []
  const remoteListById = new Map(remoteLists.map((l) => [l.id, l]))
  for (const rl of remoteLists) {
    let local = data.lists.find((l) => l.externalId === rl.id || l.title.toLowerCase() === rl.title.toLowerCase())
    if (!local) {
      local = {
        id: uid('list'),
        title: rl.title,
        color: rl.color || '#3b82f6',
        externalId: rl.id
      }
      data.lists.push(local)
      stats.listsMerged += 1
    } else {
      local.externalId = rl.id
      local.title = rl.title
      if (rl.color) local.color = rl.color
    }
    meta.listExternalMap[local.id] = rl.id
  }

  // 如果本地保留的默认空清单在系统不存在，且系统已有真实清单，保留有任务的清单，不强推空默认清单
  const usedListIds = new Set(data.items.map((i) => i.listId).filter(Boolean))
  if (remoteLists.length > 0) {
    data.lists = data.lists.filter((l) => l.externalId || usedListIds.has(l.id))
  }

  // 2. 清理本地墓碑（先在系统侧补删）
  const tombstoneSet = new Set((meta.tombstones || []).map((t) => t.externalId))
  const remoteItems = Array.isArray(remRes.reminders) ? remRes.reminders : []
  const remoteById = new Map()
  for (const r of remoteItems) {
    if (tombstoneSet.has(r.id)) {
      await prism.reminders.remove(r.id).catch(() => undefined)
      stats.deletedRemote += 1
      continue
    }
    remoteById.set(r.id, r)
  }

  // 反查表：externalId → localId
  const localIdByExternal = new Map()
  for (const [lid, entry] of Object.entries(meta.externalMap)) {
    if (entry && entry.externalId) localIdByExternal.set(entry.externalId, lid)
  }

  const localById = new Map(data.items.map((it) => [it.id, it]))

  // 3. 远端 → 本地（新增或更新）
  for (const r of remoteById.values()) {
    const matchedList = data.lists.find((l) => l.externalId === r.listId)
    const spaceRef =
      typeof r.url === 'string' && r.url.startsWith('prism://space/')
        ? decodeURI(r.url.slice('prism://space/'.length))
        : undefined
    const mappedLocalId = localIdByExternal.get(r.id)
    const local = mappedLocalId ? localById.get(mappedLocalId) : null

    if (!local) {
      const created = {
        id: uid('th'),
        title: r.title || '(无标题)',
        notes: r.notes || '',
        dueDate: r.dueDate || null,
        remindAt: r.remindAt || null,
        manualBucket: null,
        listId: matchedList ? matchedList.id : null,
        completed: Boolean(r.completed),
        completedAt: r.completedAt || null,
        priority: r.priority || 0,
        ...(spaceRef ? { spaceRef } : {}),
        createdAt: r.lastModified || new Date().toISOString(),
        updatedAt: r.lastModified || new Date().toISOString()
      }
      data.items.push(created)
      localById.set(created.id, created)
      meta.externalMap[created.id] = {
        externalId: r.id,
        lastHash: syncHashOf(created),
        lastSyncedAt: new Date().toISOString()
      }
      stats.pulled += 1
      continue
    }

    const remoteAsLocal = {
      ...local,
      title: r.title || local.title,
      notes: r.notes || '',
      dueDate: r.dueDate || null,
      remindAt: r.remindAt || null,
      listId: matchedList ? matchedList.id : local.listId,
      completed: Boolean(r.completed),
      completedAt: r.completedAt || (r.completed ? local.completedAt || new Date().toISOString() : null),
      priority: r.priority || 0,
      ...(spaceRef ? { spaceRef } : {})
    }

    const prevHash = meta.externalMap[local.id]?.lastHash || ''
    const localHash = syncHashOf(local)
    const remoteHash = syncHashOf(remoteAsLocal)

    if (localHash === remoteHash) {
      meta.externalMap[local.id].lastHash = localHash
      meta.externalMap[local.id].lastSyncedAt = new Date().toISOString()
    } else if (localHash === prevHash && remoteHash !== prevHash) {
      // 仅远端修改 → 拉取到本地
      Object.assign(local, remoteAsLocal, { updatedAt: r.lastModified || new Date().toISOString() })
      meta.externalMap[local.id].lastHash = remoteHash
      meta.externalMap[local.id].lastSyncedAt = new Date().toISOString()
      stats.updatedFromRemote += 1
    } else if (localHash !== prevHash && remoteHash === prevHash) {
      // 仅本地修改 → 推送到远端
      await pushSingleItemToApple(data, meta, local)
      stats.updatedToRemote += 1
    } else {
      // 双端都改 → 按时间戳 Last-Write-Wins
      const localTs = Date.parse(local.updatedAt || '') || 0
      const remoteTs = Date.parse(r.lastModified || '') || 0
      if (remoteTs > localTs) {
        Object.assign(local, remoteAsLocal, { updatedAt: r.lastModified || new Date().toISOString() })
        meta.externalMap[local.id].lastHash = remoteHash
        meta.externalMap[local.id].lastSyncedAt = new Date().toISOString()
        stats.updatedFromRemote += 1
      } else {
        await pushSingleItemToApple(data, meta, local)
        stats.updatedToRemote += 1
      }
    }
  }

  // 4. 本地新增推送 + 远端已删清理
  const surviving = []
  for (const item of data.items) {
    const mapping = meta.externalMap[item.id]
    if (!mapping || !mapping.externalId) {
      if (!item.completed) {
        await pushSingleItemToApple(data, meta, item)
        stats.pushed += 1
      }
      surviving.push(item)
      continue
    }
    if (!remoteById.has(mapping.externalId)) {
      // 远端消失：若是旧完成项（14天外未拉回）保留本地，否则视为在手机上被删除
      if (item.completed) {
        surviving.push(item)
      } else {
        delete meta.externalMap[item.id]
      }
      continue
    }
    surviving.push(item)
  }
  data.items = surviving

  await saveData(data)
  const cal = await fetchTodayCalendarEvents()

  meta.lastSyncAt = new Date().toISOString()
  meta.lastError = null
  meta.lastSyncSummary = stats
  await saveSyncMeta(meta)

  return {
    ok: true,
    supported: true,
    stats,
    totalItems: data.items.filter((i) => !i.completed).length,
    listsCount: data.lists.length,
    calendarEvents: cal.events || [],
    lastSyncAt: meta.lastSyncAt
  }
}

// ---- 工具处理器注册 ----

function enrichItem(item, listById, now = new Date()) {
  const list = item.listId ? listById.get(item.listId) : null
  const bucket = deriveBucket(item, now)
  const overdue = isItemOverdue(item, now)
  return {
    ...item,
    bucket,
    overdue,
    rruleLabel: describeRRule(item.rrule, item.repeatMode),
    listTitle: list ? list.title : null,
    listColor: list ? list.color : null
  }
}

prism.tools.handle('thingsQuery', async (args = {}) => {
  const { data, storageKind } = await loadData()
  const meta = await loadSyncMeta()
  const now = new Date()
  const listById = new Map(data.lists.map((l) => [l.id, l]))

  const bucketFilter = typeof args.bucket === 'string' ? args.bucket : 'all'
  const assigneeFilter = typeof args.assignee === 'string' ? args.assignee : 'all'
  const triggerStatusFilter = typeof args.triggerStatus === 'string' ? args.triggerStatus : 'all'
  const spaceRefPrefix = typeof args.spaceRef === 'string' ? args.spaceRef.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase() : ''
  const includeCompleted = args.includeCompleted === true
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
  const targetListId = args.listId ? resolveListId(data, args.listId) : undefined

  const enrichedAll = data.items.map((it) => enrichItem(it, listById, now))
  const filtered = enrichedAll.filter((it) => {
    if (!includeCompleted && it.completed) return false
    if (targetListId && it.listId !== targetListId) return false
    if (assigneeFilter === 'human' && it.assignee === 'agent') return false
    if (assigneeFilter === 'agent' && it.assignee !== 'agent') return false
    if (triggerStatusFilter !== 'all') {
      if (!it.trigger || it.trigger.status !== triggerStatusFilter) return false
    }
    if (spaceRefPrefix) {
      const ref = String(it.spaceRef || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
      const tRef = String(it.trigger?.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
      const refHit = ref && (ref === spaceRefPrefix || ref.startsWith(`${spaceRefPrefix}/`))
      const tHit = tRef && (tRef === spaceRefPrefix || spaceRefPrefix.startsWith(`${tRef}/`) || tRef.startsWith(`${spaceRefPrefix}/`))
      if (!refHit && !tHit) return false
    }
    if (query) {
      const subText = Array.isArray(it.subtasks) ? it.subtasks.map((s) => s.title || '').join(' ') : ''
      const hay = `${it.title} ${it.notes || ''} ${subText} ${it.listTitle || ''} ${it.spaceRef || ''} ${it.trigger?.condition || ''} ${it.trigger?.url || ''}`.toLowerCase()
      if (!hay.includes(query)) return false
    }
    if (bucketFilter === 'overdue') return it.overdue
    if (bucketFilter === 'done') return Boolean(it.completed)
    if (ACTIVE_BUCKETS.has(bucketFilter)) {
      return !it.completed && it.bucket === bucketFilter
    }
    return true
  })

  // 排序：未完成在前 → 哨兵唤醒 → 逾期 → 优先级（高>中>低>无）→ 提醒/日期 → 最近更新
  filtered.sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1
    if (a.completed && b.completed) {
      return (b.completedAt || b.updatedAt || '').localeCompare(a.completedAt || a.updatedAt || '')
    }
    const aTrig = a.trigger?.status === 'triggered' ? 1 : 0
    const bTrig = b.trigger?.status === 'triggered' ? 1 : 0
    if (aTrig !== bTrig) return bTrig - aTrig
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1
    const pa = priorityRank(a.priority)
    const pb = priorityRank(b.priority)
    if (pa !== pb) return pb - pa
    const ra = a.remindAt || a.dueDate || a.startDate || '9999'
    const rb = b.remindAt || b.dueDate || b.startDate || '9999'
    if (ra !== rb) return ra.localeCompare(rb)
    return (b.updatedAt || '').localeCompare(a.updatedAt || '')
  })

  const activeItems = enrichedAll.filter((i) => !i.completed)
  const counts = {
    later: activeItems.filter((i) => i.bucket === 'later').length,
    year: activeItems.filter((i) => i.bucket === 'year').length,
    quarter: activeItems.filter((i) => i.bucket === 'quarter').length,
    month: activeItems.filter((i) => i.bucket === 'month').length,
    week: activeItems.filter((i) => i.bucket === 'week').length,
    today: activeItems.filter((i) => i.bucket === 'today').length,
    done: enrichedAll.filter((i) => i.completed).length,
    overdue: activeItems.filter((i) => i.overdue).length,
    watching: activeItems.filter((i) => i.trigger && i.trigger.status === 'watching').length,
    triggered: activeItems.filter((i) => i.trigger && i.trigger.status === 'triggered').length,
    completed: enrichedAll.filter((i) => i.completed).length
  }

  let calendarEvents = await getCachedTodayCalendar()
  if (args.includeCalendar === true) {
    const cal = await fetchTodayCalendarEvents()
    if (cal.ok) calendarEvents = cal.events
  }

  const uiPrefs = await loadUiPrefs()

  let standaloneScheduleCount = 0
  try {
    if (prism.schedules && prism.schedules.list) {
      const sRes = await prism.schedules.list({ scope: 'all' }).catch(() => null)
      const allScheds = sRes && sRes.ok && Array.isArray(sRes.schedules) ? sRes.schedules : []
      const ownedIds = new Set()
      for (const it of data.items || []) {
        if (it.scheduleId) ownedIds.add(it.scheduleId)
        if (it.trigger && it.trigger.triggerScheduleId) ownedIds.add(it.trigger.triggerScheduleId)
      }
      standaloneScheduleCount = allScheds.filter((s) => !ownedIds.has(s.id) && (s.enabled || s.kind === 'recurring')).length
    }
  } catch {
    /* ignore */
  }
  const automationCount =
    activeItems.filter((i) => i.assignee === 'agent').length +
    activeItems.filter((i) => i.trigger && i.trigger.kind).length +
    standaloneScheduleCount

  return {
    today: todayDateStr(now),
    weekEnd: endOfThisWeekStr(now),
    monthEnd: endOfThisMonthStr(now),
    quarterEnd: endOfThisQuarterStr(now),
    yearEnd: endOfThisYearStr(now),
    storageKind,
    uiPrefs,
    counts: { ...counts, automations: automationCount, standaloneSchedules: standaloneScheduleCount },
    lists: data.lists,
    items: filtered,
    calendarEvents,
    sync: {
      lastSyncAt: meta.lastSyncAt,
      lastError: meta.lastError,
      lastSummary: meta.lastSyncSummary
    }
  }
})

prism.tools.handle('thingsMutate', async (args = {}) => {
  const action = String(args.action || '')
  const { data } = await loadData()
  const meta = await loadSyncMeta()
  const now = new Date()
  const listById = new Map(data.lists.map((l) => [l.id, l]))

  const buildNewItem = (src) => {
    const title = typeof src.title === 'string' ? src.title.trim() : ''
    if (!title) throw new Error('提醒标题不能为空')
    let startDate = normalizeDateStr(src.startDate)
    if (startDate === undefined) startDate = null
    let dueDate = normalizeDateStr(src.dueDate)
    if (dueDate === undefined) dueDate = null
    if (startDate && dueDate && startDate > dueDate) {
      const tmp = startDate
      startDate = dueDate
      dueDate = tmp
    }
    const manualBucket = ACTIVE_BUCKETS.has(src.bucket) ? src.bucket : null
    if (!dueDate && !startDate && manualBucket === 'today') {
      dueDate = todayDateStr(now)
    }
    let remindAt = normalizeRemindAt(src.remindAt, startDate || dueDate || todayDateStr(now))
    if (remindAt === undefined) remindAt = null
    if (remindAt && !dueDate && !startDate) {
      dueDate = formatDateLocal(new Date(remindAt))
    }
    let endTime = normalizeEndTime(src.endTime)
    if (endTime === undefined) endTime = null
    if (!remindAt) endTime = null
    const listId = resolveListId(data, src.listId) ?? null
    const assignee = src.assignee === 'agent' ? 'agent' : 'human'
    const spaceRef = typeof src.spaceRef === 'string' && src.spaceRef.trim() ? src.spaceRef.trim() : ''
    const spaceMountId = typeof src.spaceMountId === 'string' && src.spaceMountId.trim() ? src.spaceMountId.trim() : ''
    const trigger = normalizeTrigger(src.trigger, spaceRef, spaceMountId) || null
    const finalBucket = trigger && trigger.status === 'watching' && !dueDate && !startDate && !manualBucket ? 'later' : manualBucket
    const rrule = normalizeRRule(src.rrule) ?? null
    const repeatMode = src.repeatMode === 'completion' ? 'completion' : 'schedule'
    const subtasks = normalizeSubtasks(src.subtasks)
    const stamp = new Date().toISOString()
    return {
      id: uid('th'),
      title,
      notes: typeof src.notes === 'string' ? src.notes.trim() : '',
      startDate,
      dueDate,
      remindAt,
      endTime,
      manualBucket: finalBucket,
      listId,
      completed: false,
      completedAt: null,
      priority: normalizePriority(src.priority),
      subtasks,
      assignee,
      agentPrompt: typeof src.agentPrompt === 'string' ? src.agentPrompt.trim() : '',
      agentStatus: 'idle',
      rrule,
      repeatMode,
      scheduleId: null,
      timeBlockMinutes: typeof src.timeBlockMinutes === 'number' && src.timeBlockMinutes > 0 ? Math.min(720, Math.round(src.timeBlockMinutes)) : 0,
      timeBlockStart: null,
      calendarEventId: null,
      ...(trigger ? { trigger } : {}),
      ...(spaceRef ? { spaceRef } : {}),
      ...(spaceMountId ? { spaceMountId } : {}),
      createdAt: stamp,
      updatedAt: stamp
    }
  }

  if (action === 'exportBase') {
    const res = await materializeBaseCards(data)
    return { ok: true, action: 'exportedBase', ...res }
  }

  if (action === 'savePrefs') {
    const uiPrefs = await saveUiPrefs(args.visibleColumns)
    return { ok: true, action: 'prefsSaved', uiPrefs }
  }

  if (action === 'listAutomations') {
    const schedRes = prism.schedules?.list
      ? await prism.schedules.list({ scope: 'all' }).catch(() => ({ ok: false, schedules: [] }))
      : { ok: false, schedules: [] }
    const hostScheds = schedRes && schedRes.ok && Array.isArray(schedRes.schedules) ? schedRes.schedules : []
    const hostById = new Map(hostScheds.map((s) => [s.id, s]))
    const linkedSchedIds = new Set()
    const automations = []

    for (const it of data.items || []) {
      if (it.completed) continue
      if (it.trigger && it.trigger.triggerScheduleId) linkedSchedIds.add(it.trigger.triggerScheduleId)
      if (it.assignee === 'agent') {
        if (it.scheduleId) linkedSchedIds.add(it.scheduleId)
        const hs = it.scheduleId ? hostById.get(it.scheduleId) : null
        let timeHHMM = '09:00'
        if (it.remindAt) {
          const rd = new Date(it.remindAt)
          if (!Number.isNaN(rd.getTime())) timeHHMM = `${pad2(rd.getHours())}:${pad2(rd.getMinutes())}`
        }
        automations.push({
          kind: 'things-agent',
          itemId: it.id,
          scheduleId: it.scheduleId || null,
          title: it.title,
          prompt: it.agentPrompt || it.notes || '',
          rrule: it.rrule || (hs && hs.rrule) || '',
          preview: formatSchedulePreview(it.rrule || (hs && hs.rrule) || '', timeHHMM, it.dueDate || ''),
          enabled: hs ? Boolean(hs.enabled) : Boolean(it.scheduleId),
          running: Boolean(hs && hs.running),
          nextRunAt: hs ? hs.nextRunAt : null,
          lastRunAt: hs ? hs.lastRunAt : null,
          lastError: hs ? hs.lastError || null : null,
          runCount: hs && Array.isArray(hs.runHistory) ? hs.runHistory.length : 0,
          runHistory: hs && Array.isArray(hs.runHistory) ? hs.runHistory : [],
          spaceRef: it.spaceRef || '',
          agentStatus: it.agentStatus || 'idle'
        })
      }
      if (it.trigger && it.trigger.kind) {
        const hs = it.trigger.triggerScheduleId ? hostById.get(it.trigger.triggerScheduleId) : null
        automations.push({
          kind: 'things-sentinel',
          itemId: it.id,
          scheduleId: it.trigger.triggerScheduleId || null,
          title: it.title,
          prompt: it.trigger.condition || '',
          triggerKind: it.trigger.kind,
          triggerStatus: it.trigger.status || 'watching',
          preview:
            it.trigger.kind === 'file'
              ? `文件落地 · ${it.trigger.relDir || '主空间'}`
              : it.trigger.kind === 'space'
                ? `进入目录 · ${it.trigger.relDir || it.spaceRef || '主空间'}`
                : `盯住网页 · ${it.trigger.interval || 'every:6h'}`,
          enabled: it.trigger.status !== 'paused',
          running: Boolean(hs && hs.running),
          nextRunAt: hs ? hs.nextRunAt : null,
          lastRunAt: it.trigger.lastCheckedAt ? Date.parse(it.trigger.lastCheckedAt) : hs ? hs.lastRunAt : null,
          lastError: hs ? hs.lastError || null : null,
          runCount: hs && Array.isArray(hs.runHistory) ? hs.runHistory.length : 0,
          runHistory: hs && Array.isArray(hs.runHistory) ? hs.runHistory : [],
          spaceRef: it.spaceRef || it.trigger.relDir || ''
        })
      }
    }

    for (const hs of hostScheds) {
      if (linkedSchedIds.has(hs.id)) continue
      if (!hs.enabled && hs.kind === 'once' && (!hs.runHistory || hs.runHistory.length === 0)) continue
      automations.push({
        kind: 'inbox-schedule',
        itemId: null,
        scheduleId: hs.id,
        title: hs.title,
        prompt: hs.prompt || '',
        mode: hs.mode || 'remind',
        rrule: hs.rrule || '',
        preview: hs.rrule
          ? formatSchedulePreview(hs.rrule)
          : hs.nextRunAt
            ? `单次 · ${formatDateLocal(new Date(hs.nextRunAt))} ${pad2(new Date(hs.nextRunAt).getHours())}:${pad2(new Date(hs.nextRunAt).getMinutes())}`
            : '一次性预约',
        enabled: Boolean(hs.enabled),
        running: Boolean(hs.running),
        nextRunAt: hs.nextRunAt || null,
        lastRunAt: hs.lastRunAt || null,
        lastError: hs.lastError || null,
        runCount: Array.isArray(hs.runHistory) ? hs.runHistory.length : 0,
        runHistory: Array.isArray(hs.runHistory) ? hs.runHistory : [],
        spaceRef: Array.isArray(hs.relPaths) && hs.relPaths[0] ? hs.relPaths[0] : ''
      })
    }

    return {
      ok: true,
      automations,
      stats: {
        total: automations.length,
        active: automations.filter((a) => a.enabled).length,
        running: automations.filter((a) => a.running).length,
        sentinels: automations.filter((a) => a.kind === 'things-sentinel').length,
        inboxOnly: automations.filter((a) => a.kind === 'inbox-schedule').length
      }
    }
  }

  if (action === 'runScheduleNow') {
    if (!prism.schedules?.runNow) return { ok: false, error: '当前 Prism Studio 版本暂不支持立即运行，请先重启更新' }
    let scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : ''
    let targetItem = null
    if (!scheduleId && typeof args.id === 'string' && args.id.trim()) {
      targetItem = data.items.find((x) => x.id === args.id.trim()) || null
      if (!targetItem) throw new Error('未找到对应待办')
      if (!targetItem.scheduleId && targetItem.assignee === 'agent') {
        await syncItemSchedule(targetItem, now)
        await saveData(data)
      }
      scheduleId = targetItem.scheduleId || ''
    }
    if (!scheduleId) return { ok: false, error: '该待办尚未排程，请先保存或选择执行时间' }
    const res = await prism.schedules.runNow(scheduleId, { allowShared: true })
    return res && typeof res === 'object' ? res : { ok: false, error: '立即运行失败' }
  }

  if (action === 'scheduleHistory') {
    if (!prism.schedules?.history) return { ok: true, runs: [], running: false }
    let scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : ''
    if (!scheduleId && typeof args.id === 'string' && args.id.trim()) {
      const targetItem = data.items.find((x) => x.id === args.id.trim())
      scheduleId = (targetItem && (targetItem.scheduleId || (targetItem.trigger && targetItem.trigger.triggerScheduleId))) || ''
    }
    if (!scheduleId) return { ok: true, runs: [], running: false, schedule: null }
    return await prism.schedules.history(scheduleId, { allowShared: true })
  }

  if (action === 'toggleSchedule') {
    let scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : ''
    if (!scheduleId && typeof args.id === 'string' && args.id.trim()) {
      const targetItem = data.items.find((x) => x.id === args.id.trim())
      scheduleId = (targetItem && targetItem.scheduleId) || ''
    }
    if (!scheduleId) return { ok: false, error: '该待办尚未排程' }
    const enable = args.enabled === true
    const res = enable
      ? await prism.schedules.resume(scheduleId, { allowShared: true })
      : await prism.schedules.pause(scheduleId, { allowShared: true })
    return res && typeof res === 'object' ? res : { ok: false, error: '切换状态失败' }
  }

  if (action === 'removeStandaloneSchedule') {
    const scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : ''
    if (!scheduleId) throw new Error('缺少 scheduleId')
    return await prism.schedules.remove(scheduleId, { allowShared: true })
  }

  if (action === 'adoptScheduleToThings') {
    const scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : ''
    if (!scheduleId) throw new Error('缺少 scheduleId')
    const existing = data.items.find((x) => x.scheduleId === scheduleId)
    if (existing) return { ok: true, item: enrichItem(existing, listById, now), adopted: false }
    const schedRes = await prism.schedules.list({ scope: 'all' }).catch(() => null)
    const found = schedRes && schedRes.ok && Array.isArray(schedRes.schedules)
      ? schedRes.schedules.find((s) => s.id === scheduleId)
      : null
    if (!found) throw new Error('未找到对应的收件箱定时计划')
    const nextDt = found.nextRunAt ? new Date(found.nextRunAt) : now
    const stamp = new Date().toISOString()
    const created = {
      id: uid('th'),
      title: String(found.title || '定时任务').replace(/^\[Things\]\s*/i, ''),
      notes: '',
      startDate: null,
      dueDate: formatDateLocal(nextDt),
      remindAt: nextDt.toISOString(),
      endTime: null,
      manualBucket: null,
      listId: null,
      completed: false,
      completedAt: null,
      priority: 0,
      subtasks: [],
      assignee: 'agent',
      agentPrompt: found.prompt || '',
      agentStatus: found.enabled ? 'scheduled' : 'idle',
      rrule: found.rrule || null,
      repeatMode: 'schedule',
      scheduleId: found.id,
      timeBlockMinutes: 0,
      timeBlockStart: null,
      calendarEventId: null,
      ...(Array.isArray(found.relPaths) && found.relPaths[0] ? { spaceRef: found.relPaths[0] } : {}),
      ...(found.mountId ? { spaceMountId: found.mountId } : {}),
      createdAt: stamp,
      updatedAt: stamp
    }
    data.items.unshift(created)
    await saveData(data)
    return { ok: true, item: enrichItem(created, listById, now), adopted: true }
  }

  if (action === 'create') {
    const item = buildNewItem(args)
    await syncItemSchedule(item, now)
    await syncItemTriggerInfra(prism, item)
    await syncItemTimeBlock(item)
    data.items.unshift(item)
    await saveData(data)
    await pushSingleItemToApple(data, meta, item)
    const caldav = await loadCalDavConfig()
    if (caldav.enabled && caldav.url) {
      await pushCalDavVTodo(prism, caldav, item, item.listId ? listById.get(item.listId)?.title : undefined).catch(() => undefined)
    }
    return { ok: true, action: 'created', item: enrichItem(item, listById, now) }
  }

  if (action === 'batchCreate') {
    const rawItems = Array.isArray(args.items) ? args.items.slice(0, 50) : []
    if (rawItems.length === 0) throw new Error('batchCreate 需要非空 items 数组')
    const created = []
    for (const raw of rawItems) {
      const item = buildNewItem(raw)
      await syncItemSchedule(item, now)
      await syncItemTriggerInfra(prism, item)
      await syncItemTimeBlock(item)
      data.items.unshift(item)
      created.push(item)
    }
    await saveData(data)
    for (const item of created) {
      await pushSingleItemToApple(data, meta, item)
    }
    return { ok: true, action: 'batchCreated', count: created.length, items: created.map((i) => enrichItem(i, listById, now)) }
  }

  if (action === 'createList') {
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title) throw new Error('清单名称不能为空')
    const existing = data.lists.find((l) => l.title.toLowerCase() === title.toLowerCase())
    if (existing) return { ok: true, action: 'existingList', list: existing }
    const color = typeof args.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(args.color) ? args.color : '#3b82f6'
    let externalId = null
    try {
      const r = await prism.reminders.createList(title, color)
      if (r && r.ok && r.list && r.list.id) externalId = r.list.id
    } catch {
      /* 离线或非 macOS 仅本地建清单 */
    }
    const list = { id: uid('list'), title, color, externalId }
    data.lists.push(list)
    await saveData(data)
    return { ok: true, action: 'createdList', list }
  }

  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) throw new Error(`${action} 需要提供 id`)
  const idx = data.items.findIndex((it) => it.id === id)
  if (idx === -1) throw new Error(`未找到提醒事项：${id}`)
  const item = data.items[idx]

  if (action === 'update') {
    if (typeof args.title === 'string' && args.title.trim()) item.title = args.title.trim()
    if (typeof args.notes === 'string') item.notes = args.notes.trim()
    if ('startDate' in args) {
      const ns = normalizeDateStr(args.startDate)
      if (ns !== undefined) item.startDate = ns
    }
    if ('dueDate' in args) {
      const nd = normalizeDateStr(args.dueDate)
      if (nd !== undefined) item.dueDate = nd
    }
    if (item.startDate && item.dueDate && item.startDate > item.dueDate) {
      const tmp = item.startDate
      item.startDate = item.dueDate
      item.dueDate = tmp
    }
    if ('remindAt' in args) {
      const nr = normalizeRemindAt(args.remindAt, item.startDate || item.dueDate || todayDateStr(now))
      if (nr !== undefined) {
        item.remindAt = nr
        if (nr && !item.dueDate && !item.startDate) item.dueDate = formatDateLocal(new Date(nr))
        if (!nr) item.endTime = null
      }
    }
    if ('endTime' in args) {
      const ne = normalizeEndTime(args.endTime)
      if (ne !== undefined) item.endTime = item.remindAt ? ne : null
    }
    if ('listId' in args) {
      const resolved = resolveListId(data, args.listId)
      if (resolved !== undefined) item.listId = resolved
    }
    if (ACTIVE_BUCKETS.has(args.bucket)) {
      item.manualBucket = args.bucket
    }
    if ('priority' in args) item.priority = normalizePriority(args.priority)
    if (Array.isArray(args.subtasks)) item.subtasks = normalizeSubtasks(args.subtasks)
    if ('spaceRef' in args) {
      const sr = typeof args.spaceRef === 'string' ? args.spaceRef.trim() : ''
      if (sr) item.spaceRef = sr
      else delete item.spaceRef
    }
    if ('spaceMountId' in args) {
      const sm = typeof args.spaceMountId === 'string' ? args.spaceMountId.trim() : ''
      if (sm) item.spaceMountId = sm
      else delete item.spaceMountId
    }
    if (args.assignee === 'human' || args.assignee === 'agent') {
      item.assignee = args.assignee
    }
    if (typeof args.agentPrompt === 'string') {
      item.agentPrompt = args.agentPrompt.trim()
    }
    if (args.agentStatus === 'idle' || args.agentStatus === 'scheduled' || args.agentStatus === 'review' || args.agentStatus === 'done') {
      item.agentStatus = args.agentStatus
    }
    if ('rrule' in args) {
      const nr = normalizeRRule(args.rrule)
      if (nr !== undefined) item.rrule = nr
    }
    if (args.repeatMode === 'schedule' || args.repeatMode === 'completion') {
      item.repeatMode = args.repeatMode
    }
    if ('timeBlockMinutes' in args && typeof args.timeBlockMinutes === 'number') {
      item.timeBlockMinutes = args.timeBlockMinutes > 0 ? Math.min(720, Math.round(args.timeBlockMinutes)) : 0
    }
    if ('trigger' in args) {
      const prevWatchId = item.trigger?.watchRuleId || null
      const prevSchedId = item.trigger?.triggerScheduleId || null
      const nextTrig = normalizeTrigger(args.trigger, item.spaceRef || '', item.spaceMountId || '')
      if (nextTrig === null) {
        await removeItemTriggerInfra(prism, item)
        delete item.trigger
      } else if (nextTrig) {
        // 保留既有底层 ID 供就地更新，类型变更时由 syncItemTriggerInfra 自动回收旧资源
        nextTrig.watchRuleId = nextTrig.watchRuleId || prevWatchId
        nextTrig.triggerScheduleId = nextTrig.triggerScheduleId || prevSchedId
        item.trigger = nextTrig
      }
    }
    item.updatedAt = new Date().toISOString()
    await syncItemSchedule(item, now)
    await syncItemTriggerInfra(prism, item)
    await syncItemTimeBlock(item)
    await saveData(data)
    await pushSingleItemToApple(data, meta, item)
    const caldav = await loadCalDavConfig()
    if (caldav.enabled && caldav.url) {
      await pushCalDavVTodo(prism, caldav, item, item.listId ? listById.get(item.listId)?.title : undefined).catch(() => undefined)
    }
    return { ok: true, action: 'updated', item: enrichItem(item, listById, now) }
  }

  if (action === 'fireTrigger') {
    const nowIso = new Date().toISOString()
    const evidence = typeof args.evidence === 'string' ? args.evidence.trim().slice(0, 400) : ''
    if (!item.trigger) {
      item.trigger = normalizeTrigger({ kind: 'world', status: 'triggered', condition: '已唤醒' })
    }
    item.trigger.status = 'triggered'
    item.trigger.triggeredAt = nowIso
    item.trigger.lastCheckedAt = nowIso
    if (evidence) {
      item.trigger.evidence = evidence
      const noteLine = `[⚡ 哨兵唤醒 ${nowIso.slice(5, 16).replace('T', ' ')}] ${evidence}`
      item.notes = item.notes ? `${item.notes}\n${noteLine}` : noteLine
    }
    // 命中跃升「今天」并推送强提醒到手机/手表
    item.manualBucket = 'today'
    item.dueDate = todayDateStr(now)
    item.updatedAt = nowIso
    if (item.trigger.once !== false) {
      await removeItemTriggerInfra(prism, item)
    }
    await saveData(data)
    await pushSingleItemToApple(data, meta, item)
    return { ok: true, action: 'triggerFired', item: enrichItem(item, listById, now) }
  }

  if (action === 'heartbeatTrigger') {
    const nowIso = new Date().toISOString()
    if (item.trigger) {
      item.trigger.lastCheckedAt = nowIso
      if (typeof args.evidence === 'string' && args.evidence.trim()) {
        item.trigger.evidence = args.evidence.trim().slice(0, 400)
      }
      await saveData(data)
    }
    return { ok: true, action: 'triggerHeartbeat', id: item.id, lastCheckedAt: nowIso }
  }

  if (action === 'pauseTrigger' || action === 'resumeTrigger') {
    if (!item.trigger) throw new Error('该待办未设置事件哨兵')
    item.trigger.status = action === 'pauseTrigger' ? 'paused' : 'watching'
    item.updatedAt = new Date().toISOString()
    await syncItemTriggerInfra(prism, item)
    await saveData(data)
    return { ok: true, action, item: enrichItem(item, listById, now) }
  }

  if (action === 'toggleSubtask') {
    const subId = typeof args.subtaskId === 'string' ? args.subtaskId.trim() : ''
    if (!subId) throw new Error('toggleSubtask 需要提供 subtaskId')
    if (!Array.isArray(item.subtasks)) item.subtasks = []
    const sub = item.subtasks.find((s) => s.id === subId)
    if (!sub) throw new Error(`未找到子任务：${subId}`)
    sub.completed = typeof args.completed === 'boolean' ? args.completed : !sub.completed
    item.updatedAt = new Date().toISOString()
    await saveData(data)
    return { ok: true, action: 'subtaskToggled', item: enrichItem(item, listById, now) }
  }

  if (action === 'complete') {
    const wasCompleted = Boolean(item.completed)
    const completed = args.completed !== false
    item.completed = completed
    item.completedAt = completed ? new Date().toISOString() : null
    item.updatedAt = new Date().toISOString()

    let nextItem = null
    if (completed && !wasCompleted && item.rrule && !item.recurrenceRolled) {
      const next = computeNextOccurrence(item, now)
      if (next) {
        item.recurrenceRolled = true
        const stamp = new Date().toISOString()
        nextItem = {
          id: uid('th'),
          title: item.title,
          notes: item.notes || '',
          startDate: next.startDate,
          dueDate: next.dueDate,
          remindAt: next.remindAt,
          endTime: next.remindAt ? item.endTime || null : null,
          manualBucket: null,
          listId: item.listId || null,
          completed: false,
          completedAt: null,
          priority: normalizePriority(item.priority),
          subtasks: Array.isArray(item.subtasks)
            ? item.subtasks.map((s) => ({ id: uid('st'), title: s.title, completed: false }))
            : [],
          assignee: item.assignee === 'agent' ? 'agent' : 'human',
          agentPrompt: item.agentPrompt || '',
          agentStatus: 'idle',
          rrule: next.rrule,
          repeatMode: item.repeatMode === 'completion' ? 'completion' : 'schedule',
          scheduleId: null,
          timeBlockMinutes: Number(item.timeBlockMinutes || 0),
          timeBlockStart: null,
          calendarEventId: null,
          ...(item.spaceRef ? { spaceRef: item.spaceRef } : {}),
          ...(item.spaceMountId ? { spaceMountId: item.spaceMountId } : {}),
          createdAt: stamp,
          updatedAt: stamp
        }
        await syncItemSchedule(nextItem, now)
        await syncItemTimeBlock(nextItem)
        data.items.unshift(nextItem)
      }
    }

    await syncItemSchedule(item, now)
    await syncItemTriggerInfra(prism, item)
    await syncItemTimeBlock(item)
    await saveData(data)
    const mapping = meta.externalMap[item.id]
    if (mapping && mapping.externalId) {
      await prism.reminders.complete(mapping.externalId, completed).catch(() => undefined)
      mapping.lastHash = syncHashOf(item)
      mapping.lastSyncedAt = new Date().toISOString()
      await saveSyncMeta(meta)
    } else {
      await pushSingleItemToApple(data, meta, item)
    }
    if (nextItem) {
      await pushSingleItemToApple(data, meta, nextItem)
      const caldav = await loadCalDavConfig()
      if (caldav.enabled && caldav.url) {
        await pushCalDavVTodo(prism, caldav, nextItem, nextItem.listId ? listById.get(nextItem.listId)?.title : undefined).catch(() => undefined)
      }
    }
    return {
      ok: true,
      action: completed ? 'completed' : 'reopened',
      item: enrichItem(item, listById, now),
      ...(nextItem ? { nextItem: enrichItem(nextItem, listById, now) } : {})
    }
  }

  if (action === 'moveBucket') {
    const target = args.bucket
    if (!ACTIVE_BUCKETS.has(target)) {
      throw new Error('moveBucket 需要 bucket 为 later / year / quarter / month / week / today')
    }
    const today = todayDateStr(now)
    const weekEnd = endOfThisWeekStr(now)
    const monthEnd = endOfThisMonthStr(now)
    const quarterEnd = endOfThisQuarterStr(now)
    const yearEnd = endOfThisYearStr(now)
    const wasCompleted = Boolean(item.completed)
    if (wasCompleted) {
      item.completed = false
      item.completedAt = null
    }
    item.manualBucket = target
    if (target === 'today') {
      item.dueDate = today
    } else if (target === 'week') {
      if (!item.dueDate || item.dueDate <= today || item.dueDate > weekEnd) {
        const tomorrow = addDaysStr(today, 1)
        item.dueDate = tomorrow <= weekEnd ? tomorrow : weekEnd
      }
    } else if (target === 'month') {
      if (item.dueDate && (item.dueDate <= weekEnd || item.dueDate > monthEnd)) {
        item.dueDate = null
        item.remindAt = null
      }
    } else if (target === 'quarter') {
      if (item.dueDate && (item.dueDate <= monthEnd || item.dueDate > quarterEnd)) {
        item.dueDate = null
        item.remindAt = null
      }
    } else if (target === 'year') {
      if (item.dueDate && (item.dueDate <= quarterEnd || item.dueDate > yearEnd)) {
        item.dueDate = null
        item.remindAt = null
      }
    } else if (target === 'later') {
      if (item.dueDate && item.dueDate <= yearEnd) {
        item.dueDate = null
        item.remindAt = null
      }
    }
    item.updatedAt = new Date().toISOString()
    await syncItemSchedule(item, now)
    await syncItemTriggerInfra(prism, item)
    await syncItemTimeBlock(item)
    await saveData(data)
    if (wasCompleted) {
      const mapping = meta.externalMap[item.id]
      if (mapping && mapping.externalId) {
        await prism.reminders.complete(mapping.externalId, false).catch(() => undefined)
      }
    }
    await pushSingleItemToApple(data, meta, item)
    return { ok: true, action: 'moved', item: enrichItem(item, listById, now) }
  }

  if (action === 'delete') {
    await removeItemSchedule(item)
    await removeItemTriggerInfra(prism, item)
    await removeItemTimeBlock(item)
    data.items.splice(idx, 1)
    await saveData(data)
    await deleteSingleItemFromApple(meta, id)
    const caldav = await loadCalDavConfig()
    if (caldav.enabled && caldav.url) {
      await deleteCalDavVTodo(prism, caldav, id).catch(() => undefined)
    }
    return { ok: true, action: 'deleted', id }
  }

  throw new Error(`不支持的操作：${action}`)
})

prism.tools.handle('thingsCapture', async (args = {}) => {
  const { data } = await loadData()
  return handleThingsCapture(prism, data, args, { todayDateStr })
})

prism.tools.handle('thingsSync', async (args = {}) => {
  const mode = typeof args.mode === 'string' ? args.mode : 'sync'
  if (mode === 'status') {
    const status = await prism.reminders.status().catch(() => ({ ok: false, supported: false }))
    const meta = await loadSyncMeta()
    const vaultInfo = await prism.vault.info().catch(() => ({ available: false }))
    const caldav = await loadCalDavConfig()
    return {
      ok: true,
      eventKit: status,
      caldav: { enabled: caldav.enabled, url: caldav.url, username: caldav.username, hasPassword: Boolean(caldav.password) },
      vault: vaultInfo,
      lastSyncAt: meta.lastSyncAt,
      lastError: meta.lastError,
      lastSummary: meta.lastSyncSummary
    }
  }
  if (mode === 'configureCaldav') {
    const prev = await loadCalDavConfig()
    const next = {
      enabled: typeof args.caldavEnabled === 'boolean' ? args.caldavEnabled : prev.enabled,
      url: typeof args.caldavUrl === 'string' ? args.caldavUrl.trim() : prev.url,
      username: typeof args.caldavUsername === 'string' ? args.caldavUsername.trim() : prev.username,
      password: typeof args.caldavPassword === 'string' && args.caldavPassword ? args.caldavPassword : prev.password
    }
    await prism.storage.set(CALDAV_CONFIG_KEY, next)
    return {
      ok: true,
      caldav: { enabled: next.enabled, url: next.url, username: next.username, hasPassword: Boolean(next.password) }
    }
  }
  if (mode === 'exportIcs') {
    const { data } = await loadData()
    const ics = serializeIcsFeed(data)
    const w = await prism.vault.write(ICS_FILE, ics).catch(() => ({ ok: false }))
    return { ok: Boolean(w && w.ok), file: ICS_FILE, bytes: ics.length }
  }
  if (mode === 'calendar') {
    return fetchTodayCalendarEvents()
  }
  const appleRes = await syncWithAppleReminders()
  const caldavCfg = await loadCalDavConfig()
  const caldavRes = caldavCfg.enabled && caldavCfg.url ? await syncWithCalDav() : null
  if (appleRes.ok || (caldavRes && caldavRes.ok)) {
    return {
      ok: true,
      apple: appleRes,
      ...(caldavRes ? { caldav: caldavRes } : {}),
      stats: appleRes.ok ? appleRes.stats : caldavRes.stats
    }
  }
  return caldavRes || appleRes
})

prism.log('prism-things sandbox ready')
