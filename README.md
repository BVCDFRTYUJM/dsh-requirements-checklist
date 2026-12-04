# 需求清单 · dsh-prompt-lens

> **English summary** — A DeepSeek Harness (DSH) plugin that puts a per-conversation
> "requirements checklist" next to the chat input. The agent rewrites it every turn:
> branching options that carry the agent's reasoning and a recommendation, a free-text
> "other" on every choice, and a six-face coverage check so details don't get missed.
> Zero runtime dependencies (Node built-ins only). Install: unzip, run `node install.mjs`,
> refresh the page. Data lives in `~/.dsh/prompt-lens/` — one file per conversation.
>
> *README, code comments and historical commit messages are in Chinese.*

对话输入框左侧一个**「需求清单」按钮**。点开是一张表：单选、多选、问答三种题型混排，把「随便说一下」逼成「说清楚的一句」。勾完点「生成提示词并填入」，一段结构化的需求就出现在输入框里 —— 你确认之后再发。

三条规矩决定了它跟普通表单不一样：

1. **每个对话一份表。** 在 A 对话里勾的是 A 的事，新开一个对话就是另一张表 —— 同一个工作区里开两个对话也各算各的；作答草稿也按对话分开存，不串味。
2. **agent 每轮按下一步重写它。** 不是一次性问卷 —— 它每轮收尾时把「**这一步的目的**」和「**下一步执行时技术上必须先确认的问题（至少 2 条，每条带分配）**」推断出来写进去。所以你打开看到的永远是「关于下一步该问什么」，不是昨天那套。
3. **选项长得像 DSH 自带的选择题，而且带 agent 的推断。** 竖排行、单选用编号、多选用勾选方块，每个选项下面能挂一句「为什么推荐它」。

这是 DSH（DeepSeek Harness）的插件：一个 bundle，宿主侧 + 浏览器侧各一半。

> **两个名字，要分清**
> - 仓库叫 **`dsh-requirements-checklist`** —— 这个项目在 GitHub 上的名字
> - 插件包名是 **`dsh-prompt-lens`** —— `package.json` 的 `name`；装进 profile 的、插件在宿主里注册的、localStorage 键前缀用的，全是这个名字
> - Release 页上的 **`v0.7.0`** 是版本号（和 `package.json` 的 `version`、git tag 严格对齐），不是名字
>
> 仓库名和包名不一致只是历史原因，`node install.mjs` 会自动处理，不用手填。

---

## 装上之后你看到什么

```
┌──────────────────────────────────────────────────────────────────┐
│ [▣ 需求清单 4]  ← 输入框工具条左侧的按钮（带已填数）                 │
│ ┌──────────────────────────────────────────────────────────────┐ │
│ │ 先答这几句，我一次做对                              ⟳   ×     │ │
│ │ 你会答的都勾上/写上。空着的题不会出现在提示词里…               │ │
│ │ 对话 1f2eafac · 工作区 alpha                                   │ │
│ ├──────────────────────────────────────────────────────────────┤ │
│ │ ● 这一步                                                        │ │
│ │   换增量解析                                                    │ │
│ │   让大文件解析不再卡 UI                                          │ │
│ ├──────────────────────────────────────────────────────────────┤ │
│ │ ① 按题填。每题下面那行小字是「为什么问」—— 照着答就够我开工。      │ │
│ │ ② 点底下「生成提示词并填入」，它会变成一段话进输入框。            │ │
│ │ ✎ 这些题目本身是可以改的：直接叫 agent 改 —— 例如               │ │
│ │   [把「多大量」删掉]、[加一条「部署到哪个环境」]…                 │ │
│ │   agent 有权限增删改这里的问题和选项，而且每轮都会按下一步重写最上面那组。│
│ ├──────────────────────────────────────────────────────────────┤ │
│ │ 下一步 · 技术待确认  [按下一步推断]                              │ │
│ │   增量解析落在哪个层   〔单选〕〔必填〕                           │ │
│ │   决定我改哪个文件                                              │ │
│ │   目的  下一步要接 diff，分层必须先定                            │ │
│ │   分配  我改 src/parser.ts，不动 AST 类型                        │ │
│ │   ┌────────────────────────────────────────────────────────┐  │ │
│ │   │ 1  parser 层  推荐                                      │  │ │
│ │   │    推断：只有这层能拿到 chunk 边界                       │  │ │
│ │   │ 2  AST 层                                               │  │ │
│ │   │    推断：改这里会牵连 3 个下游                           │  │ │
│ │   └────────────────────────────────────────────────────────┘  │ │
│ │ 任务与产出                                                      │ │
│ │   这次要干什么   〔单选〕〔必填〕                                │ │
│ │   (1 写新代码/加功能) (2 修 bug) (3 重构) (4 写文档) …           │ │
│ ├──────────────────────────────────────────────────────────────┤ │
│ │ 已填 4 / 21 · 必填还差 1 题   清空  复制 [生成提示词并填入]       │ │
│ └──────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────┘
```

