/**
 * 「AI 写提交信息」纯函数部分的测试。
 *
 * 跑法：`pnpm --filter dsh-ide-git test`
 *
 * 这里钉住的三件事都是"错了在界面上看不出来"的：
 *   · 用户把提示词模板里的 `{{diff}}` 删了 —— 模型看不到改动，照样编一条
 *   · 模型把答案包在 ```` ``` ```` 里 / 加了「提交信息：」前缀 —— 会原样进 git 历史
 *   · 路由降级链（设置 → 会话 → 默认）反了 —— 设置项看起来不生效
 */
import { strict as assert } from 'node:assert'
import {
  COMMIT_MESSAGE_DIFF_BYTES_CEILING,
  COMMIT_MESSAGE_DIFF_BYTES_FLOOR,
  DEFAULT_COMMIT_MESSAGE_PROMPT,
  LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS,
  MAX_COMMIT_MESSAGE_CHARS,
  buildCommitMessagePrompt,
  formatFileLine,
  formatStatLine,
  formatStatTotal,
  formatStatusFile,
  normalizeCommitMessage,
  numstatTarget,
  parseNumstat,
  pickModelRoute,
  renderDiffSection,
  resolveCommitDiffBudget,
  resolveCommitPrompt,
  summarizeList,
} from '../lib/commit-message.js'

let passed = 0
let failed = 0

/**
 * 跑一个断言。
 * @param label - 断言名。
 * @param fn - 断言体。
 */
