/**
 * 客户端 bundle 自检 —— 「装进页面之后会不会崩」的唯一安全网。
 *
 * 为什么必须有它：client.js 是**手写的浏览器 bundle**（window.__ModuleLoader__.load），
 * 只有真在浏览器里加载才会暴露问题。这里拦五类事故：
 *   ① 注册 id / 槽位名写错 → 加载器认不出，插件起不来；
 *   ② factory 没返回带 apply/inject 的对象 → 插件加载即崩；
 *   ③ bundle 里混进顶层 import/export 或 Node 内置模块 → 浏览器解析就炸；
 *   ④ 内联的 DEFAULT_FORM 和 default-form.json 跑偏 → 宿主没起来时给人看的是过期清单；
 *   ⑤ 组件渲染路径里一个属性拼错 → 运行时才炸成 "slot entry crashed"。
 *
 * 不联网、不碰真 DSH、不写文件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const BUNDLE = path.join(ROOT, 'client.js')
const FORM_FILE = path.join(ROOT, 'default-form.json')
const EXPECTED_ID = 'dsh-prompt-lens'

const src = fs.readFileSync(BUNDLE, 'utf8')
const rawForm = JSON.parse(fs.readFileSync(FORM_FILE, 'utf8'))

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram', 'dns',
  'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'stream', 'tls', 'url', 'util', 'v8', 'vm', 'zlib',
])

// ── 静态：bundle 里不许出现浏览器不认的东西 ────────────────────────────────
test('bundle 无顶层 import/export、无顶层 await、不 require Node 内置模块', () => {
  const badImport = [...src.matchAll(/^[ \t]*(import|export)\s+(?!\.)/gm)].map((m) => m[0].trim())
  assert.deepEqual(badImport, [])
  const badAwait = [...src.matchAll(/^await\b/gm)].map((m) => m[0].trim())
  assert.deepEqual(badAwait, [])
  const reqs = [...src.matchAll(/require\s*\(\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => m[2])
  for (const spec of reqs) {
    assert.equal(NODE_BUILTINS.has(spec.split('/')[0]), false, 'bundle 里 require 了 Node 内置模块：' + spec)
    assert.equal(spec.startsWith('node:'), false)
  }
  assert.deepEqual([...new Set(reqs)], ['react'], 'bundle 只该 require("react")')
})

test('bundle 不写 document.body、不碰 iframe', () => {
  assert.equal(/document\.body/.test(src), false, '插件不许往 document.body 上挂东西')
  assert.equal(/createElement\(\s*['"]iframe['"]/.test(src), false, '插件页面不许用 iframe（拿不到主题 token）')
})

// ── 运行时：在最小浏览器沙箱里真加载一次 ──────────────────────────────────
function makeSandbox() {
  const loadCalls = []
  const store = new Map()
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Symbol,
    Object,
    Array,
    String,
    Number,
    Math,
    Date,
    Error,
    Set,
    Map,
    fetch: async () => {
      throw new Error('测试里没有网络')
    },
    navigator: {},
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadCalls.push(entry)
          return entry
        },
      },
      localStorage: {
        getItem(key) {
          return store.has(key) ? store.get(key) : null
        },
        setItem(key, value) {
          store.set(key, String(value))
        },
        removeItem(key) {
          store.delete(key)
        },
      },
    },
    document: {
      querySelector() {
        return null
      },
      createElement() {
        return { dataset: {}, textContent: '', setAttribute() {}, appendChild() {} }
      },
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
    },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'client.js' })
  return { sandbox, loadCalls }
}

/** vm 里造出来的对象原型属于另一个 realm，比较前先摘成普通 JSON。 */
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

const REACT_STUB = {
  createElement(type, props) {
    return { type, props, children: Array.prototype.slice.call(arguments, 2) }
  },
  useReducer(initial) {
    return [initial, () => {}]
  },
  useEffect() {},
  useRef(value) {
    return { current: value }
  },
}

function loadPlugin() {
  const { sandbox, loadCalls } = makeSandbox()
  assert.equal(loadCalls.length, 1, 'bundle 应该只调一次 __ModuleLoader__.load')
  const entry = loadCalls[0]
  assert.equal(entry.id, EXPECTED_ID)
  const exports = entry.factory((spec) => {
    assert.equal(spec, 'react', 'factory 只该要 react，实际要了 ' + spec)
    return REACT_STUB
  })
  return { sandbox, exports, entry }
}

