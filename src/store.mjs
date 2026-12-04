/**
 * dsh-prompt-lens —— 清单的存取与校验（纯 Node，不碰 DSH 服务）。
 *
 * 一份表单就是一份普通 JSON，**每个对话（会话）一份**，工作区只做兜底：
 *   <DSH_HOME>/prompt-lens/sessions/<sessionId>/form.json   # 主路径：一次对话一份表
 *   <DSH_HOME>/prompt-lens/sessions.json                    # sessionId → { workspace, updatedAt, items }
 *   <DSH_HOME>/prompt-lens/workspaces/<slug>/form.json       # 兜底：拿不到会话 id 时才用
 *   <DSH_HOME>/prompt-lens/workspaces.json                   # slug → { path, title, updatedAt }
 * 会话目录名 = 会话 id 洗掉不能当目录名的字符；slug = 可读目录名 + 路径哈希。
 *
 * 文档形状（v2）：
 *   {
 *     version: 2,
 *     updatedAt: ISO,
 *     workspace: { path, title },                // 这个对话在哪个工作区里
 *     session: { id },                           // 这份表属于哪个对话
 *     step: { title, purpose, at } | null,       // 「这一步的目的」，由 agent 每轮推断写入
 *     groups: ["下一步 · 技术待确认", ...],        // 组的显示顺序
 *     items: [{
 *       id, group, type, question, hint, example,
 *       options: [{ label, note, recommended }],  // note = agent 的推断；纯字符串也接受
 *       assignment,                               // 分配：这件事谁落、落在哪
 *       purpose,                                  // 这条问题服务于下一步的什么
 *       source: 'plan' | 'base' | 'custom',
 *       required, order
 *     }],
 *     lastSubmission: { at, answers, prompt } | null
 *   }
 *
 * 纪律：
 *   - 读不坏：文件缺失 → 用默认清单播种；文件坏了 → 默认清单顶上 + 警告，
 *     **绝不**悄悄覆盖用户/agent 写坏的文件。
 *   - 写不半：先写 .tmp 再 rename。
 *   - 一律走 normalize：手写/agent 写进来的东西再脏也收敛成合法文档。
 *   - v1 的旧文件（options 是字符串、没有 workspace）照样读得进来，并一次性迁移。
 */

import fs from 'node:fs'
import path from 'node:path'

export const STORE_VERSION = 2
export const ITEM_TYPES = ['single', 'multi', 'text']
export const ITEM_SOURCES = ['plan', 'base', 'custom']

/** agent 每轮必须写的最低技术问题数。少一条就整次拒绝。 */
export const MIN_PLAN_QUESTIONS = 2

/** agent 推断写进的那一组，固定排在清单最前面。 */
export const PLAN_GROUP = '下一步 · 技术待确认'

export const LIMITS = {
  maxItems: 200,
  maxGroups: 40,
  id: 64,
  group: 40,
  question: 240,
  hint: 400,
  example: 240,
  option: 80,
  optionNote: 240,
  maxOptions: 30,
  assignment: 400,
  purpose: 400,
  stepTitle: 120,
  stepPurpose: 600,
  text: 20000,
}

const FALLBACK_GROUP = '其他'

/**
 * 分支最多几层：顶层题算第 0 层，它的选项下面挂第 1 层分支题，分支题的选项下面还能再挂 ——
 * 也就是「延伸问题还能有延伸问题」。留 5 层足够用，再深界面也读不清了。
 */
export const MAX_BRANCH_DEPTH = 5

// ────────────────────────────────────────────────────────────────────────────
// 路径
// ────────────────────────────────────────────────────────────────────────────

/** 插件数据的根目录（默认 `~/.dsh/prompt-lens`）。 */
export function resolveStoreRoot(env = process.env) {
  const home = env.DSH_HOME || path.join(env.USERPROFILE || env.HOME || '.', '.dsh')
  return path.join(home, 'prompt-lens')
}

/** v1 的全局单文件位置，只用于迁移。 */
export function resolveLegacyPath(env = process.env) {
  return path.join(resolveStoreRoot(env), 'form.json')
}

/**
 * 工作区 → 桶名。可读目录名 + 8 位路径哈希：
 * 目录名让人一眼看出这是哪个项目，哈希保证不同路径（含大小写/斜杠差异）不会撞。
 */
