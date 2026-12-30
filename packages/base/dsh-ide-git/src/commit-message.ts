/**
 * 「用 AI 写提交信息」里**不碰 IO 的那一半**：默认提示词、提示词渲染、
 * 模型输出的清洗、模型路由的挑选。
 *
 * ## 为什么单独一个纯函数模块
 *
 * 这三件事都有"错了很难看出来"的性质：
 *
 * 1. **提示词渲染**：用户改过的模板里可能忘了写 `{{diff}}`。少了它，模型
 *    看不到任何改动，就会一本正经地编一条提交信息 —— 界面上看起来完全正常。
 *    所以"模板里没有占位符就自动补上改动内容"这条规则必须被测到。
 * 2. **模型输出清洗**：模型很爱在答案外面套 ```` ``` ```` 代码块、写
 *    "提交信息：" 前缀、加引号。这些东西会**原样进 git 历史**，而 git 历史
 *    改起来很麻烦。清洗规则必须逐条钉住。
 * 3. **模型路由**：优先级是"设置里配的 → 会话当前选中的 → 部署默认"，
 *    降级链断了就会报"没有可用模型"，而用户明明刚在界面上选过。
 *
 * 纯函数因此可以脱离 cordis / git / LLM 直接跑（`test/commit-message.test.mjs`）。
 */

import { pickModelRoute } from '@zhangzhian/dsh-ide-shared/llm'
import type {
  AiModelRoute,
  AiModelRouteSource,
  ConfiguredRoute,
  PickedModelRoute,
} from '@zhangzhian/dsh-ide-shared/llm'

export { pickModelRoute }
export type { AiModelRoute, AiModelRouteSource, ConfiguredRoute, PickedModelRoute }

/** 提示词模板里认识的占位符。 */
export const COMMIT_PROMPT_PLACEHOLDERS = [
  '{{diff}}',
  '{{files}}',
  '{{stat}}',
  '{{repo}}',
  '{{branch}}',
  '{{history}}',
  '{{hint}}',
] as const

/**
 * 默认提示词。
 *
 * ## 规范
 *
 * 按 **Conventional Commits 1.0.0** 写（`<type>[scope][!]: <description>`，可选
 * body / footer），长度按 git 社区通用的 **50 / 72** 约定（主题 ≤ 50 字符、
 * 正文每行 ≤ 72 字符）。旧版只说了"第一行简短、改动多时列要点"，模型每次给的
 * 结构都不一样 —— 用户的原话是「感觉有问题，不正规」。
 *
 * 写法上刻意约束了这些（每一条都对应一种"生成结果没法用"）：
 * - **结构钉死**（type 白名单 + 主题 / 正文 / footer 三段）—— 否则每次风格都不同
 * - 主题 ≤ 50、正文每行 ≤ 72 —— 在 `git log --oneline` 和 GitHub 上不会被折断
 * - 破坏性变更 / issue 关联只走 footer —— 那是规范里唯一正确的位置
 * - 只输出提交信息本身 —— 否则会把"好的，这是提交信息："一起提交进去
 * - 跟最近提交的语言走 —— 中文仓库里冒出英文提交信息是很突兀的
 * - 不许编造，并且**明说补丁可能被省略**（见 `{{stat}}`）—— 模型必须知道
 *   "统计里有、补丁里没有"的文件不许猜
 */