test('bundle 用正确的 id 注册，并导出可用的 apply/inject', () => {
  const { exports } = loadPlugin()
  assert.equal(typeof exports.apply, 'function')
  // 客户端插件的 inject 是**服务名数组**（与宿主侧的 `inject = []` 形状不同）
  assert.ok(Array.isArray(exports.inject))
  assert.deepEqual(plain(exports.inject), ['slots'])
  assert.equal(typeof exports.default.apply, 'function')
})

/** 造一个只记账的假 ctx。`throwOn` 可以指定某个槽位注册就炸。 */
function makeCtx(options = {}) {
  const mounted = []
  const effects = []
  const warnings = []
  const ctx = {
    get(name) {
      if (name !== 'slots') return null
      return {
        inject(slotName, factory) {
          if (options.throwOn === slotName) throw new Error('宿主没有声明这个槽位')
          mounted.push({ slotName, factory })
        },
        register(regOptions, component) {
          return { regOptions, component, dispose() {} }
        },
      }
    },
    effect(fn) {
      effects.push(fn)
    },
  }
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  return {
    ctx,
    mounted,
    effects,
    warnings,
    restore() {
      console.warn = originalWarn
    },
  }
}

test('apply 把按钮和弹层挂到两个槽位上，id 与顺序都对', () => {
  const { exports } = loadPlugin()
  const harness = makeCtx()
  try {
    exports.apply(harness.ctx)
    assert.equal(harness.mounted.length, 2)
    assert.deepEqual(
      harness.mounted.map((m) => m.slotName),
      ['conversation.input.left', 'conversation.input.overlay'],
    )
    const registered = harness.mounted.map((m) => m.factory())
    assert.equal(registered[0].regOptions.id, 'prompt-lens-trigger')
    assert.equal(registered[1].regOptions.id, 'prompt-lens-panel')
    assert.equal(registered[1].regOptions.name, 'conversation.input.overlay')
    for (const entry of registered) assert.equal(typeof entry.component, 'function')
    assert.ok(registered[1].regOptions.order > registered[0].regOptions.order)
  } finally {
    harness.restore()
  }
})

test('一个槽位挂不上时，另一个照样挂上（槽位差异不许连坐）', () => {
  const { exports } = loadPlugin()
  const harness = makeCtx({ throwOn: 'conversation.input.left' })
  try {
    exports.apply(harness.ctx)
    assert.deepEqual(
      harness.mounted.map((m) => m.slotName),
      ['conversation.input.overlay'],
    )
    assert.ok(harness.warnings.some((line) => line.includes('conversation.input.left')))
  } finally {
    harness.restore()
  }
})

test('slots 服务缺失时只 warn，不抛', () => {
  const { exports } = loadPlugin()
  const originalWarn = console.warn
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    assert.doesNotThrow(() => exports.apply({ get: () => null }))
    assert.ok(warnings.some((line) => line.includes('slots')))
  } finally {
    console.warn = originalWarn
  }
})

test('apply 注册的清理函数真的能跑（卸载不留样式残骸）', () => {
  const { exports } = loadPlugin()
  const harness = makeCtx()
  try {
    exports.apply(harness.ctx)
    assert.ok(harness.effects.length >= 1)
    for (const effect of harness.effects) {
      const cleanup = effect()
      assert.equal(typeof cleanup, 'function')
      assert.doesNotThrow(() => cleanup())
    }
  } finally {
    harness.restore()
  }
})

// ── 内联默认清单必须和 default-form.json 一致 ─────────────────────────────
test('内联 DEFAULT_FORM 与 default-form.json 同步（改完默认清单要跑 tools/sync-defaults.mjs）', () => {
  const { exports } = loadPlugin()
  const form = exports.__selftest.DEFAULT_FORM
  assert.equal(form.version, rawForm.version)
  assert.deepEqual(plain(form.groups), rawForm.groups)
  assert.equal(form.step, null)
  assert.ok(form.workspace, '内联清单要带 workspace 占位，组件才不会读崩')
  assert.equal(form.items.length, rawForm.items.length)
  for (let i = 0; i < rawForm.items.length; i += 1) {
    const expected = rawForm.items[i]
    const actual = form.items[i]
    for (const key of ['id', 'group', 'type', 'required', 'order', 'question', 'hint', 'example', 'source']) {
      assert.deepEqual(plain(actual[key]), expected[key] === undefined ? '' : expected[key], '第 ' + i + ' 条的 ' + key + ' 不一致')
    }
    assert.deepEqual(plain(actual.options), expected.options || [], '第 ' + i + ' 条的 options 不一致')
  }
})

