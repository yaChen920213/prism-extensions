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
    if (it.priority === 1) tags.push('⏫')
    else if (it.priority === 5) tags.push('🔼')
    else if (it.priority === 9) tags.push('🔽')
    const list = it.listId ? listById.get(it.listId) : null
    if (list) tags.push(`#${list.title}`)
    if (it.startDate && it.dueDate && it.startDate !== it.dueDate) {
      tags.push(`📅 ${it.startDate} → ${it.dueDate}`)
    } else if (it.dueDate || it.startDate) {
      tags.push(`📅 ${it.dueDate || it.startDate}`)
    }
    if (it.remindAt) {
      const dt = new Date(it.remindAt)
      if (!Number.isNaN(dt.getTime())) {
        const startT = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
        tags.push(it.endTime ? `⏰ ${startT}-${it.endTime}` : `⏰ ${startT}`)
      }
    }
    if (it.timeBlockMinutes) tags.push(`🗓️ ${it.timeBlockMinutes}m`)
    if (it.rrule && helpers.describeRRule) {
      const rLabel = helpers.describeRRule(it.rrule, it.repeatMode)
      if (rLabel) tags.push(`🔁 ${rLabel}`)
    }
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
    if (Array.isArray(it.subtasks) && it.subtasks.length > 0) {
      for (const sub of it.subtasks) {
        if (!sub || !sub.title) continue
        lines.push(`  - [${sub.completed ? 'x' : ' '}] ${sub.title}`)
      }
    }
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
  let startDate = null
  let dueDate = null
  let listName = null
  let spaceRef = null
  let priority = 0

  if (text.includes('⏫')) { priority = 1; text = text.replace(/⏫/g, '') }
  else if (text.includes('🔼')) { priority = 5; text = text.replace(/🔼/g, '') }
  else if (text.includes('🔽')) { priority = 9; text = text.replace(/🔽/g, '') }

  const spaceMatch = /\[\[([^\]]+)\]\]/.exec(text)
  if (spaceMatch) {
    spaceRef = spaceMatch[1].trim()
    text = text.replace(spaceMatch[0], '')
  }
  const rangeMatch = /📅\s*(\d{4}-\d{2}-\d{2})\s*→\s*(\d{4}-\d{2}-\d{2})/.exec(text)
  if (rangeMatch) {
    startDate = rangeMatch[1]
    dueDate = rangeMatch[2]
    text = text.replace(rangeMatch[0], '')
  } else {
    const dateMatch = /📅\s*(\d{4}-\d{2}-\d{2})/.exec(text)
    if (dateMatch) {
      dueDate = dateMatch[1]
      text = text.replace(dateMatch[0], '')
    }
  }
  text = text.replace(/⏰\s*\d{1,2}:\d{2}(?:-\d{1,2}:\d{2})?/g, '')
  text = text.replace(/🗓️\s*\d+m/g, '')
  text = text.replace(/🔁\s*[^\s]+/g, '')
  text = text.replace(/🤖(?:待审阅|Prism代办)/g, '')
  text = text.replace(/[◉⚡](?:文件|世界|空间)哨兵(?:已唤醒)?/g, '')

  const listMatch = /#([^\s#]+)/.exec(text)
  if (listMatch) {
    listName = listMatch[1].trim()
    text = text.replace(listMatch[0], '')
  }
  return {
    title: text.replace(/\s+/g, ' ').trim(),
    startDate,
    dueDate,
    priority,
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
  let lastParent = null
  const nowIso = new Date().toISOString()
  const today = helpers.todayDateStr()

  for (const line of lines) {
    const heading = /^##\s+(.+)$/.exec(line.trim())
    if (heading) {
      lastParent = null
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

    // 缩进两格以上视为上一条主任务的子任务 Checklist
    const subMatch = /^[ \t]{2,}-\s+\[([ xX])\]\s+(.+)$/.exec(line)
    if (subMatch && lastParent) {
      const subChecked = subMatch[1].toLowerCase() === 'x'
      const subTitle = subMatch[2].trim()
      if (subTitle) {
        if (!Array.isArray(lastParent.subtasks)) lastParent.subtasks = []
        const sk = normTitleKey(subTitle)
        const existingSub = lastParent.subtasks.find((s) => normTitleKey(s.title) === sk)
        if (existingSub) {
          if (Boolean(existingSub.completed) !== subChecked) {
            existingSub.completed = subChecked
            lastParent.updatedAt = nowIso
            toggled += 1
          }
        } else {
          lastParent.subtasks.push({ id: helpers.uid('st'), title: subTitle, completed: subChecked })
          lastParent.updatedAt = nowIso
          added += 1
        }
      }
      continue
    }

    const taskMatch = /^-\s+\[([ xX])\]\s+(.+)$/.exec(line)
    if (!taskMatch) continue
    const checked = taskMatch[1].toLowerCase() === 'x'
    const parsed = stripInlineTags(taskMatch[2])
    if (!parsed.title) continue

    const key = normTitleKey(parsed.title)
    const existing = byTitle.get(key)
    if (existing) {
      lastParent = existing
      if (Boolean(existing.completed) !== checked) {
        existing.completed = checked
        existing.completedAt = checked ? nowIso : null
        existing.updatedAt = nowIso
        toggled += 1
      }
      continue
    }

    if (inCompletedSection) {
      lastParent = null
      continue
    }
    const listObj = parsed.listName
      ? (data.lists || []).find((l) => l.title.toLowerCase() === parsed.listName.toLowerCase())
      : null
    const created = {
      id: helpers.uid('th'),
      title: parsed.title,
      notes: '',
      startDate: parsed.startDate || null,
      dueDate: parsed.dueDate || (curBucket === 'today' ? today : null),
      remindAt: null,
      endTime: null,
      manualBucket: curBucket,
      listId: listObj ? listObj.id : null,
      completed: checked,
      completedAt: checked ? nowIso : null,
      priority: parsed.priority || 0,
      subtasks: [],
      assignee: 'human',
      agentPrompt: '',
      agentStatus: 'idle',
      rrule: null,
      repeatMode: 'schedule',
      scheduleId: null,
      ...(parsed.spaceRef ? { spaceRef: parsed.spaceRef } : {}),
      createdAt: nowIso,
      updatedAt: nowIso
    }
    data.items.unshift(created)
    byTitle.set(key, created)
    lastParent = created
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
  const prioLabel = item.priority === 1 ? '高' : item.priority === 5 ? '中' : item.priority === 9 ? '低' : ''
  const subs = Array.isArray(item.subtasks) ? item.subtasks : []
  const subsDone = subs.filter((s) => s && s.completed).length
  const lines = [
    '---',
    'type: thing',
    `id: ${yamlStr(item.id)}`,
    `title: ${yamlStr(item.title)}`,
    `bucket: ${yamlStr(bucket)}`,
    `list: ${yamlStr(listTitle || '')}`,
    ...(item.startDate ? [`startDate: ${yamlStr(item.startDate)}`] : []),
    `dueDate: ${yamlStr(item.dueDate || '')}`,
    ...(prioLabel ? [`priority: ${yamlStr(prioLabel)}`] : []),
    ...(item.rrule ? [`rrule: ${yamlStr(item.rrule)}`] : []),
    ...(subs.length > 0 ? [`subtasks: ${yamlStr(`${subsDone}/${subs.length}`)}`] : []),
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
  if (subs.length > 0) {
    for (const s of subs) lines.push(`- [${s.completed ? 'x' : ' '}] ${s.title}`)
    lines.push('')
  }
  if (item.spaceRef) lines.push(`关联空间：[[${item.spaceRef}]]`, '')
  return lines.join('\n')
}