export function workspaceSlug(workspacePath) {
  const raw = typeof workspacePath === 'string' ? workspacePath : ''
  if (!raw.trim()) return '__no-workspace__'
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const tail = normalized.slice(normalized.lastIndexOf('/') + 1) || 'root'
  const safeTail = tail.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'root'
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return safeTail + '-' + (hash >>> 0).toString(16).padStart(8, '0')
}

/** 某个工作区的表单文件路径（**兜底桶**：只有拿不到会话 id 时才用它）。 */
export function resolveFormPath(env, workspacePath) {
  return path.join(resolveStoreRoot(env), 'workspaces', workspaceSlug(workspacePath), 'form.json')
}

/** 桶索引文件（slug → { path, title, updatedAt }），纯为了让人看得懂磁盘。 */
export function resolveIndexPath(env = process.env) {
  return path.join(resolveStoreRoot(env), 'workspaces.json')
}

/**
 * 会话 id → 目录名。会话 id 由宿主生成（`session-<uuid>` 或裸 uuid），
 * 这里只做「能当目录名」的清洗：保留 `[A-Za-z0-9._-]`，其余压成 `-`。
 * 顺带把路径穿越压死（`/` 和 `\` 都会被替换掉）。
 */
export function sessionSlug(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!raw) return '__no-session__'
  const safe = raw.replace(/[^a-z0-9._-]+/gi, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 96)
  return safe || 'session'
}

/** 某个会话的清单文件路径 —— 每个对话一份表，主路径就是它。 */
export function resolveSessionFormPath(env, sessionId) {
  return path.join(resolveStoreRoot(env), 'sessions', sessionSlug(sessionId), 'form.json')
}

/** 会话索引文件（sessionId → { workspace, updatedAt, items }），只为排错时好认。 */
export function resolveSessionIndexPath(env = process.env) {
  return path.join(resolveStoreRoot(env), 'sessions.json')
}

