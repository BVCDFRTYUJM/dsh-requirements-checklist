/**
 * 宿主侧插件的接线测试 —— 「装进真实 DSH 之后会不会把宿主拖下水」的安全网。
 *
 * 拦六类事故：
 *   ① `apply` 里某一段抛异常 → 用户在跑的宿主被热装载拖崩；
 *   ② 工具名/参数名写错 → agent 看到的是不可调用的工具；
 *   ③ 路由挂了却回不出 JSON → 面板白屏；
 *   ④ 增删改的链路断了（工具写盘了但读不回来）；
 *   ⑤ **工作区串味**（两个 cwd 写进同一份表）；
 *   ⑥ 每轮的硬约束没兜住（少于 2 条技术问题竟然写进去了）。
 *
 * 全部在临时目录里跑，不碰真实的 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const originalHome = process.env.DSH_HOME

/** 每个用例一个干净的 DSH_HOME，用例之间互不影响。 */
let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-home-'))
test.beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-home-'))
  process.env.DSH_HOME = tmpHome
})

const host = await import('../index.js')
const store = await import('../src/store.mjs')

const WS_A = 'D:/proj/alpha'
const WS_B = 'D:/proj/beta'

function restoreEnv() {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
}

/** 只有 cwd、没有会话 id → 走工作区兜底桶。 */
function execAt(cwd) {
  return { agent: { session: { header: { cwd } } } }
}

/** 真会话上下文：工具靠 header.id 认出「这个对话那份表」。 */
function execInSession(sessionId, cwd) {
  return { agent: { session: { header: { version: 4, id: sessionId, cwd, isSeeded: false, createdAt: 1 } } } }
}

/** 子代理：origin=subagent + parentSession，它该沿用父会话那份表。 */
function execAsSubagent(sessionId, parentSession, cwd) {
  return {
    agent: {
      session: {
        header: {
          version: 4,
          id: sessionId,
          cwd,
          isSeeded: false,
          createdAt: 2,
          origin: 'subagent',
          parentSession,
          delegationDepth: 1,
        },
      },
    },
  }
}

/** sessionId → 会话桶文件（测试里要直接看盘上那份）。 */
function sessionFile(sessionId) {
  return store.resolveSessionFormPath({ DSH_HOME: tmpHome }, sessionId)
}

/**
 * 镜像 dsh-tools 的 `assertSupportedJsonSchema`。
 * 宿主只认这 7 个 type；**空 schema `{}`** 才是「任意 JSON」的正规写法。
 * 这条是 2026-12 那次「5 个工具一个都没装上」的事故留下的钉子。
 */
const HOST_SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']

function assertHostSchema(schema, path) {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), path + ' 必须是 schema 对象')
  if (Object.hasOwn(schema, 'type')) {
    assert.ok(
      typeof schema.type === 'string' && HOST_SCHEMA_TYPES.includes(schema.type),
      path + '.type 不是宿主支持的类型：' + JSON.stringify(schema.type),
    )
  }
  assert.equal(
    Object.hasOwn(schema, 'type') && Object.hasOwn(schema, 'oneOf'),
    false,
    path + ' 不能同时声明 type 与 oneOf',
  )
  for (const [key, child] of Object.entries(schema.properties || {})) assertHostSchema(child, path + '.properties.' + key)
  if (schema.items) assertHostSchema(schema.items, path + '.items')
}

