#!/usr/bin/env node
/**
 * 装完之后的自检：把「该在的东西在不在」一次问清楚。
 *
 * 它只读，不改任何东西。检查的是**磁盘上的装配状态**，不是运行中的 Loader ——
 * 后者只有 DSH 进程自己知道（面板里有没有按钮、agent 有没有 prompt_lens_* 工具，
 * 那两个才是一手证据）。
 *
 * 用法：
 *   node tools/doctor.mjs
 *   node tools/doctor.mjs --profile "C:\Users\x\.dsh\profiles\desktop"
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const PKG_NAME = 'dsh-prompt-lens'

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name)
  if (i === -1) return fallback
  const next = process.argv[i + 1]
  return next && !next.startsWith('--') ? next : true
}

const profileDir = path.resolve(
  (() => {
    const fromArg = arg('profile')
    if (typeof fromArg === 'string') return fromArg
    if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    return path.join(home, 'profiles', 'desktop')
  })(),
)

const dataRoot = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'prompt-lens')
const sessionsDir = path.join(dataRoot, 'sessions')
const sessionIndexPath = path.join(dataRoot, 'sessions.json')
const workspacesDir = path.join(dataRoot, 'workspaces')
const indexPath = path.join(dataRoot, 'workspaces.json')
const legacyPath = path.join(dataRoot, 'form.json')

const rows = []
const notes = []
function check(label, ok, detail) {
  rows.push({ label, ok, detail: detail || '' })
}

// ── 1. 包本身 ──────────────────────────────────────────────────────────────
for (const rel of [
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'client.js',
  'default-form.json',
  'src/store.mjs',
  'icon.svg',
  'locale/zh.json',
]) {
  check('文件 ' + rel, fs.existsSync(path.join(ROOT, rel)))
}

let pkg = null
try {
  pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
} catch (err) {
  check('package.json 可解析', false, err.message)
}
if (pkg) {
  check('package.json 声明了 dsh.bundle.patch', !!(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch))
  check('package.json 声明了 dsh.client(web)', !!(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web'))
  check('package.json 导出了 ./client', !!(pkg.exports && pkg.exports['./client']))
  check('包名正确', pkg.name === PKG_NAME, String(pkg.name))
}

// ── 2. 装进 profile 了吗 ───────────────────────────────────────────────────
const profilePkgPath = path.join(profileDir, 'package.json')
let profile = null
if (!fs.existsSync(profilePkgPath)) {
  check('profile package.json 存在', false, profilePkgPath)
} else {
  check('profile package.json 存在', true, profileDir)
  try {
    profile = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))
  } catch (err) {
    check('profile package.json 可解析', false, err.message)
  }
}
if (profile) {
  const dep = profile.dependencies && profile.dependencies[PKG_NAME]
  check('profile dependencies 里有 ' + PKG_NAME, !!dep, dep || '缺 → node install.mjs')
  const bundles = (profile.dsh && profile.dsh.profile && profile.dsh.profile.bundles) || []
  const at = bundles.indexOf(PKG_NAME)
  check(
    'profile dsh.profile.bundles 里有 ' + PKG_NAME,
    at >= 0,
    at >= 0 ? '第 ' + (at + 1) + ' / ' + bundles.length + ' 项' : '缺 → node install.mjs',
  )
}

// ── 3. 链接通不通 ─────────────────────────────────────────────────────────
const linkPath = path.join(profileDir, 'node_modules', PKG_NAME)
const linkedPkg = path.join(linkPath, 'package.json')
if (fs.existsSync(linkedPkg)) {
  let name = '?'
  try {
    name = JSON.parse(fs.readFileSync(linkedPkg, 'utf8')).name
  } catch {
    /* 忽略 */
  }
  check('profile 能解析到 ' + PKG_NAME, name === PKG_NAME, linkPath)
  check('通过链接看得到 cordis.patch.yml', fs.existsSync(path.join(linkPath, 'cordis.patch.yml')))
  check('通过链接看得到 client.js', fs.existsSync(path.join(linkPath, 'client.js')))
  try {
    const real = fs.realpathSync(linkPath)
    check('链接指向本仓库', path.resolve(real).toLowerCase() === path.resolve(ROOT).toLowerCase(), real)
  } catch {
    /* 忽略 */
  }
} else {
  check('profile 能解析到 ' + PKG_NAME, false, '缺 ' + linkPath + ' → node install.mjs')
}

// ── 4. 用户 patch 层（信息，不算失败） ────────────────────────────────────
const userPatch = path.join(profileDir, 'cordis.patch.yml')
if (fs.existsSync(userPatch)) {
  const text = fs.readFileSync(userPatch, 'utf8')
  notes.push(
    text.includes('id: ' + PKG_NAME)
      ? '用户 patch 层有显式 disabled: false（正常）'
      : '用户 patch 层没提本插件（正常，bundle 层已够）',
  )
}

// ── 5. 数据：按会话（对话）分桶，工作区做兜底 ─────────────────────────────
check('数据目录', true, dataRoot)