/** 工作区标题 = 路径最后一段。 */
export function workspaceTitleOf(workspacePath) {
  const raw = typeof workspacePath === 'string' ? workspacePath : ''
  const trimmed = raw.replace(/[/\\]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return trimmed.slice(at + 1) || ''
}

// ────────────────────────────────────────────────────────────────────────────
// 收敛
// ────────────────────────────────────────────────────────────────────────────

function str(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function clampText(value, max) {
  const s = str(value).trim()
  return s.length > max ? s.slice(0, max) : s
}

/** 「任务类型 A/B」→「任务类型_a_b」，给没写 id 的条目兜一个。 */
export function slugify(text, fallback = 'item') {
  const ascii = str(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (ascii) return ascii.slice(0, LIMITS.id)
  let hash = 0
  const s = str(text)
  for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) >>> 0
  return fallback + '_' + hash.toString(36)
}

function normalizeId(raw, question) {
  const cleaned = str(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const id = cleaned || slugify(question)
  return id.slice(0, LIMITS.id) || 'item'
}

function normalizeGroupTitle(raw) {
  return clampText(raw, LIMITS.group) || FALLBACK_GROUP
}

/** 从标签里剥掉「(推荐)」「(Recommended)」后缀，得到 { label, recommended }。 */
export function parseRecommended(raw) {
  const label = str(raw)
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
  return suffix.test(label)
    ? { label: label.replace(suffix, '').trim(), recommended: true }
    : { label: label.trim(), recommended: false }
}

/**
 * 一个选项收敛成 `{ label, note, recommended }`。
 * `note` 就是 agent 的推断 —— 界面上显示在选项行里，告诉用户为什么该选这一个。
 */
export function normalizeOption(raw, ctx = {}) {
  const depth = Number.isFinite(ctx.depth) ? ctx.depth : 0
  const group = str(ctx.group)
  if (typeof raw === 'string' || typeof raw === 'number') {
    const parsed = parseRecommended(raw)
    return parsed.label
      ? { label: clampText(parsed.label, LIMITS.option), note: '', recommended: parsed.recommended, followUps: [] }
      : null
  }
  if (!raw || typeof raw !== 'object') return null
  const parsed = parseRecommended(raw.label ?? raw.text ?? raw.value ?? '')
  const label = clampText(parsed.label, LIMITS.option)
  if (!label) return null
  return {
    label,
    note: clampText(raw.note ?? raw.description ?? raw.inference ?? raw.reason ?? raw.hint, LIMITS.optionNote),
    recommended: raw.recommended === true || parsed.recommended,
    followUps: normalizeBranch(raw.followUps, depth + 1, group),
  }
}

/** 某个选项下的分支题（选了它才出现的那几道）。到了最深层就返回空。 */
function normalizeBranch(raw, depth, group) {
  if (depth >= MAX_BRANCH_DEPTH) return []
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const entry of list) {
    const { item } = normalizeItem(entry, (out.length + 1) * 10, { depth, group })
    if (!item) continue
    out.push(item)
    if (out.length >= LIMITS.maxOptions) break
  }
  return out
}

function normalizeOptions(raw, type, ctx = {}) {
  if (type === 'text') return []
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    const option = normalizeOption(entry, ctx)
    if (!option) continue
    if (seen.has(option.label)) continue
    seen.add(option.label)
    out.push(option)
    if (out.length >= LIMITS.maxOptions) break
  }
  return out
}

/**
 * 收敛一条问题。返回 `{ item, warnings }`；无法修复的（缺 question）返回 item: null。
 */
export function normalizeItem(raw, fallbackOrder = 10, ctx = {}) {
  const warnings = []
  if (!raw || typeof raw !== 'object') return { item: null, warnings: ['条目不是对象，已跳过'] }

  const depth = Number.isFinite(ctx.depth) ? ctx.depth : 0
  const question = clampText(raw.question ?? raw.title ?? raw.label, LIMITS.question)
  if (!question) return { item: null, warnings: ['条目缺 question，已跳过'] }

  const id = normalizeId(raw.id, question)
  let type = str(raw.type).trim().toLowerCase()
  if (!ITEM_TYPES.includes(type)) {
    if (type) warnings.push('条目 ' + id + ' 的 type「' + type + '」不认识，按选项猜')
    type = Array.isArray(raw.options) && raw.options.length > 0 ? 'single' : 'text'
  }

  const source = ITEM_SOURCES.includes(str(raw.source)) ? str(raw.source) : undefined
  const order = Number(raw.order)
  const base = {
    id,
    // 分支题不单独声明分组时，跟着父题走 —— 否则它会掉进「其他」组里，界面就散了
    group: normalizeGroupTitle(raw.group || ctx.group),
    question,
    hint: clampText(raw.hint, LIMITS.hint),
    example: clampText(raw.example, LIMITS.example),
    assignment: clampText(raw.assignment, LIMITS.assignment),
    purpose: clampText(raw.purpose, LIMITS.purpose),
    required: raw.required === true,
    order: Number.isFinite(order) ? order : fallbackOrder,
  }
  if (source) base.source = source

  const options = normalizeOptions(raw.options, type, { depth, group: base.group })
  if (type !== 'text' && options.length === 0) {
    warnings.push('条目 ' + id + ' 是 ' + type + ' 却没有 options，按 text 处理')
    return { item: { ...base, type: 'text', options: [] }, warnings }
  }

  return { item: { ...base, type, options }, warnings }
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null
  const purpose = clampText(raw.purpose, LIMITS.stepPurpose)
  const title = clampText(raw.title ?? raw.name, LIMITS.stepTitle)
  if (!purpose && !title) return null
  return { title, purpose, at: clampText(raw.at, 40) || new Date(0).toISOString() }
}

function normalizeLastSubmission(raw) {
  if (!raw || typeof raw !== 'object') return null
  const answers = raw.answers && typeof raw.answers === 'object' ? raw.answers : {}
  const clean = {}
  for (const [key, value] of Object.entries(answers)) {
    const k = str(key).slice(0, LIMITS.id)
    if (!k) continue
    if (Array.isArray(value)) {
      const list = value.map((v) => clampText(v, LIMITS.option)).filter(Boolean).slice(0, LIMITS.maxOptions)
      if (list.length > 0) clean[k] = list
    } else {
      const text = clampText(value, LIMITS.text)
      if (text) clean[k] = text
    }
  }
  return {
    at: clampText(raw.at, 40) || new Date(0).toISOString(),
    answers: clean,
    prompt: clampText(raw.prompt, LIMITS.text),
  }
}

/**
 * 收敛整份文档。返回 `{ form, warnings }`，永不抛。
 * `workspace` 是这次读取上下文里的工作区（会盖掉文件里记的那个，防止拷来拷去的表串味）；
 * `sessionId` 是这份表所属的**会话**——「每个对话一份表」靠它，没给就记空。
 */
export function normalizeForm(raw, defaults, workspace, sessionId) {
  const warnings = []
  const base = raw && typeof raw === 'object' ? raw : {}
  const sourceItems = Array.isArray(base.items) ? base.items : []
  const fallbackItems = defaults && Array.isArray(defaults.items) ? defaults.items : []
  const list = sourceItems.length > 0 ? sourceItems : fallbackItems
  if (sourceItems.length === 0 && fallbackItems.length > 0) warnings.push('文档里没有条目，已回落到默认清单')

  const items = []
  const seen = new Set()
  for (let i = 0; i < list.length && items.length < LIMITS.maxItems; i += 1) {
    const { item, warnings: w } = normalizeItem(list[i], (i + 1) * 10)
    warnings.push(...w)
    if (!item) continue
    if (seen.has(item.id)) {
      warnings.push('条目 id 重复：' + item.id + '（后一条已丢弃）')
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  // 默认清单换了之后，老表里还留着的旧常备题（source: 'base' 且 id 已不在默认清单里）算下线，
  // 读的时候直接剔掉 —— 否则每个老对话都要人手工删一遍。
  // 只认「显式标了 base」的：v1 老数据 / 用户自己加的条目没有这个标记，一律不动。
  const retired = []
  const keeps = []
  const isStoredDoc = raw !== defaults
  const liveBaseIds = new Set(
    (defaults && Array.isArray(defaults.items) ? defaults.items : []).map((item) => str(item && item.id)),
  )
  for (const item of items) {
    if (isStoredDoc && item.source === 'base' && !liveBaseIds.has(item.id)) {
      retired.push(item.id)
      continue
    }
    keeps.push(item)
  }
  if (retired.length > 0) {
    warnings.push('默认清单已下线 ' + retired.length + ' 条常备题，读取时已剔除：' + retired.join('、'))
  }
  keeps.sort((a, b) => a.order - b.order || a.question.localeCompare(b.question, 'zh'))

  // 组顺序：先用原文档声明的，再补 items 里出现但没声明的（按首次出现），空组丢掉。
  const declared = Array.isArray(base.groups) ? base.groups.map(normalizeGroupTitle) : []
  const used = []
  const usedSet = new Set()
  for (const item of keeps) {
    if (!usedSet.has(item.group)) {
      usedSet.add(item.group)
      used.push(item.group)
    }
  }
  const groups = []
  for (const title of declared) {
    if (!usedSet.has(title) || groups.includes(title)) continue
    groups.push(title)
  }
  for (const title of used) if (!groups.includes(title)) groups.push(title)

  const workspacePath = str(workspace && workspace.path) || str(base.workspace && base.workspace.path)
  const sessionKey = str(sessionId) || str(base.session && base.session.id)
  const version = Number(base.version)

  return {
    warnings,
    form: {
      version: Number.isFinite(version) && version > 0 ? Math.floor(version) : STORE_VERSION,
      updatedAt: clampText(base.updatedAt, 40) || new Date(0).toISOString(),
      workspace: { path: workspacePath, title: workspaceTitleOf(workspacePath) },
      session: { id: sessionKey },
      step: normalizeStep(base.step),
      groups: groups.slice(0, LIMITS.maxGroups),
      items: keeps,
      lastSubmission: normalizeLastSubmission(base.lastSubmission),
    },
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 读写
// ────────────────────────────────────────────────────────────────────────────

/** 原子写：先落 .tmp 再 rename。 */
export function writeFormFile(filePath, form) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(form, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
  return filePath
}

/** 记一下「这个桶是哪个工作区」，只为人肉排查用；失败不影响主流程。 */
export function recordWorkspaceIndex(env, workspacePath, form) {
  if (!workspacePath) return
  writeIndexEntry(resolveIndexPath(env), workspaceSlug(workspacePath), {
    path: workspacePath,
    title: workspaceTitleOf(workspacePath),
    items: (form && form.items ? form.items : []).length,
    updatedAt: (form && form.updatedAt) || new Date().toISOString(),
  })
}

/**
 * 记一下「这个会话桶属于哪个工作区 / 最后动过什么时候」。
 * 会话是主键，工作区只是附带的线索（换个目录接着聊也还认得出来）。
 */
export function recordSessionIndex(env, sessionId, form) {
  const id = str(sessionId)
  if (!id) return
  const workspacePath = form && form.workspace ? str(form.workspace.path) : ''
  writeIndexEntry(resolveSessionIndexPath(env), sessionSlug(id), {
    sessionId: id,
    workspace: workspacePath,
    workspaceTitle: workspaceTitleOf(workspacePath),
    items: (form && form.items ? form.items : []).length,
    step: form && form.step ? str(form.step.title) || '（有目的，没标题）' : '',
    updatedAt: (form && form.updatedAt) || new Date().toISOString(),
  })
}

/** 索引文件都是「读一把、改一格、写回去」的小 JSON，坏了就重来。 */
function writeIndexEntry(file, key, entry) {
  let doc = {}
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {}
  } catch {
    doc = {}
  }
  doc[key] = entry
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  } catch {
    /* 索引是锦上添花 */
  }
}

/**
 * 读清单。文件不存在 → 用 defaults 播种并写盘。
 * v1 的全局文件如果还在，**只迁移一次**：内容搬进当前工作区，原文件改名留底。
 *
 * 返回 `{ form, warnings, seeded, filePath, fileExists, migratedFrom }`，永不抛。
 */
export function readFormFile(filePath, defaults, options = {}) {
  const seed = options.seed !== false
  const workspace = options.workspace
  const sessionId = str(options.sessionId)
  const env = options.env || process.env

  let text = ''
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      const { form, warnings } = normalizeForm(defaults, defaults, workspace, sessionId)
      return {
        form,
        warnings: ['读清单文件失败：' + ((err && err.message) || String(err))].concat(warnings),
        seeded: false,
        filePath,
        fileExists: false,
        migratedFrom: null,
      }
    }

    // 还不存在：看有没有 v1 的全局文件可以迁移过来。
    let source = defaults
    let migratedFrom = null
    const legacyPath = resolveLegacyPath(env)
    if (path.resolve(legacyPath) !== path.resolve(filePath)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
        if (legacy && Array.isArray(legacy.items) && legacy.items.length > 0) {
          source = legacy
          migratedFrom = legacyPath
        }
      } catch {
        /* 没有或者坏了，就当没有 */
      }
    }

    const { form, warnings } = normalizeForm(source, defaults, workspace, sessionId)
    const extra = []
    if (migratedFrom) extra.push('已把旧版全局清单迁移到本工作区（原文件改名 .migrated 留底）')
    let seeded = false
    if (seed) {
      try {
        writeFormFile(filePath, form)
        recordWorkspaceIndex(env, workspace && workspace.path, form)
        recordSessionIndex(env, sessionId, form)
        seeded = true
        if (migratedFrom) {
          try {
            fs.renameSync(migratedFrom, migratedFrom + '.migrated')
          } catch {
            /* 改名失败不影响已经写好的新文件 */
          }
        }
      } catch (err) {
        extra.push('（播种失败：' + ((err && err.message) || String(err)) + '，权且用内存里的默认清单）')
      }
    }
    return { form, warnings: warnings.concat(extra), seeded, filePath, fileExists: false, migratedFrom }
  }

  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    const { form, warnings } = normalizeForm(defaults, defaults, workspace, sessionId)
    return {
      form,
      warnings: ['清单文件不是合法 JSON（' + filePath + '）：' + ((err && err.message) || String(err))].concat(warnings),
      seeded: false,
      filePath,
      fileExists: true,
      migratedFrom: null,
    }
  }

  const { form, warnings } = normalizeForm(parsed, defaults, workspace, sessionId)
  return { form, warnings, seeded: false, filePath, fileExists: true, migratedFrom: null }
}