/** 只记账的假 ctx：tools / systemPrompt / webServer 三个服务。 */
function makeCtx(options = {}) {
  const tools = []
  const routes = []
  const sections = []
  const effects = []
  const logs = []
  const workspaceRegistry = options.registry || null

  const ctx = {
    inject(deps, callback) {
      const map = new Map()
      for (const dep of deps) {
        if (dep === 'tools' && options.tools !== false) {
          map.set('tools', {
            register(spec) {
              // 模拟宿主 register() 的拒绝路径（真实原因是 output.schema 不在支持子集里）
              if (options.rejectTool && options.rejectTool === spec.name) {
                throw new Error('unsupported JSON schema: schema.type must be one of object/array/string/number/integer/boolean/null')
              }
              tools.push(spec)
              return () => {
                spec.disposed = true
              }
            },
          })
        }
        if (dep === 'systemPrompt' && options.systemPrompt !== false) {
          map.set('systemPrompt', {
            section(section) {
              sections.push(section)
              return () => {
                section.disposed = true
              }
            },
          })
        }
        if (dep === 'webServer' && options.webServer !== false) {
          map.set('webServer', {
            register(route) {
              routes.push(route)
              return () => {
                route.disposed = true
              }
            },
          })
        }
      }
      callback({ get: (name) => (name === 'workspaceRegistry' ? workspaceRegistry : map.get(name)) })
    },
    get(name) {
      return name === 'workspaceRegistry' ? workspaceRegistry : undefined
    },
    effect(fn) {
      effects.push(fn)
    },
  }
  const originalLog = console.log
  console.log = (...args) => logs.push(args.join(' '))
  return {
    ctx,
    tools,
    routes,
    sections,
    effects,
    logs,
    restore() {
      console.log = originalLog
    },
  }
}

function makeReq(method, body) {
  const handlers = {}
  const req = {
    method,
    on(event, fn) {
      if (!handlers[event]) handlers[event] = []
      handlers[event].push(fn)
      return req
    },
    destroy() {},
  }
  setImmediate(() => {
    if (body !== undefined) {
      const buf = Buffer.from(JSON.stringify(body), 'utf8')
      for (const fn of handlers.data || []) fn(buf)
    }
    for (const fn of handlers.end || []) fn()
  })
  return req
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      res.statusCode = status
      res.headers = headers || {}
    },
    end(payload) {
      res.body = payload || ''
    },
  }
  return res
}

async function callRoute(routes, routePath, method, body, query) {
  const route = routes.find((entry) => entry.path === routePath)
  assert.ok(route, '没有注册路由 ' + routePath + '（已注册：' + routes.map((r) => r.path).join(', ') + '）')
  const res = makeRes()
  const req = makeReq(method, body)
  req.url = routePath + (query ? '?' + query : '')
  await route.handler(req, res)
  let json = null
  try {
    json = JSON.parse(res.body)
  } catch {
    json = null
  }
  return { status: res.statusCode, json, raw: res.body }
}

function findTool(tools, name) {
  const tool = tools.find((entry) => entry.name === name)
  assert.ok(tool, '没有注册工具 ' + name + '（已注册：' + tools.map((t) => t.name).join(', ') + '）')
  return tool
}

function formFile(workspace) {
  return store.resolveFormPath({ DSH_HOME: tmpHome }, workspace)
}

test.after(restoreEnv)

// ── 挂载面 ────────────────────────────────────────────────────────────────
test('apply 注册 5 个工具 + 3 条路由 + 1 段系统提示词，且不抛', () => {
  const harness = makeCtx()
  try {
    assert.doesNotThrow(() => host.apply(harness.ctx))
    assert.deepEqual(
      harness.tools.map((tool) => tool.name).sort(),
      ['prompt_lens_delete', 'prompt_lens_get', 'prompt_lens_plan', 'prompt_lens_reset', 'prompt_lens_upsert'],
    )
    assert.deepEqual(
      harness.routes.map((route) => route.path).sort(),
      ['/api/prompt-lens/answers', '/api/prompt-lens/form', '/api/prompt-lens/health'],
    )
    for (const route of harness.routes) assert.equal(route.kind, 'exact')
    assert.equal(harness.sections.length, 1)
    assert.equal(harness.sections[0].name, host.__internals.PROMPT_SECTION)
    assert.equal(harness.sections[0].order, 700)
    assert.ok(harness.effects.length >= 3, '每个服务段都该挂一个 ctx.effect')
  } finally {
    harness.restore()
  }
})

test('系统提示词把每轮约束讲死了：plan、至少 2 条、assignment、整组替换', () => {
  const text = host.__internals.PLAN_POLICY
  assert.ok(text.includes('prompt_lens_plan'))
  assert.ok(text.includes('至少 2 条'))
  assert.ok(text.includes('assignment'), '必须提到「分配」')
  assert.ok(text.includes('purpose'), '必须提到「这一步的目的」')
  assert.ok(text.includes('replace'))
  assert.ok(text.includes('每轮收尾前'), '必须说明什么时候做')
})