export const DEFAULT_COMMIT_MESSAGE_PROMPT = `You are a git commit message assistant. Write a commit message for the changes below, following the Conventional Commits 1.0.0 specification.

Output format (follow this structure exactly; add nothing else):
<type>[optional scope][!]: <description>

[optional body]

[optional footer]

Rules:
1. type must be exactly one of: feat / fix / docs / style / refactor / perf / test / build / ci / chore / revert.
   feat new feature · fix bug fix · docs documentation only · style formatting only · refactor no behaviour change ·
   perf performance · test tests · build build or dependencies · ci CI configuration · chore chores · revert revert a commit.
2. scope is optional: use the module name when the change is confined to one module (e.g. scm, runs, settings); omit it across modules.
3. description summarises the change in the imperative mood, at most 50 characters, no trailing period, and does not restate file names.
4. When you must explain why, or the change spans several things, leave a blank line and write a body: each line starts with "- ", each line is at most
   72 characters, and says what changed and why; do not restate the patch and do not paste code.
5. Breaking change: add "!" after type (or scope) and write a "BREAKING CHANGE: ..." line in the footer.
6. To reference an issue, write "Refs: #123" in the footer; numbers may only come from the changes or the extra instruction — never invent them.
7. Match the language of "Recent commits" (Chinese commits in Chinese, English commits in English); keep the type keyword in English.
8. Output the commit message only: no quotes, no code fences, no "Commit message:" prefix, no explanation of your reasoning, no signature.
9. Never invent anything that is not in the changes. For files whose patch was omitted (see the change stat and the file list) summarise from the stat only; do not guess details.
10. For a tiny change the subject line alone is enough; do not pad it with a body or footer.

Repository: {{repo}}
Branch: {{branch}}

Recent commits (for style and language only; do not copy):
{{history}}

Changed files (git's two-letter XY status):
{{files}}

Change stat (added/removed lines per file; the only thing available when a patch was omitted):
{{stat}}

Changes (unified diff; files over budget are marked explicitly here):
{{diff}}

Extra instruction (may be empty; satisfy it first):
{{hint}}`

/**
 * **历史上发布过的内置默认提示词**（逐字照抄，别改）。
 *
 * 为什么要有这份名单：用户在设置页动过任何一项（哪怕只是换个模型），
 * `saveCommitMessageSettings` 就会把**当时那份默认提示词**一起存进
 * `storageDomain`；之后 `stored.prompt` 一直压着 loader 默认。于是我们升级默认
 * 提示词时，改过设置的用户**永远看不到新版** —— 他存的那份是旧默认的拷贝。
 * 名单里的提示词一律当成"没自定义过"，继续跟着内置默认走（`resolveCommitPrompt`）。
 *
 * ⚠️ 以后每次改 `DEFAULT_COMMIT_MESSAGE_PROMPT`，都要把**被替换掉的那一份**原样
 *    追加到这里；否则老用户会被永久钉在旧提示词上。
 */
export const LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS: readonly string[] = [
  /* i18n：翻成英文之前的那一版默认提示词 —— 老用户存下来的就是它，必须原样留着。 */
  `你是 git 提交信息助手。按 Conventional Commits 1.0.0 规范，为下面的改动写一条提交信息。

输出格式（严格照这个结构，不要多写任何东西）：
<type>[optional scope][!]: <description>

[optional body]

[optional footer]

规则：
1. type 只能从下面这些里挑一个：feat / fix / docs / style / refactor / perf / test / build / ci / chore / revert。
   feat 新功能 · fix 修 bug · docs 只改文档 · style 只改格式 · refactor 重构（不改行为）·
   perf 性能 · test 测试 · build 构建或依赖 · ci CI 配置 · chore 杂务 · revert 回退某次提交。
2. scope 可省略：改动集中在一个模块时写模块名（例如 scm、runs、settings）；跨模块就不写。
3. description 用祈使句概括这次改动，不超过 50 个字符，结尾不加句号，不要复述文件名。
4. 需要交代「为什么改」或改动不止一处时，空一行写正文：每行以「- 」开头，每行不超过
   72 个字符，写清改了什么、为什么；不要复述补丁，不要贴代码。
5. 破坏性变更：type（或 scope）后面加「!」，并在 footer 写一行「BREAKING CHANGE: 说明」。
6. 关联 issue 时在 footer 写「Refs: #123」；编号只能来自改动内容或附加要求，不许编。
7. 语言跟「最近提交」保持一致（中文提交用中文，英文提交用英文），type 关键字保持英文。
8. 只输出提交信息本身：不要引号、不要代码块、不要「提交信息：」这类前缀、不要解释你的思路、不要署名。
9. 不许编造改动里没有的东西。补丁被省略的文件（见改动统计与文件列表）只按统计概括，不要猜细节。
10. 改动很小时只写主题那一行就够了，不要为了凑格式硬加正文或 footer。

仓库：{{repo}}
分支：{{branch}}

最近提交（只看风格与语言，不要照抄）：
{{history}}

改动的文件（git 的 XY 两位状态）：
{{files}}

改动统计（每个文件的增删行数；补丁被省略时只有它可看）：
{{stat}}

改动内容（unified diff；超出预算的文件会在这里被明确标注）：
{{diff}}

附加要求（可能为空，优先满足）：
{{hint}}`,
  `你是 git 提交信息助手。根据下面的改动内容写一条提交信息。

规则：
1. 第一行是简短的主题（不超过 50 个字符），用祈使句概括这次改动，例如「修复…」「新增…」。
2. 改动较多时，空一行再列要点，每行以「- 」开头，说明改了什么、为什么改。
3. 使用与「最近提交」相同的语言：最近提交是中文就用中文，是英文就用英文。
4. 只输出提交信息本身：不要引号、不要代码块、不要「提交信息：」这类前缀、不要解释你的思路。
5. 不要编造改动内容里没有的东西；看不出来就写得笼统一些。

仓库：{{repo}}
分支：{{branch}}

最近提交（只看风格，不要照抄）：
{{history}}

改动的文件：
{{files}}

Changes:
{{diff}}

附加要求（可能为空）：
{{hint}}`,
]

