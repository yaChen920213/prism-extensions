/**
 * Folder-First 双向 Markdown（Things.md）与 Prism Bases（Things.base）镜像模块。
 * - 用户在 Obsidian / Prism 文档 / Claude Code 中直接勾选 `- [x]` 或新增 `- [ ]` 都会被自动吸收回 tasks.json。
 * - 生成开箱即用的 Things.base（表/看板视图）与轻量活跃任务卡片，无缝接入 Prism Bases 数据库表面。
 */

function pad2(n) {
  return String(n).padStart(2, '0')
}

function normTitleKey(title) {
  return String(title || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/** 将结构化数据渲染为人类可读的 Things.md。 */
export function renderThingsMarkdown(data, helpers) {
  const now = new Date()
  const listById = new Map((data.lists || []).map((l) => [l.id, l]))
  const active = (data.items || []).filter((it) => !it.completed)
  const completed = (data.items || [])
    .filter((it) => it.completed)
    .sort((a, b) => (b.completedAt || b.updatedAt || '').localeCompare(a.completedAt || a.updatedAt || ''))
    .slice(0, 20)

  const buckets = { today: [], week: [], month: [], quarter: [], year: [], later: [] }
  for (const it of active) {
    const b = helpers.deriveBucket(it, now)
    ;(buckets[b] || buckets.later).push(it)
  }

  const fmtItem = (it) => {
    const check = it.completed ? 'x' : ' '
    const tags = []
    const list = it.listId ? listById.get(it.listId) : null
    if (list) tags.push(`#${list.title}`)
    if (it.dueDate) tags.push(`📅 ${it.dueDate}`)
    if (it.remindAt) {
      const dt = new Date(it.remindAt)
      if (!Number.isNaN(dt.getTime())) tags.push(`⏰ ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`)
    }
    if (it.timeBlockMinutes) tags.push(`🗓️ ${it.timeBlockMinutes}m`)
    if (it.spaceRef) tags.push(`[[${it.spaceRef}]]`)
    if (it.assignee === 'agent') {
      tags.push(it.agentStatus === 'review' ? '🤖待审阅' : '🤖Prism代办')
    }
    if (it.trigger && it.trigger.kind) {
      const tKind = it.trigger.kind === 'file' ? '文件' : it.trigger.kind === 'world' ? '世界' : '空间'
      tags.push(it.trigger.status === 'triggered' ? `⚡${tKind}哨兵已唤醒` : `◉${tKind}哨兵`)
    }
    const suffix = tags.length > 0 ? `  ${tags.join(' ')}` : ''
    const lines = [`- [${check}] ${it.title}${suffix}`]
    if (it.notes) {
      for (const line of String(it.notes).split('\n').slice(0, 6)) {
        if (line.trim()) lines.push(`  > ${line}`)
      }
    }
    return lines.join('\n')
  }

  const section = (title, arr) => {
    if (arr.length === 0) return `## ${title}\n\n_暂无事项_\n`
    return `## ${title} (${arr.length})\n\n${arr.map(fmtItem).join('\n')}\n`
  }

  return [
    '# Things 提醒事项',
    '',
    `> 双向同步自 Prism Things（${helpers.formatDateLocal(now)} ${pad2(now.getHours())}:${pad2(now.getMinutes())}）——可直接勾选 \`[x]\` 或在「今天/本周/稍后」下新增 \`- [ ] 标题\`。`,
    '',
    section('今天', buckets.today),
    section('本周', buckets.week),
    buckets.month.length > 0 ? section('本月', buckets.month) : '',
    buckets.quarter.length > 0 ? section('本季度', buckets.quarter) : '',
    buckets.year.length > 0 ? section('本年', buckets.year) : '',
    section('稍后', buckets.later),
    completed.length > 0 ? section('完成', completed) : ''
  ]
    .filter(Boolean)
    .join('\n')
}

function stripInlineTags(rawTitle) {
  let text = String(rawTitle || '').trim()
  let dueDate = null
  let listName = null
  let spaceRef = null

  const spaceMatch = /\[\[([^\]]+)\]\]/.exec(text)
  if (spaceMatch) {
    spaceRef = spaceMatch[1].trim()
    text = text.replace(spaceMatch[0], '')
  }
  const dateMatch = /📅\s*(\d{4}-\d{2}-\d{2})/.exec(text)
  if (dateMatch) {
    dueDate = dateMatch[1]
    text = text.replace(dateMatch[0], '')
  }
  text = text.replace(/⏰\s*\d{1,2}:\d{2}/g, '')
  text = text.replace(/🗓️\s*\d+m/g, '')
  text = text.replace(/🤖(?:待审阅|Prism代办)/g, '')
  text = text.replace(/[◉⚡](?:文件|世界|空间)哨兵(?:已唤醒)?/g, '')

  const listMatch = /#([^\s#]+)/.exec(text)
  if (listMatch) {
    listName = listMatch[1].trim()
    text = text.replace(listMatch[0], '')
  }
  return {
    title: text.replace(/\s+/g, ' ').trim(),
    dueDate,
    listName,
    spaceRef
  }
}

/**
 * 反向吸收用户在 Things.md 中所做的勾选与新增行：
 * 仅在 mdContent 与上次自动渲染内容不同时调用。
 */
export function reconcileMarkdownEdits(data, mdContent, helpers) {
  const lines = String(mdContent || '').split(/\r?\n/)
  let curBucket = 'later'
  let inCompletedSection = false
  const byTitle = new Map()
  for (const it of data.items || []) {
    const k = normTitleKey(it.title)
    if (k && !byTitle.has(k)) byTitle.set(k, it)
  }

  let toggled = 0
  let added = 0
  const nowIso = new Date().toISOString()
  const today = helpers.todayDateStr()

  for (const line of lines) {
    const heading = /^##\s+(.+)$/.exec(line.trim())
    if (heading) {
      const h = heading[1].trim()
      inCompletedSection = h.startsWith('完成') || h.startsWith('最近完成') || h.startsWith('已完成')
      if (h.startsWith('今天')) curBucket = 'today'
      else if (h.startsWith('本周')) curBucket = 'week'
      else if (h.startsWith('本月')) curBucket = 'month'
      else if (h.startsWith('本季度')) curBucket = 'quarter'
      else if (h.startsWith('本年')) curBucket = 'year'
      else curBucket = 'later'
      continue
    }

    const taskMatch = /^-\s+\[([ xX])\]\s+(.+)$/.exec(line.trim())
    if (!taskMatch) continue
    const checked = taskMatch[1].toLowerCase() === 'x'
    const parsed = stripInlineTags(taskMatch[2])
    if (!parsed.title) continue

    const key = normTitleKey(parsed.title)
    const existing = byTitle.get(key)
    if (existing) {
      if (Boolean(existing.completed) !== checked) {
        existing.completed = checked
        existing.completedAt = checked ? nowIso : null
        existing.updatedAt = nowIso
        toggled += 1
      }
      continue
    }

    if (inCompletedSection) continue
    const listObj = parsed.listName
      ? (data.lists || []).find((l) => l.title.toLowerCase() === parsed.listName.toLowerCase())
      : null
    const created = {
      id: helpers.uid('th'),
      title: parsed.title,
      notes: '',
      dueDate: parsed.dueDate || (curBucket === 'today' ? today : null),
      remindAt: null,
      manualBucket: curBucket,
      listId: listObj ? listObj.id : null,
      completed: checked,
      completedAt: checked ? nowIso : null,
      priority: 0,
      assignee: 'human',
      agentPrompt: '',
      agentStatus: 'idle',
      rrule: null,
      scheduleId: null,
      ...(parsed.spaceRef ? { spaceRef: parsed.spaceRef } : {}),
      createdAt: nowIso,
      updatedAt: nowIso
    }
    data.items.unshift(created)
    byTitle.set(key, created)
    added += 1
  }

  return { changed: toggled > 0 || added > 0, toggled, added }
}

/** 生成兼容 Prism Studio / Obsidian Bases 的 Things.base 视图配置。 */
export function renderThingsBaseYaml() {
  return [
    'filters:',
    '  and:',
    '    - file.inFolder("Things/cards")',
    '    - type == "thing"',
    'properties:',
    '  bucket:',
    '    displayName: 时间桶',
    '  list:',
    '    displayName: 清单',
    '  dueDate:',
    '    displayName: 截止日期',
    '  assignee:',
    '    displayName: 执行者',
    '  completed:',
    '    displayName: 已完成',
    'views:',
    '  - type: board',
    '    name: 三栏看板',
    '    groupBy:',
    '      property: bucket',
    '      direction: ASC',
    '    filters:',
    '      and:',
    '        - completed == false',
    '    order:',
    '      - file.name',
    '      - list',
    '      - dueDate',
    '      - assignee',
    '  - type: table',
    '    name: 全部待办',
    '    sort:',
    '      - property: dueDate',
    '        direction: ASC',
    '    order:',
    '      - file.name',
    '      - bucket',
    '      - list',
    '      - dueDate',
    '      - assignee',
    '      - completed',
    ''
  ].join('\n')
}

function yamlStr(v) {
  const s = String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')
  return `"${s}"`
}

/** 为活跃待办生成可供 Prism Bases 索引的轻量 Frontmatter 卡片（写入 Things/cards/<id>.md）。 */
export function renderTaskCardMarkdown(item, bucket, listTitle) {
  const lines = [
    '---',
    'type: thing',
    `id: ${yamlStr(item.id)}`,
    `title: ${yamlStr(item.title)}`,
    `bucket: ${yamlStr(bucket)}`,
    `list: ${yamlStr(listTitle || '')}`,
    `dueDate: ${yamlStr(item.dueDate || '')}`,
    `assignee: ${yamlStr(item.assignee || 'human')}`,
    `completed: ${item.completed ? 'true' : 'false'}`,
    ...(item.trigger && item.trigger.kind ? [`triggerKind: ${yamlStr(item.trigger.kind)}`, `triggerStatus: ${yamlStr(item.trigger.status || 'watching')}`] : []),
    ...(item.spaceRef ? [`spaceRef: ${yamlStr(item.spaceRef)}`] : []),
    '---',
    '',
    `# ${item.title}`,
    ''
  ]
  if (item.notes) lines.push(item.notes, '')
  if (item.spaceRef) lines.push(`关联空间：[[${item.spaceRef}]]`, '')
  return lines.join('\n')
}