test('插件声明的 name / inject 形状正确', () => {
  assert.equal(host.name, 'dsh-prompt-lens')
  assert.deepEqual(host.inject, [])
  assert.equal(typeof host.apply, 'function')
  assert.equal(typeof host.default.apply, 'function')
})

test('tools / systemPrompt / webServer 全不可用时也只打日志，绝不抛', () => {
  const harness = makeCtx({ tools: false, webServer: false, systemPrompt: false })
  try {
    assert.doesNotThrow(() => host.apply(harness.ctx))
    assert.equal(harness.tools.length, 0)
    assert.equal(harness.routes.length, 0)
    assert.equal(harness.sections.length, 0)
    assert.ok(harness.logs.some((line) => line.includes('tools 服务不可用')))
    assert.ok(harness.logs.some((line) => line.includes('webServer 服务不可用')))
    assert.ok(harness.logs.some((line) => line.includes('systemPrompt 服务不可用')))
  } finally {
    harness.restore()
  }
})

test('apply 注册的清理函数都能跑', () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    for (const effect of harness.effects) {
      const cleanup = effect()
      assert.equal(typeof cleanup, 'function')
      assert.doesNotThrow(() => cleanup())
    }
  } finally {
    harness.restore()
  }
})

// ── 工作区隔离：这是这次改动的核心 ────────────────────────────────────────
test('两个工作区各写各的表，互不串味', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const get = findTool(harness.tools, 'prompt_lens_get')

    const a = await plan.execute(
      {
        purpose: 'alpha 这一步：换解析器',
        questions: [
          { question: 'alpha 问题一', assignment: 'alpha.ts' },
          { question: 'alpha 问题二', assignment: 'alpha2.ts' },
        ],
      },
      execAt(WS_A),
    )
    assert.match(a.text, /✅/)

    const b = await plan.execute(
      {
        purpose: 'beta 这一步：接 OAuth',
        questions: [
          { question: 'beta 问题一', assignment: 'beta.ts' },
          { question: 'beta 问题二', assignment: 'beta2.ts' },
        ],
      },
      execAt(WS_B),
    )
    assert.match(b.text, /✅/)

    assert.notEqual(formFile(WS_A), formFile(WS_B), '两个工作区必须落在不同文件')
    assert.equal(fs.existsSync(formFile(WS_A)), true)
    assert.equal(fs.existsSync(formFile(WS_B)), true)

    const formA = JSON.parse((await get.execute({ format: 'json' }, execAt(WS_A))).text.slice(
      (await get.execute({ format: 'json' }, execAt(WS_A))).text.indexOf('{'),
    ))
    const formB = JSON.parse((await get.execute({ format: 'json' }, execAt(WS_B))).text.slice(
      (await get.execute({ format: 'json' }, execAt(WS_B))).text.indexOf('{'),
    ))
    assert.equal(formA.workspace.path, WS_A)
    assert.equal(formB.workspace.path, WS_B)
    assert.equal(formA.step.purpose, 'alpha 这一步：换解析器')
    assert.equal(formB.step.purpose, 'beta 这一步：接 OAuth')
    assert.equal(formA.items.some((item) => item.question === 'beta 问题一'), false, 'alpha 的表里混进了 beta')
    assert.equal(formB.items.some((item) => item.question === 'alpha 问题一'), false, 'beta 的表里混进了 alpha')
  } finally {
    harness.restore()
  }
})

test('工作区索引文件把桶映射回路径（给人看得懂）', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const get = findTool(harness.tools, 'prompt_lens_get')
    await get.execute({}, execAt(WS_A))
    await get.execute({}, execAt(WS_B))
    const indexFile = store.resolveIndexPath({ DSH_HOME: tmpHome })
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    const paths = Object.values(index).map((entry) => entry.path).sort()
    assert.deepEqual(paths, [WS_A, WS_B])
  } finally {
    harness.restore()
  }
})

test('没拿到会话 id 时落到工作区兜底桶，并在回执里说清', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const get = findTool(harness.tools, 'prompt_lens_get')
    const bare = await get.execute({}, {})
    assert.ok(bare.text.includes('没拿到会话 id'), bare.text.slice(0, 300))

    const byCwd = await get.execute({}, execAt(WS_A))
    assert.ok(byCwd.text.includes('工作区兜底桶'), byCwd.text.slice(0, 300))
    assert.equal(fs.existsSync(formFile(WS_A)), true, '没有会话 id 时按工作区落盘')
    assert.equal(fs.existsSync(sessionFile('session-aaa')), false, '不该凭空造会话桶')
  } finally {
    harness.restore()
  }
})