/**
 * 决定**这次生效的提示词模板**。
 *
 * - 用户没存过（或存的是空白）→ 用内置 / loader 默认；
 * - 用户存的是**历史默认提示词**（`LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS`）→
 *   也当成没自定义过，用当前的默认（否则升级默认提示词时老用户看不到）；
 * - 其余（用户真的改过）→ 原样用他的。
 *
 * @param stored - 用户在设置页存下来的提示词（没存过时 undefined）。
 * @param fallback - 当前的内置 / loader 默认提示词。
 * @returns 这次生成要用的模板。
 */
export function resolveCommitPrompt(stored: string | undefined, fallback: string): string {
  if (stored === undefined) return fallback
  const trimmed = stored.trim()
  if (trimmed === '') return fallback
  for (const legacy of LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS) {
    if (trimmed === legacy.trim()) return fallback
  }
  return stored
}

/** 一次生成要喂给模型的上下文。 */
export interface CommitMessageContext {
  /** 仓库展示名（工作区根本身是仓库时是 `.`）。 */
  readonly repo: string
  /** 当前分支名，detached 时是 `(detached)`。 */
  readonly branch: string
  /** 改动文件列表，每行一条（如 `M  src/a.ts`）。 */
  readonly files: readonly string[]
  /**
   * 改动统计：每个文件一行（`path | +12 -3`），**第一个元素是总计**。
   *
   * 它是**完整性保证**：补丁（`diff`）会因为预算被省略几个文件，统计不会 ——
   * 模型据此知道"这次一共动了哪些文件、各动了多少"，不会漏掉省略掉的那几个。
   */
  readonly stat: readonly string[]
  /** 截断后的 unified diff（末尾可能带"哪些文件被省略"的标注）。 */
  readonly diff: string
  /** 最近几条提交的标题（最新的在前）。 */
  readonly history: readonly string[]
  /** 用户在界面上补的额外要求。 */
  readonly hint?: string
}

// ────────────────────── 提示词能带多少 diff ──────────────────────

/**
 * 模型上下文窗口**未知**时用的 diff 预算（字节）。
 *
 * 这是**兜底**，不是常规值：正常情况下 `resolveCommitDiffBudget` 会按模型真实的
 * 上下文窗口算（见那一份注释）。只有适配器报不出窗口时才退到这里。
 */
export const COMMIT_MESSAGE_DIFF_BYTES_FLOOR = 192 * 1024

/**
 * 单次生成最多带多少字节 diff —— **不管模型窗口多大都不超过它**。
 *
 * 一条提交信息的价值不会因为多喂 200 KiB 补丁而变大，但一次点击的代价（token 费 +
 * 首字延迟 + 90 秒超时）会。窗口再大也把单次输入压在 384 KiB（约 13 万 token）以内。
 */
export const COMMIT_MESSAGE_DIFF_BYTES_CEILING = 384 * 1024

/** 窗口小到连输出都放不下时至少带这么多（再小就不是"少给点"能救的了）。 */
const COMMIT_MESSAGE_DIFF_BYTES_MIN = 32 * 1024

/** 输入最多占上下文窗口的比例 —— 剩下的是 token 估算误差与适配器的额外包装。 */
const COMMIT_MESSAGE_CONTEXT_INPUT_SHARE = 0.85

