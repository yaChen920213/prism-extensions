/**
 * RFC 5545 RRULE 周期计算引擎（零外部依赖，纯 ESM，兼容 Prism 沙箱与 Node）。
 * 支持全部 12 档预设（永不/每小时/每天/工作日/周末/每周/每两周/每月/每3个月/每6个月/每年/自定义），
 * 支持双重复基准：schedule（固定日程基准）与 completion（按完成日顺延），以及 COUNT / UNTIL 结束条件。
 */

const VALID_FREQS = new Set(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'])
const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const DAY_LABELS = { MO: '一', TU: '二', WE: '三', TH: '四', FR: '五', SA: '六', SU: '日' }
const WEEKDAY_ORDER = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatDateLocal(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function parseDateParts(str) {
  if (typeof str !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim())
  if (!m) return null
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }
}

function makeLocalDate(y, m, d, hh = 0, mm = 0) {
  return new Date(y, m - 1, d, hh, mm, 0, 0)
}

function addDaysLocal(dateStr, delta) {
  const p = parseDateParts(dateStr)
  if (!p) return null
  const dt = new Date(p.y, p.m - 1, p.d + delta)
  return formatDateLocal(dt)
}

function diffDaysLocal(startStr, endStr) {
  const a = parseDateParts(startStr)
  const b = parseDateParts(endStr)
  if (!a || !b) return 0
  const t1 = Date.UTC(a.y, a.m - 1, a.d)
  const t2 = Date.UTC(b.y, b.m - 1, b.d)
  return Math.round((t2 - t1) / 86_400_000)
}

function addMonthsClamped(y, m, d, deltaMonths) {
  const total = (y * 12 + (m - 1)) + deltaMonths
  const ny = Math.floor(total / 12)
  const nm = (total % 12) + 1
  const maxDay = new Date(ny, nm, 0).getDate()
  return { y: ny, m: nm, d: Math.min(d, maxDay) }
}

function mondayIndex(dateObj) {
  // Mon=0 .. Sun=6
  return (dateObj.getDay() + 6) % 7
}

export function isStandardRRule(raw) {
  return typeof raw === 'string' && /(?:^|;)FREQ=(?:HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)(?:;|$)/i.test(raw.trim())
}

export function isLegacyAgentRRule(raw) {
  return typeof raw === 'string' && /^(?:daily@\d{1,2}:\d{2}|weekly:[1-7](?:,[1-7])*@\d{1,2}:\d{2}|monthly:(?:[1-9]|[12]\d|3[01])@\d{1,2}:\d{2}|every:\d+h)$/i.test(raw.trim())
}

/** 将 Things 周期规则与时间转换为 Prism 主进程 InboxSchedule 原生 rrule（不兼容则返回 null 走单次 runAt）。 */
export function toHostScheduleRrule(rawRrule, timeHHMM = '09:00', fallbackDateStr = '') {
  if (typeof rawRrule !== 'string' || !rawRrule.trim()) return null
  const s = rawRrule.trim()
  if (isLegacyAgentRRule(s)) return s
  const r = parseRRule(s)
  if (!r) return null
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(timeHHMM || '').trim())
  const clock = tm ? `${pad2(Number(tm[1]))}:${tm[2]}` : '09:00'
  if (r.freq === 'HOURLY') {
    const h = Math.max(1, Math.min(24, r.interval || 1))
    return `every:${h}h`
  }
  if (r.freq === 'DAILY' && r.interval === 1) {
    return `daily@${clock}`
  }
  if (r.freq === 'WEEKLY' && r.interval === 1) {
    const dayMap = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 }
    let days = r.byday.map((c) => dayMap[c]).filter(Boolean)
    if (days.length === 0) {
      const p = parseDateParts(fallbackDateStr)
      const d = p ? makeLocalDate(p.y, p.m, p.d) : new Date()
      const jsDay = d.getDay()
      days = [jsDay === 0 ? 7 : jsDay]
    }
    return `weekly:${Array.from(new Set(days)).sort((a, b) => a - b).join(',')}@${clock}`
  }
  if (r.freq === 'MONTHLY' && r.interval === 1) {
    const p = parseDateParts(fallbackDateStr)
    const day = p ? p.d : new Date().getDate()
    return `monthly:${Math.max(1, Math.min(31, day))}@${clock}`
  }
  return null
}