// ── prompt_lens_plan：每轮的硬约束 ────────────────────────────────────────
test('prompt_lens_plan：少于 2 条被拒，回执是可读的 ❌ 而不是抛异常', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const result = await plan.execute(
      { purpose: '做点事', questions: [{ question: '只有一条', assignment: 'x.ts' }] },
      execAt(WS_A),
    )
    assert.ok(result.text.startsWith('❌'), result.text)
    assert.match(result.text, /至少 2 条/)
    // 被拒的 plan 不该改动内容（读的时候可能会播种出默认清单，但绝不能有 step 或 plan 条目）
    if (fs.existsSync(formFile(WS_A))) {
      const onDisk = JSON.parse(fs.readFileSync(formFile(WS_A), 'utf8'))
      assert.equal(onDisk.step, null, '被拒的 plan 不该写这一步')
      assert.equal(onDisk.items.filter((item) => item.source === 'plan').length, 0, '被拒的 plan 不该留下条目')
    }
  } finally {
    harness.restore()
  }
})

test('prompt_lens_plan：缺 assignment 被拒，并点名第几条', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const result = await plan.execute(
      {
        purpose: '做点事',
        questions: [
          { question: '有分配', assignment: 'a.ts' },
          { question: '没分配' },
        ],
      },
      execAt(WS_A),
    )
    assert.ok(result.text.startsWith('❌'))
    assert.match(result.text, /第 2 条/)
    assert.match(result.text, /没分配/)
  } finally {
    harness.restore()
  }
})

test('prompt_lens_plan：写成功后回执列出目的与每条分配，并落盘', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const result = await plan.execute(
      {
        purpose: '让解析器不卡 UI',
        title: '换增量解析',
        questions: [
          {
            question: '落在哪个层',
            type: 'single',
            options: [{ label: 'parser 层', note: '推断：够用', recommended: true }, { label: 'AST 层' }],
            assignment: '我改 src/parser.ts',
          },
          { question: '性能红线', assignment: '我跑 bench/', type: 'text' },
        ],
      },
      execAt(WS_A),
    )
    assert.match(result.text, /✅/)
    assert.match(result.text, /让解析器不卡 UI/)
    assert.match(result.text, /我改 src\/parser\.ts/)
    assert.match(result.text, /1 个标了推荐/)

    const onDisk = JSON.parse(fs.readFileSync(formFile(WS_A), 'utf8'))
    assert.equal(onDisk.step.purpose, '让解析器不卡 UI')
    assert.equal(onDisk.groups[0], store.PLAN_GROUP)
    assert.equal(onDisk.items.filter((item) => item.source === 'plan').length, 2)
  } finally {
    harness.restore()
  }
})

test('prompt_lens_plan：第二轮整组替换，常备问卷不受影响', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    await plan.execute(
      { purpose: '第一轮', questions: [{ question: '旧一', assignment: 'a' }, { question: '旧二', assignment: 'b' }] },
      execAt(WS_A),
    )
    await plan.execute(
      { purpose: '第二轮', questions: [{ question: '新一', assignment: 'c' }, { question: '新二', assignment: 'd' }] },
      execAt(WS_A),
    )
    const onDisk = JSON.parse(fs.readFileSync(formFile(WS_A), 'utf8'))
    const planItems = onDisk.items.filter((item) => item.source === 'plan')
    assert.equal(planItems.length, 2)
    assert.equal(planItems.some((item) => item.question === '旧一'), false)
    assert.equal(onDisk.items.filter((item) => item.source === 'base').length, 1, '常备只剩 must_not：整组替换只动 plan 那组')
    assert.equal(onDisk.step.purpose, '第二轮')
  } finally {
    harness.restore()
  }
})