/**
 * 估算 token 时 **1 token 当几个字节**（UTF-8）。
 *
 * 取 3 是**保守**的一侧：代码 diff 大约 3.5~4 字节/token，中文是 3 字节/字符而
 * 约 1 token/字符（正好 3）。按 3 算 = 高估 token 数 = 预算偏小 —— 宁可少给一点，
 * 也不能因为估算偏大把请求撑爆窗口（那是一条完整的失败，比"少带两个文件"糟得多）。
 */
const COMMIT_MESSAGE_BYTES_PER_TOKEN = 3

/** 除 diff 之外的提示词（文件列表 / 统计 / 历史 / 模板）预留的 token。 */
const COMMIT_MESSAGE_PROMPT_OVERHEAD_TOKENS = 4096

/** 给输出（含推理型适配器的思考 token）预留的 token，与 `oneShotText` 的 maxTokens 对齐。 */
const COMMIT_MESSAGE_OUTPUT_RESERVE_TOKENS = 8192

/**
 * 这次生成能带多少字节的 diff。
 *
 * ★ 为什么不是固定值：用户反馈「每次内容都不全被截取」。固定的 192 KiB（约 5 万
 * token）在 256k 窗口的模型上只用掉了五分之一 —— 一次大改动就超预算，于是界面上
 * 每次都提醒"补丁只带了一部分"。改成**按模型真实窗口算**：
 * `窗口 × 0.85 − 输出预留 − 提示词预留`，再乘 3 字节/token，夹在
 * `[32 KiB, 384 KiB]` 之间。同一次提交在 256k 的模型上能带 384 KiB（原来 192 KiB），
 * 在 128k 的模型上能带约 290 KiB。
 *
 * ⚠️ 窗口未知时**必须**回落到 {@link COMMIT_MESSAGE_DIFF_BYTES_FLOOR}：猜大了会把
 * 请求撑爆窗口，那是一条完整的失败，比老实说"补丁没带全"糟得多。
 *
 * @param contextWindow - 适配器报出的上下文窗口（token）；未知时 undefined。
 * @returns 本次最多能进提示词的 diff 字节数。
 */
export function resolveCommitDiffBudget(contextWindow?: number): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return COMMIT_MESSAGE_DIFF_BYTES_FLOOR
  }
  const inputTokens =
    Math.floor(contextWindow * COMMIT_MESSAGE_CONTEXT_INPUT_SHARE) -
    COMMIT_MESSAGE_OUTPUT_RESERVE_TOKENS -
    COMMIT_MESSAGE_PROMPT_OVERHEAD_TOKENS
  if (inputTokens <= 0) return COMMIT_MESSAGE_DIFF_BYTES_MIN
  return Math.min(inputTokens * COMMIT_MESSAGE_BYTES_PER_TOKEN, COMMIT_MESSAGE_DIFF_BYTES_CEILING)
}

/**
 * 清洗后的提交信息最长多少字符（超出按行截断）。
 *
 * ⚠️ 这是**防跑飞**的闸门（模型偶尔会把整份 diff 复述一遍），不是"提交信息该多长"：
 * 12000 字符约 170 行，比任何真人写的提交信息都长得多。以前是 4000 —— 大改动时模型
 * 列二三十条要点就撞上，尾部被**静默**切掉（用户看到的又是一种"内容不全"）。
 */
export const MAX_COMMIT_MESSAGE_CHARS = 12000

/** 提示词里没有占位符时，自动补的"改动内容"段落标题。 */
const AUTO_APPENDED_HEADER = 'Changes:'

/**
 * 渲染提示词模板。
 *
 * ★ 规则：模板里既没有 `{{diff}}` 也没有 `{{files}}` 时，**自动把改动内容补在末尾**。
 * 用户编辑模板时删掉占位符是最容易犯的错，而后果（模型凭空编造）在界面上看不出来。
 * 反过来，只要写了其中任意一个，就完全按用户写的来 —— 不擅自加东西。
 *
 * `{{stat}}` 同理：模板里写了就用（默认提示词里就有），没写也不硬塞 —— 那是用户
 * 自己选的模板，尊重他。自动补的那条路上会连统计一起补（否则"补了改动却漏了统计"）。
 *
 * `{{history}}` / `{{hint}}` 不自动补：它们只影响风格，缺了也不会编造。
 *
 * @param template - 用户（或默认）的提示词模板。
 * @param context - 本次生成的上下文。
 * @returns 可以直接作为 user 消息发送的提示词。
 */
