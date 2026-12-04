#!/usr/bin/env node
/**
 * 把 dsh-prompt-lens 装进某个 DSH profile（默认 desktop）。
 *
 * 做三件事（都能 --dry-run 预演）：
 *   1. 在 <profile>/node_modules 里建一个指向本目录的目录链接（junction，不需要管理员）；
 *      以后改本仓库源码立刻生效，不必反复拷贝。
 *   2. profile 的 package.json：dependencies 加 "dsh-prompt-lens": "link:<本目录>"，
 *      dsh.profile.bundles 里加 "dsh-prompt-lens"。
 *   3. 打印「改完要重启还是能热生效」的判断。
 *
 * 关于生效方式（实测口径）：
 *   - DSH 的 HMR 会监听 profile manifest 与两份用户 patch。`dsh.profile.bundles`
 *     这个**有序列表**变化时会触发重新组合 —— 所以新装一个 bundle 通常能热生效，
 *     不用重启进程。浏览器那边由 client-modules 的 HMR 通道跟随模块图，顶多刷新一次页面。
 *   - 但**替换**一个已经装好的包的代码，需要重启进程才会换掉旧的 JavaScript 模块实例。
 *
 * 用法：
 *   node install.mjs                  # 装进默认 profile
 *   node install.mjs --dry-run        # 只打印计划
 *   node install.mjs --profile "C:\Users\x\.dsh\profiles\desktop"
 *   node install.mjs --copy           # 不建链接，改成真的拷一份（改源码后要重装）
 *   node install.mjs --uninstall      # 摘掉（不动配置文件，只动 profile 的 package.json / 链接）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_NAME = 'dsh-prompt-lens'

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name)
  if (i === -1) return fallback
  const next = process.argv[i + 1]
  return next && !next.startsWith('--') ? next : true
}
const has = (name) => process.argv.includes('--' + name)

const dryRun = has('dry-run')
const uninstall = has('uninstall')
const useCopy = has('copy')

function resolveProfileDir() {
  const fromArg = arg('profile')
  if (typeof fromArg === 'string') return path.resolve(fromArg)
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (fromEnv) return path.resolve(fromEnv)
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'profiles', 'desktop')
}

const profileDir = resolveProfileDir()
const profilePkgPath = path.join(profileDir, 'package.json')
const nodeModulesDir = path.join(profileDir, 'node_modules')
const linkPath = path.join(nodeModulesDir, PKG_NAME)

function say(msg) {
  console.log((dryRun ? '[dry-run] ' : '') + msg)
}

if (!fs.existsSync(profilePkgPath)) {
  console.error('✗ 找不到 profile 的 package.json：' + profilePkgPath)
  console.error('  （用 --profile 指定 profile 目录；DSH 默认在 ~/.dsh/profiles/desktop）')
  process.exit(1)
}

const rawPkg = fs.readFileSync(profilePkgPath, 'utf8')
let pkg
try {
  pkg = JSON.parse(rawPkg)
} catch (err) {
  console.error('✗ profile 的 package.json 不是合法 JSON：' + err.message)
  process.exit(1)
}

const alreadyInDeps = !!(pkg.dependencies && pkg.dependencies[PKG_NAME])
const bundles = (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles) && pkg.dsh.profile.bundles) || []
const alreadyInBundles = bundles.includes(PKG_NAME)

say('profile：' + profileDir)
say('插件目录：' + HERE)
say('当前状态：dependencies ' + (alreadyInDeps ? '已有' : '缺') + '；bundles ' + (alreadyInBundles ? '已有' : '缺'))

// ── 卸载 ────────────────────────────────────────────────────────────────────
if (uninstall) {
  if (pkg.dependencies && pkg.dependencies[PKG_NAME]) delete pkg.dependencies[PKG_NAME]
  if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((x) => x !== PKG_NAME)
  }
  if (!dryRun) {
    fs.writeFileSync(profilePkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    try {
      const st = fs.lstatSync(linkPath)
      if (st.isSymbolicLink() || st.isDirectory()) fs.rmSync(linkPath, { recursive: true, force: true })
    } catch {
      /* 本来就不存在 */
    }
  }
  say('已从 profile 摘掉 ' + PKG_NAME + '。重启 DSH 后彻底消失。')
  process.exit(0)
}

// ── 安装 ────────────────────────────────────────────────────────────────────
pkg.dependencies = pkg.dependencies || {}
pkg.dependencies[PKG_NAME] = useCopy ? 'file:' + HERE : 'link:' + HERE.split(path.sep).join('/')
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
const willAppendBundle = !pkg.dsh.profile.bundles.includes(PKG_NAME)
if (willAppendBundle) pkg.dsh.profile.bundles.push(PKG_NAME)

if (dryRun) {
  say('将写入 dependencies["' + PKG_NAME + '"] = ' + pkg.dependencies[PKG_NAME])
  say('将把 "' + PKG_NAME + '" 追加到 dsh.profile.bundles（共 ' + pkg.dsh.profile.bundles.length + ' 项）')
  say('将在 ' + linkPath + ' 建目录链接 → ' + HERE)
  process.exit(0)
}

// 备份（只留一份，避免递归污染）
const backup = profilePkgPath + '.bak_prompt-lens'
if (!fs.existsSync(backup)) fs.copyFileSync(profilePkgPath, backup)
fs.writeFileSync(profilePkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
say('已更新 ' + profilePkgPath + '（原文件备份在 ' + path.basename(backup) + '）')

fs.mkdirSync(nodeModulesDir, { recursive: true })
const existing = (() => {
  try {
    return fs.lstatSync(linkPath)
  } catch {
    return null
  }
})()
if (existing) {
  say('node_modules/' + PKG_NAME + ' 已存在，保持原样（要换成链接请先手动删掉它）')
} else if (useCopy) {
  fs.cpSync(HERE, linkPath, {
    recursive: true,
    filter: (src) => !/node_modules$|\.git$|^tests$/.test(src),
  })
  say('已拷贝到 ' + linkPath)
} else {
  try {
    fs.symlinkSync(HERE, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    say('已建目录链接：' + linkPath + ' → ' + HERE)
  } catch (err) {
    console.error('✗ 建链接失败：' + err.message)
    console.error('  退回拷贝方式再试：node install.mjs --copy')
    process.exit(1)
  }
}

console.log('')
console.log('✅ 装好了。' + (willAppendBundle ? '已把 bundle 追加到列表末尾。' : '（本来就在 bundle 列表里，只补了依赖与链接。）'))
console.log('   生效方式（实测）：改 profile manifest 的 bundles 列表会触发 HMR 重新组合，')
console.log('   宿主侧当场就挂上；浏览器侧**刷新一次页面**即可。只有替换已加载过的包代码才需要重启。')
console.log('   装上之后你应该看到：')
console.log('   · 输入框工具条左侧多一个「需求清单」按钮，点开就是清单')
console.log('   · agent 多出 4 个 prompt_lens_* 工具（它能自己改这张清单）')
console.log('   清单文件：' + path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'prompt-lens', 'form.json'))
console.log('   自检：node tools/doctor.mjs')