// ── 提示词生成 ────────────────────────────────────────────────────────────
function selftest() {
  return loadPlugin().exports.__selftest
}

const SAMPLE_FORM = {
  workspace: { path: 'D:/proj/alpha', title: 'alpha' },
  step: { title: '换增量解析', purpose: '让大文件解析不再卡 UI' },
  groups: ['任务与产出', '文件与代码'],
  items: [
    { id: 'task_type', group: '任务与产出', type: 'single', question: '这次要干什么', order: 10 },
    { id: 'deliverable', group: '任务与产出', type: 'multi', question: '做完是什么样', order: 20 },
    { id: 'output_path', group: '任务与产出', type: 'text', question: '产出放哪', order: 30 },
    { id: 'tech_stack', group: '文件与代码', type: 'text', question: '语言 / 框架 / 版本', order: 40 },
  ],
}

test('buildPrompt：把「这一步的目的」放最前面，只写填了的题', () => {
  const { buildPrompt } = selftest()
  const text = buildPrompt(SAMPLE_FORM, {
    task_type: '修 bug',
    deliverable: ['可运行代码', '单元测试'],
    output_path: '',
    tech_stack: '',
  })
  assert.ok(text.startsWith('请按下面的需求清单执行：'))
  assert.ok(text.includes('这次这一步的目的：换增量解析 —— 让大文件解析不再卡 UI'), '缺这一步的目的')
  assert.ok(text.includes('### 任务与产出'))
  assert.ok(text.includes('- 这次要干什么：修 bug'))
  assert.ok(text.includes('- 做完是什么样：可运行代码、单元测试'))
  assert.equal(text.includes('产出放哪'), false, '空着的题不该出现')
  assert.equal(text.includes('### 文件与代码'), false, '整组都空就不该出现组标题')
})

test('buildPrompt：多行文本保留换行并缩进续行', () => {
  const { buildPrompt } = selftest()
  const text = buildPrompt(SAMPLE_FORM, { output_path: '第一行\n第二行' })
  assert.ok(text.includes('- 产出放哪：第一行\n  第二行'))
})

test('buildPrompt：没有作答也没有一步时是空串（触发"还没填"提示）', () => {
  const { buildPrompt } = selftest()
  assert.equal(buildPrompt({ ...SAMPLE_FORM, step: null }, {}), '')
  assert.equal(buildPrompt(null, {}), '')
  assert.equal(buildPrompt({ items: [] }, {}), '')
})

test('buildPrompt：有一步但一个字没填时，只吐这一步的目的（这也是有用的输入）', () => {
  const { buildPrompt } = selftest()
  const text = buildPrompt(SAMPLE_FORM, {})
  assert.ok(text.includes('这次这一步的目的'))
  assert.ok(text.includes('让大文件解析不再卡 UI'))
})

test('buildPrompt：组的顺序跟 form.groups 走', () => {
  const { buildPrompt } = selftest()
  const text = buildPrompt(
    { groups: ['文件与代码', '任务与产出'], items: SAMPLE_FORM.items, step: null },
    { task_type: '写文档', tech_stack: 'Node 20' },
  )
  assert.ok(text.indexOf('### 文件与代码') < text.indexOf('### 任务与产出'))
})

// ── 选项与草稿 ────────────────────────────────────────────────────────────
test('optionOf：字符串、对象、带「(推荐)」后缀三种都要认', () => {
  const { optionOf } = selftest()
  assert.deepEqual(plain(optionOf('本机')), { label: '本机', note: '', recommended: false, followUps: [] })
  assert.deepEqual(plain(optionOf('生产（推荐）')), { label: '生产', note: '', recommended: true, followUps: [] })
  const obj = optionOf({ label: '测试服', note: '推断：先打这儿', recommended: true })
  assert.equal(obj.label, '测试服')
  assert.equal(obj.note, '推断：先打这儿')
  assert.equal(obj.recommended, true)
  assert.equal(optionOf('   '), null)
})

test('optionsOf：混合数组也能出干净的选项列表', () => {
  const { optionsOf } = selftest()
  const list = optionsOf({ options: ['A', { label: 'B', note: '推断 B' }, null, { label: '' }] })
  assert.equal(list.length, 2)
  assert.equal(list[1].note, '推断 B')
})