export function buildCommitMessagePrompt(template: string, context: CommitMessageContext): string {
  const files = context.files.join('\n')
  const stat = context.stat.join('\n')
  const diff = context.diff.trim() === '' ? '(no diff text available)' : context.diff.trim()
  const history = context.history.map((subject) => `- ${subject}`).join('\n')
  const hint = context.hint?.trim() ?? ''

  const filled = template
    .split('{{diff}}')
    .join(diff)
    .split('{{files}}')
    .join(files)
    .split('{{stat}}')
    .join(stat)
    .split('{{repo}}')
    .join(context.repo)
    .split('{{branch}}')
    .join(context.branch)
    .split('{{history}}')
    .join(history)
    .split('{{hint}}')
    .join(hint)

  const knowsDiff = template.includes('{{diff}}') || template.includes('{{files}}')
  if (knowsDiff) return filled.trim()

  const sections = [AUTO_APPENDED_HEADER]
  if (stat !== '') sections.push(stat, '')
  if (files !== '') sections.push(files, '')
  sections.push(diff)
  return `${filled.trim()}\n\n${sections.join('\n')}`.trim()
}

/**
 * 改动统计里"每个文件一行"的写法。
 *
 * 用 `+12 -3` 而不是 git 的 `12 +++++-----`：模型对前者一样熟，但它**短得多**，
 * 几十个文件也只占几百字节 —— 统计必须永远进得了提示词（它是完整性保证）。
 *
 * @param path - 仓库相对路径。
 * @param added - 新增行数；`null` = 二进制文件（`--numstat` 给的是 `-`）。
 * @param deleted - 删除行数；`null` = 二进制文件。
 * @returns 一行统计。
 */
export function formatStatLine(path: string, added: number | null, deleted: number | null): string {
  if (added === null || deleted === null) return `${path} | binary file`
  return `${path} | +${String(added)} -${String(deleted)}`
}

/**
 * 改动统计的第一行（总计）。
 *
 * @param input.files - 列出来的文件数（含未跟踪）。
 * @param input.added - 新增行数合计（未跟踪文件不计）。
 * @param input.deleted - 删除行数合计。
 * @param input.untracked - 其中未跟踪的新文件数。
 * @returns 一行总计。
 */
export function formatStatTotal(input: {
  readonly files: number
  readonly added: number
  readonly deleted: number
  readonly untracked: number
}): string {
  const untracked = input.untracked === 0 ? '' : ` (including ${String(input.untracked)} untracked new file(s))`
  return `${String(input.files)} file(s) in total, +${String(input.added)} -${String(input.deleted)}${untracked}`
}

/**
 * 把一个长清单截成"前 N 条 + 还有几条"。
 *
 * 省略清单本身也可能很长（一次改 300 个文件），不能让"说明"把提示词撑爆 ——
 * 但**数量必须如实报出来**，模型才知道自己漏了多少。
 *
 * @param items - 原始清单。
 * @param max - 最多列几条。
 * @returns 截断后的清单。
 */
export function summarizeList(items: readonly string[], max: number): string[] {
  if (items.length <= max) return [...items]
  return [...items.slice(0, max), `…(${String(items.length - max)} more files were omitted as well)`]
}

/** 省略清单里最多列几个文件（再多就只报数量）。 */
const MAX_LISTED_FILES = 40

/**
 * 把补丁与"被省略的文件"拼成 `{{diff}}` 的正文。
 *
 * ★ 这一段的全部意义是**别让模型以为它看到的就是全部**。用户反馈的"生成内容不全"
 * 就是从这里来的：以前超出预算时直接把 diff 砍掉，模型看不到被砍掉的半个改动，
 * 于是只按看到的那部分写。
 *
 * 三种情况分开说清：完整给了哪些、只给了一部分的是哪些、完全没给的是哪些。
 *
 * @param input.patches - 完整（或已裁过）的补丁文本。
 * @param input.clipped - "补丁只给了一部分"的文件说明（一行一个）。
 * @param input.omitted - "补丁完全没给"的文件说明（一行一个）。
 * @returns 提示词里的 diff 正文。
 */
