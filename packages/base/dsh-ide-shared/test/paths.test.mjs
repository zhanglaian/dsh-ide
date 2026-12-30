/**
 * `invalidRepoPaths` 的纯函数测试。
 *
 * 跑法：`pnpm --filter dsh-ide test`（会先 build）。
 * 测的是编译产物 `lib/repo-paths.js`，所以没有额外依赖，`node` 直接跑。
 */
import { invalidRepoPaths } from '../lib/repo-paths.js'

const cases = [
  // [输入, 期望被拒绝的个数, 说明]
  [['a.txt'], 0, '普通相对路径'],
  [['sub/dir/b.txt'], 0, '多级相对路径'],
  [['中文 文件.txt'], 0, '中文与空格'],
  [['-f'], 0, '以 - 开头：靠 argv 里的 -- 挡，不该在这一层挡'],
  [['..config'], 0, '以 .. 开头但不是 .. 段'],
  [['a..b/c'], 0, '名字里含 ..'],
  [['/etc/passwd'], 1, '绝对路径'],
  [['../outside.txt'], 1, '跳出 workspace'],
  [['sub/../../outside.txt'], 1, '中途跳出'],
  [[''], 1, '空串'],
  [['a.txt', '/etc/passwd', 'ok.txt', '../x'], 2, '混合：只挑出两个'],
  [[], 0, '空数组'],
]

let failed = 0
for (const [input, expected, label] of cases) {
  const got = invalidRepoPaths(input)
  const ok = got.length === expected
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${label}: ${JSON.stringify(input)} → ${JSON.stringify(got)}`)
}
console.log(failed === 0 ? `\n全部通过（${cases.length} 项）` : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