test('pruneAnswers：丢掉清单里已不存在的题目，和已被删掉的选项', () => {
  const { pruneAnswers } = selftest()
  const form = {
    items: [
      { id: 'deliverable', type: 'multi', options: ['可运行代码', { label: '单元测试' }] },
      { id: 'output_path', type: 'text', options: [] },
    ],
  }
  const pruned = pruneAnswers(
    { deliverable: ['可运行代码', '已经被删掉的选项'], output_path: '  ', gone_item: '孤儿' },
    form,
  )
  assert.deepEqual(plain(pruned), { deliverable: ['可运行代码'] })
})

test('answeredCount / missingRequired：进度与必填缺口', () => {
  const { answeredCount, missingRequired } = selftest()
  const form = {
    items: [
      { id: 'a', question: '甲', required: true },
      { id: 'b', question: '乙', required: true },
      { id: 'c', question: '丙', required: false },
    ],
  }
  const answers = { a: '有', c: ['也', '有'] }
  assert.equal(answeredCount(form, answers), 2)
  assert.deepEqual(plain(missingRequired(form, answers)), ['乙'])
})

// ── 渲染面：真的把组件跑一遍 ─────────────────────────────────────────────
/**
 * 迷你渲染器：走一遍 createElement 造出来的树。
 * 遇到 type 是函数的就真调它，这样断言的是"用户看到的成品"。
 */
function walkTree(node, visit) {
  if (node === null || node === undefined || node === false || node === true) return
  if (typeof node === 'string' || typeof node === 'number') {
    visit({ text: String(node) })
    return
  }
  if (Array.isArray(node)) {
    for (const entry of node) walkTree(entry, visit)
    return
  }
  if (typeof node === 'object' && typeof node.type === 'function') {
    walkTree(node.type(node.props || {}), visit)
    return
  }
  const cls = node && node.props && node.props.className
  if (typeof cls === 'string') visit({ cls })
  const placeholder = node && node.props && node.props.placeholder
  if (typeof placeholder === 'string') visit({ text: placeholder })
  const title = node && node.props && node.props.title
  if (typeof title === 'string') visit({ text: title })
  const children = node && Array.isArray(node.children) ? node.children : []
  for (const child of children) walkTree(child, visit)
}

function textOf(node) {
  const parts = []
  walkTree(node, (hit) => {
    if (hit.text !== undefined) parts.push(hit.text)
  })
  return parts.join(' ')
}

function classNamesOf(node) {
  const parts = []
  walkTree(node, (hit) => {
    if (hit.cls !== undefined) for (const token of hit.cls.split(/\s+/)) if (token) parts.push(token)
  })
  return parts
}
/** 找第一个带某 class 的元素节点（先展开函数组件，跟 walkTree 一个套路）。 */
function findByClass(node, wanted) {
  let found = null
  function search(current) {
    if (found || current === null || current === undefined || typeof current !== 'object') return
    if (Array.isArray(current)) {
      for (const entry of current) search(entry)
      return
    }
    if (typeof current.type === 'function') {
      search(current.type(current.props || {}))
      return
    }
    const cls = current.props && current.props.className
    if (typeof cls === 'string' && cls.split(/\s+/).includes(wanted)) {
      found = current
      return
    }
    for (const child of current.children || []) search(child)
  }
  search(node)
  return found
}