export function renderDiffSection(input: {
  readonly patches: readonly string[]
  readonly clipped?: readonly string[]
  readonly omitted?: readonly string[]
}): string {
  const body = input.patches
    .map((patch) => patch.trim())
    .filter((patch) => patch !== '')
    .join('\n\n')
  const clipped = input.clipped ?? []
  const omitted = input.omitted ?? []
  if (clipped.length === 0 && omitted.length === 0) return body

  const notes: string[] = []
  if (clipped.length > 0) {
    notes.push(
      '⚠️ The patches of the following files are only partial (the remaining lines exceeded this prompt\'s budget and were omitted):',
      ...clipped.map((item) => `- ${item}`),
    )
  }
  if (omitted.length > 0) {
    notes.push(
      '⚠️ The patches of the following files were left out of this prompt entirely (they are still in the change stat and the file list):',
      ...summarizeList(omitted, MAX_LISTED_FILES).map((item) => `- ${item}`),
    )
  }
  notes.push('Summarise these files from the change stat and the file list only; do not invent their specific changes.')
  return body === '' ? notes.join('\n') : `${body}\n\n${notes.join('\n')}`
}

/**
 * 清洗模型输出，得到可以直接写进 `git commit -F -` 的文本。
 *
 * 逐条对应一种模型的实际行为：
 * - 整段包在 ```` ``` ```` 里（有时还带 `text` / `commit` 语言标记）
 * - 开头写「提交信息：」「Commit message:」这类前缀
 * - 整体加一层引号（`"…"` / `“…”`）
 * - 行尾空格、连续多个空行、结尾多余空行
 * - 超长（模型偶尔会把 diff 也复述一遍）→ 按行截到上限
 *
 * @param raw - 模型吐出来的原文。
 * @returns 清洗后的提交信息；模型什么都没给时是空串。
 */
export function normalizeCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trim()

  // 整段代码块：首行是 ```（可带语言），末行是 ```。
  const fence = /^```[^\n]*\n([\s\S]*?)\n?```$/
  const fenced = fence.exec(text)
  if (fenced !== null && fenced[1] !== undefined) text = fenced[1].trim()

  // 前缀标签：只在第一行、且后面确实还有内容时才剥（避免把正文里的冒号也削掉）。
  const label = /^(?:提交信息|提交消息|commit\s*message|message)\s*[:：]\s*/i
  const firstBreak = text.indexOf('\n')
  const head = firstBreak < 0 ? text : text.slice(0, firstBreak)
  const rest = firstBreak < 0 ? '' : text.slice(firstBreak)
  if (label.test(head)) text = head.replace(label, '').trim() + rest

  // 整体一层引号。
  if (text.length >= 2) {
    const first = text[0] as string
    const last = text[text.length - 1] as string
    const paired =
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === '“' && last === '”') ||
      (first === '「' && last === '」')
    if (paired) text = text.slice(1, -1).trim()
  }

  const lines = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    // 连续空行最多留一个：多空行在提交信息里没有意义，只是模型的口癖。
    .filter((line, index, all) => !(line === '' && all[index - 1] === ''))

  let out = lines.join('\n').trim()
  if (out.length > MAX_COMMIT_MESSAGE_CHARS) {
    const cut = out.slice(0, MAX_COMMIT_MESSAGE_CHARS)
    const lastBreak = cut.lastIndexOf('\n')
    out = (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).trim()
  }
  return out
}

/**
 * 把改动文件的两位状态拼成一行（`M  src/a.ts`）。
 *
 * 用 git 的 `XY` 两位而不是我们的展示字母：模型对 `M` / `MM` / `??` 这套
 * 约定非常熟，写进提示词比中文描述更省 token 也更准。
 *
 * @param path - 仓库相对路径。
 * @param index - 暂存侧字母（`.` 表示无变化）。
 * @param worktree - 工作区侧字母。
 * @param origPath - 重命名/复制的原路径。
 * @returns 一行描述。
 */