function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${label}`)
  } catch (cause) {
    failed += 1
    console.log(`  ✗ ${label}\n      ${String(cause.message ?? cause)}`)
  }
}

/** 一份测试用的上下文。 */
const context = {
  repo: '.',
  branch: 'main',
  files: ['M  src/a.ts', '?? new.txt'],
  stat: ['共 2 个文件，+3 -1（含 1 个未跟踪的新文件）', 'src/a.ts | +2 -1', 'new.txt | 未跟踪的新文件'],
  diff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
  history: ['修复登录超时', 'feat: 新增导出'],
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 默认提示词 ──')
check('默认提示词带齐了改动/文件/统计/历史四个占位符', () => {
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('{{diff}}'))
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('{{files}}'))
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('{{stat}}'))
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('{{history}}'))
})

check('默认提示词是 Conventional Commits 规范（type 白名单 + 50/72 约定）', () => {
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('Conventional Commits 1.0.0'))
  for (const type of ['feat', 'fix', 'refactor', 'chore', 'revert']) {
    assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes(type), `type 白名单里有 ${type}`)
  }
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('BREAKING CHANGE'))
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('50 characters'))
  assert.ok(DEFAULT_COMMIT_MESSAGE_PROMPT.includes('72 characters'))
})

check('默认提示词渲染后没有残留占位符', () => {
  const rendered = buildCommitMessagePrompt(DEFAULT_COMMIT_MESSAGE_PROMPT, context)
  assert.ok(!rendered.includes('{{'))
  assert.ok(rendered.includes('diff --git a/src/a.ts'))
  assert.ok(rendered.includes('修复登录超时'))
  assert.ok(rendered.includes('Branch: main'))
  assert.ok(rendered.includes('src/a.ts | +2 -1'))
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 提示词渲染：占位符缺失 ──')
check('模板删掉了 {{diff}} 和 {{files}} → 自动补上改动内容', () => {
  const rendered = buildCommitMessagePrompt('只写一条提交信息，别啰嗦。', context)
  assert.ok(rendered.startsWith('只写一条提交信息'))
  assert.ok(rendered.includes('Changes:'))
  assert.ok(rendered.includes('diff --git a/src/a.ts'))
  assert.ok(rendered.includes('M  src/a.ts'))
})

check('模板只写了 {{diff}} → 不重复补文件列表（完全按用户写的来）', () => {
  const rendered = buildCommitMessagePrompt('要求：{{diff}}', context)
  assert.equal(rendered, '要求：diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new')
})

check('{{hint}} 为空时替换成空串，不留下占位符', () => {
  const rendered = buildCommitMessagePrompt('附加：{{hint}}\n{{diff}}', context)
  assert.equal(rendered, '附加：\ndiff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new')
})

check('{{hint}} 有值时按用户要求带进去', () => {
  const rendered = buildCommitMessagePrompt('附加：{{hint}}\n{{diff}}', { ...context, hint: '用英文写' })
  assert.ok(rendered.startsWith('附加：用英文写'))
  assert.ok(!rendered.includes('{{hint}}'))
})

check('diff 为空时给一句占位，不让模型面对空白', () => {
  const rendered = buildCommitMessagePrompt('{{diff}}', { ...context, diff: '   ' })
  assert.ok(rendered.includes('(no diff text available)'))
})

check('模板里没写 {{stat}} → 不硬塞（用户自己的模板要尊重）', () => {
  const rendered = buildCommitMessagePrompt('要求：{{diff}}', context)
  assert.ok(!rendered.includes('共 2 个文件'))
})

check('模板里写了 {{stat}} → 统计替换进去', () => {
  const rendered = buildCommitMessagePrompt('统计：\n{{stat}}\n{{diff}}', context)
  assert.ok(rendered.includes('共 2 个文件，+3 -1'))
  assert.ok(rendered.includes('new.txt | 未跟踪的新文件'))
})

check('模板什么占位符都没有 → 自动补的那段连统计一起补（不是只补 diff）', () => {
  const rendered = buildCommitMessagePrompt('只写一条提交信息，别啰嗦。', context)
  assert.ok(rendered.includes('Changes:'))
  assert.ok(rendered.includes('src/a.ts | +2 -1'))
  assert.ok(rendered.includes('diff --git a/src/a.ts'))
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 旧默认提示词的自动升级 ──')
check('★ 用户存的是历史内置默认提示词 → 当成没自定义过，用当前默认', () => {
  assert.equal(LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS.length >= 1, true, '名单非空')
  for (const legacy of LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS) {
    assert.equal(resolveCommitPrompt(legacy, DEFAULT_COMMIT_MESSAGE_PROMPT), DEFAULT_COMMIT_MESSAGE_PROMPT)
    assert.equal(resolveCommitPrompt(`  ${legacy}\n`, DEFAULT_COMMIT_MESSAGE_PROMPT), DEFAULT_COMMIT_MESSAGE_PROMPT)
  }
})

check('用户真的改过提示词 → 原样用他的（绝不覆盖）', () => {
  assert.equal(resolveCommitPrompt('我的模板 {{diff}}', DEFAULT_COMMIT_MESSAGE_PROMPT), '我的模板 {{diff}}')
})

check('没存过 / 存的是空白 → 用默认', () => {
  assert.equal(resolveCommitPrompt(undefined, '默认'), '默认')
  assert.equal(resolveCommitPrompt('   \n ', '默认'), '默认')
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 补丁正文：完整性说明 ──')
check('没有被省略的文件时，正文就是补丁本身（不加任何说明）', () => {
  assert.equal(renderDiffSection({ patches: ['diff --git a/a\n+1'] }), 'diff --git a/a\n+1')
})

check('★ 有文件被省略时，逐个列出来并明确说"不要编造"', () => {
  const rendered = renderDiffSection({
    patches: ['diff --git a/a\n+1'],
    omitted: ['b.ts（超出本次提示词预算）', 'c.ts（单个文件的补丁超过 512 KiB）'],
  })
  assert.ok(rendered.startsWith('diff --git a/a'))
  assert.ok(rendered.includes('left out of this prompt entirely'))
  assert.ok(rendered.includes('- b.ts（超出本次提示词预算）'))
  assert.ok(rendered.includes('- c.ts（单个文件的补丁超过 512 KiB）'))
  assert.ok(rendered.includes('do not invent'))
})

check('有文件只给了一部分时，和"完全没给"分开说', () => {
  const rendered = renderDiffSection({
    patches: [],
    clipped: ['big.ts（前 10 行已给，另有 900 行被省略）'],
  })
  assert.ok(rendered.includes('only partial'))
  assert.ok(rendered.includes('- big.ts（前 10 行已给，另有 900 行被省略）'))
  assert.ok(!rendered.includes('left out of this prompt'))
})

check('省略清单太长时只列前 40 条，但数量如实报出来', () => {
  const items = Array.from({ length: 45 }, (_, index) => `f${String(index)}.ts`)
  const listed = summarizeList(items, 40)
  assert.equal(listed.length, 41)
  assert.equal(listed[40], '…(5 more files were omitted as well)')
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 改动统计 ──')
check('统计行用 +N -M 写法（短，几十个文件也占不了多少）', () => {
  assert.equal(formatStatLine('src/a.ts', 12, 3), 'src/a.ts | +12 -3')
  assert.equal(formatStatLine('logo.png', null, null), 'logo.png | binary file')
})

check('总计行带文件数与增删合计；没有未跟踪文件时不提它', () => {
  assert.equal(
    formatStatTotal({ files: 3, added: 12, deleted: 3, untracked: 1 }),
    '3 file(s) in total, +12 -3 (including 1 untracked new file(s))',
  )
  assert.equal(formatStatTotal({ files: 1, added: 0, deleted: 1, untracked: 0 }), '1 file(s) in total, +0 -1')
})

check('解析 --numstat：普通文件 / 二进制 / 重命名', () => {
  const parsed = parseNumstat('12\t3\tsrc/a.ts\n-\t-\tlogo.png\n1\t2\told.ts => new.ts\n')
  assert.deepEqual(parsed, [
    { path: 'src/a.ts', added: 12, deleted: 3 },
    { path: 'logo.png', added: null, deleted: null },
    { path: 'old.ts => new.ts', added: 1, deleted: 2 },
  ])
})

check('解析 --numstat：空输出与垃圾行都不炸', () => {
  assert.deepEqual(parseNumstat(''), [])
  assert.deepEqual(parseNumstat('\n没有制表符的行\n'), [])
})

check('★ 重命名的展示路径要能换回"当前侧"的真实路径（否则取补丁时静默漏掉）', () => {
  assert.equal(numstatTarget('src/{old-name.txt => new-name.txt}'), 'src/new-name.txt')
  assert.equal(numstatTarget('src/sub/{keep.txt => renamed.txt}'), 'src/sub/renamed.txt')
  assert.equal(numstatTarget('old.txt => new.txt'), 'new.txt')
  assert.equal(numstatTarget('src/普通文件.ts'), 'src/普通文件.ts')
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 模型输出清洗 ──')
check('剥掉整段 ``` 代码块', () => {
  assert.equal(normalizeCommitMessage('```\nfix: 修复登录\n```'), 'fix: 修复登录')
})