/** 一小份够用的表单：覆盖单选（带推断）、多选、问答，外加 step 与工作区。 */
function SAMPLE_PANEL_FORM() {
  return {
    version: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    workspace: { path: 'D:/proj/alpha', title: 'alpha' },
    step: { title: '换增量解析', purpose: '让大文件解析不再卡 UI', at: '2026-01-01T00:00:00.000Z' },
    groups: ['下一步 · 技术待确认', '任务与产出'],
    items: [
      {
        id: 'parse_layer',
        group: '下一步 · 技术待确认',
        type: 'single',
        required: true,
        order: 10,
        question: '增量解析落在哪个层',
        hint: '决定我改哪个文件',
        purpose: '下一步要接 diff，分层必须先定',
        assignment: '我改 src/parser.ts，不动 AST 类型',
        source: 'plan',
        options: [
          { label: 'parser 层', note: '推断：只有这层能拿到 chunk 边界', recommended: true },
          { label: 'AST 层', note: '推断：改这里会牵连 3 个下游', recommended: false },
        ],
      },
      {
        id: 'task_type',
        group: '任务与产出',
        type: 'single',
        required: true,
        order: 20,
        question: '这次要干什么',
        hint: '先定套路',
        example: '',
        source: 'base',
        options: ['写新代码 / 加功能', '修 bug'],
      },
      {
        id: 'deliverable',
        group: '任务与产出',
        type: 'multi',
        required: false,
        order: 30,
        question: '做完是什么样',
        hint: '「做完」长什么样',
        example: '',
        source: 'base',
        options: ['可运行代码', '单元测试'],
      },
      {
        id: 'output_path',
        group: '任务与产出',
        type: 'text',
        required: false,
        order: 40,
        question: '产出放哪',
        hint: '给我确切路径',
        example: '例：src/parser.ts',
        source: 'base',
        options: [],
      },
    ],
  }
}

function openPanelWith(patch) {
  const plugin = loadPlugin()
  const { components, store } = plugin.exports.__selftest
  store.open = true
  store.loading = false
  store.loaded = true
  store.form = SAMPLE_PANEL_FORM()
  store.answers = {}
  store.source = 'host'
  store.error = ''
  store.notice = ''
  store.noticeKind = 'ok'
  store.inserting = false
  store.armed = false
  store.sessionId = 'session-test'
  for (const key of Object.keys(patch || {})) store[key] = patch[key]
  return components
}

test('Trigger 渲染得出来：文字、图标、已填数', () => {
  const { components, store } = loadPlugin().exports.__selftest
  store.form = { groups: ['G'], items: [{ id: 'a', group: 'G', type: 'text', question: '甲', order: 10 }] }
  store.answers = { a: '有值' }
  const tree = components.Trigger({ sessionId: 'session-x' })
  const text = textOf(tree)
  assert.ok(text.includes('需求清单'), '按钮文字应该是「需求清单」：' + text)
  assert.ok(text.includes('1'), '应该显示已填数 1')
  assert.ok(classNamesOf(tree).includes('pl-trigger-count'))
})

test('Panel 关着的时候渲染 null（不留空壳占位）', () => {
  const { components, store } = loadPlugin().exports.__selftest
  store.open = false
  assert.equal(components.Panel({}), null)
})

test('Panel 渲染出：标题、工作区、这一步的目的、引导、题目、选项行、底栏', () => {
  const components = openPanelWith({
    answers: { parse_layer: 'parser 层', deliverable: ['可运行代码'] },
  })
  const tree = components.Panel({ sessionId: 'session-test' })
  assert.ok(tree, 'Panel 打开时不该是 null')
  const text = textOf(tree)
  const classes = classNamesOf(tree)

  // 头
  assert.ok(text.includes('先答这几句'), '缺标题：' + text.slice(0, 160))
  assert.ok(text.includes('alpha'), '缺工作区名')

  // 「这一步」条
  assert.ok(text.includes('这一步'), '缺「这一步」条')
  assert.ok(text.includes('换增量解析'), '缺这一步的标题')
  assert.ok(text.includes('让大文件解析不再卡 UI'), '缺这一步的目的')

  // 引导三条
  assert.ok(text.includes('按题填'), '缺第 1 条引导')
  assert.ok(text.includes('生成提示词并填入'), '缺第 2 条引导或主按钮')
  assert.ok(text.includes('这些题目本身是可以改的'), '缺「题目可改」的说明')
  assert.ok(text.includes('agent 有权限增删改'), '没把「agent 能改」讲明白')
  assert.ok(text.includes('每轮都会按下一步重写'), '没说明每轮会重写')

  // 题目 / 分配 / 目的 / 选项推断 / 推荐徽标
  assert.ok(text.includes('增量解析落在哪个层'), '缺 plan 组的题')
  assert.ok(text.includes('我改 src/parser.ts，不动 AST 类型'), '缺「分配」')
  assert.ok(text.includes('下一步要接 diff，分层必须先定'), '缺「目的」')
  assert.ok(text.includes('parser 层'), '缺选项文字')
  assert.ok(text.includes('推断：只有这层能拿到 chunk 边界'), '缺选项里的 agent 推断')
  assert.ok(text.includes('推荐'), '缺推荐徽标')
  assert.ok(text.includes('按下一步推断'), '缺分组上的「按下一步推断」标签')

  // 问答的示例占位
  assert.ok(text.includes('例：src/parser.ts'), '问答题的示例占位没渲染出来')

  // 底栏
  assert.ok(text.includes('已填 2 / 4'), '进度不对：' + text.slice(-160))

  // 结构类名
  for (const cls of [
    'pl-panel',
    'pl-head',
    'pl-scroll',
    'pl-where',
    'pl-step',
    'pl-step-purpose',
    'pl-guide',
    'pl-guide-agent',
    'pl-body',
    'pl-options',
    'pl-option',
    'pl-option-num',
    'pl-option-label',
    'pl-option-badge',
    'pl-option-note',
    'pl-input',
    'pl-foot',
    'pl-btn-primary',
  ]) {
    assert.ok(classes.includes(cls), '缺样式类 ' + cls)
  }
})