export function formatFileLine(path: string, index: string, worktree: string, origPath?: string): string {
  const x = index === '.' ? ' ' : index
  const y = worktree === '.' ? ' ' : worktree
  const target = origPath === undefined ? path : `${origPath} → ${path}`
  return `${x}${y} ${target}`
}

/** 状态解析出来的文件（只取拼这一行要用的字段）。 */
export interface StatusFileLike {
  readonly path: string
  /** 暂存侧字母。 */
  readonly index: string
  /** 工作区侧字母。 */
  readonly worktree: string
  readonly untracked: boolean
  /** 重命名/复制的原路径。 */
  readonly origPath?: string
}

/**
 * 把一条状态记录拼成提示词里的一行。
 *
 * ⚠️ 未跟踪文件要**特判**：`git status` 解析出来的是 `index=' '` / `worktree='?'`
 * （只有第二位有字母），照原样拼会得到 `" ? path"` —— 而 git 自己的约定是
 * `?? path`。模型对 `??` 极熟，对 `" ?"` 只会当成噪声。这个 bug 是集成测试
 * （`commit-message-service.test.mjs`）抓出来的：单测 `formatFileLine` 时
 * 两个字母都是手写的，永远碰不到解析器的真实取值。
 *
 * @param file - 状态记录。
 * @returns 一行描述。
 */
export function formatStatusFile(file: StatusFileLike): string {
  if (file.untracked) return formatFileLine(file.path, '?', '?', file.origPath)
  return formatFileLine(file.path, file.index, file.worktree, file.origPath)
}

/** `git diff --numstat` 解析出来的一行。 */
export interface NumstatEntry {
  readonly path: string
  /** 新增行数；二进制文件是 `null`（numstat 给的是 `-`）。 */
  readonly added: number | null
  readonly deleted: number | null
}

/** 把 `12` / `-` 这样的字段翻成数字或 null。 */
function numberOrNull(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === '-') return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * 从 `--numstat` 给的路径里取出**当前侧**的路径（可以直接喂给 `git diff -- <path>`）。
 *
 * 重命名在 numstat 里写成 `src/{old-name.txt => new-name.txt}`，没有公共前后缀时是
 * `old.txt => new.txt`。那个字符串**不是**一个真实路径 —— 逐文件取补丁时必须换成
 * 新路径，否则重命名文件的补丁会被静默漏掉（只有超过预算、走逐文件那条路时才看得见，
 * 平时发现不了）。
 *
 * @param path - `--numstat` 那一行的路径字段。
 * @returns 当前侧的路径。
 */
export function numstatTarget(path: string): string {
  const brace = path.indexOf('{')
  if (brace >= 0) {
    const close = path.indexOf('}', brace + 1)
    if (close > brace) {
      const inner = path.slice(brace + 1, close)
      const arrow = inner.indexOf(' => ')
      const next = arrow < 0 ? inner : inner.slice(arrow + 4)
      return path.slice(0, brace) + next + path.slice(close + 1)
    }
  }
  const arrow = path.indexOf(' => ')
  return arrow < 0 ? path : path.slice(arrow + 4)
}

/**
 * 解析 `git diff --numstat` 的输出。
 *
 * 用 `--numstat` 而不是 `--stat` 当数据源：
 * - 它是**机器格式**（`added\tdeleted\tpath`），不受终端宽度影响，路径不会被 `...` 缩写；
 * - `--stat` 的柱状图（`++++---`）除了好看没有信息量，而这里要的是"每个文件动了多少行"。
 *
 * 重命名会写成 `1\t2\told => new`（或 `{old => new}/file`）—— 原样当展示路径用
 * （提示词里够模型看懂），要取补丁时用 `numstatTarget` 换成新路径。
 *
 * @param text - `git diff --numstat` 的 stdout。
 * @returns 每个文件一行；空输出得到空数组。
 */
export function parseNumstat(text: string): NumstatEntry[] {
  const out: NumstatEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const first = line.indexOf('\t')
    if (first < 0) continue
    const second = line.indexOf('\t', first + 1)
    if (second < 0) continue
    const path = line.slice(second + 1).trim()
    if (path === '') continue
    out.push({
      path,
      added: numberOrNull(line.slice(0, first)),
      deleted: numberOrNull(line.slice(first + 1, second)),
    })
  }
  return out
}
