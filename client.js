/**
 * dsh-prompt-lens —— 客户端半边（浏览器 bundle）。
 *
 * 手写、零打包器、只 `require("react")`。包装格式照本机已在跑的
 * dsh-canvas-lms / dsh-approval-gate / dsh-blender-plugin 逐字对齐：
 *   window.__ModuleLoader__.load({ id, factory: (require) => { … return module.exports } })
 *
 * 两块 UI，都挂在对话输入框周围已验证过的槽位上：
 *   ① 「需求清单」按钮 —— conversation.input.left（输入框工具条左侧，会话作用域）
 *   ② 清单弹层       —— conversation.input.overlay（输入框卡片内浮动层，宿主自己的
 *      斜杠菜单 / 命令弹窗 / 反馈对话框都住这儿，所以定位、层级、主题都是现成的）
 *
 * 三个细节决定了这东西好不好用：
 *   - **每个对话一份表**：请求带 `?session=<id>`，宿主直接拿它当桶名（工作区只做兜底）；
 *     作答草稿和「看过哪一版」也按对话分开存，换个对话不会串味 ——
 *     同一个工作区里开两个对话，两张表互不覆盖。
 *   - **选项是竖排行**，不是横排小胶囊 —— 照宿主自带选择题（QuestionComposer）的格式：
 *     单选是编号方块、多选是勾选方块，一行一个，能带一段「为什么推荐它」的推断。
 *   - **顶上有一条「这一步」**：agent 每轮写的目的会显示在最前面，告诉你这张表是为哪一步铺的路。
 *
 * 纪律：
 *   - 不得 `import`/`export`、不得顶层 await、不得 require Node 内置模块；
 *   - 宿主没起来（路由 404）→ 退回 bundle 内联的默认清单，并**明说** agent 暂时看不到你的改动；
 *   - 任何 fetch 失败都不抛、不白屏，只落成一行可读状态；
 *   - 点「生成提示词」只填草稿，**绝不自动发送**。
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-lens',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var React = require('react')
    var h = React.createElement

    /** 宿主侧路由前缀（必须与 index.js 的 ROUTE_PREFIX 一致）。 */
    var API = '/api/prompt-lens'
    /** 作答草稿的本地键前缀（真正用的键后面拼会话 id，没有才拼工作区路径）。 */
    var LS_ANSWERS = 'dsh-prompt-lens:answers:v2'
    /** 「其他补充」那行字的本地草稿（同样是每个对话一条）。 */
    var LS_EXTRA = 'dsh-prompt-lens:extra:v1'

    /** 上一次见过的清单版本（同样是每个对话一条）：用来提示「agent 改过清单了」。 */
    var LS_SEEN = 'dsh-prompt-lens:seen:v2'

    // ─── BEGIN GENERATED: DEFAULT_FORM（由 tools/sync-defaults.mjs 从 default-form.json 生成，别手改）───
    var DEFAULT_FORM = {
      version: 2,
      updatedAt: '2026-12-03T21:38:53.324Z',
      groups: ['精度与验收'],
      step: null,
      workspace: { path: '', title: '' },
      items: [
        { id: 'must_not', group: '精度与验收', type: 'text', required: false, order: 10, question: '不许碰什么 / 必须兼容什么', hint: '写一条省一轮返工：不许动的文件、不许加的依赖、不许改的行为、必须兼容的旧版本', example: '例：别动 migrations/、别引入 lodash、别改公开 API 签名、必须兼容 Chrome 100', options: [], source: 'base' },
      ],
      lastSubmission: null,
    }
    // ─── END GENERATED: DEFAULT_FORM ───

    // ────────────────────────────── 样式 ──────────────────────────────
    // 只用宿主主题 token（--dsw-alias-* / --dsw-specific-*），换主题自动跟随；字面颜色一个都没有。
    var CSS = [
      // ① 工具条里的按钮（跟宿主的 26px 控件同高，但字更实）
      '.pl-trigger{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:27px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:25px;cursor:pointer;white-space:nowrap;flex:none}',
      '.pl-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pl-trigger[data-open="1"]{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-primary)}',
      '.pl-trigger svg{width:15px;height:15px;flex:none;display:block}',
      '.pl-trigger-count{box-sizing:border-box;min-width:17px;height:17px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary);font-size:11px;line-height:17px;text-align:center;font-variant-numeric:tabular-nums}',
      '.pl-trigger-dot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-error-primary);flex:none}',

      // ② 弹层本体：贴着输入框卡片上沿往上长（与宿主 PopupSelectView 同一定位口径）
      '.pl-panel{box-sizing:border-box;position:absolute;bottom:calc(100% + 6px);left:0;right:0;z-index:120;display:flex;flex-direction:column;max-height:min(74vh,660px);border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent);overflow:hidden;color:var(--dsw-alias-label-primary)}',
      '.pl-head{flex:none;display:flex;align-items:flex-start;gap:10px;padding:14px 0 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.pl-head-main{flex:1 1 auto;min-width:0}',
      '.pl-title{font-size:16px;font-weight:600;line-height:24px;letter-spacing:.2px}',
      '.pl-sub{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);margin-top:3px}',
      '.pl-where{display:inline-flex;align-items:center;gap:5px;margin-top:6px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:18px;max-width:100%}',
      '.pl-where b{font-weight:600;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pl-icon-btn{flex:none;box-sizing:border-box;width:28px;height:28px;padding:0;border:none;border-radius:9px;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:18px;line-height:26px;cursor:pointer}',
      '.pl-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pl-banner{flex:none;margin:10px 0 0;padding:9px 12px;border-radius:11px;font-size:13px;line-height:20px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}',
      '.pl-banner-err{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}',
      '.pl-banner-ok{border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',

      // ③ 「这一步」条：agent 每轮写的目的，永远排在最前面
      '.pl-step{flex:none;margin:10px 0 0;padding:11px 13px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}',
      '.pl-step-eyebrow{display:flex;align-items:center;gap:6px;font-size:11px;line-height:16px;letter-spacing:.5px;color:var(--dsw-alias-label-tertiary)}',
      '.pl-step-dot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-success-primary);flex:none}',
      '.pl-step-title{font-size:14.5px;font-weight:600;line-height:22px;margin-top:3px}',
      '.pl-step-purpose{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);margin-top:3px}',
      '.pl-step-empty{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary)}',

      // ④ 引导条
      '.pl-guide{flex:none;margin:10px 0 0;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      '.pl-guide-row{display:flex;gap:8px;align-items:flex-start;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.pl-guide-row+.pl-guide-row{margin-top:5px}',
      '.pl-guide-n{flex:none;box-sizing:border-box;min-width:18px;height:18px;margin-top:1px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary);font-size:11px;font-weight:600;line-height:18px;text-align:center}',
      '.pl-guide-text{flex:1 1 auto;min-width:0}',
      '.pl-guide-agent{margin-top:9px;padding-top:9px;border-top:1px dashed var(--dsw-alias-border-l1);display:flex;gap:8px;align-items:flex-start;font-size:13px;line-height:21px;color:var(--dsw-alias-label-primary)}',
      '.pl-guide-agent-b{flex:none;font-size:15px;line-height:21px}',
      '.pl-guide-agent b{font-weight:600;color:var(--dsw-alias-state-success-primary)}',
      '.pl-guide-agent kbd{font:inherit;font-size:12.5px;padding:1px 5px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);white-space:nowrap}',

      // ⑤ 清单主体：滚动区把「这一步 + 引导 + 题目」一起装进去，
      //    头（标题/刷新/关闭）与底栏（进度/生成）钉在外面 —— 否则这一步一长，题目就被挤出视口。
      '.pl-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 16px 16px}',
      '.pl-body{flex:none;padding:6px 0 0}',
      '.pl-coverage{margin:4px 0 2px}',
      '.pl-coverage-miss{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);margin-bottom:4px}',
      '.pl-extra{margin-top:0;padding:6px 9px;font-size:12.5px;line-height:19px;min-height:32px}',
      '.pl-group{margin-top:14px}',
      '.pl-group-title{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:6px;padding:6px 0 5px;background:var(--dsw-alias-bg-layer-1);font-size:12.5px;font-weight:600;line-height:18px;letter-spacing:.6px;color:var(--dsw-alias-label-secondary)}',
      '.pl-group-tag{font-size:10.5px;font-weight:600;letter-spacing:.3px;padding:0 6px;border-radius:5px;line-height:17px;background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}',
      '.pl-item{padding:12px 0 10px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.pl-item:first-of-type{border-top:none}',
      '.pl-item-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
      '.pl-q{font-size:15px;line-height:23px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.pl-badge{box-sizing:border-box;height:18px;padding:0 7px;border-radius:6px;font-size:11px;line-height:18px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.pl-badge-req{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}',
      '.pl-hint{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);margin-top:3px;word-break:break-word}',
      '.pl-meta{display:flex;gap:6px;align-items:flex-start;margin-top:5px;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary);word-break:break-word}',
      '.pl-meta-k{flex:none;font-weight:600;color:var(--dsw-alias-label-secondary)}',

      // ⑥ 选项行：照宿主 QuestionComposer 的格式（编号 / 勾选方块 + 标签 + 推荐徽标 + 推断）
      '.pl-options{display:flex;flex-direction:column;gap:2px;margin-top:9px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:3px}',
      '.pl-option{box-sizing:border-box;display:flex;align-items:flex-start;gap:9px;width:100%;min-height:42px;padding:8px 11px 8px 8px;border:1px solid transparent;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s,border-color .12s}',
      '.pl-option:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.pl-option[data-on="1"]{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}',
      '.pl-option-num{flex:0 0 20px;width:20px;height:20px;margin-top:2px;border-radius:5px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px;display:grid;place-items:center}',
      '.pl-option[data-on="1"] .pl-option-num{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-layer-1))}',
      '.pl-option-box{flex:0 0 20px;width:20px;height:20px;margin-top:2px;display:grid;place-items:center}',
      '.pl-option-box::before{content:"";grid-area:1/1;width:14px;height:14px;border:.5px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));border-radius:4px;transition:background-color .12s,border-color .12s}',
      '.pl-option[data-on="1"] .pl-option-box::before{border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-label-primary)}',
      '.pl-option-box svg{grid-area:1/1;width:11px;height:11px;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-layer-1))}',
      '.pl-option-copy{flex:1 1 auto;min-width:0}',
      '.pl-option-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 7px}',
      '.pl-option-label{font-size:14px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}',
      '.pl-option-badge{border-radius:5px;background:var(--dsw-specific-sidebar-nav-item-active-accent,var(--dsw-alias-state-success-tertiary));color:var(--dsw-alias-button-info-fill,var(--dsw-alias-state-success-primary));padding:0 5px;font-size:11px;font-weight:600;line-height:18px;white-space:nowrap}',
      '.pl-option-branch{margin-left:2px;padding:0 5px;border-radius:5px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:17px;white-space:nowrap}',
      '.pl-option[data-on="1"] .pl-option-branch{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}',
      '.pl-option-note{display:block;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary);margin-top:1px;word-break:break-word}',
      '.pl-option-other{cursor:default}',
      '.pl-option-other:hover{background:transparent}',
      '.pl-option-other .pl-option-label{font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.pl-other-input{margin-top:6px;min-height:34px;padding:6px 9px;font-size:13px;line-height:19px}',      '.pl-option-slot{display:block}',
      '.pl-branch{margin:2px 0 8px 21px;padding:2px 0 2px 11px;border-left:2px solid var(--dsw-alias-state-success-tertiary)}',
      '.pl-branch .pl-item{border-top:none;padding:6px 0 4px}',
      '.pl-branch .pl-q{font-size:13.5px;line-height:20px}',
      '.pl-branch .pl-options{margin-top:7px}',
      '.pl-branch .pl-option{min-height:36px;padding:6px 10px 6px 8px}',
      '.pl-input{box-sizing:border-box;display:block;width:100%;margin-top:9px;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px;line-height:21px;resize:vertical;min-height:42px}',
      '.pl-input:focus{outline:none;border-color:var(--dsw-alias-state-success-primary)}',
      '.pl-input::placeholder{color:var(--dsw-alias-label-caption)}',

      // ⑦ 底栏
      '.pl-foot{flex:none;display:flex;align-items:center;gap:10px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
      '.pl-progress{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.pl-acts{flex:none;display:flex;gap:7px;align-items:center}',
      '.pl-btn{box-sizing:border-box;height:32px;padding:0 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:30px;cursor:pointer;white-space:nowrap}',
      '.pl-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pl-btn:disabled{opacity:.5;cursor:default}',
      '.pl-btn-primary{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);font-weight:600}',
      '.pl-btn-primary:hover{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}',
      '.pl-empty{padding:26px 8px;text-align:center;font-size:13px;line-height:21px;color:var(--dsw-alias-label-tertiary)}',
    ].join('\n')

    // ────────────────────────────── 小工具 ──────────────────────────────

    /** 发一个宿主路由请求；失败抛 Error（消息可直接显示给用户）。 */
    async function api(path, options) {
      var opt = options || {}
      var init = { method: opt.method || 'GET', headers: {} }
      if (opt.body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(opt.body)
      }
      var url = API + path
      if (store.sessionId) url += (path.indexOf('?') >= 0 ? '&' : '?') + 'session=' + encodeURIComponent(store.sessionId)
      var res = await fetch(url, init)
      var text = ''
      try {
        text = await res.text()
      } catch (e) {
        text = ''
      }
      var json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch (e) {
        json = null
      }
      if (!res.ok) {
        var msg = (json && (json.error || json.hint)) || 'HTTP ' + res.status
        throw new Error(msg)
      }
      if (json === null) throw new Error('宿主没有返回 JSON（prompt-lens 路由可能未就绪）')
      return json
    }

    function hasValue(value) {
      if (Array.isArray(value)) return value.length > 0
      return !!(value && String(value).trim())
    }

    function valueText(value) {
      if (Array.isArray(value)) return value.join('、')
      return String(value == null ? '' : value).trim()
    }

    function byOrder(a, b) {
      return (a.order || 0) - (b.order || 0)
    }

    /**
     * 选项在线上可以是字符串（旧数据 / 内联默认清单），也可以是
     * `{ label, note, recommended }`（agent 写进来的、带推断的）。统一成后者。
     */
    function optionOf(raw) {
      if (typeof raw === 'string' || typeof raw === 'number') {
        var text = String(raw)
        var suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
        var recommended = suffix.test(text)
        var bare = text.replace(suffix, '').trim()
        if (!bare) return null
        return { label: bare, note: '', recommended: recommended, followUps: [] }
      }
      if (!raw || typeof raw !== 'object') return null
      var label = String(raw.label == null ? raw.text || '' : raw.label).trim()
      if (!label) return null
      var parsed = optionOf(label)
      return {
        label: parsed.label,
        note: String(raw.note == null ? raw.description || raw.inference || raw.reason || '' : raw.note).trim(),
        recommended: raw.recommended === true || parsed.recommended,
        // 分支题：选了这一项才出现的后续问题（宿主那边已经收敛过，这里原样带下去）
        followUps: Array.isArray(raw.followUps) ? raw.followUps : [],
      }
    }

    function optionsOf(item) {
      var list = (item && item.options) || []
      var out = []
      for (var i = 0; i < list.length; i += 1) {
        var option = optionOf(list[i])
        if (option) out.push(option)
      }
      return out
    }

    /** 「其他」行的标签，以及它的存储前缀 —— 带前缀才能和「选项被删掉的旧答案」区分开。 */
    var OTHER_LABEL = '其他（自己填）'
    var OTHER_TAG = '其他：'

    /** 用户自己写的那段（存在值里的样子是 `其他：xxx`）。没写就是空串。 */
    function customTextOf(item, value) {
      if (item.type === 'multi') {
        if (!Array.isArray(value)) return ''
        var tagged = value.filter(function (entry) {
          return typeof entry === 'string' && entry.indexOf(OTHER_TAG) === 0
        })
        return tagged.length > 0 ? String(tagged[tagged.length - 1]).slice(OTHER_TAG.length) : ''
      }
      return typeof value === 'string' && value.indexOf(OTHER_TAG) === 0 ? value.slice(OTHER_TAG.length) : ''
    }

    /** 把输入框里的字合并回答案：single 直接顶替，multi 只替换那一条「其他」。 */
    function withOther(item, value, text) {
      var clean = String(text == null ? '' : text).replace(/^\s+/, '')
      var tagged = clean.trim() ? OTHER_TAG + clean : ''
      if (item.type === 'multi') {
        var list = (Array.isArray(value) ? value : []).filter(function (entry) {
          return !(typeof entry === 'string' && entry.indexOf(OTHER_TAG) === 0)
        })
        if (tagged) list.push(tagged)
        return list
      }
      return tagged
    }

    function itemsOfGroup(form, group) {
      return ((form && form.items) || [])
        .filter(function (item) {
          return item.group === group
        })
        .slice()
        .sort(byOrder)
    }

    /** 组的显示顺序：先用 form.groups，再补上 items 里出现但没声明的。 */
    function orderedGroups(form) {
      var out = []
      var declared = (form && form.groups) || []
      for (var i = 0; i < declared.length; i += 1) {
        if (itemsOfGroup(form, declared[i]).length > 0 && out.indexOf(declared[i]) < 0) out.push(declared[i])
      }
      var items = (form && form.items) || []
      for (var j = 0; j < items.length; j += 1) {
        if (out.indexOf(items[j].group) < 0) out.push(items[j].group)
      }
      return out
    }

    /** 分支最多几层（和 store 的 MAX_BRANCH_DEPTH 一致）。 */
    var MAX_BRANCH_DEPTH = 5

    /** 一个选项此刻是不是「选中/勾上」了。 */
    function optionIsOn(item, value, label) {
      if (item.type === 'multi') return Array.isArray(value) && value.indexOf(label) >= 0
      return value === label
    }

    /** 树里所有的题（含所有分支，不管选没选）—— 清理旧答案用。 */
    function allItems(form) {
      var out = []
      function walk(list, depth) {
        for (var i = 0; i < list.length; i += 1) {
          var item = list[i]
          if (!item || typeof item !== 'object') continue
          out.push(item)
          if (depth + 1 >= MAX_BRANCH_DEPTH) continue
          var opts = optionsOf(item)
          for (var j = 0; j < opts.length; j += 1) {
            if (opts[j].followUps && opts[j].followUps.length > 0) walk(opts[j].followUps, depth + 1)
          }
        }
      }
      walk((form && form.items) || [], 0)
      return out
    }

    /**
     * 此刻「看得见」的题：顶层题 + 已选中选项底下的分支题。
     * 统计、必填、生成提示词都只认这一份 —— 没选的分支不该混进提示词。
     */
    function visibleItems(form, answers) {
      var out = []
      function walk(list, depth) {
        for (var i = 0; i < list.length; i += 1) {
          var item = list[i]
          if (!item || typeof item !== 'object') continue
          out.push(item)
          if (depth + 1 >= MAX_BRANCH_DEPTH) continue
          if (item.type !== 'single' && item.type !== 'multi') continue
          var value = (answers || {})[item.id]
          var opts = optionsOf(item)
          for (var j = 0; j < opts.length; j += 1) {
            if (!optionIsOn(item, value, opts[j].label)) continue
            if (opts[j].followUps && opts[j].followUps.length > 0) walk(opts[j].followUps, depth + 1)
          }
        }
      }
      walk((form && form.items) || [], 0)
      return out
    }

    function answeredCount(form, answers) {
      var items = visibleItems(form, answers)
      var n = 0
      for (var i = 0; i < items.length; i += 1) if (hasValue(answers[items[i].id])) n += 1
      return n
    }

    function missingRequired(form, answers) {
      var list = visibleItems(form, answers)
      var out = []
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].required && !hasValue(answers[list[i].id])) out.push(list[i].question)
      }
      return out
    }

    /**
     * 把「清单 + 作答」拼成一段可以直接发出去的提示词。
     * 空着的题不出现；空清单返回空串（调用方据此提示"还没填"）。
     * 「这一步的目的」会作为开头，因为它是这段需求存在的理由。
     */
    function buildPrompt(form, answers, options) {
      if (!form || !form.items || form.items.length === 0) return ''
      var head = []
      if (form.step && form.step.purpose) {
        head.push('这次这一步的目的：' + (form.step.title ? form.step.title + ' —— ' : '') + form.step.purpose)
      }
      var groups = orderedGroups(form)
      var visible = visibleItems(form, answers)
      var blocks = []
      for (var i = 0; i < groups.length; i += 1) {
        var list = visible.filter(function (entry) {
          return entry.group === groups[i]
        })
        var lines = []
        for (var j = 0; j < list.length; j += 1) {
          var item = list[j]
          if (!hasValue(answers[item.id])) continue
          var text = valueText(answers[item.id]).replace(/\r\n/g, '\n')
          lines.push('- ' + item.question + '：' + text.replace(/\n/g, '\n  '))
        }
        if (lines.length > 0) blocks.push('### ' + groups[i] + '\n' + lines.join('\n'))
      }
      var extra = String((options && options.extraNote) || '').trim()
      if (extra) blocks.push('### 其他补充\n- ' + extra.replace(/\r\n/g, '\n').replace(/\n/g, '\n  '))
      if (blocks.length === 0 && head.length === 0) return ''
      var out = ['请按下面的需求清单执行：', '']
      if (head.length > 0) out.push(head[0], '')
      if (blocks.length > 0) out.push(blocks.join('\n\n'), '')
      return out.join('\n')
    }

    /** 只保留 form 里还有的题目的作答（清单被 agent 改过之后别带上孤儿答案）。 */
    function pruneAnswers(answers, form) {
      var keep = {}
      var items = allItems(form)
      for (var i = 0; i < items.length; i += 1) {
        var id = items[i].id
        var value = answers[id]
        if (value === undefined || value === null) continue
        if (Array.isArray(value)) {
          // 选项被删掉之后，存着的旧选项也一并清掉，免得生成出已经不存在的选项。
          var allowed = optionsOf(items[i]).map(function (option) {
            return option.label
          })
          var next = value.filter(function (entry) {
            var text = String(entry)
            if (!text.trim()) return false
            // 带「其他：」前缀的是用户自己写的，不算旧选项，留着
            if (text.indexOf(OTHER_TAG) === 0) return true
            return allowed.length === 0 || allowed.indexOf(text) >= 0
          })
          if (next.length > 0) keep[id] = next
        } else {
          var text = String(value)
          if (text.trim()) keep[id] = text
        }
      }
      return keep
    }

    function readLS(key, fallback) {
      try {
        var raw = window.localStorage.getItem(key)
        if (!raw) return fallback
        var value = JSON.parse(raw)
        return value === null || value === undefined ? fallback : value
      } catch (e) {
        return fallback
      }
    }

    function writeLS(key, value) {
      try {
        window.localStorage.setItem(key, JSON.stringify(value))
        return true
      } catch (e) {
        return false
      }
    }

    /**
     * 一份表的本地身份：**对话优先**（每个对话一份表），没有会话 id 才退回工作区。
     * 作答草稿和「看过哪一版」都按它分键 —— 否则同一工作区的两个对话会互相覆盖。
     */
    function listKey(form) {
      var session = form && form.session && form.session.id ? 'session:' + form.session.id : ''
      var ws = form && form.workspace && form.workspace.path ? form.workspace.path : 'no-workspace'
      return session || ws
    }

    /** 作答按对话分开存：换个对话不串味。 */
    function answersKey(form) {
      return LS_ANSWERS + ':' + listKey(form)
    }

    /** 把文本塞进输入框；拿不到编辑接口就退回剪贴板。 */
    async function putIntoComposer(props, text) {
      var p = props || {}
      var action = p.inputActions || null
      if (action && typeof action.insertText === 'function') {
        try {
          var cursor = typeof action.captureInsertion === 'function' ? action.captureInsertion() : undefined
          var ok = action.insertText(text, cursor)
          if (ok !== false) return 'inserted'
        } catch (e) {
          /* 落回剪贴板 */
        }
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return 'copied'
        }
      } catch (e) {
        /* 落到下面 manual */
      }
      return 'manual'
    }

    var TYPE_LABEL = { single: '单选', multi: '多选', text: '问答' }

    // ────────────────────────────── 共享状态 ──────────────────────────────

    var store = {
      open: false,
      loading: false,
      loaded: false,
      /** 'host' = 从宿主读到的清单；'fallback' = 宿主没起来，用 bundle 内联的默认清单。 */
      source: 'none',
      form: null,
      error: '',
      notice: '',
      noticeKind: 'ok',
      /** 必填没填满时，第二次点才真的插入（第一次只提示，避免死路）。 */
      armed: false,
      answers: {},
      inserting: false,
      /** 宿主算好的六面覆盖情况（可能没有）。 */
      coverage: null,
      /** 「其他补充」那行字：缺哪面就写在这儿，会一起带进提示词。 */
      extraNote: '',
      /** 当前会话 id —— 请求带上它，宿主才能解析出工作区。 */
      sessionId: '',
    }

    var listeners = []

    function notify() {
      for (var i = 0; i < listeners.length; i += 1) {
        try {
          listeners[i]()
        } catch (e) {
          /* 单个订阅者出错不该拖垮其他组件 */
        }
      }
    }

    function patchStore(next) {
      for (var key in next) {
        if (Object.prototype.hasOwnProperty.call(next, key)) store[key] = next[key]
      }
      notify()
    }

    function setNotice(text, kind) {
      patchStore({ notice: text || '', noticeKind: kind || 'ok' })
    }

    function useStore() {
      var pair = React.useReducer(function (n) {
        return n + 1
      }, 0)
      var force = pair[1]
      React.useEffect(function () {
        listeners.push(force)
        return function () {
          var at = listeners.indexOf(force)
          if (at >= 0) listeners.splice(at, 1)
        }
      }, [])
      return store
    }

    function setAnswer(id, value) {
      var next = {}
      for (var key in store.answers) {
        if (Object.prototype.hasOwnProperty.call(store.answers, key)) next[key] = store.answers[key]
      }
      if (!hasValue(value)) delete next[id]
      else next[id] = value
      store.answers = next
      store.armed = false
      writeLS(answersKey(store.form), next)
      notify()
    }

    function clearAnswers() {
      store.answers = {}
      store.armed = false
      writeLS(answersKey(store.form), {})
      setNotice('已清空这份清单的作答。', 'ok')
    }

    /** 拉清单。宿主不通就退回内联默认清单并明说来由。 */
    async function loadForm(options) {
      var force = options && options.force
      if (store.loading) return
      patchStore({ loading: true, error: '' })
      try {
        var data = await api('/form')
        var form = data && data.form ? data.form : null
        if (!form || !Array.isArray(form.items)) throw new Error('宿主返回的清单不是合法结构')
        var answers = pruneAnswers(readLS(answersKey(form), {}), form)
        var seenKey = LS_SEEN + ':' + listKey(form)
        var seen = readLS(seenKey, '')
        var changed = !force && seen && form.updatedAt && seen !== form.updatedAt
        writeLS(seenKey, form.updatedAt || '')
        writeLS(answersKey(form), answers)
        var extraKey = LS_EXTRA + ':' + listKey(form)
        patchStore({
          form: form,
          source: 'host',
          loaded: true,
          loading: false,
          answers: answers,
          armed: false,
          coverage: data.coverage || null,
          extraNote: String(readLS(extraKey, '') || ''),
        })
        if (changed) {
          var stepNote = form.step && form.step.purpose ? '（这一步：' + form.step.purpose + '）' : ''
          setNotice('agent 刚改过这张表 ' + stepNote + ' —— 看看有没有新题要答。', 'ok')
        } else if (data.warnings && data.warnings.length > 0) {
          setNotice('清单有 ' + data.warnings.length + ' 处已自动修正：' + data.warnings.join('；'), 'ok')
        }
      } catch (err) {
        var fallback = DEFAULT_FORM
        var saved = pruneAnswers(readLS(answersKey(fallback), {}), fallback)
        patchStore({
          form: fallback,
          source: 'fallback',
          loaded: true,
          loading: false,
          answers: saved,
          armed: false,
          error:
            '宿主插件没应答（' + ((err && err.message) || String(err)) + '）。'
            + '现在用的是插件内置的默认清单：勾选和填答仍然能生成提示词，但 agent 看不到你对清单的改动。',
        })
      }
    }

    function openPanel() {
      patchStore({ open: true, notice: '', error: '', armed: false })
      loadForm({ force: false })
    }

    function closePanel() {
      patchStore({ open: false, armed: false })
    }

    function togglePanel() {
      if (store.open) closePanel()
      else openPanel()
    }

    // ────────────────────────────── 组件 ──────────────────────────────

    function IconList() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M5.5 4.2 6.9 5.6 9.6 2.9',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M5.5 9.2 6.9 10.6 9.6 7.9',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M11.6 4.2H13M11.6 9.2H13', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round' }),
        h('circle', { cx: '8', cy: '8', r: '6.4', stroke: 'currentColor', strokeWidth: '1.1', opacity: '.45' }),
      )
    }

    function IconCheck() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3.2 8.4 6.2 11.4 12.8 4.8',
          stroke: 'currentColor',
          strokeWidth: '2',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /** 按钮：住在输入框工具条左侧。 */
    function Trigger(props) {
      var state = useStore()
      var sessionId = props && props.sessionId ? props.sessionId : ''
      React.useEffect(
        function () {
          if (sessionId && store.sessionId !== sessionId) patchStore({ sessionId: sessionId })
        },
        [sessionId],
      )
      var count = state.form ? answeredCount(state.form, state.answers) : Object.keys(state.answers || {}).length
      return h(
        'button',
        {
          type: 'button',
          className: 'pl-trigger',
          'data-pl-root': '1',
          'data-open': state.open ? '1' : '0',
          title: '需求清单（每个工作区一份）：答几句再发，我就少猜几轮。题目本身可以让 agent 改。',
          'aria-label': '打开需求清单',
          'aria-expanded': state.open ? 'true' : 'false',
          onClick: togglePanel,
        },
        h(IconList, null),
        h('span', null, '需求清单'),
        count > 0 ? h('span', { className: 'pl-trigger-count' }, String(count)) : null,
        state.source === 'fallback' && state.loaded ? h('span', { className: 'pl-trigger-dot', title: '宿主插件没应答' }) : null,
      )
    }

    /** 一行选项：照宿主自带选择题的格式（编号 / 勾选方块 + 标签 + 推荐徽标 + 推断）。 */
    function OptionRow(props) {
      var item = props.item
      var option = props.option
      var index = props.index
      var selected = props.selected
      var multi = item.type === 'multi'
      return h(
        'button',
        {
          type: 'button',
          className: 'pl-option',
          'data-on': selected ? '1' : '0',
          role: multi ? 'checkbox' : 'radio',
          'aria-checked': selected ? 'true' : 'false',
          'aria-label': option.label,
          onClick: function () {
            props.onToggle()
          },
        },
        multi
          ? h('span', { className: 'pl-option-box', 'aria-hidden': 'true' }, selected ? h(IconCheck, null) : null)
          : h('span', { className: 'pl-option-num', 'aria-hidden': 'true' }, String(index + 1)),
        h(
          'span',
          { className: 'pl-option-copy' },
          h(
            'span',
            { className: 'pl-option-line' },
            h('span', { className: 'pl-option-label' }, option.label),
            option.recommended ? h('span', { className: 'pl-option-badge' }, '推荐') : null,
            option.followUps && option.followUps.length > 0
              ? h(
                  'span',
                  { className: 'pl-option-branch' },
                  selected ? '下面 ' + option.followUps.length + ' 个细节' : '选它再定 ' + option.followUps.length + ' 件事',
                )
              : null,
          ),
          option.note ? h('span', { className: 'pl-option-note' }, option.note) : null,
        ),
      )
    }

    function Item(props) {
      var item = props.item
      var value = props.value
      var control
      if (item.type === 'single' || item.type === 'multi') {
        var options = optionsOf(item)
        control = h(
          'div',
          { className: 'pl-options', role: item.type === 'multi' ? 'group' : 'radiogroup' },
          options.map(function (option, index) {
            var selected = item.type === 'single' ? value === option.label : Array.isArray(value) && value.indexOf(option.label) >= 0
            var row = h(OptionRow, {
              item: item,
              option: option,
              index: index,
              selected: selected,
              onToggle: function () {
                if (item.type === 'single') {
                  props.onChange(value === option.label ? '' : option.label)
                  return
                }
                var list = Array.isArray(value) ? value.slice() : []
                var at = list.indexOf(option.label)
                if (at >= 0) list.splice(at, 1)
                else list.push(option.label)
                props.onChange(list)
              },
            })
            // 选中了这一项、而且它底下挂了分支题 → 就在这一行下面展开（没选的不出现）
            var kids = selected && option.followUps && option.followUps.length > 0 ? option.followUps : []
            if (kids.length === 0) return h('div', { className: 'pl-option-slot', key: option.label }, row)
            return h(
              'div',
              { className: 'pl-option-slot pl-option-slot-on', key: option.label },
              row,
              h(
                'div',
                { className: 'pl-branch' },
                kids.map(function (kid) {
                  var answers = props.answers || {}
                  return h(Item, {
                    key: kid.id,
                    item: kid,
                    value: answers[kid.id],
                    depth: (props.depth || 0) + 1,
                    answers: props.answers,
                    onAnswer: props.onAnswer,
                    onChange: function (next) {
                      if (props.onAnswer) props.onAnswer(kid.id, next)
                    },
                  })
                }),
              ),
            )
          }),
          // 选项之外的答案：每道选择题末尾都有一条，选中/有字就高亮，写进去会一起带进提示词。
          h(
            'div',
            { className: 'pl-option pl-option-other', 'data-on': customTextOf(item, value) ? '1' : '0' },
            item.type === 'multi'
              ? h(
                  'span',
                  { className: 'pl-option-box', 'aria-hidden': 'true' },
                  customTextOf(item, value) ? h(IconCheck, null) : null,
                )
              : h('span', { className: 'pl-option-num', 'aria-hidden': 'true' }, String(options.length + 1)),
            h(
              'span',
              { className: 'pl-option-copy' },
              h('span', { className: 'pl-option-line' }, h('span', { className: 'pl-option-label' }, OTHER_LABEL)),
              h('textarea', {
                className: 'pl-input pl-other-input',
                rows: 1,
                value: customTextOf(item, value),
                placeholder: '选项里都不合适？写在这儿 —— 会一起带进提示词',
                onChange: function (event) {
                  props.onChange(withOther(item, value, event.target.value))
                },
              }),
            ),
          ),
        )
      } else {
        // 占位文字用清单里自带的 example —— 一个具体例子比「请输入…」能多逼出十倍信息量。
        control = h('textarea', {
          className: 'pl-input',
          rows: 2,
          value: typeof value === 'string' ? value : '',
          placeholder: item.example || '在这儿写具体点，别怕长…',
          onChange: function (event) {
            props.onChange(event.target.value)
          },
        })
      }

      return h(
        'div',
        { className: 'pl-item' },
        h(
          'div',
          { className: 'pl-item-head' },
          h('span', { className: 'pl-q' }, item.question),
          h('span', { className: 'pl-badge' }, TYPE_LABEL[item.type] || '问答'),
          item.required ? h('span', { className: 'pl-badge pl-badge-req' }, '必填') : null,
        ),
        item.hint ? h('div', { className: 'pl-hint' }, item.hint) : null,
        item.purpose
          ? h('div', { className: 'pl-meta' }, h('span', { className: 'pl-meta-k' }, '目的'), h('span', null, item.purpose))
          : null,
        item.assignment
          ? h('div', { className: 'pl-meta' }, h('span', { className: 'pl-meta-k' }, '分配'), h('span', null, item.assignment))
          : null,
        control,
      )
    }

    /** 「这一步」条：agent 每轮写的目的，永远排在最前面。 */
    function StepBar(props) {
      var step = props.step
      if (!step || (!step.purpose && !step.title)) {
        return h(
          'div',
          { className: 'pl-step' },
          h('div', { className: 'pl-step-eyebrow' }, h('span', { className: 'pl-step-dot' }), '这一步'),
          h(
            'div',
            { className: 'pl-step-empty' },
            'agent 还没写这一步的目的。等它写完（每轮都会写），这里会告诉你这张表是为哪一步铺的路。',
          ),
        )
      }
      return h(
        'div',
        { className: 'pl-step' },
        h('div', { className: 'pl-step-eyebrow' }, h('span', { className: 'pl-step-dot' }), '这一步'),
        step.title ? h('div', { className: 'pl-step-title' }, step.title) : null,
        step.purpose ? h('div', { className: 'pl-step-purpose' }, step.purpose) : null,
      )
    }

    /** 弹层：住在输入框卡片内的浮动层。 */
    function Panel(props) {
      var state = useStore()
      var rootRef = React.useRef(null)
      var sessionId = props && props.sessionId ? props.sessionId : ''

      React.useEffect(
        function () {
          if (sessionId && store.sessionId !== sessionId) patchStore({ sessionId: sessionId })
        },
        [sessionId],
      )

      // 仅打开时挂键盘：Escape 关闭。
      React.useEffect(
        function () {
          if (!state.open) return undefined
          function onKey(event) {
            if (event.key === 'Escape') {
              event.stopPropagation()
              closePanel()
            }
          }
          document.addEventListener('keydown', onKey, true)
          return function () {
            document.removeEventListener('keydown', onKey, true)
          }
        },
        [state.open],
      )

      // 仅打开时挂指针：点面板外或按钮外面就关（按钮自己管开关，见 data-pl-root）。
      React.useEffect(
        function () {
          if (!state.open) return undefined
          function onDown(event) {
            var target = event.target
            if (!target || typeof target.closest !== 'function') return
            if (target.closest('[data-pl-root="1"]')) return
            if (rootRef.current && rootRef.current.contains(target)) return
            closePanel()
          }
          document.addEventListener('pointerdown', onDown, true)
          return function () {
            document.removeEventListener('pointerdown', onDown, true)
          }
        },
        [state.open],
      )

      if (!state.open) return null

      var form = state.form
      var answers = state.answers || {}
      var groups = form ? orderedGroups(form) : []
      var total = form ? (form.items || []).length : 0
      var filled = form ? answeredCount(form, answers) : 0
      var workspaceLabel = form && form.workspace && form.workspace.title ? form.workspace.title : ''
      var sessionLabel = form && form.session && form.session.id ? String(form.session.id).replace(/^session-/, '').slice(0, 8) : ''

      function recordSubmission(currentForm, currentAnswers, prompt) {
        // 纯锦上添花：宿主记下来，agent 想看就能看。失败完全不管。
        try {
          api('/answers', {
            method: 'POST',
            body: { answers: currentAnswers, prompt: prompt, updatedAt: currentForm.updatedAt },
          }).catch(function () {})
        } catch (e) {
          /* 忽略 */
        }
      }

      function doGenerate(copyOnly) {
        if (!form || total === 0) {
          setNotice('这张清单还是空的：宿主插件可能没加载，或者清单被清空了。', 'err')
          return
        }
        var text = buildPrompt(form, answers, { extraNote: store.extraNote })
        if (!text) {
          setNotice('还一条都没填，至少勾一项再生成。', 'err')
          return
        }
        var missing = missingRequired(form, answers)
        if (!copyOnly && missing.length > 0 && !store.armed) {
          patchStore({ armed: true })
          setNotice('还差 ' + missing.length + ' 条必填：' + missing.join('、') + '。再点一次就直接填进去。', 'warn')
          return
        }
        if (copyOnly) {
          try {
            navigator.clipboard.writeText(text)
            setNotice('已复制 ' + text.length + ' 个字到剪贴板。', 'ok')
          } catch (e) {
            setNotice('复制失败，可能是浏览器不给剪贴板权限。', 'err')
          }
          recordSubmission(form, answers, text)
          return
        }
        patchStore({ inserting: true })
        putIntoComposer(props, text).then(function (how) {
          patchStore({ inserting: false })
          if (how === 'inserted') {
            setNotice('已填进输入框 —— 你看一眼再发。', 'ok')
            closePanel()
          } else if (how === 'copied') {
            setNotice('这个宿主版本不让插件直接写输入框，已经帮你复制好了，粘一下就行。', 'warn')
          } else {
            setNotice('填不进去：请手动复制下面的内容。\n' + text, 'err')
          }
          recordSubmission(form, answers, text)
        })
      }

      var banner = null
      if (state.error) {
        banner = h('div', { className: 'pl-banner pl-banner-err' }, state.error)
      } else if (state.notice) {
        banner = h(
          'div',
          {
            className:
              'pl-banner' + (state.noticeKind === 'ok' ? ' pl-banner-ok' : state.noticeKind === 'err' ? ' pl-banner-err' : ''),
          },
          state.notice,
        )
      }

      var body
      if (state.loading && !form) {
        body = h('div', { className: 'pl-empty' }, '正在读清单…')
      } else if (!form || total === 0) {
        body = h(
          'div',
          { className: 'pl-empty' },
          '这张清单现在是空的。',
          h('br', null),
          '常备问卷已经取消：题目都由 agent 每轮按「这一步」现场写。它还没写的话，直接说一句「按下一步写几道题」。',
          h('br', null),
          '也可以点右上角 ⟳ 重新读一遍。',
        )
      } else {
        body = groups.map(function (group) {
          return h(
            'div',
            { className: 'pl-group', key: group },
            h(
              'div',
              { className: 'pl-group-title' },
              group,
              group.indexOf('下一步') >= 0 ? h('span', { className: 'pl-group-tag' }, '按下一步推断') : null,
            ),
            itemsOfGroup(form, group).map(function (item) {
              return h(Item, {
                key: item.id,
                item: item,
                value: answers[item.id],
                depth: 0,
                answers: answers,
                onAnswer: setAnswer,
                onChange: function (value) {
                  setAnswer(item.id, value)
                },
              })
            }),
          )
        })
        if (groups.length === 0) body = h('div', { className: 'pl-empty' }, '这张清单是空的。')
      }

      // 头也放进滚动区：步骤/标题一长，或面板顶被输入框压住一部分时，
      // 整块内容一起往下滚才够得着题目；关面板仍可点外面或按 Esc。
      var headNode = h(
        'div',
        { className: 'pl-head' },
        h(
          'div',
          { className: 'pl-head-main' },
          h('div', { className: 'pl-title' }, '先答这几句，我一次做对'),
          h(
            'div',
            { className: 'pl-sub' },
            '你会答的都勾上/写上。空着的题不会出现在提示词里，但答得越具体，我越不用猜。',
          ),
          workspaceLabel || sessionLabel
            ? h(
                'div',
                { className: 'pl-where' },
                sessionLabel ? h('span', null, '对话 ', h('b', null, sessionLabel), workspaceLabel ? ' · ' : '') : null,
                workspaceLabel ? h('span', null, '工作区 ', h('b', null, workspaceLabel)) : null,
              )
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'pl-icon-btn',
            title: '重新读一遍清单（agent 可能刚改过）',
            'aria-label': '刷新清单',
            onClick: function () {
              loadForm({ force: true })
              setNotice('已重新读清单。', 'ok')
            },
          },
          '⟳',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'pl-icon-btn',
            title: '关闭',
            'aria-label': '关闭需求清单',
            onClick: closePanel,
          },
          '×',
        ),
      )

      return h(
        'div',
        { className: 'pl-panel', 'data-pl-root': '1', role: 'dialog', 'aria-label': '需求清单', ref: rootRef },
        h(
          'div',
          { className: 'pl-scroll' },
          headNode,
          banner,
          h(StepBar, { step: form ? form.step : null }),
          h(
            'div',
            { className: 'pl-guide' },
            h(
              'div',
              { className: 'pl-guide-row' },
              h('span', { className: 'pl-guide-n' }, '1'),
              h('span', { className: 'pl-guide-text' }, '按题填。每题下面那行小字是「为什么问」—— 照着答就够我开工。'),
            ),
            h(
              'div',
              { className: 'pl-guide-row' },
              h('span', { className: 'pl-guide-n' }, '2'),
              h(
                'span',
                { className: 'pl-guide-text' },
                '点底下「生成提示词并填入」，它会变成一段话进输入框。你看一眼，再发。',
              ),
            ),
            h(
              'div',
              { className: 'pl-guide-agent' },
              h('span', { className: 'pl-guide-agent-b' }, '✎'),
              h(
                'span',
                { className: 'pl-guide-text' },
                '这些题目本身是可以改的：',
                h('b', null, '直接叫 agent 改'),
                ' —— 例如 ',
                h('kbd', null, '把「多大量」删掉'),
                '、',
                h('kbd', null, '加一条「部署到哪个环境」'),
                '、',
                h('kbd', null, '把代码类型的选项换成我项目的技术栈'),
                '。agent 有权限增删改这里的问题和选项，而且每轮都会按下一步重写最上面那组。',
              ),
            ),
          ),
          h(
          'div',
          { className: 'pl-body' },
          h(
            'div',
            { className: 'pl-coverage' },
            state.coverage && state.coverage.missingCore && state.coverage.missingCore.length > 0
              ? h(
                  'div',
                  { className: 'pl-coverage-miss' },
                  '还缺：' + state.coverage.missingCore.join('、') + ' —— 有补充就写在下面',
                )
              : null,
            h('input', {
              type: 'text',
              className: 'pl-input pl-extra',
              value: state.extraNote || '',
              placeholder: '还有什么必须说的？写在这儿，会一起带进提示词（可留空）',
              onChange: function (event) {
                var text = event.target.value
                patchStore({ extraNote: text })
                writeLS(LS_EXTRA + ':' + listKey(store.form), text)
              },
            }),
          ),
          body,
        ),
        ),
        h(
          'div',
          { className: 'pl-foot' },
          h(
            'div',
            { className: 'pl-progress' },
            '已填 ' + filled + ' / ' + total
              + (missingRequired(form, answers).length > 0 ? ' · 必填还差 ' + missingRequired(form, answers).length + ' 题' : '')
              + (state.source === 'fallback' ? '（内置清单）' : ''),
          ),
          h(
            'div',
            { className: 'pl-acts' },
            h(
              'button',
              { type: 'button', className: 'pl-btn', onClick: clearAnswers, disabled: filled === 0 },
              '清空',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pl-btn',
                onClick: function () {
                  doGenerate(true)
                },
                disabled: filled === 0,
              },
              '复制',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pl-btn pl-btn-primary',
                onClick: function () {
                  doGenerate(false)
                },
                disabled: filled === 0 || state.inserting,
              },
              state.inserting ? '填入中…' : '生成提示词并填入',
            ),
          ),
        ),
      )
    }

    // ────────────────────────────── 插件 ──────────────────────────────

    function injectStyle() {
      try {
        if (document.querySelector('style[data-plugin-css="dsh-prompt-lens"]')) return function () {}
        var el = document.createElement('style')
        el.setAttribute('data-plugin-css', 'dsh-prompt-lens')
        el.textContent = CSS
        document.head.appendChild(el)
        return function () {
          try {
            if (el.parentNode) el.parentNode.removeChild(el)
          } catch (e) {
            /* 忽略 */
          }
        }
      } catch (e) {
        return function () {}
      }
    }

    var plugin = {
      inject: ['slots'],
      apply: function (ctx) {
        var slots = (ctx && typeof ctx.get === 'function' ? ctx.get('slots') : null) || (ctx && ctx.slots) || null
        if (!slots || typeof slots.inject !== 'function') {
          console.warn('[dsh-prompt-lens] slots 服务不可用，界面未挂载')
          return
        }

        var removeStyle = injectStyle()
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              removeStyle()
            }
          })
        }

        // 每个槽位单独 try：注册到**未声明**的槽位会 throw（宿主契约），
        // 一个槽位不存在不该把另一个也带崩。
        function mount(slotName, options, component) {
          try {
            slots.inject(slotName, function () {
              return slots.register(options, component)
            })
          } catch (err) {
            console.warn(
              '[dsh-prompt-lens] 槽位 ' + slotName + ' 挂载失败（宿主版本差异？）：' + String((err && err.message) || err),
            )
          }
        }

        mount(
          'conversation.input.left',
          { name: 'conversation.input.left', id: 'prompt-lens-trigger', order: 30, label: '需求清单' },
          Trigger,
        )
        mount(
          'conversation.input.overlay',
          { name: 'conversation.input.overlay', id: 'prompt-lens-panel', order: 60, label: '需求清单' },
          Panel,
        )
      },
    }

    exports.default = plugin
    exports.apply = plugin.apply
    exports.inject = plugin.inject

    /** 离线自检用（DSH 只读 apply/inject，多导出无副作用）。 */
    exports.__selftest = {
      API: API,
      DEFAULT_FORM: DEFAULT_FORM,
      buildPrompt: buildPrompt,
      pruneAnswers: pruneAnswers,
      orderedGroups: orderedGroups,
      itemsOfGroup: itemsOfGroup,
      answeredCount: answeredCount,
      missingRequired: missingRequired,
      visibleItems: visibleItems,
      allItems: allItems,
      hasValue: hasValue,
      valueText: valueText,
      typeLabel: TYPE_LABEL,
      optionOf: optionOf,
      optionsOf: optionsOf,
      customTextOf: customTextOf,
      withOther: withOther,
      OTHER_TAG: OTHER_TAG,
      OTHER_LABEL: OTHER_LABEL,
      // 渲染面的自检入口：让测试能真的把组件跑一遍（短路掉 hook 与 DOM）。
      store: store,
      components: { Trigger: Trigger, Panel: Panel, Item: Item, OptionRow: OptionRow, StepBar: StepBar },
      patchStore: patchStore,
    }

    return module.exports
  },
})