- 按钮在 `conversation.input.left`；弹层在 `conversation.input.overlay`（宿主自己的斜杠菜单 / 命令弹窗 / 反馈框都住这儿，定位、层级、主题都是现成的）。
- 弹层贴着输入框卡片上沿往上长，最高 74vh，内部滚动。
- `Esc` 或点外面关闭。按钮上的数字是「已填几条」，底部实时显示「必填还差 N 题」。
- **「下一步 · 技术待确认」永远排最前面** —— 它是这一轮 agent 推断出来的，比常备问卷更该先看。
- 作答草稿按**对话**存在浏览器 localStorage，刷新不丢、换对话不串味；agent 改过表会提示「agent 刚改过这张表（这一步：…）」。

## 「这一步」是怎么来的

宿主侧注入了一段系统提示词（section order 700，跟 plan policy / team policy 放一起）：

> ## 需求清单（Prompt Lens）
> 每个**对话**有一份自己的「需求清单」，是用户下次提需求前要勾的表。**这是你给下一步铺路的工具，不是装饰。**
> （同一个工作区里的不同对话各算各的，互不覆盖；子代理沿用父会话那份。）
>
> 每轮收尾前（在你说「做完了」或开始下一步之前），**必须**调 `prompt_lens_plan`：
> - `purpose`：**这一步的目的** —— 一句话说清为什么要做它、做完到什么状态算到位。
> - `questions`：**下一步执行时技术上必须先确认的问题，至少 2 条**（想多写就多写，不设上限）。
>   每条都要给 `assignment`（这件事由谁落、落在哪个文件 / 命令 / 环境上）和 `purpose`（这条为什么必须在下一步之前确认）；
>   选择题的每个选项尽量写 `note`（你的推断），并用 `recommended: true` 标出你推荐的那个。
> - 问题要跟着下一步走：下一步变了就整组替换（默认 `replace: true`），别留上一轮的残题。
> - 不要问对话里已经给过的信息。
>
> 写不出两条技术问题，说明你还没想清下一步 —— 那就先想清楚再写，别拿「还有什么要补充」凑数。

**硬约束在工具里，不只靠提示词**：`prompt_lens_plan` 少于 2 条问题、或任何一条缺 `assignment`、或缺 `purpose`，都直接返回 ❌ 并点名缺什么，**不写盘**。这是刻意的：让"没想清下一步"变成一个当场可见的失败，而不是悄悄写进一张没人看的表。

## 题型与选项

| 类型 | 界面 | 答案形状 |
|---|---|---|
| `single` 单选 | 竖排行，左边编号方块（1/2/3…），点了变实心 | 字符串（选中的 `label`） |
| `multi` 多选 | 竖排行，左边勾选方块，选中画勾 | `label[]` |
| `text` 问答 | 多行输入框，占位文字用该题的 `example` | 字符串 |

**选项可以挂分支题（`followUps`）。** 选了某个选项之后才需要定的细节，直接写在该选项的 `followUps` 里 —— 没选它就完全不出现，选了才在那个选项下面展开。这一点同时写在系统提示词里，所以 agent 每轮推断时会按依赖关系去分支，而不是把细节平铺成一堆独立题。

- **一个选项可以挂多条**（`followUps` 是数组，不是单个）—— 「选了 B 之后还要定的三件事」就写三条。
- **延伸问题还能有延伸问题**：分支题的选项下面还能继续挂，最多 5 层（`MAX_BRANCH_DEPTH`，store 与 client 各守同一条）。5 层是「够用、界面还读得清」的分界，再深就该拆成两个步骤了。
- 挂了分支的选项在自己那一行就标出来（未选中显示「选它再定 N 件事」，选中显示「下面 N 个细节」），不用点开也知道有下文。