// ── 其余工具 ──────────────────────────────────────────────────────────────
test('prompt_lens_get：首次读会播种，回执里带工作区与文件路径', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const tool = findTool(harness.tools, 'prompt_lens_get')
    const result = await tool.execute({}, execAt(WS_A))
    assert.ok(result.text.includes('工作区：' + WS_A))
    assert.ok(result.text.includes('共 1 条问题'), '常备只剩「不许碰什么」那一条：' + result.text.slice(0, 300))
    assert.ok(result.text.includes('还没写'), '没写这一步时要提示 agent 去写')
    assert.equal(fs.existsSync(formFile(WS_A)), true)
  } finally {
    harness.restore()
  }
})

test('prompt_lens_upsert：新建能读回来，改只改给了的字段，条数不设上限', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const upsert = findTool(harness.tools, 'prompt_lens_upsert')
    const get = findTool(harness.tools, 'prompt_lens_get')

    const items = []
    for (let i = 1; i <= 6; i += 1) {
      items.push({ id: 'extra_' + i, group: '自定义', type: 'text', question: '第 ' + i + ' 条' })
    }
    const created = await upsert.execute({ items }, execAt(WS_A))
    assert.match(created.text, /写入 6 条/)
    assert.match(created.text, /7 条问题/, '1 + 6 = 7，说明条数没被限制')

    const json = (await get.execute({ format: 'json' }, execAt(WS_A))).text
    const form = JSON.parse(json.slice(json.indexOf('{')))
    const first = form.items.find((item) => item.id === 'extra_1')
    assert.equal(first.question, '第 1 条')
    assert.equal(first.source, 'custom')

    await upsert.execute({ items: [{ id: 'extra_1', hint: '只改了这句' }] }, execAt(WS_A))
    const json2 = (await get.execute({ format: 'json' }, execAt(WS_A))).text
    const form2 = JSON.parse(json2.slice(json2.indexOf('{')))
    const after = form2.items.find((item) => item.id === 'extra_1')
    assert.equal(after.hint, '只改了这句')
    assert.equal(after.question, '第 1 条')
  } finally {
    harness.restore()
  }
})

test('prompt_lens_upsert：坏输入给出可读理由', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const upsert = findTool(harness.tools, 'prompt_lens_upsert')
    assert.ok((await upsert.execute({ items: [] }, execAt(WS_A))).text.startsWith('❌'))
    const bad = await upsert.execute({ items: [{ id: 'no_question' }] }, execAt(WS_A))
    assert.ok(bad.text.startsWith('❌'))
    assert.ok(bad.text.includes('question'))
  } finally {
    harness.restore()
  }
})

test('prompt_lens_delete：删得掉，删不存在的给提示', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const del = findTool(harness.tools, 'prompt_lens_delete')
    const get = findTool(harness.tools, 'prompt_lens_get')
    const gone = await del.execute({ ids: ['code_kind'] }, execAt(WS_A))
    assert.ok(gone.text.includes('code_kind'))
    const json = (await get.execute({ format: 'json' }, execAt(WS_A))).text
    assert.equal(JSON.parse(json.slice(json.indexOf('{'))).items.some((i) => i.id === 'code_kind'), false)
    const missing = await del.execute({ ids: ['nope'] }, execAt(WS_A))
    assert.ok(missing.text.startsWith('❌'))
    assert.ok(missing.text.includes('prompt_lens_get'))
  } finally {
    harness.restore()
  }
})

test('prompt_lens_reset：恢复默认但保留这一步', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const reset = findTool(harness.tools, 'prompt_lens_reset')
    const get = findTool(harness.tools, 'prompt_lens_get')
    await plan.execute(
      { purpose: '当前这一步', title: 'T', questions: [{ question: 'a', assignment: 'x' }, { question: 'b', assignment: 'y' }] },
      execAt(WS_A),
    )
    const result = await reset.execute({}, execAt(WS_A))
    assert.match(result.text, /已恢复默认清单/)
    assert.match(result.text, /保留着/)
    const json = (await get.execute({ format: 'json' }, execAt(WS_A))).text
    const form = JSON.parse(json.slice(json.indexOf('{')))
    assert.equal(form.step.purpose, '当前这一步')
    assert.equal(form.items.filter((item) => item.source === 'plan').length, 2)
  } finally {
    harness.restore()
  }
})