/** 生成 GMT+8 自然语言调度预览（供 Things 自动化设置与统一列表显示）。 */
export function formatSchedulePreview(rawRrule, timeHHMM = '', dueDateStr = '') {
  const offsetMin = -new Date().getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absH = Math.floor(Math.abs(offsetMin) / 60)
  const tz = `GMT${sign}${absH}`
  const s = typeof rawRrule === 'string' ? rawRrule.trim() : ''
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(timeHHMM || '').trim())
  const clock = tm ? `${pad2(Number(tm[1]))}:${tm[2]}` : '09:00'

  if (!s) {
    if (dueDateStr) {
      const p = parseDateParts(dueDateStr)
      if (p) return `单次 · ${tz} ${p.m}月${p.d}日 ${clock}`
    }
    return `单次 · ${tz} ${clock}`
  }
  const mm = /^monthly:(\d{1,2})@(\d{1,2}:\d{2})$/i.exec(s)
  if (mm) return `${tz} 每月 ${Number(mm[1])} 号 ${mm[2]}`
  const dm = /^daily@(\d{1,2}:\d{2})$/i.exec(s)
  if (dm) return `${tz} 每天 ${dm[1]}`
  const wm = /^weekly:([1-7,]+)@(\d{1,2}:\d{2})$/i.exec(s)
  if (wm) {
    const map = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' }
    const days = wm[1].split(',').map((n) => Number(n)).filter((n) => n >= 1 && n <= 7)
    const key = days.join(',')
    if (key === '1,2,3,4,5') return `${tz} 工作日 ${wm[2]}`
    if (key === '6,7') return `${tz} 周末 ${wm[2]}`
    return `${tz} 每周${days.map((d) => map[d]).join('、')} ${wm[2]}`
  }
  const em = /^every:(\d+)h$/i.exec(s)
  if (em) return `${tz} 每 ${Number(em[1])} 小时`

  const desc = describeRRule(s, 'schedule')
  if (desc) {
    const p = parseDateParts(dueDateStr)
    if (desc === '每月' && p) return `${tz} 每月 ${p.d} 号 ${clock}`
    return desc.includes('小时') ? `${tz} ${desc}` : `${tz} ${desc} ${clock}`
  }
  return `${tz} ${s}`
}

