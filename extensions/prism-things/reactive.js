/**
 * Reactive Things 事件哨兵引擎：统一管理 file（目录监听）/ world（网页周期巡检）/ space（空间进入唤醒）。
 * - 遵守 Less structure：仅用一句自然语言 condition + 最小元数据，不堆复杂规则 DSL。
 * - 默认 once=true：命中后自动 disarm（移除监听规则/定时巡检），把待办推入「今天」并推送 Apple 提醒。
 */

export const ALLOWED_WORLD_INTERVALS = new Set([
  'every:1h',
  'every:2h',
  'every:4h',
  'every:6h',
  'every:12h',
  'daily@09:00',
  'daily@18:00',
  'weekly:1@09:00'
])

function cleanRelDir(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

function cleanExts(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : []
  return Array.from(
    new Set(
      arr
        .map((x) => String(x || '').trim().replace(/^\.+/, '').toLowerCase())
        .filter((x) => /^[a-z0-9]{1,12}$/.test(x))
    )
  ).slice(0, 16)
}

/** 归一化 trigger 对象；传入 null/空对象返回 null（表示清除哨兵）。 */
export function normalizeTrigger(raw, fallbackSpaceRef, fallbackMountId) {
  if (raw === null || raw === false) return null
  if (!raw || typeof raw !== 'object') return undefined
  const kind = raw.kind === 'file' || raw.kind === 'world' || raw.kind === 'space' ? raw.kind : ''
  if (!kind) return null

  const condition = String(raw.condition || '').trim().slice(0, 240)
  const relDir = cleanRelDir(raw.relDir !== undefined ? raw.relDir : fallbackSpaceRef)
  const mountId = String(raw.mountId || fallbackMountId || '').trim().slice(0, 128)
  const url = String(raw.url || '').trim().slice(0, 600)
  const rawInterval = String(raw.interval || 'every:6h').trim().toLowerCase()
  const interval = ALLOWED_WORLD_INTERVALS.has(rawInterval) ? rawInterval : 'every:6h'
  const status =
    raw.status === 'watching' || raw.status === 'triggered' || raw.status === 'paused'
      ? raw.status
      : 'watching'

  return {
    kind,
    status,
    condition:
      condition ||
      (kind === 'file'
        ? '目录有匹配新文件落盘时唤醒'
        : kind === 'world'
          ? '目标页面出现期待变化时唤醒'
          : '下次打开此空间目录时提醒'),
    once: raw.once !== false,
    ...(kind === 'file' || kind === 'space' ? { relDir } : {}),
    ...(mountId ? { mountId } : {}),
    ...(kind === 'file' ? { extensions: cleanExts(raw.extensions) } : {}),
    ...(kind === 'world' && url ? { url } : {}),
    ...(kind === 'world' ? { interval } : {}),
    followUpAction: raw.followUpAction === 'agent' ? 'agent' : 'remind',
    followUpPrompt: String(raw.followUpPrompt || '').trim().slice(0, 400),
    watchRuleId: typeof raw.watchRuleId === 'string' ? raw.watchRuleId : null,
    triggerScheduleId: typeof raw.triggerScheduleId === 'string' ? raw.triggerScheduleId : null,
    lastCheckedAt: typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null,
    triggeredAt: typeof raw.triggeredAt === 'string' ? raw.triggeredAt : null,
    evidence: typeof raw.evidence === 'string' ? raw.evidence.slice(0, 400) : ''
  }
}

export function buildFileSentinelPrompt(item) {
  const t = item.trigger
  const lines = [
    `[Prism Things 文件哨兵 · ${item.id}] 待办：「${item.title}」`,
    `触发条件：${t.condition}`,
    t.relDir ? `监听目录：${t.relDir}` : '',
    t.followUpAction === 'agent' && t.followUpPrompt ? `命中后附加动作：${t.followUpPrompt}` : '',
    `请检查本次落盘/变更的文件是否满足触发条件：`,
    `- 若满足：${t.followUpAction === 'agent' ? '先完成上述附加动作，再' : ''}调用 thingsMutate({ action: "fireTrigger", id: "${item.id}", evidence: "<简洁说明命中的文件路径与关键发现>" }) 唤醒待办并推送提醒。`,
    `- 若不满足：调用 thingsMutate({ action: "heartbeatTrigger", id: "${item.id}", evidence: "已检变更文件，暂未满足条件" }) 保持静默待命。`
  ].filter(Boolean)
  return lines.join('\n')
}

export function buildWorldSentinelPrompt(item) {
  const t = item.trigger
  const lines = [
    `[Prism Things 现实世界哨兵 · ${item.id}] 待办：「${item.title}」`,
    t.url ? `监测目标 URL：${t.url}` : '',
    `命中条件：${t.condition}`,
    item.notes ? `背景备注：${item.notes.slice(0, 260)}` : '',
    t.followUpAction === 'agent' && t.followUpPrompt ? `命中后附加动作：${t.followUpPrompt}` : '',
    `请联网核查当前状态是否满足命中条件：`,
    `- 若未满足：只需调用 thingsMutate({ action: "heartbeatTrigger", id: "${item.id}" }) 静默更新巡检时间，不要打扰用户。`,
    `- 若已满足：${t.followUpAction === 'agent' ? '先完成上述附加动作，再' : ''}调用 thingsMutate({ action: "fireTrigger", id: "${item.id}", evidence: "<命中事实、关键数值/摘录与来源链接>" }) 立即将待办推入「今天」并推送提醒。`
  ].filter(Boolean)
  return lines.join('\n')
}

export async function removeItemTriggerInfra(prism, item) {
  const t = item && item.trigger
  if (!t) return
  if (t.watchRuleId && prism.watch && prism.watch.remove) {
    await prism.watch.remove(t.watchRuleId).catch(() => undefined)
    t.watchRuleId = null
  }
  if (t.triggerScheduleId && prism.schedules && prism.schedules.remove) {
    await prism.schedules.remove(t.triggerScheduleId).catch(() => undefined)
    t.triggerScheduleId = null
  }
}

/** 根据 item.trigger 当前状态同步底层 FolderWatchRule 或 InboxSchedule。 */
export async function syncItemTriggerInfra(prism, item) {
  const t = item && item.trigger
  if (!t) return

  const activeWatching = !item.completed && t.status === 'watching'

  // 1. file 哨兵 → prism.watch
  if (t.kind === 'file') {
    if (t.triggerScheduleId && prism.schedules && prism.schedules.remove) {
      await prism.schedules.remove(t.triggerScheduleId).catch(() => undefined)
      t.triggerScheduleId = null
    }
    if (!activeWatching) {
      if (t.watchRuleId && prism.watch && prism.watch.remove) {
        await prism.watch.remove(t.watchRuleId).catch(() => undefined)
        t.watchRuleId = null
      }
      return
    }
    if (prism.watch && prism.watch.upsert) {
      try {
        const res = await prism.watch.upsert({
          ...(t.watchRuleId ? { id: t.watchRuleId } : {}),
          name: `[Things哨兵] ${item.title}`.slice(0, 64),
          enabled: true,
          mountId: t.mountId || item.spaceMountId || '',
          relDir: t.relDir || '',
          extensions: t.extensions || [],
          mode: 'auto-dispatch',
          prompt: buildFileSentinelPrompt(item),
          cooldownSeconds: 20,
          maxPerHour: 6
        })
        if (res && res.ok && res.rule && res.rule.id) {
          t.watchRuleId = res.rule.id
        }
      } catch (err) {
        prism.log('syncItemTriggerInfra(file) failed:', err instanceof Error ? err.message : String(err))
      }
    }
    return
  }

  // 2. world 哨兵 → prism.schedules (recurring interval)
  if (t.kind === 'world') {
    if (t.watchRuleId && prism.watch && prism.watch.remove) {
      await prism.watch.remove(t.watchRuleId).catch(() => undefined)
      t.watchRuleId = null
    }
    if (!activeWatching) {
      if (t.triggerScheduleId && prism.schedules && prism.schedules.remove) {
        await prism.schedules.remove(t.triggerScheduleId).catch(() => undefined)
        t.triggerScheduleId = null
      }
      return
    }
    if (prism.schedules && prism.schedules.create) {
      if (t.triggerScheduleId) {
        await prism.schedules.remove(t.triggerScheduleId).catch(() => undefined)
        t.triggerScheduleId = null
      }
      try {
        const res = await prism.schedules.create({
          title: `[Things哨兵] ${item.title}`.slice(0, 120),
          prompt: buildWorldSentinelPrompt(item),
          mode: 'run',
          rrule: t.interval || 'every:6h',
          ...(item.spaceMountId ? { mountId: item.spaceMountId } : {}),
          ...(item.spaceRef ? { relPaths: [item.spaceRef] } : {})
        })
        if (res && res.ok && res.schedule && res.schedule.id) {
          t.triggerScheduleId = res.schedule.id
        }
      } catch (err) {
        prism.log('syncItemTriggerInfra(world) failed:', err instanceof Error ? err.message : String(err))
      }
    }
    return
  }

  // 3. space 哨兵不需要后台 watch/schedule（实时随 space:dirChanged 唤醒）
  await removeItemTriggerInfra(prism, item)
}

/** 供 Markdown 镜像与 UI 展示的哨兵短标签。 */
export function formatTriggerShortLabel(trigger) {
  if (!trigger || typeof trigger !== 'object') return ''
  if (trigger.kind === 'file') {
    const tail = trigger.relDir ? trigger.relDir.split('/').pop() : '主空间'
    return trigger.status === 'triggered' ? `文件已命中·${tail}` : `监听 ${tail}`
  }
  if (trigger.kind === 'world') {
    let host = ''
    if (trigger.url) {
      try {
        host = new URL(trigger.url).hostname.replace(/^www\./, '')
      } catch {
        host = ''
      }
    }
    return trigger.status === 'triggered' ? `哨兵已命中${host ? `·${host}` : ''}` : `盯住 ${host || '外部动态'}`
  }
  if (trigger.kind === 'space') {
    const tail = trigger.relDir ? trigger.relDir.split('/').pop() : '关联目录'
    return `进入 ${tail} 时唤醒`
  }
  return ''
}
