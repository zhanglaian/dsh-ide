/**
 * 阶段 8 的测试（一）：提交图的**泳道排版**。
 *
 * 跑法：`pnpm --filter dsh-ide test`
 *
 * 为什么单独测这个：泳道画错了**不会报错**，只会"看着有点乱"——线连到别的分支上、
 * 两条分支串成一个颜色、合并点少画一条线，肉眼很难当场发现。所以把
 * `src/client/scm/graph.ts` 里的纯函数逐条钉住。
 *
 * ⚠️ 这个文件是**客户端**代码（`tsconfig.json` 明确 exclude 了 `src/client/**`，
 * 它由 tsdown 打包、不进 `lib/`），所以测试不能 `import '../lib/...'`。
 * 这里用 TypeScript 编译器的 `transpileModule` 现场把它转成 ESM，再用 data: URL
 * 导入 —— 转译会**擦掉类型导入**（`import type`），所以那个文件必须保持
 * "零运行时依赖"（只有类型和纯函数）。这条约束写在这里，改坏了会当场报错。
 */
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const source = readFileSync(new URL('../src/client/scm/graph.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  fileName: 'graph.ts',
}).outputText
const graph = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
const { layoutGraph, parseRefs, relativeDate, LANE_COLORS } = graph

let failed = 0
let passed = 0

/** 断言相等。 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

/** 断言为真。 */
function ok(value, label) {
  eq(value === true, true, label)
}

/** 造一条提交。 */
function commit(sha, parents, extra = {}) {
  return {
    sha,
    short: sha.slice(0, 7),
    subject: `提交 ${sha}`,
    author: '探针',
    date: '2024-05-06T10:00:00+08:00',
    refs: [],
    parents,
    ...extra,
  }
}

console.log('1) 一条直线（没有分支）')
{
  // c <- b <- a（a 最新）
  const { rows, lanes } = layoutGraph([commit('a', ['b']), commit('b', ['c']), commit('c', [])])
  eq(lanes, 1, '只有一条泳道')
  eq(rows.map((row) => row.lane), [0, 0, 0], '三行都在第 0 列')
  eq(rows.map((row) => row.start), [true, false, false], '只有第一行是泳道起点')
  eq(rows.map((row) => row.through.length), [0, 0, 0], '没有过路线')
  eq(rows.map((row) => row.width), [1, 1, 1], '单线时每行只占 1 列')
  eq(rows[0].edges, [{ from: 0, to: 0, color: 0 }], '第一行一条向下的直线')
  eq(rows[2].edges, [], '根提交没有向下的线')
}

console.log('2) 分叉 + 合并（--all 的典型形状）')
{
  /*
   * m（合并 a、b）→ a → base → root
   *                ↘ b ↗
   * 提交顺序（拓扑序）：m, a, b, base, root
   */
  const { rows, lanes } = layoutGraph([
    commit('m', ['a', 'b']),
    commit('a', ['base']),
    commit('b', ['base']),
    commit('base', ['root']),
    commit('root', []),
  ])
  eq(lanes, 2, '两条泳道')
  eq(rows.map((row) => row.lane), [0, 0, 1, 0, 0], 'm/a 在 0 列，b 在 1 列')
  eq(rows[0].edges.length, 2, '合并提交有两条向下的线')
  eq(rows[0].edges[1], { from: 0, to: 1, color: 0 }, '第二个父提交斜到第 1 列')
  eq(rows[1].through, [{ lane: 1, color: 1 }], 'a 那一行里，b 的泳道是过路线')
  eq(rows[2].through, [{ lane: 0, color: 0 }], 'b 那一行里，主干是过路线')
  eq(rows[3].lane, 0, 'base 回到主干（b 汇进来了）')
  eq(rows[3].through, [], '汇合之后没有过路线')
  eq(rows[4].lane, 0, 'root 也在主干')
  // ★ 用户 2026-10-23："当有多个分支时，图表的文字离前面的链条太远了。"
  //   所以列宽**按行算**：合并后的 base/root 只占 1 列，不该被整图最大列数撑宽。
  eq(rows.map((row) => row.width), [2, 2, 2, 1, 1], '每行按自己用到的泳道算宽')
}