/** 扫一个桶目录，读出每个 form.json 的规模与「这一步」。 */
function scanBuckets(dir) {
  const found = []
  if (!fs.existsSync(dir)) return found
  for (const entry of fs.readdirSync(dir)) {
    const file = path.join(dir, entry, 'form.json')
    if (!fs.existsSync(file)) continue
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      found.push({
        slug: entry,
        file,
        items: (doc.items || []).length,
        step: doc.step && doc.step.purpose ? doc.step.purpose : '',
        workspace: (doc.workspace && doc.workspace.path) || '',
        session: (doc.session && doc.session.id) || '',
      })
    } catch (err) {
      check('桶 ' + entry + ' 可解析', false, err.message)
    }
  }
  return found
}

const sessionBuckets = scanBuckets(sessionsDir)
if (sessionBuckets.length === 0) {
  check('会话桶', true, '还没有（某个对话第一次打开面板 / 第一次调 prompt_lens_* 时播种，正常）')
} else {
  check('会话桶', true, sessionBuckets.length + ' 个（一个对话一个）')
  for (const bucket of sessionBuckets.slice(0, 20)) {
    notes.push(
      '  · 对话 ' + (bucket.session || bucket.slug) + '　' + (bucket.workspace || '(未记路径)')
      + '　' + bucket.items + ' 条'
      + (bucket.step ? '；这一步：' + bucket.step : '；这一步：还没写'),
    )
  }
}

let buckets = []
if (fs.existsSync(workspacesDir)) {
  for (const entry of fs.readdirSync(workspacesDir)) {
    const file = path.join(workspacesDir, entry, 'form.json')
    if (!fs.existsSync(file)) continue
    let items = 0
    let step = ''
    let workspace = ''
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      items = (doc.items || []).length
      step = doc.step && doc.step.purpose ? doc.step.purpose : ''
      workspace = (doc.workspace && doc.workspace.path) || ''
    } catch (err) {
      check('桶 ' + entry + ' 可解析', false, err.message)
      continue
    }
    buckets.push({ slug: entry, file, items, step, workspace })
  }
}

if (buckets.length === 0) {
  check(
    '工作区桶',
    true,
    '还没有（某个工作区第一次打开面板 / 第一次调 prompt_lens_* 时播种，正常）',
  )
} else {
  check('工作区兜底桶', true, buckets.length + ' 个')
  for (const bucket of buckets) {
    notes.push(
      '  · ' + (bucket.workspace || '(未记路径)') + '  →  ' + bucket.items + ' 条'
      + (bucket.step ? '；这一步：' + bucket.step : '；这一步：还没写'),
    )
  }
}

if (fs.existsSync(sessionIndexPath)) {
  try {
    const index = JSON.parse(fs.readFileSync(sessionIndexPath, 'utf8'))
    const count = Object.keys(index).length
    check('会话索引 sessions.json', count > 0, count + ' 条映射（会话 id → 工作区）')
  } catch (err) {
    check('会话索引 sessions.json', false, err.message)
  }
} else {
  check('会话索引 sessions.json', true, '还没生成（第一次写入时才有）')
}

if (fs.existsSync(indexPath)) {
  try {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    const count = Object.keys(index).length
    check('工作区索引 workspaces.json', count > 0, count + ' 条映射（slug → 工作区路径）')
  } catch (err) {
    check('工作区索引 workspaces.json', false, err.message)
  }
} else {
  check('工作区索引 workspaces.json', true, '还没生成（第一次写入时才有）')
}

if (fs.existsSync(legacyPath)) {
  check(
    'v1 旧文件待迁移',
    true,
    legacyPath + ' 还在 —— 某个工作区第一次读时会自动迁移并改名 .migrated',
  )
}

// ── 报告 ──────────────────────────────────────────────────────────────────
let failed = 0
console.log('')
console.log('dsh-prompt-lens 自检   profile = ' + profileDir)
console.log('─'.repeat(78))
for (const row of rows) {
  if (!row.ok) failed += 1
  console.log('  ' + (row.ok ? '✓' : '✗') + ' ' + row.label.padEnd(46) + row.detail)
}
for (const note of notes) console.log('  · ' + note)

console.log('─'.repeat(78))
if (failed === 0) {
  console.log('  磁盘上的装配是齐的。剩下只能看运行中的 DSH：')
  console.log('    · 输入框工具条左侧有没有「需求清单」按钮')
  console.log('    · agent 有没有 prompt_lens_get / plan / upsert / delete / reset 五个工具')
  console.log('    · 每轮收尾后 agent 有没有自己写「这一步的目的」+ 至少 2 条技术问题')
  console.log('  看不到 → 先刷新一次浏览器页面；还没有 → 完整退出 DSH 再打开。')
} else {
  console.log('  ' + failed + ' 项不对。装上/修好的命令：node install.mjs')
}
console.log('')
process.exit(failed === 0 ? 0 : 1)
