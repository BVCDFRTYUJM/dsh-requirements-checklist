/**
 * dsh-prompt-lens —— 宿主侧插件（Cordis plugin）。
 *
 * 装四样东西：
 *   ① 5 个 `prompt_lens_*` 工具 —— **agent 有权限改这张清单**，而且每轮都得改：
 *      get（读）/ **plan（写这一步的目的 + 至少 2 条技术问题，硬约束）** /
 *      upsert（增改，不限条数）/ delete（删）/ reset（恢复默认）。
 *   ② 3 条浏览器路由 `/api/prompt-lens/*` —— 面板读清单、回写用户上次作答、健康检查。
 *   ③ **每个对话（会话）一份** JSON 存储（`<DSH_HOME>/prompt-lens/sessions/<sessionId>/form.json`）。
 *      会话从哪儿来：工具走 `exec.agent.session.header.id`（精确）；
 *      路由走 `?session=<id>`；工作区桶 `workspaces/<slug>/` 只在拿不到会话 id 时兜底。
 *      子代理（header.origin === 'subagent'）沿用父会话那份表 —— 它没有自己的「下一步」。
 *   ④ 一段系统提示词（order 700）—— 要求 agent 每轮收尾时按下一步推断重写这张表。
 *
 * 纪律（照本机 dsh-canvas-lms / dsh-wechat 的写法）：
 *   - 不 import 任何 `@deepseek-ai/*`：服务一律走 `ctx.inject([...])` + `get()`。
 *   - 每个注册都挂在 `ctx.effect` 上：插件卸载 / HMR 重载时自动注销。
 *   - `apply` 里任何一处都不许把异常抛出去 —— 它是 HMR 热装载的。
 *   - 工具回执是纯文本（`output.schema` 必须落在宿主支持的 JSON-Schema 子集里，
 *     用的「任意 JSON」写法是空对象 `{}`，**不是** `{type:'json'}`——宿主不认 json 这个 type，
 *     会在 register() 当场抛 JsonSchemaError，5 个工具一个都装不上）。
 *   - `output.render` 的签名是 `(args, value)`，不是 `(value)`。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_BRANCH_DEPTH,
  MIN_PLAN_QUESTIONS,
  PLAN_GROUP,
  coverageOfForm,
  deleteItems,
  describeForm,
  normalizeForm,
  planStep,
  readFormFile,
  recordSessionIndex,
  recordWorkspaceIndex,
  resetForm,
  resolveFormPath,
  resolveIndexPath,
  resolveSessionFormPath,
  resolveStoreRoot,
  sessionSlug,
  setStep,
  upsertItems,
  workspaceSlug,
  workspaceTitleOf,
  writeFormFile,
} from './src/store.mjs'

export const name = 'dsh-prompt-lens'
export const inject = []

/** 面板/工具共用的路由前缀。 */
const ROUTE_PREFIX = '/api/prompt-lens'

/** 工具默认超时。全是本地小文件读写。 */
const TOOL_TIMEOUT_MS = 30000

/** 系统提示词 section 的位置：跟其他行为策略放一起（TEAM_POLICY 600 → 本段 700 → PTC_ONLY 800）。 */
const PROMPT_ORDER = 700
const PROMPT_SECTION = 'prompt-lens:plan-each-turn'

/** 插件版本（/health 回给排错用，和 package.json 保持一致）。 */
export const VERSION = '0.3.0'

/**
 * 这轮 apply 的工具注册结果：[{ name, ok, error }]。
 * 一个工具没注册上不再「悄悄消失」—— /health 会把原因原样回出来。
 */
let registrationReport = []

const HERE = path.dirname(fileURLToPath(import.meta.url))

function log(...args) {
  // eslint-disable-next-line no-console
  console.log('[dsh-prompt-lens]', ...args)
}

/** 读内置默认清单。读不到就返回一份最小可用的，绝不让 apply 崩。 */
function loadDefaults() {
  const file = path.join(HERE, 'default-form.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const { form, warnings } = normalizeForm(raw, raw)
    if (warnings.length > 0) log('默认清单有 ' + warnings.length + ' 条警告：' + warnings.join('；'))
    return form
  } catch (err) {
    // 默认清单是空的（常备问卷已取消），读不到也就是空 —— 题目全部由 agent 每轮写。
    log('读默认清单失败（' + ((err && err.message) || String(err)) + '），按空清单继续')
    return normalizeForm({ version: 2, groups: [], items: [] }, {}).form
  }
}