/** 解析标准 RFC 5545 RRULE 或旧版简写为结构化对象；非法返回 null。 */
export function parseRRule(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null

  // 兼容旧版 Prism 定时简写
  if (/^daily@\d{2}:\d{2}$/i.test(s)) {
    return { freq: 'DAILY', interval: 1, byday: [], count: null, until: null }
  }
  const wm = /^weekly:([1-7,]+)@\d{1,2}:\d{2}$/i.exec(s)
  if (wm) {
    const map = { 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', 7: 'SU' }
    const byday = wm[1].split(',').map((n) => map[Number(n)]).filter(Boolean)
    return { freq: 'WEEKLY', interval: 1, byday: byday.length > 0 ? byday : ['MO'], count: null, until: null }
  }
  const mm = /^monthly:(\d{1,2})@\d{1,2}:\d{2}$/i.exec(s)
  if (mm) {
    return { freq: 'MONTHLY', interval: 1, byday: [], count: null, until: null }
  }
  const em = /^every:(\d+)h$/i.exec(s)
  if (em) {
    return { freq: 'HOURLY', interval: Math.max(1, Number(em[1]) || 1), byday: [], count: null, until: null }
  }

  const cleaned = s.replace(/^RRULE:/i, '')
  const map = {}
  for (const part of cleaned.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const k = part.slice(0, eq).trim().toUpperCase()
    const v = part.slice(eq + 1).trim().toUpperCase()
    if (k && v) map[k] = v
  }
  if (!VALID_FREQS.has(map.FREQ)) return null

  const interval = Math.max(1, Math.min(999, Number.parseInt(map.INTERVAL || '1', 10) || 1))
  const byday = map.BYDAY
    ? Array.from(new Set(map.BYDAY.split(',').map((x) => x.trim()).filter((x) => DAY_CODES.includes(x))))
        .sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
    : []
  let count = null
  if (map.COUNT) {
    const c = Number.parseInt(map.COUNT, 10)
    if (Number.isFinite(c) && c > 0) count = Math.min(9999, c)
  }
  let until = null
  if (map.UNTIL) {
    const um = /^(\d{4})(\d{2})(\d{2})/.exec(map.UNTIL)
    if (um) until = `${um[1]}-${um[2]}-${um[3]}`
  }
  return { freq: map.FREQ, interval, byday, count, until }
}

/** 序列化结构化规则为标准 RFC 5545 RRULE 字符串。 */
export function serializeRRule(spec) {
  if (!spec || !VALID_FREQS.has(String(spec.freq || '').toUpperCase())) return null
  const freq = String(spec.freq).toUpperCase()
  const interval = Math.max(1, Math.min(999, Number.parseInt(String(spec.interval ?? 1), 10) || 1))
  const parts = [`FREQ=${freq}`]
  if (interval > 1) parts.push(`INTERVAL=${interval}`)
  if (freq === 'WEEKLY' && Array.isArray(spec.byday) && spec.byday.length > 0) {
    const days = Array.from(new Set(spec.byday.map((x) => String(x).toUpperCase()).filter((x) => DAY_CODES.includes(x))))
      .sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
    if (days.length > 0 && days.length < 7) parts.push(`BYDAY=${days.join(',')}`)
  }
  if (spec.until) {
    const p = parseDateParts(spec.until)
    if (p) parts.push(`UNTIL=${p.y}${pad2(p.m)}${pad2(p.d)}`)
  } else if (spec.count && Number(spec.count) > 0) {
    parts.push(`COUNT=${Math.min(9999, Math.round(Number(spec.count)))}`)
  }
  return parts.join(';')
}

/** 校验并归一 RRULE（标准规则归一，旧简写原样保留，空或非法返回 null）。 */
export function normalizeRRule(raw) {
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return null
  if (isLegacyAgentRRule(s)) return s
  const parsed = parseRRule(s)
  return parsed ? serializeRRule(parsed) : null
}

/** 生成简洁中文可读标签（供卡片、胶囊、Things.md 共用）。 */
export function describeRRule(raw, repeatMode = 'schedule') {
  const r = parseRRule(raw)
  if (!r) return ''
  const suffix = repeatMode === 'completion' ? '·顺延' : ''
  const daysKey = r.byday.join(',')
  if (r.freq === 'HOURLY') {
    return (r.interval === 1 ? '每小时' : `每${r.interval}小时`) + suffix
  }
  if (r.freq === 'DAILY') {
    return (r.interval === 1 ? '每天' : `每${r.interval}天`) + suffix
  }
  if (r.freq === 'WEEKLY') {
    if (r.interval === 1 && daysKey === 'MO,TU,WE,TH,FR') return '工作日' + suffix
    if (r.interval === 1 && daysKey === 'SA,SU') return '周末' + suffix
    if (r.byday.length === 0) {
      if (r.interval === 1) return '每周' + suffix
      if (r.interval === 2) return '每两周' + suffix
      return `每${r.interval}周` + suffix
    }
    const dayStr = r.byday.map((d) => DAY_LABELS[d] || d).join('、')
    return (r.interval === 1 ? `每周${dayStr}` : `每${r.interval}周(${dayStr})`) + suffix
  }
  if (r.freq === 'MONTHLY') {
    if (r.interval === 1) return '每月' + suffix
    if (r.interval === 3) return '每3个月' + suffix
    if (r.interval === 6) return '每6个月' + suffix
    return `每${r.interval}个月` + suffix
  }
  if (r.freq === 'YEARLY') {
    return (r.interval === 1 ? '每年' : `每${r.interval}年`) + suffix
  }
  return ''
}

function nextWeeklyByDay(baseDateStr, interval, byday) {
  const p = parseDateParts(baseDateStr)
  if (!p) return null
  const baseDt = makeLocalDate(p.y, p.m, p.d)
  const targetIdx = new Set(byday.map((c) => WEEKDAY_ORDER.indexOf(c)).filter((i) => i >= 0))
  if (targetIdx.size === 0) return addDaysLocal(baseDateStr, interval * 7)

  const baseDow = mondayIndex(baseDt)
  // 1) 同周内往后找最近匹配日
  for (let d = baseDow + 1; d <= 6; d++) {
    if (targetIdx.has(d)) {
      return addDaysLocal(baseDateStr, d - baseDow)
    }
  }
  // 2) 跨入下 interval 周的第一个匹配日
  const firstDay = Math.min(...targetIdx)
  const daysToNextMonday = 7 - baseDow
  const delta = daysToNextMonday + (interval - 1) * 7 + firstDay
  return addDaysLocal(baseDateStr, delta)
}

/**
 * 计算下一次重复实例的时间字段；若已达到 COUNT/UNTIL 上限或无有效规则则返回 null。
 * @returns {{ startDate: string|null, dueDate: string|null, remindAt: string|null, rrule: string|null } | null}
 */
export function computeNextOccurrence(item, now = new Date()) {
  const r = parseRRule(item && item.rrule)
  if (!r) return null
  if (r.count !== null && r.count <= 1) return null

  const mode = item.repeatMode === 'completion' ? 'completion' : 'schedule'
  const todayStr = formatDateLocal(now)

  // 提取原有起止跨度与时刻（HH:MM）
  const hasSpan = Boolean(item.startDate && item.dueDate)
  const spanDays = hasSpan ? Math.max(0, diffDaysLocal(item.startDate, item.dueDate)) : 0
  let clockH = null
  let clockM = null
  if (item.remindAt) {
    const rd = new Date(item.remindAt)
    if (!Number.isNaN(rd.getTime())) {
      clockH = rd.getHours()
      clockM = rd.getMinutes()
    }
  }

  let nextDueDate = null
  let nextRemindAt = null

  if (r.freq === 'HOURLY') {
    let baseDt
    if (mode === 'completion') {
      baseDt = new Date(now.getTime())
      baseDt.setSeconds(0, 0)
    } else if (item.remindAt && !Number.isNaN(Date.parse(item.remindAt))) {
      baseDt = new Date(item.remindAt)
    } else if (item.dueDate) {
      const p = parseDateParts(item.dueDate)
      baseDt = p ? makeLocalDate(p.y, p.m, p.d, now.getHours(), 0) : new Date(now.getTime())
    } else {
      baseDt = new Date(now.getTime())
      baseDt.setMinutes(0, 0, 0)
    }
    const stepMs = r.interval * 3_600_000
    let nextDt = new Date(baseDt.getTime() + stepMs)
    // 每小时防堆积：若已落后当前时间，跳到下一个严格晚于 now 的时间点
    while (nextDt.getTime() <= now.getTime()) {
      nextDt = new Date(nextDt.getTime() + stepMs)
    }
    nextDueDate = formatDateLocal(nextDt)
    nextRemindAt = nextDt.toISOString()
  } else {
    const baseDateStr =
      mode === 'completion'
        ? todayStr
        : item.dueDate || item.startDate || (item.remindAt ? formatDateLocal(new Date(item.remindAt)) : todayStr)
    const bp = parseDateParts(baseDateStr) || parseDateParts(todayStr)

    if (r.freq === 'DAILY') {
      nextDueDate = addDaysLocal(baseDateStr, r.interval)
    } else if (r.freq === 'WEEKLY') {
      nextDueDate = r.byday.length > 0 ? nextWeeklyByDay(baseDateStr, r.interval, r.byday) : addDaysLocal(baseDateStr, r.interval * 7)
    } else if (r.freq === 'MONTHLY') {
      const nm = addMonthsClamped(bp.y, bp.m, bp.d, r.interval)
      nextDueDate = `${nm.y}-${pad2(nm.m)}-${pad2(nm.d)}`
    } else if (r.freq === 'YEARLY') {
      const ny = addMonthsClamped(bp.y, bp.m, bp.d, r.interval * 12)
      nextDueDate = `${ny.y}-${pad2(ny.m)}-${pad2(ny.d)}`
    }

    if (nextDueDate && clockH !== null && clockM !== null) {
      const np = parseDateParts(nextDueDate)
      if (np) nextRemindAt = makeLocalDate(np.y, np.m, np.d, clockH, clockM).toISOString()
    }
  }

  if (!nextDueDate) return null
  if (r.until && nextDueDate > r.until) return null

  const nextStartDate = hasSpan ? addDaysLocal(nextDueDate, -spanDays) : item.startDate ? nextDueDate : null

  let nextRrule = item.rrule
  if (r.count !== null) {
    nextRrule = serializeRRule({ ...r, count: r.count - 1 })
  }

  return {
    startDate: nextStartDate,
    dueDate: nextDueDate,
    remindAt: nextRemindAt,
    rrule: nextRrule
  }
}