function nextOrder(items) {
  let max = 0
  for (const item of items) if (Number.isFinite(item.order) && item.order > max) max = item.order
  return max + 10
}

/**
 * 增 / 改。按 id 命中就合并（只改给了的字段），没命中就新建。
 * 返回 `{ form, applied: [{ id, action }], warnings }`。
 */
export function upsertItems(form, patches, defaults) {
  const next = JSON.parse(JSON.stringify(form))
  const applied = []
  const warnings = []
  const list = Array.isArray(patches) ? patches : [patches]

  for (const patch of list) {
    if (!patch || typeof patch !== 'object') {
      warnings.push('跳过一个不是对象的补丁')
      continue
    }
    const rawId = str(patch.id).trim()
    const rawQuestion = str(patch.question ?? patch.title ?? patch.label).trim()
    const index = rawId ? next.items.findIndex((item) => item.id === normalizeId(rawId, rawQuestion)) : -1

    let candidate
    let action
    if (index === -1) {
      if (!rawQuestion) {
        warnings.push('补丁缺 question，无法新建条目')
        continue
      }
      candidate = { ...patch, source: patch.source || 'custom' }
      if (candidate.order === undefined) candidate.order = nextOrder(next.items)
      if (!rawId) delete candidate.id
      action = 'created'
    } else {
      const prev = next.items[index]
      candidate = { id: prev.id, order: prev.order, source: prev.source || 'custom' }
      for (const key of ['group', 'type', 'question', 'hint', 'example', 'assignment', 'purpose', 'options', 'required', 'order']) {
        if (patch[key] !== undefined) candidate[key] = patch[key]
        else if (key !== 'order') candidate[key] = prev[key]
      }
      action = 'updated'
    }

    const { item, warnings: itemWarnings } = normalizeItem(
      candidate,
      index === -1 ? nextOrder(next.items) : next.items[index].order,
    )
    warnings.push(...itemWarnings)
    if (!item) continue
    if (next.items.some((entry, i) => i !== index && entry.id === item.id)) {
      warnings.push('条目 id 已存在，跳过：' + item.id)
      continue
    }

    if (index === -1) next.items.push(item)
    else next.items[index] = item
    if (!next.groups.includes(item.group)) next.groups.push(item.group)
    applied.push({ id: item.id, action })
  }

  return { form: normalizeForm(next, defaults || next).form, applied, warnings }
}