**每道选择题末尾都自动有一条「其他（自己填）」**：选项里都不合适时直接在里面写。写进去的值以 `其他：` 开头存（`single` 顶替原选项、`multi` 只占一条），这样既能进提示词，又不会被「选项被 agent 改掉了」的清理逻辑当旧答案删掉。

每个选项是一个对象（也接受纯字符串，都会收敛成统一形状）：

```jsonc
{
  "label": "parser 层",                 // 选项文字，也是存档的值
  "note": "推断：只有这层能拿到 chunk 边界",  // 显示在选项下方的小字 —— agent 的推断，这是最值钱的一栏
  "recommended": true                   // 显示「推荐」徽标；标签里写「(推荐)」也认
}
```

行的样式照抄宿主 `QuestionComposer`（编号/勾选方块 + 标签 + 推荐徽标 + 推断），只把类名换成自己的 `pl-` 前缀，颜色全部走 `--dsw-alias-*` token。

## 默认清单只留一条（常备问卷基本取消）

`default-form.json` 现在只有一条：

| id | 组 | 题型 | 为什么留着 |
|---|---|---|---|
| `must_not` | 精度与验收 | 问答 | 「不许碰什么 / 必须兼容什么」—— 这类硬约束**跨步骤不变**，每次现问是浪费；其余 12 条（这次要干什么 / 多大量 / 文件类型 / 技术栈 / 改动范围 / 质量 / 验收 / 记忆时长 / 落盘位置 / 风格 / 优先级 / 已试过）全部删了，改由 agent 每轮按「这一步」写 |

- 为什么：常备问卷大部分跟「这一步」无关，天天摆在那儿只是让人一路滑过去。
- 代价：**新开的对话在 agent 写题之前只有这一条**，面板会给一句「常备问卷已经取消，题由 agent 每轮写」的说明。
- `prompt_lens_reset` 就是回到这一条（plan 写的那组和「这一步」会保留）。
- 想再加常备题：让 agent 用 `prompt_lens_upsert` 加；要永久生效就写回 `default-form.json` 再 `npm run build`。

### 改了默认清单，老表会自己跟上

`normalizeForm` 每次读盘都会做一次「下线清理」：**`source: 'base'` 且 id 已经不在默认清单里**的条目直接剔除，并在 `warnings` 里点名剔了哪几条。

- 所以某个常备题从 `default-form.json` 里删掉之后，**每个已有对话**下次被读到时自动干净，不用去 `~/.dsh/prompt-lens/sessions/*/form.json` 一个个手删。
- 只认显式标了 `base` 的条目：v1 老数据（没有 `source`）和 agent / 你自己加的（`custom`、`plan`）一律不动。
- 默认清单自己（`raw === defaults`）不走这段逻辑，否则自己会被自己剔空。

## 防漏：写题之后的六面覆盖检查

agent 每轮写完题，`planStep` 会做一次软检查 —— **只警告，不拒绝**（硬拒绝会逼着它编废话凑数，反而更漏）。

**六个面**，分两级：

| 面 | 级别 | 缺了会怎样 |
|---|---|---|
| 验收 / 完成标准 | core | 进 `warnings`，清单里也看得到（这两面缺了最容易返工） |
| 边界 / 不许做什么 | core | 同上 |
| 量级 / 交付形式 · 数据来源 · 依赖顺序 · 谁的权限 | extra | 只在工具回执里提一句，不进清单 —— 否则每轮挂四条，看两天就没人当回事了 |

**匹配分强弱**：题干、选项文字、分支题干命中算**命中**；只有 `hint` / `purpose` / 选项里的推断提到这些词，算**弱覆盖**，不计成交付但会在回执里说出来 —— 方便你判断是「漏问」还是「我瞎报」。

**能追溯到题**：回执里会写 `验收/完成标准←q1,q3`，你能看出是哪几道题把它算成覆盖的。

**面板上也会弱提示**：`/form` 回包里带着 `coverage`，面板在题目区最上面显示一行小灰字「还缺：边界 / 不许做什么」（只有 core 面缺了才出现，可选面不唠叨）。下面紧跟一个**「其他补充」小输入框** —— 缺的那一面你懒得等 agent 重写，就自己写一句，它会作为「### 其他补充」进提示词。