/**
 * 清单仓库：**每个对话一份**，工作区桶只做兜底。
 *
 * 会话桶：`sessions/<sessionId>/form.json`（工具拿得到 `exec.agent.session.header.id` 时走它）
 * 工作区桶：`workspaces/<slug>/form.json`（拿不到会话 id 时走它，例如子代理链外的手工调用）
 *
 * 每个桶自带 mtime 失效（agent 改完，用户刷新就能看到，不用重启）；
 * 桶按 key 缓存，所以面板一次渲染打两三个路由不会重复读盘。
 */
function createStore(defaults, env = process.env) {
  const buckets = new Map()

  function makeBucket({ key, filePath, workspacePath, sessionId }) {
    const cached = buckets.get(key)
    if (cached) return cached

    let snapshot = null
    let cachedMtime = -1
    let cachedSize = -1
    const workspace = { path: workspacePath || '', title: workspaceTitleOf(workspacePath) }

    function stat() {
      try {
        const st = fs.statSync(filePath)
        return { mtime: st.mtimeMs, size: st.size }
      } catch {
        return { mtime: -1, size: -1 }
      }
    }

    const bucket = {
      key,
      kind: sessionId ? 'session' : 'workspace',
      filePath,
      workspace,
      sessionId: sessionId || '',
      /** 给人看的一句话：这份表属于哪个对话 / 哪个兜底桶。 */
      label() {
        if (sessionId) return '对话 ' + shortSessionId(sessionId)
        return workspacePath ? '工作区 ' + workspace.title : '兜底桶（没拿到会话）'
      },
      /** 当前清单（含警告）。文件被外部改过就重读。 */
      read() {
        const now = stat()
        if (snapshot && now.mtime === cachedMtime && now.size === cachedSize) return snapshot
        const result = readFormFile(filePath, defaults, {
          workspace,
          sessionId: sessionId || undefined,
          env,
        })
        snapshot = result
        const after = stat()
        cachedMtime = after.mtime
        cachedSize = after.size
        if (result.migratedFrom) log('迁移了旧版全局清单 → ' + filePath)
        return result
      },
      /** 写一份新清单（会重新 normalize 并盖时间戳）。 */
      write(form) {
        const normalized = normalizeForm(
          {
            ...form,
            workspace,
            session: { id: sessionId || '' },
            updatedAt: new Date().toISOString(),
            version: 2,
          },
          defaults,
          workspace,
          sessionId || undefined,
        )
        writeFormFile(filePath, normalized.form)
        if (sessionId) recordSessionIndex(env, sessionId, normalized.form)
        else recordWorkspaceIndex(env, workspacePath, normalized.form)
        const after = stat()
        cachedMtime = after.mtime
        cachedSize = after.size
        snapshot = { form: normalized.form, warnings: normalized.warnings, seeded: false, filePath, fileExists: true, migratedFrom: null }
        return normalized.form
      },
      /** 记用户上次提交的作答（面板点「生成提示词」时回写）。 */
      recordSubmission(answers, prompt) {
        return bucket.write({
          ...bucket.read().form,
          lastSubmission: {
            at: new Date().toISOString(),
            answers: answers && typeof answers === 'object' ? answers : {},
            prompt: typeof prompt === 'string' ? prompt : '',
          },
        })
      },
      invalidate() {
        cachedMtime = -1
        cachedSize = -1
        snapshot = null
      },
    }
    buckets.set(key, bucket)
    return bucket
  }

  function bucketForSession(sessionId, workspacePath) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    return makeBucket({
      key: 'session:' + sessionSlug(id),
      filePath: resolveSessionFormPath(env, id),
      workspacePath,
      sessionId: id,
    })
  }

  function bucketForWorkspace(workspacePath) {
    return makeBucket({
      key: workspaceSlug(workspacePath),
      filePath: resolveFormPath(env, workspacePath),
      workspacePath,
      sessionId: '',
    })
  }

  return {
    defaults,
    env,
    root: resolveStoreRoot(env),
    indexPath: resolveIndexPath(env),
    /** 什么都没有时的兜底桶（面板拿不到会话也拿不到 cwd 时才用得到）。 */
    fallback: () => bucketForWorkspace(''),
    forWorkspace: bucketForWorkspace,
    forSession: bucketForSession,
    /** 按一次调用的上下文挑桶：有会话走会话，没有才退回工作区。 */
    pick(scope) {
      const s = scope || {}
      if (s.sessionId) return bucketForSession(s.sessionId, s.workspacePath)
      return bucketForWorkspace(s.workspacePath || '')
    },
  }
}