/**
 * 写「这一步」。purpose 必填 —— 没有目的的步骤对下一步没有指导意义。
 */
export function setStep(form, step, defaults) {
  const next = JSON.parse(JSON.stringify(form))
  const normalized = normalizeStep({ ...step, at: new Date().toISOString() })
  if (!normalized || !normalized.purpose) {
    throw new Error('step.purpose 是空的：下一步到底为了什么，要一句话说清')
  }
  next.step = normalized
  return { form: normalizeForm(next, defaults || next).form, step: normalized }
}

/**
 * 「不漏信息」的兜底检查：这六个面向是「做这一步必须先定」的常客。
 *
 * 分两级：`core` 缺了会进 warnings（真的容易被返工）；`extra` 缺了只在回执里提一句，
 * 不进清单 —— 否则每轮都挂着三条「没覆盖」，看两天就没人当回事了。
 *
 * 匹配分强弱：题干 / 选项文字 / 分支题干命中的算命**中**；只有 hint、purpose、选项推断提到
 * 这些词的算**弱**（不计成交付，但会说出来，方便你判断是漏问还是我瞎报）。
 */
const COVERAGE_FACES = [
  {
    key: 'acceptance',
    label: '验收 / 完成标准',
    level: 'core',
    words: ['验收', '算做完', '完成标准', '达标', '怎么验', '通过标准', '算过', '判定', '什么算好'],
  },
  {
    key: 'boundary',
    label: '边界 / 不许做什么',
    level: 'core',
    words: ['不许', '不能', '边界', '不做', '兼容', '改动范围', '只改', '别动', '红线', '禁区'],
  },
  {
    key: 'scale',
    label: '量级 / 交付形式',
    level: 'extra',
    words: ['量级', '多大量', '规模', '多大', '几个', '多少页', '多少行', '格式', '放在哪', '落到哪', '产出形式', '交付形式'],
  },
  {
    key: 'source',
    label: '数据 / 输入来源',
    level: 'extra',
    words: ['数据', '输入', '来源', '样本', '样例', '哪来', '哪个库', '接口', '素材', '原始'],
  },
  {
    key: 'order',
    label: '依赖 / 顺序',
    level: 'extra',
    words: ['依赖', '先做', '顺序', '之前', '之后', '前提', '前置', '等什么', '阻塞'],
  },
  {
    key: 'perm',
    label: '谁来做 / 权限',
    level: 'extra',
    words: ['谁做', '谁改', '权限', '我直接改', '要我先确认', '由我', '能不能直接动', '授权'],
  },
]