已知局限（写在明处）：

- 同义表达会漏判（「期望的正确行为」这种就不会命中验收）。
- 选项里顺嘴提一句「兼容」可能被算弱覆盖（不会算强）。
- 词表在 `src/store.mjs` 的 `COVERAGE_FACES`，想加面 / 加词直接改那儿。

## 5 个工具

| 工具 | 干什么 | 只读 |
|---|---|---|
| `prompt_lens_get` | 读**这个对话**那份表（`format: 'text' \| 'json'`），含这一步的目的与用户上次作答 | ✅ |
| **`prompt_lens_plan`** | **写「这一步的目的」+ 至少 2 条技术问题（每条要 `assignment`）。默认整组替换上一轮的 plan 问题** | ❌ |
| `prompt_lens_upsert` | 增 / 改任意问题（不限条数，想加几条加几条），按 id 命中就改 | ❌ |
| `prompt_lens_delete` | 按 `ids` 删 | ❌ |
| `prompt_lens_reset` | 恢复内置默认；plan 写的那组和「这一步」无论如何都保留 | ❌ |

一条问题的形状：

```jsonc
{
  "id": "parse_layer",            // 小写字母/数字/下划线；不填会从 question 生成
  "group": "下一步 · 技术待确认",   // plan 自动放进这一组；upsert 可自定义分组
  "type": "single",              // single | multi | text
  "question": "增量解析落在哪个层", // 大字（15px/600）
  "hint": "决定我改哪个文件",       // 「为什么问」，决定用户答不答得对
  "example": "例：…",             // 问答的占位示例
  "purpose": "下一步要接 diff，分层必须先定",  // 这题服务于这一步的什么
  "assignment": "我改 src/parser.ts，不动 AST 类型",  // 分配：谁落、落在哪
  "options": [{ "label": "parser 层", "note": "推断：…", "recommended": true }],
  "required": true,
  "order": 10,
  "source": "plan"               // plan | base | custom
}
```

## 数据在哪

```
<DSH_HOME>/prompt-lens/
├── sessions/                              # ★ 主路径：一个对话一个桶
│   └── session-1f2eafac-0000-4000-8000-000000000000/form.json
├── sessions.json                          # 会话 id → { workspace, items, step, updatedAt }，给人看的索引
├── workspaces/                            # 兜底：拿不到会话 id 时才写这里
│   ├── alpha-1a2b3c4d/form.json
│   └── beta-5e6f7a8b/form.json
├── workspaces.json                        # slug → { path, title, items, updatedAt }
└── form.json.migrated                     # v1 的全局单文件，迁移后改名留底
```

- **会话桶名就是会话 id**（只洗掉不能当目录名的字符），所以同一个工作区里开两个对话会落到两个文件，互不覆盖。
- 工作区兜底桶名 = 目录名 + 8 位路径哈希，所以 `D:\proj\alpha`、`d:/proj/alpha`、`D:/proj/alpha/` 是同一个桶。
- 子代理（`header.origin === 'subagent'`）读写父会话那一份 —— 它没有自己的「下一步」。
- 文件不存在 → 首次读取时用内置默认清单播种。**新对话是干净的**：不会继承上一个对话那张表（工作区兜底桶也只是兜底，不参与播种）。
- **v1 的旧全局文件只迁移一次**：内容搬进当前工作区，原文件改名 `.migrated` 留底。
- 文件坏了（JSON 解析失败）→ 默认清单顶上并给警告，**绝不覆盖你那个坏文件**。
- 写入是先写 `.tmp` 再 rename，断电不会留半个 JSON。

## 安装 / 卸载

仓库：<https://github.com/BVCDFRTYUJM/dsh-requirements-checklist>

```powershell
# 从仓库拿（想跟着更新就这样）
git clone https://github.com/BVCDFRTYUJM/dsh-requirements-checklist.git
cd dsh-requirements-checklist
node install.mjs
```

或者直接用 Release 里那个 `dsh-prompt-lens-<版本>.zip`，解压后一样跑 `node install.mjs`。

```powershell
cd C:\dsh-plugins\dsh-prompt-lens

node install.mjs --dry-run    # 先看它要改什么
node install.mjs              # 装进 desktop profile（建 junction + 写 profile manifest）
node install.mjs --uninstall  # 摘掉
```