check('剥掉带语言标记的代码块', () => {
  assert.equal(normalizeCommitMessage('```text\nfix: 修复登录\n```'), 'fix: 修复登录')
})

check('剥掉「提交信息：」前缀但保留正文', () => {
  assert.equal(normalizeCommitMessage('提交信息：fix: 修复登录'), 'fix: 修复登录')
})

check('剥掉英文前缀', () => {
  assert.equal(normalizeCommitMessage('Commit message: fix login'), 'fix login')
})

check('正文里出现的冒号不会被误削', () => {
  assert.equal(normalizeCommitMessage('fix: 修复登录超时'), 'fix: 修复登录超时')
})

check('剥掉整体一层引号', () => {
  assert.equal(normalizeCommitMessage('"fix: 修复登录"'), 'fix: 修复登录')
  assert.equal(normalizeCommitMessage('“fix: 修复登录”'), 'fix: 修复登录')
})

check('行尾空格与连续空行被收敛', () => {
  assert.equal(normalizeCommitMessage('fix: a  \n\n\n\n- b\n\n'), 'fix: a\n\n- b')
})

check('超长输出按行截断到上限内', () => {
  const long = '主题\n\n' + 'x'.repeat(MAX_COMMIT_MESSAGE_CHARS * 2)
  const out = normalizeCommitMessage(long)
  assert.ok(out.length <= MAX_COMMIT_MESSAGE_CHARS)
  assert.ok(out.startsWith('主题'))
})

