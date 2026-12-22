/**
 * 标准 RFC 5545 / RFC 4791 CalDAV 与 ICS 适配器（纯 ESM，零外部依赖，运行于 Prism 沙箱）。
 * - 支持生成标准 Things.ics（任意平台日历/任务软件可订阅或导入）；
 * - 支持通过 prism.net.fetch 对接标准 CalDAV 服务（Nextcloud / Fastmail / Radicale / Synology / iCloud 日历）。
 */

function pad2(n) {
  return String(n).padStart(2, '0')
}

function escapeIcsText(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
}

function unescapeIcsText(s) {
  return String(s || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

function formatUtcStamp(dateLike) {
  const d = dateLike ? new Date(dateLike) : new Date()
  if (Number.isNaN(d.getTime())) return formatUtcStamp(new Date())
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  )
}

function formatDateValue(dateStr) {
  return String(dateStr || '').replace(/-/g, '')
}

function parseIcsDate(raw) {
  if (!raw) return null
  const s = raw.trim()
  if (/^\d{8}$/.test(s)) {
    return { dateOnly: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, iso: null }
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(s)
  if (!m) return null
  const [, y, mo, d, hh, mi, ss, z] = m
  const dt = z
    ? new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss))
    : new Date(+y, +mo - 1, +d, +hh, +mi, +ss)
  if (Number.isNaN(dt.getTime())) return null
  return {
    dateOnly: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
    iso: dt.toISOString()
  }
}

/** 序列化单条待办为 RFC 5545 VTODO 块。 */
export function serializeVTodo(item, listTitle) {
  const uid = `${item.id}@prism-things`
  const lines = [
    'BEGIN:VTODO',
    `UID:${uid}`,
    `DTSTAMP:${formatUtcStamp(item.updatedAt)}`,
    `SUMMARY:${escapeIcsText(item.title)}`,
    `STATUS:${item.completed ? 'COMPLETED' : 'NEEDS-ACTION'}`
  ]
  if (item.notes) lines.push(`DESCRIPTION:${escapeIcsText(item.notes)}`)
  if (listTitle) lines.push(`CATEGORIES:${escapeIcsText(listTitle)}`)
  if (item.priority) lines.push(`PRIORITY:${Number(item.priority)}`)
  if (item.startDate) {
    lines.push(`DTSTART;VALUE=DATE:${formatDateValue(item.startDate)}`)
  }
  if (item.remindAt) {
    lines.push(`DUE:${formatUtcStamp(item.remindAt)}`)
  } else if (item.dueDate) {
    lines.push(`DUE;VALUE=DATE:${formatDateValue(item.dueDate)}`)
  }
  if (typeof item.rrule === 'string' && /^FREQ=/i.test(item.rrule.trim())) {
    lines.push(`RRULE:${item.rrule.trim().toUpperCase()}`)
  }
  if (item.completed && item.completedAt) {
    lines.push(`COMPLETED:${formatUtcStamp(item.completedAt)}`)
  }
  if (item.spaceRef) {
    lines.push(`URL:prism://space/${encodeURI(item.spaceRef)}`)
  }
  lines.push('END:VTODO')
  return lines.join('\r\n')
}

/** 序列化单条日历时间块为 RFC 5545 VEVENT 块。 */
export function serializeTimeBlockEvent(item) {
  if (!item.timeBlockStart || !item.timeBlockMinutes) return ''
  const start = new Date(item.timeBlockStart)
  if (Number.isNaN(start.getTime())) return ''
  const end = new Date(start.getTime() + Number(item.timeBlockMinutes) * 60_000)
  const lines = [
    'BEGIN:VEVENT',
    `UID:tb-${item.id}@prism-things`,
    `DTSTAMP:${formatUtcStamp(item.updatedAt)}`,
    `DTSTART:${formatUtcStamp(start)}`,
    `DTEND:${formatUtcStamp(end)}`,
    `SUMMARY:${escapeIcsText(item.title)}`
  ]
  if (item.notes) lines.push(`DESCRIPTION:${escapeIcsText(item.notes)}`)
  lines.push('END:VEVENT')
  return lines.join('\r\n')
}

/** 导出完整 Things.ics（包含全部未完成 VTODO + 已设定的日历时间块 VEVENT）。 */
export function serializeIcsFeed(data) {
  const listById = new Map((data.lists || []).map((l) => [l.id, l.title]))
  const blocks = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Prism Studio//Prism Things 1.2//ZH',
    'X-WR-CALNAME:Prism Things'
  ]
  for (const item of data.items || []) {
    if (!item.completed) {
      blocks.push(serializeVTodo(item, item.listId ? listById.get(item.listId) : undefined))
      const tb = serializeTimeBlockEvent(item)
      if (tb) blocks.push(tb)
    }
  }
  blocks.push('END:VCALENDAR')
  return blocks.join('\r\n') + '\r\n'
}