安装做三件事：在 `<profile>/node_modules` 建目录链接（junction，免管理员）、profile `dependencies` 加 `link:`、`dsh.profile.bundles` 追加一项。

**生效方式（实测）**：写进 profile manifest 之后，宿主侧**当场就挂上了** —— HMR 确实会因为 `dsh.profile.bundles` 这个有序列表变化而重新组合。

> **刷新一次浏览器页面**就够了。不需要退出 DSH。

只有一件事确实需要重启进程：**替换一个已经装好、已经被加载过的包的代码**。刷新页面只换客户端那一半。

自检：

```powershell
node tools/doctor.mjs   # 只读；检查包文件、profile manifest、链接、各工作区桶与「这一步」
```

> **一条踩过的坑（写下来免得下次再犯）**：「让子代理看它有没有 `prompt_lens_*` 工具」**不能**用来判断宿主有没有挂载 —— 子代理的工具清单照搬父会话那份声明，而父会话这一轮的 schema 在插件挂载之前就固定了。插件明明生效了，它照样会答「没有」。
## 分享给别人用

整个目录就是插件本体（**16 个文件 / 约 270 KB，零依赖**，只 import Node 内置模块，不 import 任何 `@deepseek-ai/*`），拷走就能用：

`powershell
# 1. 把这一整个文件夹拷到对方机器（U 盘、网盘、zip 都行），比如 C:\dsh-plugins\dsh-prompt-lens
# 2. 在那边装：
cd C:\dsh-plugins\dsh-prompt-lens
node install.mjs --dry-run     # 先看它要改 profile 的哪几处
node install.mjs               # 建 junction + 写进 profile manifest
# 3. 刷新一次浏览器页面（第一次装通常不用重启 DSH）
`

对方需要的是：**Node ≥ 20**（`node --version`）+ **已装过 DSH**（默认 profile 在 `~/.dsh/profiles/desktop`；不是这个位置就 `node install.mjs --profile <目录>`）。不想用链接、想各自独立一份：`node install.mjs --copy`。

**不会跟着走的东西**（故意不带）：

- `~/.dsh/prompt-lens/` 里的数据 —— 每个对话的清单是他自己机器上的，新装的人从「只有一条常备题」开始。
- 你的 `default-form.json` 内容会跟着走（那是插件默认值），想换默认值就改它再 `npm run build`。

`package.json` 里 `engines.node >= 20`；README 里「已知限制」那节写了它依赖宿主行为的地方，装不上的话先跑 `node tools/doctor.mjs` 看它报什么。

## 这次交付验证到哪一步