/** 去掉标点与空白，让「多大量？」「多大量，」都能命中同一批词。 */
function squash(text) {
  return str(text).replace(/[\s，。！？、；：「」『』（）()【】\[\]…—\-~!?,;:'"“”]/g, '')
}

function optionTexts(rawOptions) {
  const strong = []
  const weak = []
  for (const option of Array.isArray(rawOptions) ? rawOptions : []) {
    if (typeof option === 'string' || typeof option === 'number') {
      strong.push(String(option))
    } else if (option && typeof option === 'object') {
      strong.push(str(option.label))
      weak.push(str(option.note))
    }
  }
  return { strong, weak }
}

/**
 * 六个面各被哪道题覆盖了。返回：
 *   { missing: [label], missingCore: [label], missingExtra: [label], hits: [{key,label,level,ids}], weak: [label] }
 */
function coverageOf(prepared) {
  const hits = COVERAGE_FACES.map((face) => ({ ...face, ids: [], weakIds: [] }))

  prepared.forEach((q, index) => {
    const { strong, weak } = optionTexts(q.options)
    for (const branch of Array.isArray(q.followUps) ? q.followUps : []) {
      if (branch && typeof branch === 'object') strong.push(str(branch.question))
    }
    const strongBlob = squash([str(q.question), ...strong].join(' '))
    const weakBlob = squash([str(q.hint), str(q.purpose), ...weak].join(' '))

    for (const face of hits) {
      if (face.words.some((word) => strongBlob.includes(squash(word)))) face.ids.push(q.id || index)
      else if (face.words.some((word) => weakBlob.includes(squash(word)))) face.weakIds.push(q.id || index)
    }
  })

  const missing = hits.filter((face) => face.ids.length === 0).map((face) => face.label)
  const weak = hits.filter((face) => face.ids.length === 0 && face.weakIds.length > 0).map((face) => face.label)
  return {
    missing,
    missingCore: hits.filter((face) => face.level === 'core' && face.ids.length === 0).map((face) => face.label),
    missingExtra: hits.filter((face) => face.level === 'extra' && face.ids.length === 0).map((face) => face.label),
    hits: hits.map((face) => ({ key: face.key, label: face.label, level: face.level, ids: face.ids })),
    weak,
  }
}

/**
 * 用 agent 推断出来的「下一步技术待确认问题」整组替换。
 *
 * 硬约束：少于 MIN_PLAN_QUESTIONS 条直接拒绝（调用方据此给出可读错误）。
 * 每条都必须有 assignment（分配），没有就是为了下一步落不了地的空题。
 */
/** 给面板用：这份表里 agent 写的那组题，六个面覆盖得怎么样。 */
export function coverageOfForm(form) {
  const items = (form && Array.isArray(form.items) ? form.items : []).filter((item) => item && item.source === 'plan')
  return coverageOf(items)
}

export function planStep(form, payload, defaults) {
  const raw = payload || {}
  const questions = Array.isArray(raw.questions) ? raw.questions : []
  if (questions.length < MIN_PLAN_QUESTIONS) {
    throw new Error(
      '下一步的技术问题至少 ' + MIN_PLAN_QUESTIONS + ' 条，这次只给了 ' + questions.length + ' 条。'
      + '想一想：下一步执行之前，真正必须先确认的技术问题是什么？一条一行写出来。',
    )
  }

  const problems = []
  const prepared = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i] && typeof questions[i] === 'object' ? questions[i] : { question: String(questions[i] || '') }
    const question = str(q.question ?? q.title).trim()
    const assignment = str(q.assignment).trim()
    if (!question) {
      problems.push('第 ' + (i + 1) + ' 条缺 question')
      continue
    }
    if (!assignment) {
      problems.push('第 ' + (i + 1) + ' 条（' + question + '）缺 assignment：这件事谁落、落在哪个文件或命令上')
    }
    prepared.push({ ...q, question, group: PLAN_GROUP, source: 'plan', order: (i + 1) * 10 })
  }
  if (problems.length > 0) throw new Error('这一步的计划写不全：\n- ' + problems.join('\n- '))

  const normalizedStep = normalizeStep({
    title: raw.title ?? raw.stepTitle,
    purpose: raw.purpose,
    at: new Date().toISOString(),
  })
  if (!normalizedStep || !normalizedStep.purpose) {
    throw new Error('缺 purpose：这一步要达到什么，必须写一句。')
  }

  const replace = raw.replace !== false
  const next = JSON.parse(JSON.stringify(form))
  if (replace) next.items = next.items.filter((item) => item.source !== 'plan')
  next.step = normalizedStep
  // plan 组永远排最前面：它是「下一步」，比常备问卷更该先看。
  next.groups = [PLAN_GROUP].concat((next.groups || []).filter((group) => group !== PLAN_GROUP))

  const result = upsertItems(next, prepared, defaults)

  // 「不漏信息」的软检查：只警告、不拒绝（拒绝会逼着 agent 编废话）。
  // 只有 core 面缺了才进 warnings；extra 面在回执里提一句就够，免得每轮都挂着三条。
  const warnings = result.warnings.slice()
  const coverage = coverageOf(prepared)
  if (coverage.missingCore.length > 0) {
    warnings.push('这一步没问到：' + coverage.missingCore.join('、') + ' —— 确实不涉及就忽略，但这两面缺了最容易返工')
  }
  const missingExamples = prepared
    .filter((q) => {
      const hasOptions = Array.isArray(q.options) && q.options.length > 0
      const type = str(q.type) || (hasOptions ? 'single' : 'text')
      return type === 'text' && !str(q.example).trim()
    })
    .slice(0, 3)
  if (missingExamples.length > 0) {
    warnings.push(
      '这些问答题没给 example，用户多半答不出来：'
      + missingExamples.map((q) => '「' + q.question + '」').join('、')
      + ' —— 给一行「例：…」比多问一句有用',
    )
  }

  return { form: result.form, applied: result.applied, warnings, coverage, step: normalizedStep }
}