console.log('3) 两条互不相干的分支（--all 下两个尖端）')
{
  const { rows, lanes } = layoutGraph([
    commit('x', ['x1']),
    commit('y', ['y1']),
    commit('x1', []),
    commit('y1', []),
  ])
  eq(lanes, 2, '两条泳道')
  eq(rows.map((row) => row.lane), [0, 1, 0, 1], '各自占一列，互不干扰')
  eq(rows.map((row) => row.start), [true, true, false, false], '两个尖端都是起点')
  // ⚠️ 第 0 行时第二条分支**还没出现过**（它在第 1 行才作为尖端进来），
  //    所以第 0 行没有过路线；从第 1 行起，两条线互相路过。
  eq(rows[0].through, [], '第一行还没有别的分支')
  eq(rows[1].through, [{ lane: 0, color: 0 }], '第二行里主干是过路线')
  eq(rows.map((row) => row.width), [1, 2, 2, 2], '宽度跟着本行实际画到的最后一列走')
}

console.log('4) 泳道颜色：一条分支一个色，空槽复用但颜色重新发')
{
  const { rows } = layoutGraph([
    commit('a', ['b']),
    commit('b', []),
    commit('c', ['d']),
    commit('d', []),
  ])
  eq(rows[0].color, 0, '第一条分支是 0 号色')
  // b 是根提交 → 泳道 0 被释放并收尾；c 复用这个槽位，但它是**另一条分支**，
  // 所以拿的是下一号颜色（同槽不同色，比"接着用上一个分支的颜色"更好认）。
  eq(rows[2].lane, 0, 'c 复用了空出来的槽位')
  eq(rows[2].color, 1, '换了分支就换颜色')
  ok(rows.every((row) => row.color < LANE_COLORS.length), '颜色索引不越界')
  ok(LANE_COLORS.length >= 5, '至少五个颜色（git 图里同时活跃的分支很少更多）')
  ok(
    LANE_COLORS.every((color) => color.startsWith('var(--dsw-alias-')),
    '配色只用平台里真实存在的语义令牌',
  )
}

console.log('5) HEAD 环 + 空输入')
{
  const { rows } = layoutGraph([commit('a', ['b']), commit('b', [])], { head: 'b' })
  eq(rows.map((row) => row.head), [false, true], 'head 标记落在 sha 相等的那一行')
  eq(layoutGraph([]), { rows: [], lanes: 0 }, '空历史 → 空图（没有泳道）')
}

console.log('6) 解析 %D 装饰（--decorate=full 的全名）')
{
  eq(
    parseRefs(['HEAD -> refs/heads/main', 'refs/remotes/origin/main', 'refs/tags/v1.0']),
    [
      { name: 'main', kind: 'head' },
      { name: 'origin/main', kind: 'remote' },
      { name: 'v1.0', kind: 'tag' },
    ],
    'HEAD / 远端分支 / tag 各归各类',
  )
  eq(
    parseRefs(['refs/heads/feature/login']),
    [{ name: 'feature/login', kind: 'branch' }],
    '带斜杠的**本地**分支不会被当成远端（这正是要用全名的原因）',
  )
  eq(
    parseRefs(['origin/main']),
    [{ name: 'origin/main', kind: 'remote' }],
    '短名兜底：origin/xxx 按远端算',
  )
  eq(parseRefs(['refs/remotes/origin/HEAD', 'HEAD']), [], '符号引用和分离头指针都不占标签')
  eq(parseRefs(['tag: v2']), [{ name: 'v2', kind: 'tag' }], '短名兜底：tag: 前缀')
}

console.log('7) 相对时间')
{
  const now = Date.parse('2024-05-06T12:00:00+08:00')
  /*
   * `relativeDate` 只算"用哪条文案、参数是什么"，翻文案的 `t` 由调用方传进来
   * （这个文件是纯函数，见 src/client/scm/graph.ts 顶部的约束说明）。
   * 所以这里断言的**是键名和参数**，不是某一种语言的最终文字。
   */
  const t = (key, params) => (params === undefined ? key : `${key}(${params.p1})`)
  eq(relativeDate('2024-05-06T11:59:30+08:00', t, now), 'graph.justNow', '30 秒前 = 刚刚')
  eq(relativeDate('2024-05-06T11:30:00+08:00', t, now), 'graph.minutesAgo(30)', '分钟')
  eq(relativeDate('2024-05-06T09:00:00+08:00', t, now), 'graph.hoursAgo(3)', '小时')
  eq(relativeDate('2024-05-03T12:00:00+08:00', t, now), 'graph.daysAgo(3)', '天')
  eq(relativeDate('2024-01-01T12:00:00+08:00', t, now), '2024-01-01', '超过 30 天给日期')
  eq(relativeDate('不是时间', t, now), '不是时间', '解析不了就原样返回，不抛')
}

console.log(`\n${failed === 0 ? '✓' : '✗'} git-graph: ${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