check('空输入得到空串（调用方据此报错，而不是提交一个空消息）', () => {
  assert.equal(normalizeCommitMessage('   \n  '), '')
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 提示词能带多少 diff（按模型窗口算）──')

check('窗口未知 → 用固定兜底预算（不猜窗口，猜大了请求会被撑爆）', () => {
  assert.equal(resolveCommitDiffBudget(), COMMIT_MESSAGE_DIFF_BYTES_FLOOR)
})

check('窗口是 0 / 负数 / NaN → 一律按未知处理', () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(resolveCommitDiffBudget(bad), COMMIT_MESSAGE_DIFF_BYTES_FLOOR, String(bad))
  }
})

check('★ 256k 窗口（本机 opencode-go-custom 报的就是它）→ 拉到上限 384 KiB', () => {
  // 用户反馈「每次内容都不全被截取」就是这么来的：固定 192 KiB 在 256k 窗口上
  // 只用了五分之一，两三百 KB 的提交每次都超预算。
  assert.equal(resolveCommitDiffBudget(262_144), COMMIT_MESSAGE_DIFF_BYTES_CEILING)
  assert.ok(COMMIT_MESSAGE_DIFF_BYTES_CEILING > COMMIT_MESSAGE_DIFF_BYTES_FLOOR)
})

check('128k 窗口 → 比兜底大、比上限小（按 窗口×0.85−预留 折算成字节）', () => {
  const budget = resolveCommitDiffBudget(131_072)
  const expected = (Math.floor(131_072 * 0.85) - 8192 - 4096) * 3
  assert.equal(budget, expected)
  assert.ok(budget > COMMIT_MESSAGE_DIFF_BYTES_FLOOR, `实际 ${String(budget)}`)
  assert.ok(budget < COMMIT_MESSAGE_DIFF_BYTES_CEILING)
})

check('窗口越大预算越大，但永远不超过上限', () => {
  const budgets = [16_384, 32_768, 65_536, 131_072, 262_144, 1_048_576, 10_000_000].map((w) =>
    resolveCommitDiffBudget(w),
  )
  for (let i = 1; i < budgets.length; i += 1) {
    assert.ok(budgets[i] >= budgets[i - 1], `第 ${String(i)} 项回落了：${String(budgets[i])}`)
  }
  assert.equal(budgets[budgets.length - 1], COMMIT_MESSAGE_DIFF_BYTES_CEILING)
})

