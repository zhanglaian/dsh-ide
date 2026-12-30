/**
 * Git 组里那块**只读 loader 配置**面板的 SSR 断言（票 13）。
 *
 * 失败方式是静默的：面板抽出来后仍依赖旧设置页的外壳 / 设置弹层上下文，嵌进
 * 「IDE 配置」时整块不渲染；或者把只读项画成输入框（同一项又多一处可改）。
 *
 * SSR 里没有 effect，所以面板用 `initialConfig` 预载数据渲染。断言只看用户看得到
 * 的东西：三段标题、loader 键与值、「改哪里」那句说明，以及**没有任何可改控件**。
 *
 * 平台 primitives 在 Node 侧解析不了（只有产物、缺传递依赖），先用 resolve 钩子
 * 指向桩，再动态 import 被测模块 —— 同 commit-message-settings.test.mjs。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`
 */
import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const stubUrl = new URL('./platform-primitives-stub.mjs', import.meta.url).href
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        `    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true }\n` +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const { GitLoaderConfigPanel } = await import('../../.scratch/client/client/git-loader-config.js')

/** 一份完整的 loader 生效配置（值都取非默认，方便断言）。 */
const EFFECTIVE_CONFIG = {
  logLevel: 'debug',
  enabled: true,
  panel: true,
  tools: false,
  maxStatusBytes: 2048,
  maxDiffBytes: 4096,
  debounceMs: 200,
  pollMs: 3000,
  mutateTimeoutMs: 15000,
  repositoryScanMaxDepth: 4,
  repositoryScanIgnoredFolders: ['node_modules'],
  pullMode: 'rebase',
  untrackedChanges: 'mixed',
  credentialHelper: '',
  rebaseWhenSync: true,
  pushAutoSync: true,
  allowForcePush: false,
  confirmForcePush: true,
  useForcePushIfIncludes: true,
  alwaysSignOff: false,
  allowNoVerifyCommit: false,
  confirmEmptyCommits: true,
  commitMessageEnabled: false,
  commitMessageProvider: '',
  commitMessageModel: '',
  commitMessagePrompt: '',
}

/**
 * 把组件 SSR 成 HTML。
 *
 * @param component - 组件。
 * @param props - props。
 * @returns HTML 文本。
 */
function render(component, props) {
  return renderToStaticMarkup(createElement(component, props))
}

test('★ 只读 loader 配置可独立 SSR：三段分组、键与值、「改哪里」的说明都在', () => {
  const html = render(GitLoaderConfigPanel, { initialConfig: EFFECTIVE_CONFIG })

  assert.match(html, /data-git-loader-config="ok"/, '面板没有渲染出就绪外壳')
  assert.doesNotMatch(html, /class="dsh-git-settings"/, '面板不能复用旧设置页的外壳（那一页已经删了）')

  // 三段分组标题（旧页的语义分组不是装饰：14 项平铺时用户找不到重点）。
  assert.match(html, /启用 \/ 面板 \/ 工具/, '缺「启用 / 面板 / 工具」分组')
  assert.match(html, /同步与安全/, '缺「同步与安全」分组')
  assert.match(html, /扫描与日志/, '缺「扫描与日志」分组')

  // 键与当前值：每个分组各挑一条。
  assert.match(html, /repositoryScanMaxDepth/, '只读项缺键名')
  assert.match(html, />4</, '只读项没有渲染当前值')
  assert.match(html, /pushAutoSync/, '「同步与安全」的只读项丢了')
  assert.match(html, /logLevel/, '「扫描与日志」的只读项丢了')
  assert.ok(html.includes('debug'), 'logLevel 的当前值没渲染')
  // 空 credentialHelper 要给可读说明，而不是空白格。
  assert.ok(html.includes('(不改全局配置)'), '空 credentialHelper 没有回退成可读说明')

  // 改哪里：说明仍是 profile 的 patch 段，不是本页。
  assert.ok(html.includes('cordis.patch.yml'), '缺「改 profile 的 cordis.patch.yml」说明')
  assert.ok(html.includes('重启 dsh web'), '缺「改完重启」说明')
})

test('★ 只读项没有可改控件（同一项不能在 IDE 配置和别处各有一份写入口）', () => {
  const html = render(GitLoaderConfigPanel, { initialConfig: EFFECTIVE_CONFIG })
  assert.doesNotMatch(html, /<input/, '只读配置里出现了输入框')
  assert.doesNotMatch(html, /<select/, '只读配置里出现了下拉')
  assert.doesNotMatch(html, /<textarea/, '只读配置里出现了多行编辑器')
  assert.doesNotMatch(html, /<button/, '只读配置里出现了按钮（没有可执行的动作）')
})

test('没有数据时显示加载态（不是白屏）', () => {
  const html = render(GitLoaderConfigPanel, {})
  assert.match(html, /data-git-loader-config="pending"/)
  assert.match(html, /正在读取 host 侧配置/, '加载态没有一句可读说明')
})