test('defineTool：spec.run 抛异常时回执是文本，不把异常扔给宿主', async () => {
  const registered = []
  const tools = {
    register(spec) {
      registered.push(spec)
      return () => {}
    },
  }
  host.__internals.defineTool(tools, {
    name: 'boom',
    description: 'x',
    async run() {
      throw new Error('炸了')
    },
  })
  const result = await registered[0].execute({}, {})
  assert.equal(result.text, '❌ 炸了')
})

// ── 路由链路 ──────────────────────────────────────────────────────────────
test('GET /form?workspace=… 直接按路径取桶', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const ok = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'workspace=' + encodeURIComponent(WS_A))
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.workspace.path, WS_A)
    assert.equal(ok.json.form.items.length, 1, '播种出来的就是那条常备约束题')
    assert.equal(ok.json.form.workspace.path, WS_A)

    const bad = await callRoute(harness.routes, '/api/prompt-lens/form', 'POST', {})
    assert.equal(bad.status, 405)
  } finally {
    harness.restore()
  }
})

test('GET /form?session=… 直接按会话取桶，工作区只用来显示', async () => {
  const registry = {
    host: {
      sessionPath(sessionId) {
        return sessionId === 'session-alpha' ? WS_A : undefined
      },
    },
    async readSessionHeader(sessionId) {
      return { cwd: sessionId === 'session-beta' ? WS_B : undefined }
    },
  }
  const harness = makeCtx({ registry })
  try {
    host.apply(harness.ctx)
    const a = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'session=session-alpha')
    assert.equal(a.json.ok, true)
    assert.equal(a.json.scope, 'session', '有会话 id 就该走会话桶')
    assert.equal(a.json.session.id, 'session-alpha')
    assert.equal(a.json.workspace.path, WS_A, '工作区仍然要显示出来')
    assert.equal(a.json.resolvedFromSession, true)

    const b = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'session=session-beta')
    assert.equal(b.json.session.id, 'session-beta')
    assert.equal(b.json.workspace.path, WS_B, '内存索引没有时要退回读 header')
    assert.notEqual(a.json.filePath, b.json.filePath, '两个对话必须是两个文件')

    const none = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'session=unknown')
    assert.equal(none.json.scope, 'session', '认不出工作区也必须按会话分桶')
    assert.equal(none.json.session.id, 'unknown')
    assert.equal(none.json.workspace.path, '')
    assert.equal(none.json.ok, true, '判不出工作区也不该让面板白屏')
  } finally {
    harness.restore()
  }
})

test('同一个工作区里的两个对话：两张表互不覆盖，也不互相播种', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')

    await plan.execute(
      { purpose: '对话甲这一步', questions: [{ question: '甲一', assignment: 'a1.ts' }, { question: '甲二', assignment: 'a2.ts' }] },
      execInSession('session-aaa', WS_A),
    )
    await plan.execute(
      { purpose: '对话乙这一步', questions: [{ question: '乙一', assignment: 'b1.ts' }, { question: '乙二', assignment: 'b2.ts' }] },
      execInSession('session-bbb', WS_A),
    )

    const fileA = sessionFile('session-aaa')
    const fileB = sessionFile('session-bbb')
    assert.notEqual(fileA, fileB)
    assert.equal(fs.existsSync(fileA), true)
    assert.equal(fs.existsSync(fileB), true)

    const formA = JSON.parse(fs.readFileSync(fileA, 'utf8'))
    const formB = JSON.parse(fs.readFileSync(fileB, 'utf8'))
    assert.equal(formA.session.id, 'session-aaa')
    assert.equal(formB.session.id, 'session-bbb')
    assert.equal(formA.step.purpose, '对话甲这一步')
    assert.equal(formB.step.purpose, '对话乙这一步')
    assert.equal(formA.items.some((item) => item.question === '乙一'), false, '甲的表里混进了乙的题')
    assert.equal(formB.items.some((item) => item.question === '甲一'), false, '乙的表里混进了甲的题')
    assert.equal(formA.workspace.path, WS_A, '工作区还是要记下来，只是不再决定桶')

    const got = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'session=session-aaa')
    assert.equal(got.json.form.step.purpose, '对话甲这一步')
    assert.equal(got.json.form.session.id, 'session-aaa')
  } finally {
    harness.restore()
  }
})