test('选择题是竖排行不是横排胶囊：单选用编号、多选用勾选框', () => {
  const components = openPanelWith({ answers: { deliverable: ['可运行代码'] } })
  const classes = classNamesOf(components.Panel({}))

  // 单选（parse_layer / task_type）用编号方块；多选（deliverable）用勾选方块
  assert.ok(classes.includes('pl-option-num'), '单选该用编号方块')
  assert.ok(classes.includes('pl-option-box'), '多选该用勾选方块')
  assert.equal(classes.includes('pl-chip'), false, '不该再有横排胶囊了')

  // 多选里勾上的那个要画勾
  const tree = components.Panel({})
  const svgCount = []
  walkTree(tree, (hit) => {
    if (hit.cls === 'pl-option-box') svgCount.push(1)
  })
  assert.ok(svgCount.length >= 1)
})

test('Panel 在「这一步还没写」时给的是解释，不是空白', () => {
  const form = SAMPLE_PANEL_FORM()
  form.step = null
  const components = openPanelWith({ form })
  const text = textOf(components.Panel({}))
  assert.ok(text.includes('agent 还没写这一步的目的'), text.slice(0, 300))
})

test('Panel 在「宿主没应答」时给出明确降级说明', () => {
  const components = openPanelWith({
    source: 'fallback',
    error: '宿主插件没应答（HTTP 404）。现在用的是插件内置的默认清单…',
  })
  const text = textOf(components.Panel({}))
  assert.ok(text.includes('宿主插件没应答'), text)
  assert.ok(text.includes('内置清单'), '底栏要标明这是内置清单')
})

test('Panel 在清单为空时给的是「叫 agent 加几条」，不是死路', () => {
  const components = openPanelWith({ form: { groups: [], items: [], step: null, workspace: { path: '', title: '' } } })
  const text = textOf(components.Panel({}))
  assert.ok(text.includes('现在是空的'), text)
  assert.ok(text.includes('agent'), '空状态要告诉用户可以叫 agent 加题')
})

test('Panel 渲染不写 document.body、不依赖 fetch 成功', () => {
  const components = openPanelWith({})
  assert.doesNotThrow(() => components.Panel({}))
  assert.equal(/document\.body/.test(src), false)
})