/** 解析 RFC 5545 文本中的 VTODO 与 VEVENT 组件。 */
export function parseIcsComponents(icsText) {
  const unfolded = String(icsText || '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '')
  const lines = unfolded.split(/\r?\n/)
  const todos = []
  const events = []
  let cur = null
  let kind = ''

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === 'BEGIN:VTODO') {
      cur = {}
      kind = 'VTODO'
      continue
    }
    if (line === 'BEGIN:VEVENT') {
      cur = {}
      kind = 'VEVENT'
      continue
    }
    if (line === 'END:VTODO' && cur && kind === 'VTODO') {
      const start = parseIcsDate(cur.DTSTART)
      const due = parseIcsDate(cur.DUE)
      const comp = parseIcsDate(cur.COMPLETED)
      const mod = parseIcsDate(cur['LAST-MODIFIED'] || cur.DTSTAMP)
      todos.push({
        id: cur.UID || '',
        title: unescapeIcsText(cur.SUMMARY || ''),
        notes: unescapeIcsText(cur.DESCRIPTION || ''),
        startDate: start ? start.dateOnly : null,
        dueDate: due ? due.dateOnly : null,
        remindAt: due ? due.iso : null,
        rrule: cur.RRULE ? String(cur.RRULE).trim() : null,
        completed: String(cur.STATUS || '').toUpperCase() === 'COMPLETED',
        completedAt: comp ? comp.iso : null,
        priority: Number(cur.PRIORITY || 0) || 0,
        listTitle: unescapeIcsText(cur.CATEGORIES || ''),
        lastModified: mod ? mod.iso : null,
        url: cur.URL || ''
      })
      cur = null
      kind = ''
      continue
    }
    if (line === 'END:VEVENT' && cur && kind === 'VEVENT') {
      const st = parseIcsDate(cur.DTSTART)
      const en = parseIcsDate(cur.DTEND)
      if (st) {
        events.push({
          id: cur.UID || '',
          title: unescapeIcsText(cur.SUMMARY || ''),
          start: st.iso || `${st.dateOnly}T00:00:00.000Z`,
          end: (en && (en.iso || `${en.dateOnly}T23:59:59.000Z`)) || st.iso || `${st.dateOnly}T23:59:59.000Z`,
          allDay: !st.iso,
          calendarTitle: 'CalDAV',
          location: unescapeIcsText(cur.LOCATION || '')
        })
      }
      cur = null
      kind = ''
      continue
    }
    if (!cur) continue
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const keyPart = line.slice(0, colon)
    const valPart = line.slice(colon + 1)
    const key = keyPart.split(';')[0].toUpperCase()
    cur[key] = valPart
  }

  return { todos, events }
}

function decodeBase64Utf8(b64) {
  const bin = atob(b64 || '')
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder('utf-8').decode(bytes)
}

function encodeBasicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return `Basic ${btoa(bin)}`
}

function extractXmlCalendarData(xmlText) {
  const matches = []
  const re = /<(?:[a-z0-9_-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?calendar-data>/gi
  let m
  while ((m = re.exec(xmlText)) !== null) {
    const raw = m[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
    matches.push(raw)
  }
  return matches
}

/** 经 prism.net.fetch 调用标准 CalDAV REPORT 拉取远端 VTODO 与今日 VEVENT。 */
export async function pullCalDavCollection(prism, config, opts = {}) {
  const url = String(config.url || '').trim().replace(/\/+$/, '') + '/'
  const headers = {
    'Content-Type': 'application/xml; charset=utf-8',
    Depth: '1',
    ...(config.username ? { Authorization: encodeBasicAuth(config.username, config.password || '') } : {})
  }
  const compFilter = opts.component === 'VEVENT' ? 'VEVENT' : 'VTODO'
  const timeRange =
    opts.start && opts.end
      ? `<C:time-range start="${formatUtcStamp(opts.start)}" end="${formatUtcStamp(opts.end)}"/>`
      : ''
  const body =
    '<?xml version="1.0" encoding="utf-8" ?>' +
    '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
    '<D:prop><D:getetag/><C:calendar-data/></D:prop>' +
    `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="${compFilter}">${timeRange}</C:comp-filter></C:comp-filter></C:filter>` +
    '</C:calendar-query>'

  const resp = await prism.net.fetch(url, { method: 'REPORT', headers, body })
  if (!resp || !resp.ok) {
    return { ok: false, status: resp && resp.status, error: `CalDAV REPORT 失败（HTTP ${(resp && resp.status) || 0}）` }
  }
  const xml = decodeBase64Utf8(resp.base64)
  const blocks = extractXmlCalendarData(xml)
  const todos = []
  const events = []
  for (const b of blocks) {
    const parsed = parseIcsComponents(b)
    todos.push(...parsed.todos)
    events.push(...parsed.events)
  }
  return { ok: true, todos, events }
}

/** 经 prism.net.fetch PUT 单条 VTODO 到 CalDAV 集合。 */
export async function pushCalDavVTodo(prism, config, item, listTitle) {
  const base = String(config.url || '').trim().replace(/\/+$/, '')
  const uid = encodeURIComponent(`${item.id}@prism-things`)
  const ics =
    'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Prism Studio//Prism Things 1.2//ZH\r\n' +
    serializeVTodo(item, listTitle) +
    '\r\nEND:VCALENDAR\r\n'
  const headers = {
    'Content-Type': 'text/calendar; charset=utf-8',
    ...(config.username ? { Authorization: encodeBasicAuth(config.username, config.password || '') } : {})
  }
  const resp = await prism.net.fetch(`${base}/${uid}.ics`, { method: 'PUT', headers, body: ics })
  return { ok: Boolean(resp && resp.ok), status: resp && resp.status }
}

/** 经 prism.net.fetch DELETE 远端 CalDAV VTODO。 */
export async function deleteCalDavVTodo(prism, config, localId) {
  const base = String(config.url || '').trim().replace(/\/+$/, '')
  const uid = encodeURIComponent(`${localId}@prism-things`)
  const headers = {
    ...(config.username ? { Authorization: encodeBasicAuth(config.username, config.password || '') } : {})
  }
  const resp = await prism.net.fetch(`${base}/${uid}.ics`, { method: 'DELETE', headers })
  return { ok: Boolean(resp && (resp.ok || resp.status === 404)), status: resp && resp.status }
}