check('小窗口（32k）不会被兜底预算顶到溢出：按窗口算出来只会更小', () => {
  const budget = resolveCommitDiffBudget(32_768)
  assert.ok(budget > 0)
  assert.ok(budget < COMMIT_MESSAGE_DIFF_BYTES_FLOOR, `实际 ${String(budget)}`)
  assert.ok(Number.isInteger(budget))
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 模型路由挑选 ──')
const session = { provider: 'deepseek', model: 'deepseek-chat' }
const fallback = { provider: 'deepseek', model: 'deepseek-reasoner' }

check('设置里配全了 → 用设置里的（压过会话）', () => {
  const picked = pickModelRoute({
    configured: { provider: 'openai', model: 'gpt-x' },
    session,
    fallback,
  })
  assert.deepEqual(picked, { route: { provider: 'openai', model: 'gpt-x' }, source: 'configured' })
})

check('设置留空 → 跟着会话当前选中的模型走', () => {
  const picked = pickModelRoute({ configured: { provider: '', model: '' }, session, fallback })
  assert.deepEqual(picked, { route: session, source: 'session' })
})

check('只填了 provider 的一半 → 视为没配，退回会话', () => {
  const picked = pickModelRoute({ configured: { provider: 'openai', model: '' }, session, fallback })
  assert.equal(picked.source, 'session')
})

check('没有会话路由 → 退回部署默认', () => {
  const picked = pickModelRoute({ configured: { provider: '', model: '' }, fallback })
  assert.deepEqual(picked, { route: fallback, source: 'default' })
})

check('三个都没有 → undefined（界面报「没有可用模型」而不是硬发一个空路由）', () => {
  assert.equal(pickModelRoute({ configured: { provider: '', model: '' } }), undefined)
})

// ── 推理等级：跟着它那一层的路由走，不跨层套用 ──
check('设置里配了等级 → 等级跟着设置里的路由一起选中', () => {
  const picked = pickModelRoute({
    configured: { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' },
    session,
    fallback,
  })
  assert.deepEqual(picked.route, { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' })
})

check('等级留空 → 路由里没有这个键（适配器用自己的默认）', () => {
  const picked = pickModelRoute({
    configured: { provider: 'openai', model: 'gpt-x', reasoningEffort: '' },
    session,
  })
  assert.deepEqual(picked.route, { provider: 'openai', model: 'gpt-x' })
  assert.equal('reasoningEffort' in picked.route, false)
})

check('等级两边的空白会被去掉（用户从别处粘进来的）', () => {
  const picked = pickModelRoute({
    configured: { provider: 'openai', model: 'gpt-x', reasoningEffort: '  high  ' },
  })
  assert.equal(picked.route.reasoningEffort, 'high')
})

check('★ 设置里只配了等级、没配 provider/model → 用会话的等级，不套用设置里那个', () => {
  const picked = pickModelRoute({
    configured: { provider: '', model: '', reasoningEffort: 'high' },
    session: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
  })
  assert.equal(picked.source, 'session')
  assert.equal(picked.route.reasoningEffort, 'low')
})

check('会话那一层没给等级 → 会话路由就是不带等级的（不拿设置的补）', () => {
  const picked = pickModelRoute({
    configured: { provider: '', model: '', reasoningEffort: 'high' },
    session,
  })
  assert.equal('reasoningEffort' in picked.route, false)
})

check('部署默认的等级也跟着部署默认的路由', () => {
  const picked = pickModelRoute({
    configured: { provider: '', model: '' },
    fallback: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' },
  })
  assert.deepEqual(picked.route, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'max',
  })
})

// ══════════════════════════════════════════════════════════════════
console.log('\n── 文件行格式 ──')
check('暂存侧有变化的文件按 git 的 XY 两位写', () => {
  assert.equal(formatFileLine('src/a.ts', 'M', '.'), 'M  src/a.ts')
})

check('未跟踪文件写成 ??', () => {
  assert.equal(formatFileLine('new.txt', '?', '?'), '?? new.txt')
})

check('重命名写出原路径', () => {
  assert.equal(formatFileLine('b.ts', 'R', '.', 'a.ts'), 'R  a.ts → b.ts')
})

check('★ 状态记录里的未跟踪文件（index=" "、worktree="?"）要拼成 ??，不是 " ?"', () => {
  // 这是集成测试抓到的真实取值：`git status` 的 `?` 行只有第二位有字母。
  assert.equal(
    formatStatusFile({ path: 'new.txt', index: ' ', worktree: '?', untracked: true }),
    '?? new.txt',
  )
})

check('状态记录里的普通改动照原样两位（未暂存的 M 在第二位）', () => {
  assert.equal(
    formatStatusFile({ path: 'README.md', index: '.', worktree: 'M', untracked: false }),
    ' M README.md',
  )
})

// ══════════════════════════════════════════════════════════════════
console.log(failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