test('请求会带上 session（宿主靠它解析出工作区）', () => {
  assert.match(src, /session=' \+ encodeURIComponent\(store\.sessionId\)/, 'api() 必须把 session 拼进 URL')
  assert.match(src, /workspace\/path|workspace\.path/, '作答草稿要按工作区分键')
})

test('整块内容都能滚：头 + 这一步 + 引导 + 题目在同一个滚动区，只有底栏钉住', () => {
  const components = openPanelWith({})
  const tree = components.Panel({ sessionId: 'session-test' })

  const scroll = findByClass(tree, 'pl-scroll')
  assert.ok(scroll, '缺滚动容器 .pl-scroll —— 这一步一长，题目就永远看不到')

  // 头也在滚动区里：面板顶被输入框压住时，标题得能往下滚走，否则顶上永远够不着
  const inner = classNamesOf(scroll)
  for (const cls of ['pl-head', 'pl-title', 'pl-where', 'pl-step', 'pl-guide', 'pl-body']) {
    assert.ok(inner.includes(cls), '「' + cls + '」不在滚动区里，长内容会把题目挤出视口')
  }

  // 底栏（进度 / 生成）必须留在滚动区外，不然主按钮会跟着滚跑
  assert.ok(findByClass(tree, 'pl-foot'), '缺 pl-foot')
  assert.equal(inner.includes('pl-foot'), false, '底栏不该在滚动区里')

  // CSS 契约：滚动真的落在 .pl-scroll 上，.pl-body 不再自己滚
  assert.match(src, /\.pl-scroll\{[^}]*overflow-y:auto/, '.pl-scroll 必须自己滚')
  assert.doesNotMatch(src, /\.pl-body\{[^}]*overflow-y:auto/, '.pl-body 别再自己滚，否则两层滚动打架')
  assert.match(src, /\.pl-body\{[^}]*padding:6px 0 0/, '.pl-body 的横向内边距该交给 .pl-scroll')
})

// ── 「其他」：每个选择题末尾都能自己填 ───────────────────────────────────
test('customTextOf / withOther：自己填的答案带前缀存，single 顶替、multi 只换那一条', () => {
  const { customTextOf, withOther, OTHER_TAG } = selftest()
  const single = { type: 'single', options: [{ label: 'parser 层' }, { label: 'AST 层' }] }
  const multi = { type: 'multi', options: [{ label: '可运行代码' }, { label: '文档' }] }

  assert.equal(OTHER_TAG, '其他：')
  assert.equal(customTextOf(single, 'parser 层'), '', '选的是正常选项时不算「其他」')
  assert.equal(customTextOf(single, OTHER_TAG + '契约层'), '契约层')
  assert.equal(withOther(single, 'parser 层', '契约层'), OTHER_TAG + '契约层', 'single 直接顶替原选项')
  assert.equal(withOther(single, OTHER_TAG + '契约层', ''), '', '清空就取消「其他」')

  assert.equal(customTextOf(multi, ['可运行代码']), '')
  assert.deepEqual(withOther(multi, ['可运行代码'], '要能上 K8s'), ['可运行代码', OTHER_TAG + '要能上 K8s'])
  assert.deepEqual(
    withOther(multi, ['可运行代码', OTHER_TAG + '旧的'], '新的'),
    ['可运行代码', OTHER_TAG + '新的'],
    'multi 里只能有一条「其他」，改了要顶替旧的',
  )
  assert.deepEqual(withOther(multi, ['文档', OTHER_TAG + '旧的'], ''), ['文档'], '清空只摘掉那一条')
})

test('「其他」不会被当成旧选项清掉，而且会进提示词', () => {
  const { pruneAnswers, buildPrompt, OTHER_TAG } = selftest()
  const form = {
    groups: ['任务与产出'],
    items: [{ id: 'task_type', group: '任务与产出', type: 'multi', question: '这次要干什么', order: 10 }],
  }
  const pruned = pruneAnswers({ task_type: ['写新代码', OTHER_TAG + '顺手清旧账'] }, form)
  assert.deepEqual(pruned.task_type, ['写新代码', OTHER_TAG + '顺手清旧账'], '自己填的那条要留住')

  const text = buildPrompt(form, pruned)
  assert.ok(text.includes('这次要干什么：写新代码、其他：顺手清旧账'), '提示词里要带上自己填的：' + text)
})

test('选择题末尾渲染出「其他（自己填）」和一个可直接写的输入框', () => {
  const components = openPanelWith({})
  const tree = components.Panel({ sessionId: 'session-test' })
  const text = textOf(tree)
  assert.ok(text.includes('其他（自己填）'), '缺「其他」行')
  assert.ok(text.includes('选项里都不合适？写在这儿'), '缺「其他」输入框的占位')
  assert.ok(classNamesOf(tree).includes('pl-option-other'), '缺 pl-option-other 样式类')
  assert.ok(classNamesOf(tree).includes('pl-other-input'), '缺 pl-other-input 样式类')
})

// ── 分支题：没选那一项就不出现 ────────────────────────────────────────────
function branchForm() {
  return {
    workspace: { path: 'D:/proj/alpha', title: 'alpha' },
    step: { title: '换增量解析', purpose: '让大文件解析不再卡 UI' },
    groups: ['文件与代码'],
    items: [
      {
        id: 'pick_side',
        group: '文件与代码',
        type: 'single',
        question: '这一步写 A 还是 B',
        order: 10,
        options: [
          { label: 'A', note: '推断：简单' },
          {
            label: 'B',
            note: '推断：能动到根上',
            followUps: [
              {
                id: 'b_module',
                group: '文件与代码',
                type: 'single',
                question: 'B 落在哪个模块',
                order: 10,
                options: [{ label: 'core', recommended: true }, { label: 'adapter' }],
              },
            ],
          },
        ],
      },
    ],
  }
}

test('分支题：没选 B 就不出现，选了 B 才在它下面展开', () => {
  const off = openPanelWith({ form: branchForm(), answers: {} })
  const offText = textOf(off.Panel({ sessionId: 'session-test' }))
  assert.equal(offText.includes('B 落在哪个模块'), false, '没选 B 时不该出现分支题')

  const on = openPanelWith({ form: branchForm(), answers: { pick_side: 'B' } })
  const onTree = on.Panel({ sessionId: 'session-test' })
  assert.ok(textOf(onTree).includes('B 落在哪个模块'), '选了 B 之后该出现分支题')
  assert.ok(classNamesOf(onTree).includes('pl-branch'), '分支要有自己的容器样式类')
})

test('分支题只在该选的选项被选中时才进提示词与进度', () => {
  const { buildPrompt, answeredCount, visibleItems } = selftest()
  const form = branchForm()

  const off = buildPrompt(form, { pick_side: 'A', b_module: 'core' })
  assert.equal(off.includes('B 落在哪个模块'), false, '没选 B，分支答案不该混进提示词')

  const on = buildPrompt(form, { pick_side: 'B', b_module: 'core' })
  assert.ok(on.includes('B 落在哪个模块：core'), '选了 B 之后要带上分支答案：' + on)

  assert.equal(answeredCount(form, { pick_side: 'A', b_module: 'core' }), 1, '没选 B 时那条分支答案不计数')
  assert.equal(answeredCount(form, { pick_side: 'B', b_module: 'core' }), 2)
  assert.equal(visibleItems(form, { pick_side: 'A' }).length, 1)
  assert.equal(visibleItems(form, { pick_side: 'B' }).length, 2)
})

test('挂了分支题的选项在自己那行就有提示（未选中：选它再定 N 件事；选中：下面 N 个细节）', () => {
  const off = openPanelWith({ form: branchForm(), answers: {} })
  const offText = textOf(off.Panel({ sessionId: 'session-test' }))
  assert.ok(offText.includes('选它再定 1 件事'), '未选中时该告诉用户这里有分支：' + offText.slice(0, 400))
  assert.ok(classNamesOf(off.Panel({ sessionId: 'session-test' })).includes('pl-option-branch'), '缺 pl-option-branch 样式类')

  const on = openPanelWith({ form: branchForm(), answers: { pick_side: 'B' } })
  const onText = textOf(on.Panel({ sessionId: 'session-test' }))
  assert.ok(onText.includes('下面 1 个细节'), '选中后该说清展开了几个：' + onText.slice(0, 400))
})

// ── 面板上的覆盖提示 + 「其他补充」 ──────────────────────────────────────
test('面板弱显示还缺哪一面，并给一个「其他补充」输入框', () => {
  const components = openPanelWith({ coverage: { missingCore: ['边界 / 不许做什么'], missingExtra: ['量级 / 交付形式'] } })
  const tree = components.Panel({ sessionId: 'session-test' })
  const text = textOf(tree)
  assert.ok(text.includes('还缺：边界 / 不许做什么'), '缺的面要弱提示出来：' + text.slice(0, 400))
  assert.equal(text.includes('量级'), false, '可选面不该在面板上唠叨')
  assert.ok(text.includes('还有什么必须说的'), '缺「其他补充」输入框')
  assert.ok(classNamesOf(tree).includes('pl-extra'), '缺 pl-extra 样式类')
})

test('覆盖齐了就不出现那行「还缺」提示', () => {
  const components = openPanelWith({ coverage: { missingCore: [] } })
  const text = textOf(components.Panel({ sessionId: 'session-test' }))
  assert.equal(text.includes('还缺：'), false, '没有缺口时别多一行字')
})

test('「其他补充」会跟着提示词一起走', () => {
  const { buildPrompt } = selftest()
  const text = buildPrompt(SAMPLE_FORM, { task_type: '修 bug' }, { extraNote: '必须离线可用' })
  assert.ok(text.includes('### 其他补充'), '缺补充块：' + text)
  assert.ok(text.includes('- 必须离线可用'))
  assert.equal(buildPrompt(SAMPLE_FORM, { task_type: '修 bug' }, { extraNote: '   ' }).includes('其他补充'), false)
})