/** 删。`ids` 可以是单个 id 或数组。 */
export function deleteItems(form, ids, defaults) {
  const next = JSON.parse(JSON.stringify(form))
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map((id) => normalizeId(id, '')))
  const removed = []
  next.items = next.items.filter((item) => {
    if (wanted.has(item.id)) {
      removed.push(item.id)
      return false
    }
    return true
  })
  return { form: normalizeForm(next, defaults || next).form, removed }
}

/**
 * 恢复默认清单。
 * keepCustom=true 时只把默认条目加回来并覆盖同 id，额外加的自定义条目保留；
 * agent 写的 plan 条目无论哪种模式都保留（它描述的是当前这一步，不是模板）。
 */
export function resetForm(defaults, options = {}) {
  const keepCustom = options.keepCustom === true
  const current = options.current && Array.isArray(options.current.items) ? options.current.items : []
  const base = normalizeForm(defaults, defaults, options.workspace).form

  const keep = current.filter(
    (item) => item.source === 'plan' || (keepCustom && !base.items.some((d) => d.id === item.id)),
  )
  const merged = normalizeForm(
    {
      ...base,
      step: options.current && options.current.step ? options.current.step : base.step,
      items: base.items.concat(keep),
      groups: base.groups.concat(keep.map((item) => item.group)),
    },
    base,
    options.workspace,
  ).form
  return { form: merged, kept: keep.filter((item) => item.source !== 'plan').length }
}