/** `session-1f2eafac-…` → `1f2eafac`（只给界面和回执看，不参与寻址）。 */
function shortSessionId(sessionId) {
  const raw = String(sessionId || '').replace(/^session-/, '')
  return raw.length > 8 ? raw.slice(0, 8) : raw || String(sessionId || '')
}

// ────────────────────────────────────────────────────────────────────────────
// 小工具
// ────────────────────────────────────────────────────────────────────────────

function errorText(err) {
  return '❌ ' + ((err && err.message) || String(err))
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', (err) => reject(err))
  })
}

function registerRoute(webServer, routePath, handler) {
  const dispose = webServer.register({ kind: 'exact', path: routePath, handler })
  return typeof dispose === 'function' ? dispose : () => {}
}

/**
 * 「任意 JSON」在宿主里的正确写法是**空 schema**（annotation-only 形式）。
 *
 * dsh-tools 的 `assertSupportedJsonSchema` 只认 `type ∈ object/array/string/number/
 * integer/boolean/null`；写 `{type:'json'}` 会在 `register()` 当场抛 JsonSchemaError ——
 * 而第一个工具就炸，后面 4 个也不会注册，于是 agent 的工具表里一个 prompt_lens_* 都没有。
 */
const ANY_SCHEMA = {}

/**
 * 一次工具调用属于谁：`exec.agent.session.header` 里有 `id` 和 `cwd`。
 * 子代理（`origin === 'subagent'`）沿用父会话那份表 —— 它没有自己的「下一步」。
 */
function toolScopeOf(exec) {
  const header = exec && exec.agent && exec.agent.session && exec.agent.session.header
  if (!header || typeof header !== 'object') return { sessionId: '', workspacePath: '' }
  const id = typeof header.id === 'string' ? header.id : ''
  const parent = typeof header.parentSession === 'string' ? header.parentSession : ''
  return {
    sessionId: header.origin === 'subagent' && parent ? parent : id,
    workspacePath: typeof header.cwd === 'string' ? header.cwd : '',
  }
}

/**
 * 注册一个工具。execute 的签名是 **(args, exec)**；`output.render` 的签名是 **(args, value)**，
 * 别只收一个参数 —— 那样拿到的是 arguments，回执会渲染成空字符串。
 *
 * 注册失败会写进 `report`（由 /health 回出来），不让一个装不上的工具悄悄消失。
 */
function defineTool(tools, spec) {
  const report = registrationReport
  try {
    const dispose = tools.register({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters || { type: 'object', properties: {} },
      output: {
        schema: ANY_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
      },
      isConcurrencySafe: () => spec.readOnly !== false,
      timeoutMs: spec.timeoutMs || TOOL_TIMEOUT_MS,
      async execute(args, exec) {
        try {
          return await spec.run(args || {}, exec || {}, toolScopeOf(exec))
        } catch (err) {
          return { text: errorText(err) }
        }
      },
    })
    if (report) report.push({ name: spec.name, ok: true, error: '' })
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (err) {
    const message = (err && err.message) || String(err)
    if (report) report.push({ name: spec.name, ok: false, error: message })
    log('注册工具 ' + spec.name + ' 失败（已跳过）：' + message)
    return () => {}
  }
}

/**
 * 从路由请求里问出「这是哪个对话的那份表」：
 *   ① `?session=<会话 id>` —— 面板在某个对话里打开时一定会带，**它就是桶名**（主路径）
 *   ② `?workspace=<绝对路径>` —— 显式给工作区（没有会话上下文时才用，走兜底桶）
 * 工作区 cwd 只用来展示和播种，不再决定桶是谁的。
 */
async function resolveRequestScope(ctx, url) {
  const sessionId = String(url.searchParams.get('session') || '').trim()
  const explicit = String(url.searchParams.get('workspace') || '').trim()
  const workspacePath = explicit || (sessionId ? await sessionWorkspaceOf(ctx, sessionId) : '')
  return { sessionId, workspacePath, explicitWorkspace: explicit, resolvedFromSession: !explicit && !!sessionId }
}

/** 会话 id → 工作区 cwd（只为了显示「在哪个目录里」，判不出来就算了）。 */
async function sessionWorkspaceOf(ctx, sessionId) {
  try {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) return ''
    // 先走内存索引（同步、便宜），再退回读持久化的 header。
    if (registry.host && typeof registry.host.sessionPath === 'function') {
      const known = registry.host.sessionPath(sessionId)
      if (known) return String(known)
    }
    if (typeof registry.readSessionHeader === 'function') {
      const header = await registry.readSessionHeader(sessionId)
      if (header && typeof header.cwd === 'string' && header.cwd) return header.cwd
    }
  } catch {
    /* 判不出工作区就只按会话走，不阻断面板 */
  }
  return ''
}