test('子代理沿用父会话那份表，不另开一份', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const get = findTool(harness.tools, 'prompt_lens_get')

    await plan.execute(
      { purpose: '父会话这一步', questions: [{ question: '父一', assignment: 'p1.ts' }, { question: '父二', assignment: 'p2.ts' }] },
      execInSession('session-parent', WS_A),
    )

    const seen = await get.execute({ format: 'json' }, execAsSubagent('session-child', 'session-parent', WS_A))
    assert.match(seen.text, /session-parent/, '子代理该看到父会话的会话 id')
    const form = JSON.parse(seen.text.slice(seen.text.indexOf('{')))
    assert.equal(form.step.purpose, '父会话这一步')
    assert.equal(fs.existsSync(sessionFile('session-child')), false, '子代理不该有自己的桶')
  } finally {
    harness.restore()
  }
})

test('workspaceRegistry 抛异常时路由仍然回 200（不能让面板白屏）', async () => {
  const registry = {
    host: {
      sessionPath() {
        throw new Error('boom')
      },
    },
    async readSessionHeader() {
      throw new Error('boom')
    },
  }
  const harness = makeCtx({ registry })
  try {
    host.apply(harness.ctx)
    const res = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'session=x')
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
  } finally {
    harness.restore()
  }
})

test('POST /answers 按工作区把作答写进对应的表', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const saved = await callRoute(
      harness.routes,
      '/api/prompt-lens/answers',
      'POST',
      { answers: { task_type: '修 bug' }, prompt: '请按下面的需求清单执行：…' },
      'workspace=' + encodeURIComponent(WS_A),
    )
    assert.equal(saved.status, 200)
    const onDisk = JSON.parse(fs.readFileSync(formFile(WS_A), 'utf8'))
    assert.equal(onDisk.lastSubmission.answers.task_type, '修 bug')

    // 另一个工作区不该有这份作答
    const other = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'workspace=' + encodeURIComponent(WS_B))
    assert.equal(other.json.form.lastSubmission, null)
  } finally {
    harness.restore()
  }
})

test('POST /answers 的坏请求体回 400，不把宿主带崩', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const route = harness.routes.find((entry) => entry.path === '/api/prompt-lens/answers')
    const res = makeRes()
    const req = {
      method: 'POST',
      url: '/api/prompt-lens/answers',
      on(event, fn) {
        if (event === 'data') setImmediate(() => fn(Buffer.from('{ 不是 JSON', 'utf8')))
        if (event === 'end') setImmediate(() => fn())
        return req
      },
      destroy() {},
    }
    await route.handler(req, res)
    assert.equal(res.statusCode, 400)
    assert.equal(JSON.parse(res.body).ok, false)
  } finally {
    harness.restore()
  }
})

test('GET /health 回桶名、会话、这一步与工具注册报告，够诊断用', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    await plan.execute(
      { purpose: '健康检查这一步', questions: [{ question: 'a', assignment: 'x' }, { question: 'b', assignment: 'y' }] },
      execInSession('session-health', WS_A),
    )

    const bySession = await callRoute(harness.routes, '/api/prompt-lens/health', 'GET', undefined, 'session=session-health')
    assert.equal(bySession.status, 200)
    assert.equal(bySession.json.ok, true)
    assert.equal(bySession.json.scope, 'session')
    assert.equal(bySession.json.session.id, 'session-health')
    assert.equal(bySession.json.bucket, 'session:' + store.sessionSlug('session-health'))
    assert.equal(bySession.json.workspace.path, WS_A)
    assert.equal(bySession.json.step, '健康检查这一步')
    assert.ok(bySession.json.items >= 2, '只剩 agent 写的那几条')

    // 工具注册报告：5 个都该是 ok，一个都不能"悄悄没装上"
    assert.equal(bySession.json.tools.length, 5)
    assert.equal(bySession.json.toolsOk, 5)
    assert.deepEqual(bySession.json.tools.filter((entry) => !entry.ok), [])
    assert.equal(bySession.json.version, host.VERSION)

    // 没有会话 id 时退回工作区兜底桶，桶名还是老的 slug，方便对老数据
    const byWorkspace = await callRoute(harness.routes, '/api/prompt-lens/health', 'GET', undefined, 'workspace=' + encodeURIComponent(WS_B))
    assert.equal(byWorkspace.json.scope, 'workspace')
    assert.equal(byWorkspace.json.bucket, store.workspaceSlug(WS_B))
  } finally {
    harness.restore()
  }
})

