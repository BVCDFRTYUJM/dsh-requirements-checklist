#!/usr/bin/env node
/**
 * 把 default-form.json 同步进 client.js 的内联 DEFAULT_FORM。
 *
 * 为什么要这一步：client.js 是**手写的浏览器 bundle**，它不能 import 本地文件
 * （浏览器侧只有 `require('react')` 一张模块表），所以默认清单必须内联一份。
 * 但「默认清单」是这张表单的唯一真相，不能在两个文件里各写一份靠人肉保持同步 ——
 * 所以真相只有 default-form.json 一份，client.js 里那段是**生成物**。
 *
 * 用法：
 *   node tools/sync-defaults.mjs           # 就地重写 client.js 的生成段
 *   node tools/sync-defaults.mjs --check   # 只检查是否需要同步（CI/提交前用），不同步就退出码 1
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const FORM_FILE = path.join(ROOT, 'default-form.json')
const CLIENT_FILE = path.join(ROOT, 'client.js')

const BEGIN = '    // ─── BEGIN GENERATED: DEFAULT_FORM（由 tools/sync-defaults.mjs 从 default-form.json 生成，别手改）───'
const END = '    // ─── END GENERATED: DEFAULT_FORM ───'

const checkOnly = process.argv.includes('--check')

const raw = JSON.parse(fs.readFileSync(FORM_FILE, 'utf8'))

/**
 * 只把客户端真正用到的字段内联进去。
 * `options` 原样保留：默认清单里是纯字符串，agent 写进来的才是 {label,note,recommended}，
 * 客户端两边都认（optionOf），所以这里不强行统一，免得生成段变成一坨对象。
 */
const compact = {
  version: raw.version ?? 2,
  updatedAt: raw.updatedAt ?? '2026-01-01T00:00:00.000Z',
  groups: Array.isArray(raw.groups) ? raw.groups : [],
  step: null,
  workspace: { path: '', title: '' },
  items: (Array.isArray(raw.items) ? raw.items : []).map((item) => ({
    id: item.id,
    group: item.group,
    type: item.type,
    question: item.question,
    hint: item.hint ?? '',
    example: item.example ?? '',
    options: Array.isArray(item.options) ? item.options : [],
    required: item.required === true,
    order: Number.isFinite(item.order) ? item.order : 0,
    source: 'base',
  })),
  lastSubmission: null,
}

/** JS 单引号字面量（文件是手写 JS 风格，生成段也照这个风格排）。 */
function q(value) {
  return "'" + String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'"
}

/** 选项可能是字符串，也可能是 {label,note,recommended}；两种都排成字面量。 */
function qOptions(list) {
  return '[' + list
    .map((option) => {
      if (typeof option === 'string') return q(option)
      if (!option || typeof option !== 'object') return q(String(option))
      const parts = ['label: ' + q(option.label ?? option.text ?? '')]
      if (option.note) parts.push('note: ' + q(option.note))
      if (option.recommended === true) parts.push('recommended: true')
      return '{ ' + parts.join(', ') + ' }'
    })
    .join(', ') + ']'
}

/**
 * 一条问题一行。生成物要 diff 友好：改一条问题只改动一行，
 * 而不是让整段 JSON 的缩进跟着抖。行会长一些，但它是生成物，没人手改。
 */
function itemLine(item) {
  const parts = [
    'id: ' + q(item.id),
    'group: ' + q(item.group),
    'type: ' + q(item.type),
    'required: ' + (item.required ? 'true' : 'false'),
    'order: ' + item.order,
    'question: ' + q(item.question),
    'hint: ' + q(item.hint || ''),
    'example: ' + q(item.example || ''),
    'options: ' + qOptions(item.options || []),
    'source: ' + q(item.source || 'base'),
  ]
  return '        { ' + parts.join(', ') + ' },'
}

const block = [
  BEGIN,
  '    var DEFAULT_FORM = {',
  '      version: ' + compact.version + ',',
  '      updatedAt: ' + q(compact.updatedAt) + ',',
  '      groups: ' + qOptions(compact.groups) + ',',
  '      step: null,',
  "      workspace: { path: '', title: '' },",
  '      items: [',
  ...compact.items.map(itemLine),
  '      ],',
  '      lastSubmission: null,',
  '    }',
  END,
].join('\n')

const source = fs.readFileSync(CLIENT_FILE, 'utf8')
const beginAt = source.indexOf(BEGIN)
const endAt = source.indexOf(END)
if (beginAt < 0 || endAt < 0 || endAt < beginAt) {
  console.error('✗ client.js 里找不到生成段标记。标记必须原样保留：')
  console.error('  ' + BEGIN.trim())
  console.error('  ' + END.trim())
  process.exit(1)
}

const next = source.slice(0, beginAt) + block + source.slice(endAt + END.length)

if (next === source) {
  console.log('✓ client.js 的默认清单已是最新（' + compact.items.length + ' 条 / ' + compact.groups.length + ' 组）')
  process.exit(0)
}

if (checkOnly) {
  console.error('✗ client.js 的默认清单和 default-form.json 不一致，跑一下：node tools/sync-defaults.mjs')
  process.exit(1)
}

fs.writeFileSync(CLIENT_FILE, next, 'utf8')
console.log('✓ 已把 ' + compact.items.length + ' 条 / ' + compact.groups.length + ' 组默认清单写进 client.js')