/**
 * 分支题（「选了 A 才问的那几句」）的选项：只到这一层，不再往下套。
 * 宿主认的 JSON Schema 子集没有 `$ref`，所以递归表达不出来 —— 这里用两份 schema 把深度卡在两层，
 * store 那边也有 MAX_BRANCH_DEPTH 兜着。
 */
const BRANCH_OPTION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '分支题里的选项文字。' },
    note: { type: 'string', description: '这一项为什么推荐 / 选它会怎样。别留空。' },
    recommended: { type: 'boolean', description: '是否标成「推荐」。每一道题最多标一个。' },
  },
  required: ['label'],
}

const BRANCH_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '可选。分支题的 id；不填按问题文字生成。' },
    type: { type: 'string', enum: ['single', 'multi', 'text'], description: '分支题的题型，默认 single。' },
    question: { type: 'string', description: '分支题问什么 —— 必须是「选了上面那一项之后才需要确认的细节」。' },
    hint: { type: 'string', description: '为什么问这句。' },
    example: { type: 'string', description: '答例（type=text 时显示在占位里）。' },
    options: { type: 'array', items: BRANCH_OPTION_SCHEMA, description: '分支题的候选项，同样要带推断与推荐。' },
    required: { type: 'boolean', description: '是否标必填（只影响界面提示）。' },
  },
  required: ['question'],
}

const OPTION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '选项文字。' },
    note: {
      type: 'string',
      description: '你对这个选项的推断 —— 为什么该选它 / 选它会发生什么。会显示在选项行里，这是这个插件最值钱的地方，别留空。',
    },
    recommended: { type: 'boolean', description: '是否标成「推荐」（界面上有徽标）。最多标一个。' },
    followUps: {
      type: 'array',
      items: BRANCH_ITEM_SCHEMA,
      description:
        '选了这一项之后才出现的分支题（1~3 条就够）。用它把「选了 B 再定细节」这种依赖关系表达出来，'
        + '别把细节平铺成一堆互不相关的独立题。分支题自己也要带推荐选项。',
    },
  },
  required: ['label'],
}

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '条目 id（小写字母/数字/下划线）。改已有条目时必填；新建不填会自动生成。' },
    group: { type: 'string', description: '所属分组标题，如「文件与代码」。不存在会自动创建。' },
    type: { type: 'string', enum: ['single', 'multi', 'text'], description: 'single=单选、multi=多选、text=问答。' },
    question: { type: 'string', description: '问题本身，界面上显示的大字。' },
    hint: { type: 'string', description: '为什么问这句 / 该怎么填。它决定用户填不填得对，别省。' },
    example: { type: 'string', description: '填答示例，显示在输入框占位文字里（type=text 才有意义）。' },
    assignment: {
      type: 'string',
      description: '分配：这件事由谁落、落在哪个文件/命令/环境上。技术问题必填。',
    },
    purpose: { type: 'string', description: '这条问题服务于下一步的什么目的。' },
    options: { type: 'array', items: OPTION_SCHEMA, description: 'single/multi 的候选项；type=text 时忽略。' },
    required: { type: 'boolean', description: '是否标成必填（只影响界面提示，不阻塞提交）。' },
    order: { type: 'number', description: '组内排序，升序。' },
  },
}

// ────────────────────────────────────────────────────────────────────────────
// 系统提示词：每轮收尾必须按下一步推断重写这张表
// ────────────────────────────────────────────────────────────────────────────