/** 给 agent 看的紧凑文本（工具回执都用它）。 */
export function describeForm(form) {
  const lines = []
  const where = form.workspace && form.workspace.path ? form.workspace.path : '(未知工作区)'
  const session = form.session && form.session.id ? form.session.id : ''
  lines.push('工作区：' + where)
  if (session) lines.push('对话（会话）：' + session + '　—— 这份表只属于这个对话')
  lines.push('共 ' + form.items.length + ' 条问题 / ' + form.groups.length + ' 组；更新于 ' + (form.updatedAt || '未知'))
  lines.push('')
  if (form.step) {
    lines.push('【这一步】' + (form.step.title || '(没写标题)'))
    lines.push('  目的：' + form.step.purpose)
  } else {
    lines.push('【这一步】还没写 —— 下一步之前先调 prompt_lens_plan 写清目的 + 至少 ' + MIN_PLAN_QUESTIONS + ' 条技术问题。')
  }
  for (const group of form.groups) {
    lines.push('')
    lines.push('【' + group + '】')
    const items = form.items.filter((item) => item.group === group)
    if (items.length === 0) {
      lines.push('  （空）')
      continue
    }
    for (const item of items) {
      const badge = item.type === 'single' ? '单选' : item.type === 'multi' ? '多选' : '问答'
      const req = item.required ? ' *必填' : ''
      lines.push('  - ' + item.id + ' [' + badge + req + '] ' + item.question + (item.hint ? ' —— ' + item.hint : ''))
      if (item.purpose) lines.push('      目的：' + item.purpose)
      if (item.assignment) lines.push('      分配：' + item.assignment)
      if (item.options.length > 0) {
        lines.push('      选项：')
        for (const option of item.options) {
          lines.push('        · ' + option.label + (option.recommended ? ' 〔推荐〕' : '') + (option.note ? ' —— ' + option.note : ''))
        }
      }
      if (item.example) lines.push('      示例：' + item.example)
    }
  }
  if (form.lastSubmission) {
    lines.push('')
    lines.push('【用户上次提交】' + form.lastSubmission.at)
    const keys = Object.keys(form.lastSubmission.answers)
    if (keys.length === 0) lines.push('  （没有作答）')
    for (const key of keys) {
      const value = form.lastSubmission.answers[key]
      lines.push('  - ' + key + '：' + (Array.isArray(value) ? value.join('、') : value))
    }
  }
  return lines.join('\n')
}
