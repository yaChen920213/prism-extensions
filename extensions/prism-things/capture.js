/**
 * 多模态拖入/粘贴即捕获引擎（thingsCapture）：
 * 1. 自动把拖入的图片、文档、语音或文本原件落盘至主空间 Things/drops/（Folder-First 永不丢素材）；
 * 2. 调用 prism.ai.extract（走主进程默认模型，密钥不进沙箱）把碎片拆解为 1..N 条结构化待办草稿，
 *    自动识别时间、清单、Agent 委托以及文件/网页/空间哨兵条件；
 * 3. 无模型或离线时平滑降级为本地规则草稿，确保捕获永不中断。
 */
import { normalizeTrigger } from './reactive.js'

function pad2(n) {
  return String(n).padStart(2, '0')
}

function safeFileSlug(raw, fallbackExt = '') {
  const base = String(raw || '').trim()
  const dot = base.lastIndexOf('.')
  const stemRaw = dot > 0 ? base.slice(0, dot) : base
  const extRaw = dot > 0 ? base.slice(dot + 1).toLowerCase() : fallbackExt
  const ext = /^[a-z0-9]{1,8}$/.test(extRaw) ? extRaw : fallbackExt
  const stem = stemRaw
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36) || 'drop'
  return ext ? `${stem}.${ext}` : stem
}

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.includes('png')) return 'png'
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg'
  if (m.includes('webp')) return 'webp'
  if (m.includes('gif')) return 'gif'
  if (m.includes('pdf')) return 'pdf'
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a'
  if (m.includes('wav')) return 'wav'
  if (m.includes('markdown')) return 'md'
  if (m.includes('json')) return 'json'
  if (m.includes('text')) return 'txt'
  return ''
}

function extractFirstJsonObject(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s)
  const body = fence ? fence[1].trim() : s
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1))
  } catch {
    return null
  }
}

function detectFirstUrl(text) {
  const m = /https?:\/\/[^\s<>"')\]）]+/i.exec(String(text || ''))
  return m ? m[0] : ''
}

function buildFallbackDrafts(args, archivedRelPath, archivedMountId, todayStr) {
  const rawText = String(args.text || '').trim()
  const rawUrl = String(args.url || '').trim() || detectFirstUrl(rawText)
  const fileName = String(args.fileName || '').trim()
  const spaceCtx = args.spaceContext && typeof args.spaceContext === 'object' ? args.spaceContext : {}
  const VALID_BUCKETS = new Set(['today', 'week', 'month', 'quarter', 'year', 'later'])
  const defaultBucket = VALID_BUCKETS.has(args.defaultBucket) ? args.defaultBucket : 'later'

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\]]+\s*/, '').trim())
    .filter(Boolean)

  let title = ''
  let notes = ''
  if (lines.length > 0) {
    title = lines[0].slice(0, 72)
    notes = lines.slice(1).join('\n').slice(0, 800)
  } else if (fileName) {
    title = `处理附件：${fileName}`
  } else if (rawUrl) {
    title = `跟进链接：${rawUrl.slice(0, 56)}`
  } else {
    title = '整理刚捕获的灵感'
  }
  if (rawUrl && !notes.includes(rawUrl)) {
    notes = notes ? `${notes}\n${rawUrl}` : rawUrl
  }

  // 简单启发式识别哨兵意图
  let trigger = null
  if (/盯住|开票|降价|低于|上新|发布|release|监测/i.test(rawText) && rawUrl) {
    trigger = normalizeTrigger({
      kind: 'world',
      url: rawUrl,
      condition: rawText.slice(0, 120),
      interval: 'every:6h',
      once: true
    })
  } else if (/落盘|发来|放进|共享盘|新文件|导出完/i.test(rawText)) {
    trigger = normalizeTrigger({
      kind: 'file',
      relDir: spaceCtx.dirRel || '',
      mountId: spaceCtx.mountId || '',
      condition: rawText.slice(0, 120),
      once: true
    })
  } else if (/下次打开|进(?:入)?.*目录时/i.test(rawText) && spaceCtx.dirRel) {
    trigger = normalizeTrigger({
      kind: 'space',
      relDir: spaceCtx.dirRel,
      mountId: spaceCtx.mountId || '',
      condition: rawText.slice(0, 120),
      once: true
    })
  }

  return [
    {
      title,
      notes,
      dueDate: defaultBucket === 'today' ? todayStr : null,
      remindAt: null,
      bucket: trigger ? 'later' : defaultBucket,
      listId: null,
      priority: 0,
      timeBlockMinutes: 0,
      assignee: 'human',
      agentPrompt: '',
      rrule: null,
      spaceRef: archivedRelPath || spaceCtx.activeFileRel || spaceCtx.dirRel || '',
      spaceMountId: archivedMountId || spaceCtx.mountId || '',
      trigger
    }
  ]
}