| 项 | 状态 | 怎么验的 |
|---|---|---|
| 包文件语法 | ✅ | `node --check` 全过 |
| 默认清单合法性、收敛规则、坏文件不覆盖、旧文件迁移 | ✅ | `tests/store.test.mjs`，31 例 |
| **会话隔离**：同一工作区的两个对话各写各的桶，互不覆盖 | ✅ | `tests/host_plugin.test.mjs`，真写两个会话桶再比对 |
| **子代理沿用父会话那份表**，不另开桶 | ✅ | 同上 |
| 没有会话 id 时才退回工作区兜底桶，且回执里明说 | ✅ | 同上 |
| **工具声明落在宿主支持的 JSON-Schema 子集里**（`{type:'json'}` 会被 `register` 当场打回，5 个工具一起装不上） | ✅ | 同上，镜像 `assertSupportedJsonSchema` 逐字段查 |
| **`output.render` 的第二个参数才是返回值**（只收一个参数 → 回执渲染成空串） | ✅ | 同上 |
| 一个工具注册失败不拖垮其余工具，`/health` 报出失败原因 | ✅ | 同上，假 `register` 抛异常 |
| **每轮硬约束**：少于 2 条 / 缺 assignment / 缺 purpose 一律拒绝且不写盘 | ✅ | store 3 例 + 宿主 3 例 |
| 竖向选项行、单选用编号、多选用勾选、推断与推荐徽标都渲染出来 | ✅ | `tests/client_bundle.test.mjs`，渲染面 4 例 |
| **整块内容能滚**：标题 / 这一步 / 引导 / 题目在同一个滚动区，只有底栏钉住（面板顶被输入框压住时，标题也滚得走） | ✅ | 同上，「整块内容都能滚」1 例（含 CSS 契约：滚动只在 `.pl-scroll` 上，`.pl-body` 不再自己滚，`.pl-foot` 不在滚动区里） |
| 「这一步」条、工作区名、空状态、降级文案 | ✅ | 同上 |
| 宿主 5 个工具 + 3 条路由 + 1 段系统提示词真跑通 | ✅ | `tests/host_plugin.test.mjs`，29 例 |
| `/form?session=` 直接按会话取桶，工作区只用来显示（含 registry 异常降级） | ✅ | 同上，含"解析失败仍回 200" |
| bundle 能被真实 profile 组合接受 | ✅ | 建临时 junction 后 `dsh --profile web --patch <overlay> --dump-config` 退出码 0 |
| **运行中的 DSH 当场挂载了宿主侧** | ✅ | 数据文件自己按插件格式出现过（详见上一版记录） |
| 面板里这套新界面**到了浏览器** | ⏳ 待你确认 | 需要刷新一次页面；我只能验到 bundle 内容，验不到你屏幕上的字 |
| **重启后 5 个工具真的进了 agent 工具表** | ✅ | 2026-12-03 重启后本轮实测：`health` 回 `toolsOk=5`、`version=0.3.0`，且 agent 真调到了 `prompt_lens_get` / `prompt_lens_plan` |
| **agent 每轮真的会调 `prompt_lens_plan`** | ✅ | 上一行同一轮里连调两次（19:41 与 19:44），回执里带会话 id 与文件路径 |
| **真机两个对话两张表** | ✅ | 实测：同一工作区两个对话 → 两个 `sessions/session-*` 目录，各自的 plan 题完全不串 |
| **改了默认清单，老对话会自愈** | ✅ | `tests/store.test.mjs`「默认清单改了之后，老表里的旧常备题读出来就被剔除」；实测旧对话桶 20 → 4 条、兜底桶 17 → 1 条 |

## 开发

```powershell
npm run check   # 语法检查
npm test        # 105 个用例：store 38 + 客户端 bundle 36 + 宿主 31（三个文件各跑一次；沙箱里 node --test 会 EPERM）
npm run build   # = node tools/sync-defaults.mjs（把 default-form.json 灌进 client.js）
npm run doctor  # 只读自检
```

### 目录

```
dsh-prompt-lens/
├── package.json            # dsh.bundle.patch + dsh.client + meta/icon
├── cordis.patch.yml        # bundle 层声明：insert 一行
├── index.js                # 宿主侧：5 工具 + 3 路由 + 1 系统提示词段（零 @deepseek-ai 依赖）
├── client.js               # 浏览器侧：手写 bundle，只 require('react')
├── default-form.json       # ★ 默认清单的唯一真相
├── src/store.mjs           # 按会话分桶（工作区兜底）+ 收敛校验 + plan/setStep（纯 Node，可单测）
├── tools/sync-defaults.mjs # 把 default-form.json 灌进 client.js 的生成段
├── tools/doctor.mjs        # 只读自检
├── locale/{zh,en}.json     # 插件页展示用的标题 / 描述
├── install.mjs
└── tests/{store,client_bundle,host_plugin}.test.mjs
```

### 为什么要有 `sync-defaults.mjs`

`client.js` 是手写浏览器 bundle，**不能 import 本地文件**，所以默认清单必须内联一份。但真相只能有一份 —— `default-form.json` 是唯一真相，`client.js` 里夹在 `BEGIN GENERATED` / `END GENERATED` 之间那段是**生成物**。`tests/client_bundle.test.mjs` 有一条用例逐字段比对两者，忘了同步会红。

### 改代码怎么验

- 宿主侧（`index.js` / `src/store.mjs`）：`npm test` 用假 ctx 在临时 `DSH_HOME` 里真跑，包括同一工作区两个会话同时写、子代理沿用父会话、以及「宿主不认的 output schema 会被 register 打回」这条契约。
- 客户端侧（`client.js`）：`node:vm` 搭最小沙箱真加载一次，再用迷你渲染器把组件真调一遍，断言用户看到的字与样式类。
- 两边都过之后：**替换已装包需要重启 DSH** 才会换掉旧的 JS 模块实例。
- **语言约定**（2026-12-03 起）：提交信息用**英文**；README、代码注释、界面文案保持中文。历史提交是中文且不改写 —— 重写会让已发布的 Release tag 指向失效对象。

