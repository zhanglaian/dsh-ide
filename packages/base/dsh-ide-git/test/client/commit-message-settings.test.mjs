/**
 * 「AI 写提交信息」面板的 **SSR 结构断言**（票 06）。
 *
 * 失败方式是静默的：面板抽出来后仍偷偷依赖设置弹层的上下文 → 嵌进「IDE 配置」
 * 时整块不渲染。旧 Git 设置页已在票 13 删除（只读 loader 配置并进了 Git 组面板，
 * 见 `git-loader-config.test.mjs`），所以这里只剩面板本身。
 *
 * SSR 里没有 effect，所以面板用 `initial` 预载数据渲染。断言只看用户看得到的
 * 东西：标签、输入框、datalist、按钮、提示句。
 *
 * 平台 primitives 在 Node 侧解析不了（只有产物、缺传递依赖），先用 resolve 钩子
 * 指向桩，再动态 import 被测模块 —— 同 maven/gradle 的客户端 SSR 测试。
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

const { CommitMessageSettingsPanel } = await import('../../.scratch/client/client/commit-message-settings.js')

/** 当前生效的 AI 设置（含 loader 默认，用来算「已覆盖」）。 */
const AI_SETTINGS = {
  enabled: true,
  provider: 'deepseek',
  model: 'deepseek-chat',
  reasoningEffort: 'high',
  prompt: 'Write a conventional commit for {{diff}}',
  defaultPrompt: 'Builtin prompt',
  configured: {
    enabled: false,
    provider: '',
    model: '',
    reasoningEffort: '',
    prompt: 'Deployment prompt',
  },
  customized: true,
  customizedKeys: ['enabled', 'provider', 'model', 'reasoningEffort', 'prompt'],
  persistent: true,
  available: true,
}

/** 模型目录（provider 分组 + 模型）。 */
const CATALOG = {
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
  ],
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

test('★ 面板可独立 SSR：不依赖设置弹层上下文，提示词/模型/等级编辑器都在', () => {
  const html = render(CommitMessageSettingsPanel, {
    initial: { settings: AI_SETTINGS, catalog: CATALOG },
  })

  // 面板自己的外壳（不是旧设置页的 dsh-git-settings）。
  assert.match(html, /data-git-ai-panel="ok"/, '面板没有渲染出就绪外壳')
  assert.doesNotMatch(html, /class="dsh-git-settings"/, '面板不能复用旧设置页的外壳（那会把整页的 lede/只读网格一起带进来）')

  // provider / model / effort：输入框 + datalist（不是下拉，允许手填休眠 provider）。
  assert.match(html, /list="dsh-git-ai-providers"[^>]*data-ai-provider/, 'provider 输入框缺 datalist')
  assert.match(html, /<datalist id="dsh-git-ai-providers">/, 'provider datalist 不见了')
  assert.match(html, /<option value="deepseek">DeepSeek<\/option>/, 'provider 候选没渲染')
  assert.match(html, /list="dsh-git-ai-models"[^>]*data-ai-model/, 'model 输入框缺 datalist')
  assert.match(html, /<option value="deepseek-chat">DeepSeek Chat<\/option>/, 'model 候选没渲染')
  assert.match(html, /list="dsh-git-ai-efforts"[^>]*data-ai-effort/, '推理等级输入框缺 datalist')
  assert.match(html, /<datalist id="dsh-git-ai-efforts"><\/datalist>/, '推理等级 datalist 不见了')

  // 提示词：多行编辑器 + 现有模板原文。
  assert.match(html, /<textarea[^>]*data-ai-prompt/, '提示词编辑器不是 textarea')
  assert.ok(html.includes('Write a conventional commit for {{diff}}'), '提示词原文没渲染')

  // 保存 / 恢复默认按钮仍在（保留现有逻辑，不是新写一套）。
  assert.match(html, /<button[^>]*data-ai-save/, '保存按钮不见了')
  assert.match(html, /全部恢复默认/, '「全部恢复默认」按钮不见了')
  assert.match(html, /生效路由：/, '生效路由那句提示不见了')

  // 行标题 / 覆盖徽标走 Git 自己的文案。
  assert.match(html, /模型 provider/, 'provider 这一行的标题没走 locale')
  assert.match(html, /已覆盖/, '与 loader 默认不同时没有「已覆盖」徽标')
})

test('★ 面板不重复渲染 enabled 开关：开关是组里的那一行，不是面板里第二份', () => {
  const html = render(CommitMessageSettingsPanel, {
    initial: { settings: AI_SETTINGS, catalog: CATALOG },
  })
  assert.doesNotMatch(html, /dsh-git-switch/, '面板里又出现了一份启用开关（同一项两处可改）')
  assert.doesNotMatch(html, /type="checkbox"/, '面板里出现了复选框（enabled 应该只在组行里）')
})

test('面板没有数据时显示加载态（不是白屏，也不依赖任何外部上下文）', () => {
  const html = render(CommitMessageSettingsPanel, {})
  assert.match(html, /data-git-ai-panel="pending"/)
  assert.match(html, /正在读取 host 侧配置/, '加载态没有一句可读说明')
})