export async function handleThingsCapture(prism, data, args, helpers) {
  const now = new Date()
  const todayStr = helpers.todayDateStr(now)
  const stamp = `${todayStr}_${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  const spaceCtx = args.spaceContext && typeof args.spaceContext === 'object' ? args.spaceContext : {}
  const VALID_BUCKETS = new Set(['today', 'week', 'month', 'quarter', 'year', 'later'])
  const defaultBucket = VALID_BUCKETS.has(args.defaultBucket) ? args.defaultBucket : ''

  // 1. 原件归档到主空间 Things/drops/（图片/PDF/音频/长文本都不丢）
  let archivedRelPath = ''
  let archivedMountId = ''
  const dataUrl = typeof args.dataUrl === 'string' ? args.dataUrl.trim() : ''
  const rawText = typeof args.text === 'string' ? args.text.trim() : ''
  const fileName = typeof args.fileName === 'string' ? args.fileName.trim() : ''
  const mimeType = typeof args.mimeType === 'string' ? args.mimeType.trim() : ''

  if (dataUrl && /^data:[^;]+;base64,/.test(dataUrl) && prism.vault && prism.vault.writeBinary) {
    const fallbackExt = extFromMime(mimeType || dataUrl.slice(5, dataUrl.indexOf(';'))) || 'bin'
    const safeName = safeFileSlug(fileName || 'capture', fallbackExt)
    const rel = `drops/${stamp}_${safeName}`
    const res = await prism.vault.writeBinary(rel, dataUrl).catch(() => null)
    if (res && res.ok && res.relPath) {
      archivedRelPath = res.relPath
      archivedMountId = res.mountId || ''
    }
  } else if (rawText.length >= 240 && prism.vault && prism.vault.write) {
    const safeName = safeFileSlug(fileName || 'note', 'md')
    const rel = `drops/${stamp}_${safeName}`
    const res = await prism.vault.write(rel, rawText).catch(() => null)
    if (res && res.ok && res.relPath) {
      archivedRelPath = res.relPath
      archivedMountId = res.mountId || ''
    }
  }

  // 2. 收集要给视觉模型的图片（支持单张 dataUrl 或多张 imageDataUrls）
  const images = []
  if (Array.isArray(args.imageDataUrls)) {
    for (const u of args.imageDataUrls) {
      if (typeof u === 'string' && /^data:image\//i.test(u.trim())) images.push(u.trim())
    }
  }
  if (images.length === 0 && /^data:image\//i.test(dataUrl)) {
    images.push(dataUrl)
  }

  // 3. 调轻量 AI 结构化提取（失败或未授权时平滑降级）
  let drafts = null
  let usedAi = false
  let aiSummary = ''
  let aiError = ''

  if (prism.ai && prism.ai.extract && (rawText || args.url || fileName || images.length > 0)) {
    const listNames = (data.lists || []).map((l) => l.title).join(' / ') || 'Personal / Work'
    const systemPrompt = [
      '你是 Prism Things 的多模态捕获解析器。把用户拖入/粘贴的截图、聊天记录、海报、发票、语音转写、PDF摘要或链接拆解为 1~6 条可执行待办。',
      '严格只输出一个 JSON 对象，不要解释性前后缀：',
      '{"summary":"一句≤28字概括来源内容","tasks":[{"title":"简明动宾标题≤48字","notes":"关键细节/原话/金额/链接","dueDate":"YYYY-MM-DD或null","remindAt":"HH:MM或ISO或null","bucket":"today|week|later","listName":"清单名或null","priority":0,"timeBlockMinutes":0,"assignee":"human|agent","agentPrompt":"assignee=agent时的具体执行指令","trigger":null}]}',
      '关于 trigger（事件哨兵，仅当内容明确含“等待某事件/条件发生”才填，否则填 null）：',
      '- 文件/素材落地：{"kind":"file","relDir":"目录路径或空串","extensions":["png"],"condition":"人话条件","once":true}',
      '- 盯住网页/开票/降价/发版/外部动态：{"kind":"world","url":"https://...","condition":"人话条件","interval":"every:6h","once":true}',
      '- 下次打开某目录时提醒：{"kind":"space","relDir":"目录路径","condition":"人话条件","once":true}',
      '规则：',
      `1. 今天是 ${todayStr}（周${'日一二三四五六'[now.getDay()]}），请把「明天/周五/今晚8点」换算成准确 YYYY-MM-DD 与 HH:MM。`,
      `2. 可用清单：${listNames}；尽量匹配最贴切的清单名。`,
      '3. 若明确让 AI/Prism 帮查、汇总、起草、分析，设 assignee="agent" 并写好 agentPrompt。',
      '4. 若带哨兵 trigger，bucket 优先设 "later"（静默待命，命中再跃升今天）。',
      '5. 若图片是活动海报/机票/发票/批注图，精准抽出时间地点金额或每条修改意见，宁少勿乱编。'
    ].join('\n')

    const contextLines = [
      fileName ? `文件名：${fileName}` : '',
      mimeType ? `MIME：${mimeType}` : '',
      args.url ? `链接：${args.url}` : '',
      spaceCtx.dirRel ? `当前打开的空间目录：${spaceCtx.dirRel}` : '',
      spaceCtx.activeFileRel ? `当前预览文件：${spaceCtx.activeFileRel}` : '',
      archivedRelPath ? `已归档原件路径：${archivedRelPath}` : '',
      defaultBucket ? `用户拖放目标栏：${defaultBucket}` : '',
      rawText ? `内容正文：\n${rawText.slice(0, 8000)}` : images.length > 0 ? '请直接读取附带图片中的文字、红框批注、日期时间、链接或表单信息并拆解待办。' : ''
    ].filter(Boolean)

    try {
      const res = await prism.ai.extract({
        systemPrompt,
        prompt: contextLines.join('\n'),
        ...(images.length > 0 ? { images: images.slice(0, 4) } : {}),
        thoughtLevel: 'off'
      })
      if (res && res.ok && typeof res.text === 'string') {
        const parsed = extractFirstJsonObject(res.text)
        if (parsed && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
          usedAi = true
          aiSummary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 60) : ''
          const listByLower = new Map((data.lists || []).map((l) => [l.title.toLowerCase(), l.id]))
          drafts = parsed.tasks
            .filter((t) => t && typeof t.title === 'string' && t.title.trim())
            .slice(0, 8)
            .map((t) => {
              const listKey = typeof t.listName === 'string' ? t.listName.trim().toLowerCase() : ''
              const listId = listKey ? listByLower.get(listKey) || null : null
              const trigger = t.trigger
                ? normalizeTrigger(t.trigger, spaceCtx.dirRel || '', spaceCtx.mountId || '')
                : null
              const bucket =
                trigger
                  ? 'later'
                  : defaultBucket || (VALID_BUCKETS.has(t.bucket) ? t.bucket : 'later')
              const dueDate =
                typeof t.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.dueDate.trim())
                  ? t.dueDate.trim()
                  : bucket === 'today'
                    ? todayStr
                    : null
              const remindAt =
                typeof t.remindAt === 'string' && t.remindAt.trim() ? t.remindAt.trim() : null
              return {
                title: t.title.trim().slice(0, 120),
                notes: typeof t.notes === 'string' ? t.notes.trim().slice(0, 1000) : '',
                dueDate,
                remindAt,
                bucket,
                listId,
                priority: typeof t.priority === 'number' ? t.priority : 0,
                timeBlockMinutes:
                  typeof t.timeBlockMinutes === 'number' && t.timeBlockMinutes > 0
                    ? Math.min(480, Math.round(t.timeBlockMinutes))
                    : 0,
                assignee: t.assignee === 'agent' ? 'agent' : 'human',
                agentPrompt: typeof t.agentPrompt === 'string' ? t.agentPrompt.trim().slice(0, 500) : '',
                rrule: null,
                spaceRef: archivedRelPath || spaceCtx.activeFileRel || spaceCtx.dirRel || '',
                spaceMountId: archivedMountId || spaceCtx.mountId || '',
                trigger
              }
            })
        }
      } else if (res && res.error) {
        aiError = String(res.error)
      }
    } catch (err) {
      aiError = err instanceof Error ? err.message : String(err)
    }
  }

  if (!drafts || drafts.length === 0) {
    drafts = buildFallbackDrafts(args, archivedRelPath, archivedMountId, todayStr)
  }

  return {
    ok: true,
    usedAi,
    ...(aiError ? { aiNote: aiError } : {}),
    summary: aiSummary || (fileName ? `已捕获 ${fileName}` : images.length > 0 ? '已解析截图内容' : '已解析捕获内容'),
    archivedRelPath,
    archivedMountId,
    drafts
  }
}
