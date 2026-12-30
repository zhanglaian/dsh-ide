/**
 * 配置面的「对标 VSCode」闸门。
 *
 * 这一批开关是**照着 VSCode 的 `git.*` 抄的**（同名、同默认值）：
 * `allowForcePush` / `confirmForcePush` / `useForcePushIfIncludes` /
 * `alwaysSignOff` / `allowNoVerifyCommit` / `confirmEmptyCommits` / `rebaseWhenSync`。
 * 另有 `pushAutoSync` —— 它不是 VSCode 的配置键，而是 VSCode 的**默认行为**
 * （推送被拒就顺手合并再推）。这里把它做成可关，但默认必须是 true，否则
 * "版本没同步导致推不上去"那个体验又回到原点了。
 *
 * 为什么用源码断言而不是"跑起来读一遍配置"：
 *   ① 默认值写在 schema 的 `.default(...)` 里，而默认值**本身就是**这次要对标的东西
 *      （VSCode 的 `allowForcePush` 默认 false —— 抄错了就成了"默认给用户一颗
 *      覆盖别人提交的按钮"）；
 *   ② 另外两处必须一起对得上：客户端类型表（不然设置页/面板读不到），
 *      以及宿主里的**第二道门**（入口藏起来是体验，拒绝执行才是安全）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const config = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8')
const remote = readFileSync(new URL('../src/client/remote.ts', import.meta.url), 'utf8')
const service = readFileSync(new URL('../src/service.ts', import.meta.url), 'utf8')
// 票 13：只读配置并进了 Git 组面板（旧 settings.tsx 已删）。
const loaderConfig = readFileSync(new URL('../src/client/git-loader-config.tsx', import.meta.url), 'utf8')

/**
 * 断言某个键的默认值。
 * @param key - 配置键。
 * @param expected - 期望的默认值字面量（`false` / `true` / 字符串）。
 * @param why - 这个默认值为什么必须是这样。
 */
function assertDefault(key, expected, why) {
  const pattern = new RegExp(`\\b${key}: z\\.boolean\\(\\)\\.default\\(${expected}\\)`)
  assert.match(config, pattern, `${key} 的默认值必须是 ${expected} —— ${why}`)
}

test('危险动作的默认值与 VSCode 一致（抄错默认值 = 默认给用户一颗危险按钮）', () => {
  assertDefault('allowForcePush', 'false', 'VSCode 的 git.allowForcePush 默认 false：默认不给强推入口')
  assertDefault('confirmForcePush', 'true', 'VSCode 的 git.confirmForcePush 默认 true：强推前问一句')
  assertDefault('useForcePushIfIncludes', 'true', 'VSCode 的 git.useForcePushIfIncludes 默认 true：用更严的租约')
  assertDefault('allowNoVerifyCommit', 'false', 'VSCode 的 git.allowNoVerifyCommit 默认 false：不默认跳过团队钩子')
  assertDefault('confirmEmptyCommits', 'true', 'VSCode 的 git.confirmEmptyCommits 默认 true：空提交前问一句')
  assertDefault('alwaysSignOff', 'false', 'VSCode 的 git.alwaysSignOff 默认 false：不是每个团队都要 Signed-off-by')
  assertDefault('rebaseWhenSync', 'false', 'VSCode 的 git.rebaseWhenSync 默认 false：同步默认合并')
})

test('宿主里每个开关都真的接上了行为（不是只加了个配置键）', () => {
  // 强推：配置关着直接拒绝（界面藏入口是体验，这里才是安全）。
  assert.match(service, /if \(force && !this\.config\.allowForcePush\)/)
  assert.match(service, /failure: 'force-push-disabled'/)
  // 租约：`--force-if-includes` 由配置决定。
  assert.match(service, /this\.config\.useForcePushIfIncludes[\s\S]{0,120}?'--force-if-includes'/)
  // 提交：`--no-verify` 的门 + `--signoff` 的"或"关系。
  // `flags?.` 的可选链是**必须的**：`flags` 不能带默认值（网关 SRC 推导只认裸
  // 标识符），所以这里也顺带钉住"没默认值"这件事。
  assert.match(service, /if \(flags\?\.noVerify === true && !this\.config\.allowNoVerifyCommit\)/)
  assert.match(service, /signoff: flags\?\.signoff === true \|\| this\.config\.alwaysSignOff/)
  // 同步：配置与显式选择是"或"关系。
  assert.match(service, /rebase \|\| this\.config\.rebaseWhenSync/)
})

test('pushAutoSync 默认 true，且宿主里真的接上了「被拒 → 自动同步」这条路', () => {
  assertDefault(
    'pushAutoSync',
    'true',
    'VSCode 默认就会在推送被拒时自动合并远端提交；默认关掉等于把"先拉再推"的仪式还给用户',
  )
  // 触发条件必须同时满足：非强推 + 失败类别是 non-fast-forward + 配置开着。
  // 少一个条件都会让"强推被租约拒"之类的情况被自动合并盖过去。
  assert.match(service, /if \(!force && outcome\.failure === 'non-fast-forward' && this\.config\.pushAutoSync\)/)
  // 自动同步本体：fetch → pull → **裸 mutate 重推一次**（不能递归回 push()）。
  assert.match(service, /private async pushAfterAutoSync\(/)
  assert.match(service, /the automatic pull stopped at conflicts/)
  assert.match(service, /this\.pull\(workspaceFileScope, repo, this\.config\.rebaseWhenSync\)/)
})

test('客户端类型表里也有这几项（不然面板和设置页读不到）', () => {
  for (const key of [
    'rebaseWhenSync',
    'pushAutoSync',
    'allowForcePush',
    'confirmForcePush',
    'useForcePushIfIncludes',
    'alwaysSignOff',
    'allowNoVerifyCommit',
    'confirmEmptyCommits',
  ]) {
    assert.match(remote, new RegExp(`readonly ${key}: boolean`), `GitEffectiveConfig 缺 ${key}`)
  }
  // Git 组的只读配置「同步与安全」段要把标签露出来：用户得能查到"它为什么会自己 merge"。
  assert.match(
    loaderConfig,
    /\['pushAutoSync', \(config\) => String\(config\.pushAutoSync\)\]/,
    'Git 组面板的「同步与安全」段缺 pushAutoSync',
  )
})