## 安全与隐私（别人装之前该知道的）

自己机器上跑的东西，写清楚边界比写「安全」两个字有用：

**它读什么**

- 只读 <DSH_HOME>/prompt-lens/ 下自己的数据（清单 JSON、两个索引）。
- 用 `process.env.DSH_HOME` / `DSH_PROFILE_DIR` / `os.homedir()` 定位目录 —— 不读别处的配置、不读凭据。

**它写什么**

- 只写 `<DSH_HOME>/prompt-lens/` 里的文件（先写 `.tmp` 再 rename，断电不会留半个 JSON）。
- `install.mjs` 会改 **profile 的 `package.json`**（加一条 `dependencies` + `bundles`）并建一个目录链接 —— 只在你自己手动运行它时才发生，没有 postinstall 勾子。

**它不做什么**

- 不联网：宿主侧只 import `node:fs` / `node:path` / `node:url`；客户端只 `fetch('/api/prompt-lens/…')`（相对路径、同源），没有第三方域名、没有遥测。
- 不起子进程（没有 `child_process`）、不读环境变量以外的系统信息、不碰 shell。

**两条如实说明的弱点**

1. **插件路由没有鉴权。** `/api/prompt-lens/*` 挂在本机 DSH 的 webServer 上，不像宿主自带路由那样要 token —— 本机任何能访问 `127.0.0.1:<端口>` 的进程都能读、能写这份清单。缓解因素：它不存任何敏感东西（就是一张问答表），而且同机进程本来就能直接读 `~/.dsh`。
2. **跨站请求靠「没有 CORS 头」挡着。** 路由不返回 `Access-Control-Allow-Origin`，所以别的网页读不到返回内容；写操作是 `POST` + `application/json`（触发预检），而路由不实现 `OPTIONS`，预检直接失败 —— 于是别有用心的网页写不进来。这条是**副作用式的防护**，不是显式设计的。

**数据是毛坯：** 分发的是**代码**，`~/.dsh/prompt-lens/` 是各人自己的数据。别人装完看到的是「只有一条常备题 + agent 每轮写的题」，不会带上你的任何作答、清单、会话 id。

## 已知限制

- 面板里**不能**直接编辑题目（改题是 agent 的活）。想加题就让 agent 加，或者直接编辑对应对话的 `sessions/<会话 id>/form.json`。
- **桶按会话 id 分**（工具走 `exec.agent.session.header.id`，面板走 `?session=`）；`cwd` 只用来显示和播种。万一两边都拿不到会话 id 才落到工作区兜底桶，面板会显示成没有工作区名（不会白屏）。
- `prompt_lens_plan` 的「至少 2 条」是硬约束。真遇到"下一步确实只有一个技术问题"的情形，agent 应该把第二个写成它自己也拿不准的那条 —— 这比放宽约束更接近这个插件想干的事。
- `localStorage` 不可用时（隐私模式）作答草稿不落盘，但本次会话内仍可用。
- 宿主插件没加载时，面板退化成 bundle 内联的默认清单并明说「agent 看不到你对清单的改动」—— 功能降级，不白屏。
- **改完宿主侧代码必须重启 DSH**：`dsh.profile.bundles` 变化能热挂载，但**已加载过的包换了代码不会热替换**。这一个坑害过一次：工具一个都没出现在 agent 表里，而面板/提示词都是好的。
- 会话桶不会自动清理：对话多了 `sessions/` 下会攒目录。每个几百字节，暂时不管；要清就按 `sessions.json` 的 `updatedAt` 删旧目录。
- **插件路由没有鉴权**（详见上一节）：本机任何进程都能读写这份清单；跨站读写靠「无 CORS 头 + 不实现 OPTIONS」挡着，属于副作用式防护。清单里不含敏感数据，但如果要放多用户机器上，先给它加 token 校验。
- 改了 `default-form.json` 之后，**已加载的插件不会重读**（默认清单在 apply 时进内存）：要让新默认值生效得重启 DSH；这一轮就因此踩过一次 eset 吐回旧 16 条的事。
