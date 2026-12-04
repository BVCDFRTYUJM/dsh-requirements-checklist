/**
 * 清单存储的单元测试 —— 这一层是「按工作区隔离 + agent 能不能安全改用户清单」的地基。
 *
 * 每条收敛规则都要有断言：脏输入不许把文档写坏，坏文件不许被覆盖，
 * 一步计划不写全必须被拒。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MIN_PLAN_QUESTIONS,
  PLAN_GROUP,
  deleteItems,
  coverageOfForm,
  describeForm,
  normalizeForm,
  normalizeItem,
  normalizeOption,
  parseRecommended,
  planStep,
  readFormFile,
  recordSessionIndex,
  resetForm,
  resolveSessionFormPath,
  resolveSessionIndexPath,
  resolveFormPath,
  resolveLegacyPath,
  sessionSlug,
  setStep,
  slugify,
  upsertItems,
  workspaceSlug,
  workspaceTitleOf,
  writeFormFile,
} from '../src/store.mjs'

const DEFAULTS = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../default-form.json', import.meta.url)), 'utf8'))

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pl-store-'))
}

const WS = 'D:/proj/alpha'
const WSS = { path: WS, title: 'alpha' }

// ── 默认清单 ──────────────────────────────────────────────────────────────
test('默认清单只留一条常备题：「不许碰什么 / 必须兼容什么」', () => {
  const { form, warnings } = normalizeForm(DEFAULTS, DEFAULTS, WSS)
  assert.deepEqual(warnings, [], '默认清单不该产生警告')
  assert.equal(form.items.length, 1, '常备问卷已取消，但这条约束题留着')
  assert.equal(form.items[0].id, 'must_not')
  assert.equal(form.items[0].type, 'text')
  assert.equal(form.items[0].source, 'base', '要标 base，reset 时才不会被当成用户自定义')
  assert.ok(form.items[0].hint.length > 6, '这条的引导小字不能省')
  assert.ok(form.items[0].example.length > 6, '要给个写法示例，不然用户不知道填多细')
  assert.equal(form.groups.length, 1)
  assert.equal(form.version, 2)
  assert.equal(form.workspace.path, WS, '哪怕只剩一条也记着自己在哪个工作区')
  assert.equal(form.step, null)
})

test('真有一份默认清单时（旧数据 / 搬迁），每条仍要过收敛：type、source、hint、示例、选项形状', () => {
  // 用「临时塞一份」的方式把这条老契约留着 —— 空默认清单不等于放弃校验
  const sample = {
    groups: ['示例组'],
    items: [
      // 用 custom 标：这些不是「默认清单里有、被下线的常备题」，只是拿来验收敛的样本
      { id: 'pick', group: '示例组', type: 'single', question: '写 A 还是 B', hint: '够长的一句引导小字', options: ['A', { label: 'B', note: '推断：B 更稳', recommended: true }], source: 'custom' },
      { id: 'note_here', group: '示例组', type: 'text', question: '写在哪个文件', hint: '给我确切路径，我就直接改那儿', example: '例：src/parser.ts', source: 'custom' },
    ],
  }
  const { form, warnings } = normalizeForm(sample, DEFAULTS, WSS)
  assert.deepEqual(warnings, [])
  assert.equal(form.items.length, 2)
  for (const item of form.items) {
    assert.ok(['single', 'multi', 'text'].includes(item.type), item.id + ' 的 type 非法')
    assert.equal(item.source, 'custom')
    if (item.type === 'text') {
      assert.equal(item.options.length, 0)
      assert.ok(item.example.length > 6)
    } else {
      assert.ok(item.options.length > 0)
      for (const option of item.options) {
        assert.equal(typeof option.label, 'string')
        assert.equal(typeof option.note, 'string')
        assert.equal(typeof option.recommended, 'boolean')
        assert.ok(Array.isArray(option.followUps), '每个选项都要有 followUps 占位')
      }
    }
  }
})

// ── 工作区身份 ────────────────────────────────────────────────────────────
test('workspaceSlug：同一路径永远同一个桶，大小写与斜杠差异不影响', () => {
  assert.equal(workspaceSlug(WS), workspaceSlug('d:\\proj\\alpha'))
  assert.equal(workspaceSlug(WS), workspaceSlug('D:/proj/alpha/'))
  assert.notEqual(workspaceSlug(WS), workspaceSlug('D:/proj/beta'))
  assert.match(workspaceSlug(WS), /^alpha-[0-9a-f]{8}$/)
  assert.equal(workspaceSlug(''), '__no-workspace__')
  assert.equal(workspaceTitleOf(WS), 'alpha')
  assert.equal(workspaceTitleOf('D:/proj/alpha/'), 'alpha')
})

test('resolveFormPath：落在 workspaces/<slug>/form.json 下', () => {
  const env = { DSH_HOME: 'C:/home/.dsh' }
  const file = resolveFormPath(env, WS)
  assert.equal(file, path.join('C:/home/.dsh', 'prompt-lens', 'workspaces', workspaceSlug(WS), 'form.json'))
  assert.match(resolveLegacyPath(env), /prompt-lens[\\/]form\.json$/)
})

// ── 选项 ──────────────────────────────────────────────────────────────────
test('normalizeOption：字符串、对象、以及标签里的「(推荐)」后缀都认得', () => {
  assert.deepEqual(normalizeOption('本机'), { label: '本机', note: '', recommended: false, followUps: [] })
  assert.deepEqual(normalizeOption('生产（推荐）'), { label: '生产', recommended: true, note: '', followUps: [] })
  assert.deepEqual(normalizeOption('Staging (Recommended)'), { label: 'Staging', recommended: true, note: '', followUps: [] })
  assert.deepEqual(parseRecommended('测试服'), { label: '测试服', recommended: false })

  const withNote = normalizeOption({ label: '测试服', note: '推断：你还没过测试，先打这里', recommended: true })
  assert.equal(withNote.label, '测试服')
  assert.equal(withNote.recommended, true)
  assert.match(withNote.note, /推断/)

  // description / inference 都是 note 的别名
  assert.match(normalizeOption({ label: 'A', description: '描述' }).note, /描述/)
  assert.match(normalizeOption({ label: 'B', inference: '推断' }).note, /推断/)
  assert.equal(normalizeOption('   '), null)
  assert.equal(normalizeOption(null), null)
})

test('normalizeItem：选项保留推断，纯字符串选项也能混进来并去重', () => {
  const { item } = normalizeItem({
    question: '选哪个环境',
    type: 'single',
    options: ['本机', { label: '生产', note: '推断：这次只是试跑，别碰生产' }, '本机'],
  })
  assert.equal(item.type, 'single')
  assert.equal(item.options.length, 2)
  assert.equal(item.options[1].label, '生产')
  assert.match(item.options[1].note, /试跑/)
})

test('normalizeItem：single/multi 没有选项 → 降级问答；type 不认识按选项猜', () => {
  assert.equal(normalizeItem({ question: '甲', type: 'single', options: [] }).item.type, 'text')
  assert.equal(normalizeItem({ question: '乙', type: 'radio', options: ['A'] }).item.type, 'single')
  assert.equal(normalizeItem({ question: '丙', type: 'weird' }).item.type, 'text')
  assert.equal(normalizeItem({ type: 'text' }).item, null)
})

test('normalizeItem：assignment / purpose 会被收进来（这是「技术问题」的必备字段）', () => {
  const { item } = normalizeItem({
    question: '增量解析放哪个层',
    type: 'text',
    assignment: '我改 src/parser.ts，不改 AST 类型',
    purpose: '下一步要接增量 diff，先定分层',
  })
  assert.match(item.assignment, /parser\.ts/)
  assert.match(item.purpose, /增量 diff/)
})

// ── 整份文档 ──────────────────────────────────────────────────────────────
test('normalizeForm：v1 老文档（字符串选项、无 workspace）照样读得进来', () => {
  const v1 = {
    version: 1,
    groups: ['旧组'],
    items: [
      { id: 'a', group: '旧组', type: 'single', question: '老的题', options: ['X', 'Y'] },
      { id: 'b', group: '旧组', type: 'text', question: '老的问答' },
    ],
  }
  const { form } = normalizeForm(v1, DEFAULTS, WSS)
  assert.equal(form.items.length, 2)
  assert.equal(form.items[0].options[0].label, 'X')
  assert.equal(form.workspace.path, WS)
})

test('normalizeForm：step 收敛；空 step 当没有', () => {
  const withStep = normalizeForm({ ...DEFAULTS, step: { title: '换解析器', purpose: '不再卡 UI' } }, DEFAULTS, WSS).form
  assert.equal(withStep.step.title, '换解析器')
  assert.equal(withStep.step.purpose, '不再卡 UI')
  assert.ok(withStep.step.at)
  assert.equal(normalizeForm({ ...DEFAULTS, step: { title: '', purpose: '' } }, DEFAULTS, WSS).form.step, null)
})

test('normalizeForm：重复 id 只留第一条，空文档回落到默认清单', () => {
  const dup = normalizeForm(
    {
      groups: ['G'],
      items: [
        { id: 'a', group: 'G', type: 'text', question: '第一' },
        { id: 'a', group: 'G', type: 'text', question: '第二' },
      ],
    },
    DEFAULTS,
  )
  assert.equal(dup.form.items.length, 1)
  assert.equal(dup.form.items[0].question, '第一')
  assert.ok(dup.warnings.some((w) => w.includes('重复')))

  const empty = normalizeForm({ items: [] }, DEFAULTS)
  assert.equal(empty.form.items.length, 1, '回落就是那份只有一条的默认清单')
})

test('normalizeForm：组顺序按声明走，未声明的补在后面，空组丢弃', () => {
  const { form } = normalizeForm(
    {
      groups: ['乙组', '甲组', '空组'],
      items: [
        { id: 'x', group: '甲组', type: 'text', question: 'X' },
        { id: 'y', group: '乙组', type: 'text', question: 'Y' },
        { id: 'z', group: '丙组', type: 'text', question: 'Z' },
      ],
    },
    DEFAULTS,
  )
  assert.deepEqual(form.groups, ['乙组', '甲组', '丙组'])
})

// ── 读写 / 迁移 ───────────────────────────────────────────────────────────
test('readFormFile：文件不存在就用默认清单播种到该工作区', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'ws', 'form.json')
  const first = readFormFile(file, DEFAULTS, { workspace: WSS, env: { DSH_HOME: dir } })
  assert.equal(first.seeded, true)
  assert.equal(first.form.items.length, 1, '空库播种出来的就是那条常备约束题')
  assert.equal(fs.existsSync(file), true)
  const second = readFormFile(file, DEFAULTS, { workspace: WSS, env: { DSH_HOME: dir } })
  assert.equal(second.seeded, false)
  assert.equal(second.fileExists, true)
})

test('readFormFile：v1 全局文件只迁移一次，原文件改名留底', () => {
  const home = tmpDir()
  const legacy = path.join(home, 'prompt-lens', 'form.json')
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(
    legacy,
    JSON.stringify({ version: 1, groups: ['迁移组'], items: [{ id: 'kept', group: '迁移组', type: 'text', question: '迁移过来的题' }] }),
    'utf8',
  )

  const target = resolveFormPath({ DSH_HOME: home }, WS)
  const first = readFormFile(target, DEFAULTS, { workspace: WSS, env: { DSH_HOME: home } })
  assert.equal(first.migratedFrom, legacy)
  assert.ok(first.warnings.some((w) => w.includes('迁移')))
  assert.equal(first.form.items.length, 1)
  assert.equal(first.form.items[0].id, 'kept')
  assert.equal(fs.existsSync(legacy), false, '原文件应该改名')
  assert.equal(fs.existsSync(legacy + '.migrated'), true)
  assert.equal(fs.existsSync(target), true)

  const second = readFormFile(target, DEFAULTS, { workspace: WSS, env: { DSH_HOME: home } })
  assert.equal(second.migratedFrom, null)
  assert.equal(second.form.items[0].id, 'kept')

  // 换一个工作区：迁移源已经改名，所以走默认清单
  const other = readFormFile(resolveFormPath({ DSH_HOME: home }, 'D:/proj/beta'), DEFAULTS, {
    workspace: { path: 'D:/proj/beta' },
    env: { DSH_HOME: home },
  })
  assert.equal(other.form.items.length, 1)
})

test('readFormFile：坏文件用默认清单顶上，但绝不覆盖那个坏文件', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'form.json')
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8')
  const result = readFormFile(file, DEFAULTS, { workspace: WSS, env: { DSH_HOME: dir } })
  assert.equal(result.form.items.length, 1)
  assert.ok(result.warnings.some((w) => w.includes('不是合法 JSON')))
  assert.equal(fs.readFileSync(file, 'utf8'), '{ 这不是 JSON')
})

test('writeFormFile：原子写，不留 .tmp 残骸', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'form.json')
  writeFormFile(file, normalizeForm(DEFAULTS, DEFAULTS).form)
  assert.deepEqual(fs.readdirSync(dir), ['form.json'])
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 1)
})

// ── 增删改 ────────────────────────────────────────────────────────────────
test('upsertItems：新建 / 局部更新 / 显式清空选项', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const created = upsertItems(base, {
    id: 'deploy_target',
    group: '部署',
    type: 'single',
    question: '部署到哪',
    options: [{ label: '本机' }, { label: '生产', note: '推断：别', recommended: true }],
  })
  assert.equal(created.applied[0].action, 'created')
  const added = created.form.items.find((item) => item.id === 'deploy_target')
  assert.equal(added.options.length, 2)
  assert.equal(added.options[1].recommended, true)
  assert.equal(added.source, 'custom')

  const updated = upsertItems(created.form, { id: 'deploy_target', hint: '只改了提示' })
  const after = updated.form.items.find((item) => item.id === 'deploy_target')
  assert.equal(after.hint, '只改了提示')
  assert.equal(after.question, '部署到哪')
  assert.equal(after.options.length, 2)

  const cleared = upsertItems(updated.form, { id: 'deploy_target', options: [] })
  const finalItem = cleared.form.items.find((item) => item.id === 'deploy_target')
  assert.deepEqual(finalItem.options, [])
  assert.equal(finalItem.type, 'text')
})

test('upsertItems：一批里坏一条不影响好的一条', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const result = upsertItems(base, [{ id: 'good', group: '自定义', type: 'text', question: '好的' }, { id: 'bad' }, null])
  assert.deepEqual(result.applied.map((e) => e.id), ['good'])
  assert.equal(result.warnings.length, 2)
})

test('deleteItems：按 id 删，删不存在的返回空 removed', () => {
  // 默认清单现在是空的，所以这里自己造两条再删 —— 顺带说明「删」不依赖有没有常备问卷
  const base = normalizeForm(
    {
      groups: ['G'],
      items: [
        { id: 'file_types', group: 'G', type: 'text', question: '涉及哪些文件类型' },
        { id: 'code_kind', group: 'G', type: 'text', question: '写的是哪类代码' },
        { id: 'keep_me', group: 'G', type: 'text', question: '这条留着' },
      ],
    },
    DEFAULTS,
    WSS,
  ).form
  const gone = deleteItems(base, ['file_types', 'code_kind'])
  assert.deepEqual(gone.removed.sort(), ['code_kind', 'file_types'])
  assert.equal(gone.form.items.length, 1)
  assert.equal(gone.form.items[0].id, 'keep_me')
  assert.deepEqual(deleteItems(gone.form, ['not_exist']).removed, [])
})

test('resetForm：恢复默认，但 agent 写的 plan 问题与 step 保留', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const planned = planStep(
    base,
    {
      purpose: '让解析器不卡 UI',
      title: '换增量解析',
      questions: [
        { question: '放哪个层', assignment: '改 src/parser.ts', type: 'text' },
        { question: '要不要兼容旧格式', options: ['要', '不要'], assignment: '读 fixtures/', type: 'single' },
      ],
    },
    DEFAULTS,
  ).form

  const custom = upsertItems(planned, { id: 'mine', group: '自定义', type: 'text', question: '我加的' }).form

  const hard = resetForm(DEFAULTS, { current: custom, workspace: WSS })
  assert.equal(hard.kept, 0)
  assert.equal(hard.form.items.some((item) => item.id === 'mine'), false, 'keepCustom=false 要清掉自定义')
  assert.equal(hard.form.items.some((item) => item.source === 'plan'), true, 'plan 问题要保留')
  assert.equal(hard.form.step.purpose, '让解析器不卡 UI')

  const soft = resetForm(DEFAULTS, { current: custom, keepCustom: true, workspace: WSS })
  assert.equal(soft.kept, 1)
  assert.equal(soft.form.items.some((item) => item.id === 'mine'), true)
})

// ── 这一步：目的 + 至少两条技术问题 ───────────────────────────────────────
test('planStep：少于 ' + MIN_PLAN_QUESTIONS + ' 条直接拒绝，并把话说清楚', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  assert.throws(
    () => planStep(base, { purpose: '做点事', questions: [{ question: '就一条', assignment: 'x' }] }, DEFAULTS),
    (err) => {
      assert.match(err.message, /至少 2 条/)
      assert.match(err.message, /只给了 1 条/)
      return true
    },
  )
  assert.throws(() => planStep(base, { purpose: '做点事', questions: [] }, DEFAULTS), /至少 2 条/)
})

test('planStep：缺 assignment 拒绝，并点名是第几条', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  assert.throws(
    () =>
      planStep(
        base,
        {
          purpose: '做点事',
          questions: [
            { question: '第一条有分配', assignment: '改 a.ts' },
            { question: '第二条没分配' },
          ],
        },
        DEFAULTS,
      ),
    (err) => {
      assert.match(err.message, /第 2 条/)
      assert.match(err.message, /第二条没分配/)
      assert.match(err.message, /assignment/)
      return true
    },
  )
})

test('planStep：缺 purpose 拒绝 —— 没有目的的步骤不许写', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  assert.throws(
    () =>
      planStep(base, { questions: [{ question: 'A', assignment: 'x' }, { question: 'B', assignment: 'y' }] }, DEFAULTS),
    /purpose/,
  )
})

test('planStep：写进去的东西齐全，plan 组排最前，且整组替换上一轮', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const first = planStep(
    base,
    {
      purpose: '让大文件解析不再卡 UI',
      title: '换增量解析',
      questions: [
        {
          question: '增量解析落在哪个层',
          hint: '决定我改哪个文件',
          type: 'single',
          options: [
            { label: 'parser 层（推荐）', note: '推断：只有这层能拿到 chunk 边界' },
            { label: 'AST 层', note: '推断：改这里会牵连 3 个下游' },
          ],
          assignment: '我改 src/parser.ts，不动 AST 类型',
          purpose: '下一步要接 diff，分层必须先定',
        },
        {
          question: '旧格式还要兼容吗',
          type: 'single',
          options: ['要', '不要（推荐）'],
          assignment: '我读 fixtures/ 里 12 个旧样本',
          purpose: '不兼容就不用写迁移层',
        },
        { question: '性能红线是多少', assignment: '我跑 bench/parse.bench.ts，目标 <100ms', type: 'text' },
      ],
    },
    DEFAULTS,
  )

  assert.equal(first.form.step.title, '换增量解析')
  assert.equal(first.form.step.purpose, '让大文件解析不再卡 UI')
  assert.equal(first.form.groups[0], PLAN_GROUP)
  const planItems = first.form.items.filter((item) => item.source === 'plan')
  assert.equal(planItems.length, 3)
  assert.equal(planItems[0].assignment.length > 0, true)
  assert.equal(planItems[0].purpose.length > 0, true)
  assert.equal(planItems[0].options[0].recommended, true)
  assert.equal(planItems[0].options[0].label, 'parser 层')
  assert.match(planItems[0].options[1].note, /牵连/)
  assert.equal(planItems[1].options[1].recommended, true, '「(推荐)」后缀也要认')
  // 常备问卷不能被 plan 冲掉
  assert.equal(first.form.items.filter((item) => item.source === 'base').length, 1, '常备只剩 must_not 一条')

  const second = planStep(
    first.form,
    {
      purpose: '第二步：接入',
      questions: [
        { question: '新问题一', assignment: 'x.ts' },
        { question: '新问题二', assignment: 'y.ts' },
      ],
    },
    DEFAULTS,
  )
  const secondPlan = second.form.items.filter((item) => item.source === 'plan')
  assert.equal(secondPlan.length, 2, '默认 replace：上一轮的 plan 问题要整组换掉')
  assert.equal(secondPlan.some((item) => item.question === '增量解析落在哪个层'), false)
  assert.equal(second.form.step.purpose, '第二步：接入')

  const third = planStep(
    second.form,
    {
      purpose: '第三步',
      replace: false,
      questions: [
        { question: '追加一', assignment: 'p.ts' },
        { question: '追加二', assignment: 'q.ts' },
      ],
    },
    DEFAULTS,
  )
  assert.equal(third.form.items.filter((item) => item.source === 'plan').length, 4)
})

test('setStep：只写目的也行，没目的就报错', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const result = setStep(base, { title: '收尾', purpose: '把文档补完' }, DEFAULTS)
  assert.equal(result.form.step.purpose, '把文档补完')
  assert.throws(() => setStep(base, { title: '没目的' }, DEFAULTS), /purpose/)
})

// ── agent 视角的文本 ──────────────────────────────────────────────────────
test('describeForm：工作区、这一步、目的、分配、选项推断都写出来', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const planned = planStep(
    base,
    {
      purpose: '让解析器不卡 UI',
      title: '换增量解析',
      questions: [
        {
          question: '落哪层',
          assignment: '改 src/parser.ts',
          options: [{ label: 'parser', note: '推断：只有这层够', recommended: true }],
        },
        { question: '兼容旧格式吗', assignment: '读 fixtures/' },
      ],
    },
    DEFAULTS,
  ).form
  const text = describeForm(planned)
  assert.ok(text.includes('工作区：' + WS))
  assert.ok(text.includes('【这一步】换增量解析'))
  assert.ok(text.includes('目的：让解析器不卡 UI'))
  assert.ok(text.includes('分配：改 src/parser.ts'))
  assert.ok(text.includes('〔推荐〕'))
  assert.ok(text.includes('推断：只有这层够'))
  assert.ok(text.includes('【' + PLAN_GROUP + '】'))

  const empty = describeForm(normalizeForm(DEFAULTS, DEFAULTS, WSS).form)
  assert.ok(empty.includes('还没写'))
  assert.ok(empty.includes('prompt_lens_plan'))
})

test('slugify：纯中文没有 ASCII 可用时退化成内容哈希', () => {
  assert.equal(slugify('ABC def'), 'abc_def')
  assert.ok(slugify('中文问题').startsWith('item_'))
  assert.equal(slugify('填充'), slugify('填充'))
})

// ── 会话（对话）维度：一个对话一份表 ──────────────────────────────────────
test('sessionSlug：会话 id 洗成能当目录名的一段，路径穿越压死', () => {
  assert.equal(sessionSlug('session-1f2eafac-1111-4222-8333-444455556666'), 'session-1f2eafac-1111-4222-8333-444455556666')
  assert.equal(sessionSlug(''), '__no-session__')
  assert.equal(sessionSlug('   '), '__no-session__')
  assert.equal(sessionSlug('../../etc/passwd'), 'etc-passwd')
  assert.equal(sessionSlug('A b'), 'A-b')
  assert.equal(sessionSlug('x'.repeat(200)).length, 96)
})

test('resolveSessionFormPath：落在 sessions/<sessionId>/form.json 下', () => {
  const env = { DSH_HOME: 'C:/home/.dsh' }
  const file = resolveSessionFormPath(env, 'session-abc')
  assert.equal(file, path.join('C:/home/.dsh', 'prompt-lens', 'sessions', 'session-abc', 'form.json'))
  assert.equal(resolveSessionFormPath(env, 'session-a') === resolveSessionFormPath(env, 'session-b'), false)
})

test('normalizeForm：会话 id 记进 form.session；没给就是空串', () => {
  const withSession = normalizeForm(DEFAULTS, DEFAULTS, WSS, 'session-abc').form
  assert.equal(withSession.session.id, 'session-abc')
  assert.equal(withSession.workspace.path, WS, '工作区仍然要记着')

  const without = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  assert.equal(without.session.id, '')

  // 文件里带着旧会话 id 但这次没传 → 沿用文件里的（换了桶读旧文件时不至于丢身份）
  const inherited = normalizeForm({ ...DEFAULTS, session: { id: 'session-old' } }, DEFAULTS, WSS).form
  assert.equal(inherited.session.id, 'session-old')
  const overridden = normalizeForm({ ...DEFAULTS, session: { id: 'session-old' } }, DEFAULTS, WSS, 'session-new').form
  assert.equal(overridden.session.id, 'session-new')
})

test('readFormFile：按会话播种时会话索引记得下它', () => {
  const home = tmpDir()
  const env = { DSH_HOME: home }
  const file = resolveSessionFormPath(env, 'session-seed')
  const { form, seeded } = readFormFile(file, DEFAULTS, {
    workspace: WSS,
    sessionId: 'session-seed',
    env,
  })
  assert.equal(seeded, true)
  assert.equal(form.session.id, 'session-seed')
  assert.equal(fs.existsSync(file), true)

  const index = JSON.parse(fs.readFileSync(resolveSessionIndexPath(env), 'utf8'))
  const entry = index[sessionSlug('session-seed')]
  assert.ok(entry, '索引里该有这个会话')
  assert.equal(entry.sessionId, 'session-seed')
  assert.equal(entry.workspace, WS)
  assert.equal(entry.items, 1)
})

test('recordSessionIndex：写一格不动别人', () => {
  const home = tmpDir()
  const env = { DSH_HOME: home }
  recordSessionIndex(env, 'session-one', { ...normalizeForm(DEFAULTS, DEFAULTS, WSS, 'session-one').form })
  recordSessionIndex(env, 'session-two', { ...normalizeForm(DEFAULTS, DEFAULTS, WSS, 'session-two').form })
  const index = JSON.parse(fs.readFileSync(resolveSessionIndexPath(env), 'utf8'))
  assert.deepEqual(Object.keys(index).sort(), ['session-one', 'session-two'])
})

// ── 分支题：选了某个选项之后才出现的那几道 ────────────────────────────────
test('选项下的 followUps 收敛成分支题：组跟父题走、推荐保留、第三层砍掉', () => {
  const { form } = normalizeForm(
    {
      groups: ['文件与代码'],
      items: [
        {
          id: 'pick_b',
          group: '文件与代码',
          type: 'single',
          question: '这一步写 A 还是 B',
          options: [
            { label: 'A' },
            {
              label: 'B',
              followUps: [
                { question: 'B 落在哪个模块', options: [{ label: 'core', recommended: true }, { label: 'adapter' }] },
                {
                  question: 'B 要不要保留旧接口',
                  options: [
                    {
                      label: '保留',
                      followUps: [{ question: '第三层应该被砍掉' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    DEFAULTS,
  )

  const b = form.items[0].options.find((option) => option.label === 'B')
  assert.ok(b, 'B 选项没了')
  assert.equal(b.followUps.length, 2, 'B 下面该有两条分支题')
  assert.equal(b.followUps[0].group, '文件与代码', '分支题不声明组时跟着父题走')
  assert.equal(b.followUps[0].options[0].recommended, true, '分支题的推荐要留住')
  // 延伸问题还能有延伸问题：第三层现在要留住
  assert.equal(b.followUps[1].options[0].followUps.length, 1, '第三层不该再被砍')
  assert.equal(b.followUps[1].options[0].followUps[0].question, '第三层应该被砍掉')
  assert.equal(form.items.length, 1, '分支题不能混进顶层 items')
})

test('分支可以一直往下套，但 5 层封顶（再深界面也读不清）', () => {
  let leaf = { question: '第5层', options: ['x'] }
  for (let depth = 4; depth >= 1; depth -= 1) {
    leaf = { question: '第' + depth + '层', options: [{ label: '下去', followUps: [leaf] }] }
  }
  const { form } = normalizeForm(
    {
      groups: ['G'],
      items: [{ id: 'top', group: 'G', type: 'single', question: '第0层', options: [{ label: '下去', followUps: [leaf] }] }],
    },
    DEFAULTS,
  )
  const seen = []
  let node = form.items[0]
  for (let depth = 0; depth < 6; depth += 1) {
    seen.push(node.question)
    const next = node.options[0] && node.options[0].followUps[0]
    if (!next) break
    node = next
  }
  assert.deepEqual(seen, ['第0层', '第1层', '第2层', '第3层', '第4层'], '五层都该在：' + seen.join('→'))
  assert.deepEqual(node.options[0].followUps, [], '第 6 层封顶')
})

test('默认清单改了之后，老表里的旧常备题读出来就被剔除（source: base 且已不在默认清单）', () => {
  const stale = {
    groups: ['精度与验收', '下一步 · 技术待确认'],
    items: [
      { id: 'task_type', group: '精度与验收', type: 'text', question: '这次要干什么', source: 'base' },
      { id: 'scale', group: '精度与验收', type: 'text', question: '多大量', source: 'base' },
      { id: 'must_not', group: '精度与验收', type: 'text', question: '不许碰什么 / 必须兼容什么', source: 'base' },
      { id: 'my_own', group: '精度与验收', type: 'text', question: '我自己加的一条', source: 'custom' },
      { id: 'q1', group: '下一步 · 技术待确认', type: 'text', question: 'agent 写的题', source: 'plan', assignment: 'x' },
      { id: 'legacy_no_source', group: '精度与验收', type: 'text', question: 'v1 老数据（没 source）' },
    ],
  }
  const { form, warnings } = normalizeForm(stale, DEFAULTS, WSS)
  const ids = form.items.map((item) => item.id)
  assert.deepEqual(ids.sort(), ['legacy_no_source', 'must_not', 'my_own', 'q1'], '下线两条，其余都留着')
  assert.ok(
    warnings.some((w) => w.includes('已下线') && w.includes('task_type')),
    '要留下一条可读的警告：' + warnings.join('；'),
  )

  // 默认清单自己不能被这段逻辑误伤（raw === defaults 时不剔除）
  const self = normalizeForm(DEFAULTS, DEFAULTS, WSS)
  assert.deepEqual(self.warnings, [])
  assert.equal(self.form.items.length, DEFAULTS.items.length)
})

test('不漏信息：计划缺「验收 / 边界 / 量级」时给警告（只警告，不拒绝）；问答题没 example 也提醒', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const loose = planStep(
    base,
    {
      purpose: '把解析换成增量的',
      questions: [
        { question: '改哪个文件', assignment: 'src/parser.ts', options: ['parser.ts', 'ast.ts'] },
        { question: '要不要顺手清理', assignment: '我判断' },
      ],
    },
    DEFAULTS,
  )
  assert.ok(loose.warnings.some((w) => w.includes('没问到')), '缺核心面该有警告：' + loose.warnings.join('；'))
  assert.ok(loose.coverage.missingCore.includes('验收 / 完成标准'), 'core 缺口要点名验收')
  assert.ok(loose.coverage.missingExtra.length > 0, 'extra 面也要算出来，只是不进 warnings')
  assert.ok(
    loose.warnings.some((w) => w.includes('example')),
    '问答题没给示例该提醒：' + loose.warnings.join('；'),
  )
  // 只是警告：计划照样写进去了
  assert.equal(loose.form.items.filter((item) => item.source === 'plan').length, 2)

  const tight = planStep(
    base,
    {
      purpose: '把解析换成增量的',
      questions: [
        { question: '怎么算做完（验收口径）', assignment: '你手动点一遍', options: ['大文件不卡', '测试全过'] },
        { question: '不许动哪些文件', assignment: '我遵守', options: ['AST 类型', 'public API'] },
        { question: '多大量', assignment: '我按这个排', example: '例：3 个文件、200 行以内' },
      ],
    },
    DEFAULTS,
  )
  // 分级：核心面全覆盖 → 不再进 warnings；可选面还可能缺，但只在回执里提
  assert.deepEqual(tight.coverage.missingCore, [], '验收/边界都问了，核心面不该有缺口：' + tight.warnings.join('；'))
  assert.equal(
    tight.warnings.some((w) => w.includes('没问到')),
    false,
    '核心面齐了就不该再唠叨：' + tight.warnings.join('；'),
  )
  assert.ok(tight.coverage.missingExtra.length > 0, '可选面（数据来源/依赖/权限）本来就没问，该算缺口')
  // 命中要能追溯到具体题：你才知道是哪道题算覆盖了这一面
  const acceptance = tight.coverage.hits.find((hit) => hit.key === 'acceptance')
  assert.ok(acceptance.ids.length > 0, '验收这面该记下是哪道题覆盖的')
})

test('覆盖检查的强弱：只在 hint/选项推断里提到，算「弱」，不计覆盖', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const r = planStep(
    base,
    {
      purpose: '改一下解析器',
      questions: [
        {
          question: '要改哪个文件',
          assignment: 'src/parser.ts',
          options: [{ label: 'parser.ts', note: '注意别破坏兼容性' }, 'ast.ts'],
        },
        { question: '怎么算做完（验收口径）', assignment: '你点一遍', options: ['不卡', '测试全过'] },
      ],
    },
    DEFAULTS,
  )
  assert.ok(r.coverage.missingCore.includes('边界 / 不许做什么'), '「兼容」只出现在选项推断里，不该算覆盖')
  assert.ok(r.coverage.weak.includes('边界 / 不许做什么'), '但要记成弱覆盖，好让人判断是漏问还是瞎报')
})

test('coverageOfForm：只算 agent 写的那组题，常备题不参与', () => {
  const base = normalizeForm(DEFAULTS, DEFAULTS, WSS).form
  const planned = planStep(
    base,
    {
      purpose: '做点事',
      questions: [
        { question: '怎么算做完（验收口径）', assignment: '你点一遍', options: ['不卡', '测试全过'] },
        { question: '不许动哪些文件', assignment: '我遵守', options: ['AST', 'public API'] },
      ],
    },
    DEFAULTS,
  ).form
  const cov = coverageOfForm(planned)
  assert.deepEqual(cov.missingCore, [], '两道题把核心面覆盖了')
  assert.ok(cov.hits.find((hit) => hit.key === 'acceptance').ids.length > 0)
  assert.deepEqual(coverageOfForm(base).missingCore.length, 2, '没有 plan 题时两面都算缺口')
})