const PLAN_POLICY = [
  '## 需求清单（Prompt Lens）',
  '每个**对话**有一份自己的「需求清单」，是用户下次提需求前要勾的表。**这是你给下一步铺路的工具，不是装饰。**',
  '（同一个工作区里的不同对话各算各的，互不覆盖；你派出去的子代理沿用你这个对话那份。）',
  '**默认清单是空的**：常备问卷已经取消，一张表上的题全部由你每轮按这一步推断写出来 —— 所以「没题」不是坏了，是你还没写。',
  '',
  '每轮收尾前（在你说「做完了」或开始下一步之前），**必须**调 `prompt_lens_plan`：',
  '- `purpose`：**这一步的目的** —— 一句话说清为什么要做它、做完到什么状态算到位。',
  '- `questions`：**下一步执行时技术上必须先确认的问题，至少 ' + MIN_PLAN_QUESTIONS + ' 条**（想多写就多写，不设上限）。',
  '  每条都要给：',
  '  - `assignment`：这件事由谁落、落在哪个文件 / 命令 / 环境上；',
  '  - `purpose`：这条为什么必须在下一步之前确认；',
  '  - 选择题的每个选项尽量写 `note`（你的推断：选它会发生什么），并用 `recommended: true` 标出你推荐的那个 —— 用户的判断依赖你的推断，光列选项等于把球又踢回去。',
  '- 问题要跟着下一步走：下一步变了就整组替换（默认 `replace: true`），别留上一轮的残题。',
  '- 不要问对话里已经给过的信息。',
  '- **有依赖关系的细节放进选项的分支里**：如果某个选项一旦被选中，还必须再定几件事，就把这几件事写成该选项的 `followUps`（1~3 条，分支题自己也要带 recommended 的选项）。例：一个题问「这一步写在 A 还是 B」，选 B 之后才需要定的三个细节，就挂在 B 这个选项下面 —— 别把它们平铺成三道谁都看得见的独立题。',
  '',
  '- **问答题必须给 `example`**（一行「例：…」）。用户答不出来常常不是不想答，是不知道答到什么粒度 —— 给个示例，比多问一句有用。',
  '- **写题前过一遍这六个面，缺的补上**（确实不涉及可以跳过，但别默认它不涉及）：',
  '  1. 验收 / 完成标准：什么样子算做完（这题最容易漏，也最容易返工）；',
  '  2. 边界 / 不许做什么：不能动的文件、不能加的依赖、必须兼容的旧版本；',
  '  3. 量级 / 交付形式：多大量、产出落在哪、什么格式；',
  '  4. 输入 / 数据来源：拿什么数据、从哪来、有没有样本；',
  '  5. 依赖 / 顺序：这一步必须等什么、做完之后接什么；',
  '  6. 谁来做 / 权限：我能直接改吗，还是要你先确认。',
  '- 你自己写的题要能**逼出具体信息**：选择题给「推荐 + 一句推断」，问答题给示例，别留「随便说说」的口子。',
  '',
  '写不出两条技术问题，说明你还没想清下一步 —— 那就先想清楚再写，别拿「还有什么要补充」凑数。',
  '工具回执会说明这次写进了「哪个对话的那份表」（会话 id + 文件路径）；万一拿不到会话 id，它会明说「走的是工作区兜底桶」。',
].join('\n')

// ────────────────────────────────────────────────────────────────────────────
// 插件主体
// ────────────────────────────────────────────────────────────────────────────