test('register 抛异常的那个工具不拖垮其余工具，/health 把原因原样回出来', async () => {
  const harness = makeCtx({ rejectTool: 'prompt_lens_plan' })
  try {
    assert.doesNotThrow(() => host.apply(harness.ctx))
    assert.deepEqual(
      harness.tools.map((tool) => tool.name).sort(),
      ['prompt_lens_delete', 'prompt_lens_get', 'prompt_lens_reset', 'prompt_lens_upsert'],
      '其余 4 个必须照常注册',
    )
    const health = await callRoute(harness.routes, '/api/prompt-lens/health', 'GET', undefined, 'session=session-x')
    assert.equal(health.json.toolsOk, 4)
    const failed = health.json.tools.filter((entry) => !entry.ok)
    assert.equal(failed.length, 1)
    assert.equal(failed[0].name, 'prompt_lens_plan')
    assert.match(failed[0].error, /unsupported JSON schema/)
  } finally {
    harness.restore()
  }
})

test('工具声明必须落在宿主支持的 JSON-Schema 子集里（{type:"json"} 会当场被 register 打回）', () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    for (const tool of harness.tools) {
      assert.equal(typeof tool.output.render, 'function', tool.name + ' 缺 output.render')
      assert.doesNotThrow(() => assertHostSchema(tool.output.schema, tool.name + '.output.schema'))
      assert.doesNotThrow(() => assertHostSchema(tool.parameters, tool.name + '.parameters'))
    }
  } finally {
    harness.restore()
  }
})

test('render 的第二个参数才是工具返回值（只收一个参数会渲染成空回执）', async () => {
  const registered = []
  host.__internals.defineTool(
    {
      register(spec) {
        registered.push(spec)
        return () => {}
      },
    },
    { name: 'echo', description: 'x', async run() { return { text: '回执正文' } } },
  )
  const tool = registered[0]
  const value = await tool.execute({ q: 1 }, {})
  assert.deepEqual(tool.output.render({ q: 1 }, value), [{ type: 'text', text: '回执正文' }])
})

test('plan 工具的参数 schema 里带着「选项下的分支题」（followUps），agent 才写得出来', () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    const options = plan.parameters.properties.questions.items.properties.options
    assert.ok(options, 'questions 的每一项该有 options')
    const followUps = options.items.properties.followUps
    assert.ok(followUps, 'options 的每一项该有 followUps')
    assert.equal(followUps.type, 'array')
    const branchItem = followUps.items
    assert.ok(branchItem.properties.question, '分支题必须有 question')
    assert.ok(branchItem.properties.options, '分支题也要能带选项')
    assert.equal(
      branchItem.properties.options.items.properties.followUps,
      undefined,
      '分支题里不许再挂一层（宿主 schema 子集没有 $ref，深度到此为止）',
    )
  } finally {
    harness.restore()
  }
})

test('GET /form 回包里带着六面覆盖情况（面板靠它决定提不提示）', async () => {
  const harness = makeCtx()
  try {
    host.apply(harness.ctx)
    const plan = findTool(harness.tools, 'prompt_lens_plan')
    await plan.execute(
      {
        purpose: '把解析换成增量的',
        questions: [
          { question: '怎么算做完（验收口径）', assignment: '你点一遍大文件', options: ['不卡', '测试全过'] },
          { question: '不许动哪些文件', assignment: '我遵守', options: ['AST 类型', 'public API'] },
        ],
      },
      execAt(WS_A),
    )
    const res = await callRoute(harness.routes, '/api/prompt-lens/form', 'GET', undefined, 'workspace=' + encodeURIComponent(WS_A))
    assert.ok(res.json.coverage, '回包里该有 coverage')
    assert.deepEqual(res.json.coverage.missingCore, [], '两道题把核心面覆盖了')
    assert.ok(Array.isArray(res.json.coverage.hits), 'hits 要能追溯')
  } finally {
    harness.restore()
  }
})