export function apply(ctx) {
  const defaults = loadDefaults()
  registrationReport = []
  const store = createStore(defaults)

  try {
    log('loaded；清单根目录 ' + store.root + '；默认 ' + defaults.items.length + ' 条 / ' + defaults.groups.length + ' 组')
  } catch {
    /* 只是日志 */
  }

  // ── ① 工具：让 agent 能改这张清单，并且每轮都得改 ────────────────────────
  try {
    ctx.inject(['tools'], (toolsCtx) => {
      const tools = toolsCtx.get('tools')
      if (!tools || typeof tools.register !== 'function') {
        log('tools 服务不可用，agent 工具未注册（面板仍可用）')
        return
      }
      const disposers = []

      disposers.push(
        defineTool(tools, {
          name: 'prompt_lens_get',
          readOnly: true,
          description:
            '读**这个对话**那份「需求清单」：这一步的目的、现在有哪些问题（含选项与你的推断）、以及用户上次提交了什么。'
            + '要改之前先调它看清现状（拿准 id 和分组），不要凭记忆猜。',
          parameters: {
            type: 'object',
            properties: {
              format: { type: 'string', enum: ['text', 'json'], description: 'text（默认）= 给人看的紧凑列表；json = 整份文档。' },
            },
          },
          async run(args, exec, scope) {
            const bucket = store.pick(scope)
            const { form, warnings, fileExists } = bucket.read()
            const notes = []
            notes.push('清单文件：' + bucket.filePath + (fileExists ? '' : '（尚未创建，已在内存用默认清单）'))
            if (!scope.sessionId) notes.push('⚠ 没拿到会话 id：这次读写的是工作区兜底桶（' + (scope.workspacePath || '连工作区也没有') + '）。')
            if (warnings.length > 0) notes.push('⚠ ' + warnings.join('；'))
            if (args.format === 'json') return { text: notes.join('\n') + '\n\n' + JSON.stringify(form, null, 2) }
            return { text: notes.join('\n') + '\n\n' + describeForm(form) }
          },
        }),
      )

      disposers.push(
        defineTool(tools, {
          name: 'prompt_lens_plan',
          description:
            '把「这一步的目的」和「下一步执行时技术上必须先确认的问题」写进**这个对话**的需求清单。'
            + '每轮收尾都要调一次：questions 至少 ' + MIN_PLAN_QUESTIONS + ' 条，每条必须有 assignment（谁落、落在哪）。'
            + '默认整组替换上一轮的 plan 问题。这一步写不全会直接失败并告诉你缺什么。',
          parameters: {
            type: 'object',
            properties: {
              purpose: { type: 'string', description: '这一步的目的：为什么要做、做完什么状态算到位。必填。' },
              title: { type: 'string', description: '这一步的短标题，例如「把 parser 换成增量解析」。' },
              questions: {
                type: 'array',
                items: ITEM_SCHEMA,
                description: '下一步的技术问题，至少 ' + MIN_PLAN_QUESTIONS + ' 条（不设上限）。每条都要 question + assignment。',
              },
              replace: {
                type: 'boolean',
                description: '是否整组替换上一轮 plan 写的问题，默认 true。只有想追加时才传 false。',
              },
            },
            required: ['purpose', 'questions'],
          },
          async run(args, exec, scope) {
            const bucket = store.pick(scope)
            const current = bucket.read().form
            const result = planStep(current, args, defaults)
            const saved = bucket.write(result.form)
            const lines = ['✅ 已把「下一步」写进「' + bucket.label() + '」的需求清单：', '   文件：' + bucket.filePath]
            lines.push('')
            lines.push('这一步的目的：' + saved.step.purpose)
            if (saved.step.title) lines.push('（' + saved.step.title + '）')
            lines.push('')
            lines.push('技术待确认问题 ' + result.applied.length + ' 条：')
            for (const entry of result.applied) {
              const item = saved.items.find((it) => it.id === entry.id)
              if (!item) continue
              lines.push('  - ' + item.question)
              lines.push('      分配：' + item.assignment)
              if (item.options.length > 0) {
                lines.push('      选项 ' + item.options.length + ' 个，其中 ' + item.options.filter((o) => o.recommended).length + ' 个标了推荐')
              }
            }
            const cov = result.coverage
            if (cov && Array.isArray(cov.hits)) {
              const mark = (hit) => hit.label.replace(' / ', '/') + (hit.ids.length > 0 ? '✓' : '✗')
              const core = cov.hits.filter((hit) => hit.level === 'core').map(mark)
              const extra = cov.hits.filter((hit) => hit.level === 'extra').map(mark)
              lines.push('')
              lines.push('🔍 覆盖：' + core.join('  ') + '　｜　可选：' + extra.join('  '))
              const hitDetail = cov.hits
                .filter((hit) => hit.ids.length > 0)
                .map((hit) => hit.label.replace(' / ', '/') + '←' + hit.ids.join(','))
              if (hitDetail.length > 0) lines.push('   判为覆盖的题：' + hitDetail.join('；'))
              if (cov.weak && cov.weak.length > 0) {
                lines.push('   只在 hint/推断里提到、没算覆盖：' + cov.weak.join('、'))
              }
              if (cov.missingExtra && cov.missingExtra.length > 0) {
                lines.push('   可选面没问：' + cov.missingExtra.join('、') + ' —— 这一步不涉及就不用管')
              }
            }
            if (result.warnings.length > 0) lines.push('')
            if (result.warnings.length > 0) lines.push('⚠ ' + result.warnings.join('；'))
            lines.push('')
            lines.push('用户打开「需求清单」就能看到这些题，勾完直接生成提示词发给你。')
            return { text: lines.join('\n') }
          },
        }),
      )

      disposers.push(
        defineTool(tools, {
          name: 'prompt_lens_upsert',
          description:
            '增 / 改**这个对话**需求清单里的问题（不限于下一步那组，想加几条就加几条）。'
            + '按 id 命中就改（只改你给的字段），没命中就新建。改用户的清单属于改共享配置：做完把改动告诉用户。',
          parameters: {
            type: 'object',
            properties: {
              items: { type: 'array', items: ITEM_SCHEMA, description: '要写入的条目，一条或多条。' },
            },
            required: ['items'],
          },
          async run(args, exec, scope) {
            const patches = Array.isArray(args.items) ? args.items : args.items ? [args.items] : []
            if (patches.length === 0) return { text: '❌ items 是空的，什么也没改。' }
            const bucket = store.pick(scope)
            const current = bucket.read().form
            const result = upsertItems(current, patches, defaults)
            if (result.applied.length === 0) return { text: '❌ 一条也没写进去：\n' + result.warnings.join('\n') }
            const saved = bucket.write(result.form)
            const lines = ['✅ 写入 ' + result.applied.length + ' 条：']
            for (const entry of result.applied) {
              const item = saved.items.find((it) => it.id === entry.id)
              lines.push('  - ' + entry.id + '（' + (entry.action === 'created' ? '新建' : '更新') + '）' + (item ? ' ' + item.question : ''))
            }
            if (result.warnings.length > 0) lines.push('⚠ ' + result.warnings.join('；'))
            lines.push('')
            lines.push('现在共 ' + saved.items.length + ' 条问题 / ' + saved.groups.length + ' 组。')
            return { text: lines.join('\n') }
          },
        }),
      )

      disposers.push(
        defineTool(tools, {
          name: 'prompt_lens_delete',
          description: '从**这个对话**的需求清单里删掉若干问题。按 id 删，删之前先 prompt_lens_get 确认 id。',
          parameters: {
            type: 'object',
            properties: { ids: { type: 'array', items: { type: 'string' }, description: '要删的条目 id。' } },
            required: ['ids'],
          },
          async run(args, exec, scope) {
            const ids = Array.isArray(args.ids) ? args.ids : args.ids ? [String(args.ids)] : []
            if (ids.length === 0) return { text: '❌ ids 是空的，什么也没删。' }
            const bucket = store.pick(scope)
            const result = deleteItems(bucket.read().form, ids, defaults)
            if (result.removed.length === 0) {
              return { text: '❌ 没找到这些 id：' + ids.join('、') + '（用 prompt_lens_get 看一下现有 id）' }
            }
            const saved = bucket.write(result.form)
            return { text: '✅ 删掉 ' + result.removed.length + ' 条：' + result.removed.join('、') + '\n剩余 ' + saved.items.length + ' 条。' }
          },
        }),
      )

      disposers.push(
        defineTool(tools, {
          name: 'prompt_lens_reset',
          description:
            '把**这个对话**的需求清单恢复成插件内置默认问题集。'
            + 'keepCustom=true 时保留用户自加的条目；无论哪种模式，你写的那组「下一步」问题都会保留。',
          parameters: {
            type: 'object',
            properties: {
              keepCustom: { type: 'boolean', description: '是否保留自定义（非内置）条目，默认 false。' },
            },
          },
          async run(args, exec, scope) {
            const bucket = store.pick(scope)
            const current = bucket.read().form
            const result = resetForm(defaults, { keepCustom: args.keepCustom === true, current, workspace: bucket.workspace })
            const saved = bucket.write(result.form)
            const lines = ['✅ 已恢复默认清单：' + saved.items.length + ' 条 / ' + saved.groups.length + ' 组。']
            if (result.kept > 0) lines.push('保留了你自己加的 ' + result.kept + ' 条。')
            if (saved.step) lines.push('「这一步」的目的保留着：' + saved.step.purpose)
            return { text: lines.join('\n') }
          },
        }),
      )

      ctx.effect(() => () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 忽略 */
          }
        }
      })
      log('已注册 ' + disposers.length + ' 个 prompt_lens_* 工具')
    })
  } catch (err) {
    log('注册工具时出错（已忽略）：' + ((err && err.message) || String(err)))
  }

  // ── ② 系统提示词：每轮收尾必须按下一步推断重写 ───────────────────────────
  try {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      const systemPrompt = promptCtx.get('systemPrompt')
      if (!systemPrompt || typeof systemPrompt.section !== 'function') {
        log('systemPrompt 服务不可用，每轮约束未注入（工具仍然可用）')
        return
      }
      const dispose = systemPrompt.section({ name: PROMPT_SECTION, order: PROMPT_ORDER, text: PLAN_POLICY })
      ctx.effect(() => () => {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 忽略 */
        }
      })
      log('已注入每轮约束（section order ' + PROMPT_ORDER + '）')
    })
  } catch (err) {
    log('注入系统提示词时出错（已忽略）：' + ((err && err.message) || String(err)))
  }

  // ── ③ 路由：面板读清单 / 回写作答 ────────────────────────────────────────
  try {
    ctx.inject(['webServer'], (wsCtx) => {
      const webServer = wsCtx.get('webServer')
      if (!webServer || typeof webServer.register !== 'function') {
        log('webServer 服务不可用，面板路由未注册（面板会退化成内置清单）')
        return
      }
      const disposers = []

      disposers.push(
        registerRoute(webServer, ROUTE_PREFIX + '/form', async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: 'method not allowed' })
          }
          try {
            const url = new URL(req.url || '/', 'http://dsh.invalid')
            const scope = await resolveRequestScope(ctx, url)
            const bucket = store.pick(scope)
            const { form, warnings, fileExists } = bucket.read()
            sendJson(res, 200, {
              ok: true,
              form,
              warnings,
              filePath: bucket.filePath,
              fileExists,
              workspace: bucket.workspace,
              session: { id: bucket.sessionId, label: bucket.label() },
              scope: bucket.kind,
              coverage: coverageOfForm(form),
              resolvedFromSession: scope.resolvedFromSession,
            })
          } catch (err) {
            sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) })
          }
        }),
      )

      disposers.push(
        registerRoute(webServer, ROUTE_PREFIX + '/answers', async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
          try {
            const url = new URL(req.url || '/', 'http://dsh.invalid')
            const scope = await resolveRequestScope(ctx, url)
            const body = await readJsonBody(req)
            const bucket = store.pick(scope)
            bucket.recordSubmission(body.answers, body.prompt)
            sendJson(res, 200, { ok: true, at: new Date().toISOString(), session: { id: bucket.sessionId }, scope: bucket.kind })
          } catch (err) {
            sendJson(res, 400, { ok: false, error: (err && err.message) || String(err) })
          }
        }),
      )

      disposers.push(
        registerRoute(webServer, ROUTE_PREFIX + '/health', async (req, res) => {
          try {
            const url = new URL(req.url || '/', 'http://dsh.invalid')
            const scope = await resolveRequestScope(ctx, url)
            const bucket = store.pick(scope)
            const form = bucket.read().form
            sendJson(res, 200, {
              ok: true,
              scope: bucket.kind,
              session: { id: bucket.sessionId, label: bucket.label() },
              workspace: bucket.workspace,
              bucket: bucket.key,
              filePath: bucket.filePath,
              items: form.items.length,
              step: form.step ? form.step.purpose : null,
              version: VERSION,
              tools: registrationReport,
              toolsOk: registrationReport.filter((entry) => entry.ok).length,
              root: store.root,
            })
          } catch (err) {
            sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) })
          }
        }),
      )

      ctx.effect(() => () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 忽略 */
          }
        }
      })
      log('已注册 ' + disposers.length + ' 条路由（' + ROUTE_PREFIX + '/*）')
    })
  } catch (err) {
    log('注册路由时出错（已忽略）：' + ((err && err.message) || String(err)))
  }
}

export default { name, inject, apply }

/** 测试用导出（DSH 只读 name/inject/apply，多导无副作用）。 */
export const __internals = {
  ROUTE_PREFIX,
  PROMPT_ORDER,
  PROMPT_SECTION,
  PLAN_POLICY,
  PLAN_GROUP,
  MIN_PLAN_QUESTIONS,
  createStore,
  defineTool,
  loadDefaults,
  readJsonBody,
  registerRoute,
  resolveRequestScope,
  sessionWorkspaceOf,
  toolScopeOf,
  shortSessionId,
  sendJson,
  setStep,
  storeRoot: resolveStoreRoot(process.env),
}
