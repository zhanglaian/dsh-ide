// W10：底部语言服务状态条（v2：一语言 pack 一图标 + 多 provider / root 归并 +
// installing 进度）。
//
// 覆盖：server 级模型 / provider 归并 / 语言图标选择与兜底 / SSR 多图标与只选中的
// 服务弹层 / installing 进度 / 日志与错误隔离 / 任务条布局 / store 与轮询 / 控制器。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

const { stored } = installDom()
void stored

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const SEED_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]
const ICONS = [
  'IconCheckCircleFillMedium',
  'IconChevronDownOutlineMedium',
  'IconCloseCircleFillMedium',
  'IconCloseOutlineMedium',
  'IconCodeOutlineMedium',
  'IconQueueOutlineMedium',
  'IconStopFillMedium',
]

/** 记录弹层 portal 的目标与节点（桩 createPortal 原样返回节点，便于继续 SSR 断言内容）。 */
const portalCalls = []

function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window.__ModuleLoader__ = { load(entry) { loaded = entry } }
  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom') {
      return {
        createPortal(node, target) {
          portalCalls.push({ node, target })
          return node
        },
      }
    }
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      const IconStub = (props) =>
        createElement('svg', { 'data-platform-icon': 'true', width: props.size ?? 16, height: props.size ?? 16 })
      return Object.fromEntries(ICONS.map((name) => [name, IconStub]))
    }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    return {}
  }
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()
const zh = exports_.__zhForTests
exports_.__installLocaleForTests({
  bind: () => (key, params) => {
    const template = zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
  },
})

const model = exports_
const view = exports_
const storeModule = exports_
const controllerModule = exports_
const taskBar = exports_
const locale = { zh }

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ───────────────────────────── 夹具 ─────────────────────────────

const SERVERS = [
  {
    providerId: 'java#jdtls',
    root: '/Users/me/workspace-a',
    languageId: 'java',
    state: 'ready',
    healthy: true,
  },
  {
    providerId: 'ts#server',
    root: '/Users/me/workspace-a',
    languageId: 'typescript',
    state: 'ready',
    healthy: true,
  },
  {
    providerId: 'java#jdtls',
    root: '/Users/me/workspace-b',
    languageId: 'java',
    state: 'failed',
    healthy: false,
    message: 'launch failed',
    code: 'spawn-failed',
    logTail: 'stack line one\nstack line two',
  },
  {
    providerId: 'py#pyright',
    root: '/Users/me/elsewhere/project',
    languageId: 'python',
    state: 'installing',
    healthy: false,
    progress: { artifactId: 'pyright', percent: 37, message: 'downloading pyright' },
  },
  { providerId: 'disabled#server', state: 'disabled', healthy: false },
  { providerId: 'stopped#server', languageId: 'rust', state: 'stopped', healthy: false },
  { providerId: 'vue#server', languageId: 'vue', state: 'starting', healthy: false },
]

const PROVIDER_NAMES = new Map([
  ['java#jdtls', 'Java Language Server'],
  ['ts#server', 'TypeScript Language Server'],
  ['py#pyright', 'Python Language Server'],
  ['vue#server', 'Vue Language Server'],
])

const LANGUAGE_NAMES = new Map([
  ['java', 'Java'],
  ['typescript', 'TypeScript'],
  ['python', 'Python'],
  ['vue', 'Vue SFC'],
  ['rust', 'Rust'],
])

const PROVIDER_LANGUAGES = new Map([
  ['java#jdtls', ['java']],
  ['ts#server', ['typescript']],
  ['py#pyright', ['python']],
  ['vue#server', ['vue']],
  ['only-meta#server', ['typescript']],
])

function entriesOf(servers = SERVERS, extras = {}) {
  return model.buildLanguageServiceEntries(servers, {
    providerNames: PROVIDER_NAMES,
    languageNames: LANGUAGE_NAMES,
    providerLanguages: PROVIDER_LANGUAGES,
    ...extras,
  })
}

function renderView(overrides = {}) {
  const { entries = entriesOf(), ...rest } = overrides
  return renderToStaticMarkup(
    createElement(view.LanguageServiceStatusStripView, { entries, ...rest }),
  )
}

function popoverOf(html) {
  const marker = 'data-language-services-popover=""'
  const index = html.indexOf(marker)
  return index === -1 ? '' : html.slice(index)
}

// ─────────────────────── 1. 纯模型：server / provider 归并 / 图标 ───────────────────────

test('★ 模型：v2 server 状态 → 条目（含 installing 进度；安装中不算异常 / 健康）', () => {
  const items = model.buildLanguageServiceStatusItems(SERVERS, {
    providerNames: PROVIDER_NAMES,
    languageNames: LANGUAGE_NAMES,
  })
  assert.equal(items.length, 7)
  const readyJava = items[0]
  assert.equal(readyJava.label, 'Java Language Server')
  assert.equal(readyJava.languageId, 'java')
  assert.equal(readyJava.languageLabel, 'Java')
  assert.equal(readyJava.stateLabel, '就绪')
  assert.equal(readyJava.healthLabel, '健康')
  assert.deepEqual([readyJava.tone, readyJava.indicator], ['ready', 'success'])
  assert.equal(readyJava.isProblem, false)
  assert.equal(readyJava.rootShort, '…/me/workspace-a')

  const failedJava = items[2]
  assert.equal(failedJava.stateLabel, '失败')
  assert.equal(failedJava.healthLabel, '异常')
  assert.deepEqual([failedJava.tone, failedJava.indicator], ['error', 'error'])
  assert.equal(failedJava.isProblem, true)
  assert.equal(failedJava.message, 'launch failed')
  assert.equal(failedJava.code, 'spawn-failed')
  assert.deepEqual(failedJava.logTailLines, ['stack line one', 'stack line two'])
  assert.equal(failedJava.rootShort, '…/me/workspace-b')

  assert.equal(model.languageServerStateTextOf('installing'), '安装中')
  assert.deepEqual(model.languageServerVisualOf('installing', false), {
    tone: 'busy',
    indicator: 'spinner',
  })
  const installing = items[3]
  assert.equal(installing.label, 'Python Language Server')
  assert.equal(installing.state, 'installing')
  assert.equal(installing.stateLabel, '安装中')
  assert.deepEqual([installing.tone, installing.indicator], ['busy', 'spinner'])
  assert.equal(installing.healthLabel, undefined, 'installing 不误标健康 / 异常')
  assert.equal(installing.isProblem, false)
  assert.deepEqual(installing.progress, {
    artifactId: 'pyright',
    percent: 37,
    message: 'downloading pyright',
  })
  assert.equal(installing.rootShort, '…/elsewhere/project')

  assert.equal(items[4].label, 'disabled#server', '没有元数据时退回 providerId')
  assert.equal(items[4].stateLabel, '已禁用')
  assert.deepEqual([items[4].tone, items[4].indicator], ['blocked', 'blocked'])
  assert.equal(items[5].stateLabel, '已停止')
  assert.deepEqual([items[5].tone, items[5].indicator], ['idle', 'none'])
  assert.equal(items[6].stateLabel, '启动中')
  assert.deepEqual([items[6].tone, items[6].indicator], ['busy', 'spinner'])

  // ready 但不健康也算异常；空列表 / 坏数据不抛。
  const unhealthy = model.buildLanguageServiceStatusItems([
    { providerId: 'x#y', state: 'ready', healthy: false },
  ])
  assert.equal(unhealthy[0].tone, 'error')
  assert.equal(unhealthy[0].stateLabel, '异常')
  assert.equal(unhealthy[0].healthLabel, '异常')
  assert.equal(unhealthy[0].isProblem, true)
  assert.deepEqual(model.buildLanguageServiceStatusItems([]), [])
})

test('★ 模型：按 providerId 归并（同服务多 root 一个图标）；状态异常/进行中优先汇总', () => {
  const entries = entriesOf()
  assert.deepEqual(
    entries.map((entry) => entry.providerId),
    ['java#jdtls', 'ts#server', 'py#pyright', 'disabled#server', 'stopped#server', 'vue#server'],
    '一个 provider 只出一条，顺序按 /servers 首次出现保持稳定',
  )
  assert.equal(entries.length, 6, '7 个 server 归并成 6 个服务图标')
  assert.equal(entries.some((entry) => entry.providerId === 'only-meta#server'), false, '没有 server 的 provider 不显示')

  const java = entries.find((entry) => entry.providerId === 'java#jdtls')
  assert.equal(java.items.length, 2, '同一 provider 多 root 仍在弹层里各列一行')
  assert.equal(java.rootCount, 2)
  assert.equal(java.failedCount, 1)
  assert.equal(java.state, 'failed')
  assert.equal(java.stateLabel, '失败')
  assert.equal(java.tone, 'error')
  assert.equal(java.indicator, 'error')
  assert.equal(java.healthy, false)
  assert.equal(java.iconKind, 'java')
  assert.equal(java.iconLanguage, 'java')
  assert.equal(java.summary, 'Java Language Server · 失败')

  const ts = entries.find((entry) => entry.providerId === 'ts#server')
  assert.equal(ts.stateLabel, '就绪')
  assert.equal(ts.iconKind, 'typescript')
  assert.equal(ts.summary, 'TypeScript Language Server · 就绪')

  const py = entries.find((entry) => entry.providerId === 'py#pyright')
  assert.equal(py.state, 'installing')
  assert.equal(py.stateLabel, '安装中')
  assert.deepEqual([py.tone, py.indicator], ['busy', 'spinner'])
  assert.equal(py.failedCount, 0)
  assert.equal(py.healthy, false)
  assert.equal(py.iconKind, 'python')
  assert.equal(py.summary, 'Python Language Server · 安装中')

  const vue = entries.find((entry) => entry.providerId === 'vue#server')
  assert.equal(vue.iconKind, 'vue')
  assert.equal(vue.stateLabel, '启动中')

  assert.equal(entries.find((entry) => entry.providerId === 'disabled#server').iconKind, undefined)
  assert.equal(entries.find((entry) => entry.providerId === 'stopped#server').iconKind, undefined)
  assert.equal(entries.find((entry) => entry.providerId === 'stopped#server').iconLanguage, 'rust')

  // 汇总优先级：异常/失败 > installing > starting > ready > disabled > stopped。
  const itemsFrom = (servers) =>
    model.buildLanguageServiceStatusItems(servers, { providerNames: PROVIDER_NAMES })
  const agg = (servers) => model.languageServerEntryAggregateOf(itemsFrom(servers))
  assert.equal(
    agg([
      { providerId: 'p#x', state: 'ready', healthy: true },
      { providerId: 'p#x', state: 'installing', healthy: false },
    ]).state,
    'installing',
    '进行中优先于就绪',
  )
  assert.equal(
    agg([
      { providerId: 'p#x', state: 'ready', healthy: true },
      { providerId: 'p#x', state: 'starting', healthy: false },
    ]).stateLabel,
    '启动中',
  )
  assert.equal(
    agg([
      { providerId: 'p#x', state: 'installing', healthy: false },
      { providerId: 'p#x', state: 'starting', healthy: false },
    ]).state,
    'installing',
    '多个进行中取安装中',
  )
  assert.equal(
    agg([
      { providerId: 'p#x', state: 'ready', healthy: true },
      { providerId: 'p#x', state: 'failed', healthy: false },
    ]).stateLabel,
    '失败',
  )
  const unhealthyAgg = agg([
    { providerId: 'p#x', state: 'ready', healthy: true },
    { providerId: 'p#x', state: 'ready', healthy: false },
  ])
  assert.equal(unhealthyAgg.tone, 'error')
  assert.equal(unhealthyAgg.stateLabel, '异常')
  assert.equal(
    agg([
      { providerId: 'p#x', state: 'ready', healthy: true },
      { providerId: 'p#x', state: 'disabled', healthy: false },
    ]).state,
    'ready',
    '一个根可用时服务仍显示就绪',
  )
  const stoppedOnly = agg([{ providerId: 'p#x', state: 'stopped', healthy: false }])
  assert.deepEqual([stoppedOnly.tone, stoppedOnly.indicator], ['idle', 'none'])
})

test('★ 模型：同语言 pack 的主服务与 companion 合并成一个图标、每个根只留一行逻辑服务', () => {
  const providerNames = new Map([
    ['python#pyright', 'Python language server'],
    ['python#refactor', 'Python refactorings'],
  ])
  const providerLanguages = new Map([
    ['python#pyright', ['python']],
    ['python#refactor', ['python']],
  ])
  const servers = [
    {
      providerId: 'python#pyright',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'ready',
      healthy: true,
    },
    {
      providerId: 'python#refactor',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'stopped',
      healthy: false,
    },
    {
      providerId: 'python#pyright',
      root: '/Users/me/other',
      languageId: 'python',
      state: 'ready',
      healthy: true,
    },
  ]
  const entries = entriesOf(servers, { providerNames, providerLanguages })
  assert.equal(entries.length, 1, '主语言服务与 refactor companion 共用一个 Python 图标')
  const python = entries[0]
  assert.equal(python.providerId, 'python#pyright', '入口键取组内首个 server 的 providerId')
  assert.deepEqual(python.providerIds, ['python#pyright', 'python#refactor'])
  assert.equal(python.label, 'Python language server')
  assert.equal(python.iconKind, 'python')
  assert.equal(python.iconLanguage, 'python')
  assert.equal(python.items.length, 2, '按根合并：project 行的 pyright + refactor 合成一行')
  assert.deepEqual(
    python.items.map((item) => ({
      key: item.key,
      providerIds: item.providerIds,
      state: item.state,
    })),
    [
      {
        key: 'python#pyright::/Users/me/project',
        providerIds: ['python#pyright', 'python#refactor'],
        state: 'ready',
      },
      {
        key: 'python#pyright::/Users/me/other',
        providerIds: ['python#pyright'],
        state: 'ready',
      },
    ],
  )
  assert.equal(python.items[0].label, 'Python language server')
  assert.equal(python.rootCount, 2)
  assert.equal(python.state, 'ready', 'companion 懒启动的 stopped 不应掩盖已就绪的主服务')
  assert.equal(python.summary, 'Python language server · 就绪')

  // companion 失败会抬到合并后的那一行，不能因为隐藏第二行就吞掉异常。
  const failed = entriesOf(
    [
      servers[0],
      {
        ...servers[1],
        state: 'failed',
        healthy: false,
        message: 'refactor launch failed',
      },
    ],
    { providerNames, providerLanguages },
  )
  assert.equal(failed.length, 1)
  assert.equal(failed[0].state, 'failed', 'companion 失败必须抬到共享图标，不能被隐藏')
  assert.equal(failed[0].failedCount, 1)
  assert.equal(failed[0].summary, 'Python language server · 失败')
  assert.equal(failed[0].items[0].message, 'refactor launch failed')
  assert.deepEqual(failed[0].items[0].providerIds, ['python#pyright', 'python#refactor'])

  // 两个 provider 都停止时合并行是 stopped；仍只有一个逻辑行。
  const stopped = entriesOf(
    [
      { ...servers[0], state: 'stopped', healthy: false },
      { ...servers[1], state: 'stopped', healthy: false },
    ],
    { providerNames, providerLanguages },
  )
  assert.equal(stopped.length, 1)
  assert.equal(stopped[0].items.length, 1)
  assert.equal(stopped[0].state, 'stopped')
  assert.deepEqual(stopped[0].items[0].providerIds, ['python#pyright', 'python#refactor'])
})

test('★ 模型：语言图标选择（语言 id / provider 前缀 / 名称）与未知语言兜底', () => {
  const icon = model.languageServerIconKindOf
  assert.equal(icon({ languageIds: ['java'] }), 'java')
  assert.equal(icon({ languageIds: ['javascript'] }), 'typescript', 'JavaScript 与 TS 共用 TS 图标')
  assert.equal(icon({ languageIds: ['typescript'] }), 'typescript')
  assert.equal(icon({ languageIds: ['python'] }), 'python')
  assert.equal(icon({ languageIds: ['vue'] }), 'vue')
  assert.equal(icon({ languageIds: ['rust'] }), undefined, '未知语言不硬套图标')
  assert.equal(
    icon({ languageIds: ['rust'], providerId: 'java#custom', providerName: 'Java tools' }),
    undefined,
    '已声明未知语言时不拿 providerId / 名称猜一个已知图标',
  )
  assert.equal(icon({ providerId: 'vue#server' }), 'vue', '无 languageId 时看 provider 前缀')
  assert.equal(icon({ providerId: 'py#pyright' }), 'python')
  assert.equal(icon({ providerId: 'ts#server' }), 'typescript')
  assert.equal(icon({ providerId: 'java#jdtls' }), 'java')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'TypeScript Language Server' }), 'typescript')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'JavaScript tools' }), 'typescript')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'Vue SFC' }), 'vue')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'Python Language Server' }), 'python')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'Java Language Server' }), 'java')
  assert.equal(icon({ providerId: 'custom#server', providerName: 'Rust Analyzer' }), undefined)

  // 没有 server.languageId 时用 /providers 元数据里的 provider 语言选图标。
  const entries = model.buildLanguageServiceEntries(
    [{ providerId: 'meta#server', state: 'ready', healthy: true }],
    {
      providerNames: new Map([['meta#server', 'Meta Server']]),
      providerLanguages: new Map([['meta#server', ['typescript']]]),
    },
  )
  assert.equal(entries[0].iconKind, 'typescript')
  assert.equal(entries[0].iconLanguage, 'typescript')
  // server.languageId 优先于 provider 元数据。
  const preferred = model.buildLanguageServiceEntries(
    [{ providerId: 'meta#server', languageId: 'vue', state: 'ready', healthy: true }],
    {
      providerLanguages: new Map([['meta#server', ['typescript']]]),
    },
  )
  assert.equal(preferred[0].iconKind, 'vue')
})

// ─────────────────────── 2. SSR：多图标 / 单服务弹层 / installing ───────────────────────

test('★ SSR：没有 server 安静不渲染；有 server 时每语言 pack 一个图标（可辨识图标 + 兜底代码图标）', () => {
  assert.equal(
    renderToStaticMarkup(createElement(view.LanguageServiceStatusStripView, { entries: [] })),
    '',
  )
  const html = renderView()
  assert.match(html, /data-task-language-strip=""/)
  assert.match(html, /data-language-count="6"/)
  assert.equal((html.match(/data-task-language-trigger=""/g) ?? []).length, 6)
  assert.equal((html.match(/data-language-provider="/g) ?? []).length, 6)
  assert.equal(html.includes('data-language-services-popover'), false)
  assert.equal(html.includes('role="dialog"'), false)
  assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 0)

  // 每个按钮的可读 aria-label 含「服务名 + 汇总状态」。
  for (const label of [
    'Java Language Server · 失败',
    'TypeScript Language Server · 就绪',
    'Python Language Server · 安装中',
    'Vue Language Server · 启动中',
    'disabled#server · 已禁用',
  ]) {
    assert.ok(html.includes(`aria-label="${label}"`), `缺少 aria-label ${label}`)
  }
  assert.match(
    html,
    /aria-label="Java Language Server · 失败"[^>]*data-language-provider="java#jdtls"/,
  )

  // 语言图标：Java / TS / Python / Vue 有各自字形；未知语言（rust / 无语言）退回代码图标。
  for (const [providerId, kind] of [
    ['java#jdtls', 'java'],
    ['ts#server', 'typescript'],
    ['py#pyright', 'python'],
    ['vue#server', 'vue'],
    ['disabled#server', 'code'],
    ['stopped#server', 'code'],
  ]) {
    assert.match(
      html,
      new RegExp(`data-language-provider="${providerId}"[^>]*data-language-icon="${kind}"`),
      `${providerId} 图标类型不对`,
    )
  }
  for (const kind of ['java', 'python', 'typescript', 'vue']) {
    assert.match(html, new RegExp(`<svg[^>]*data-language-icon="${kind}"`), `缺少 ${kind} 的 SVG 字形`)
  }
  assert.equal(
    (html.match(/data-platform-icon="true"/g) ?? []).length,
    2,
    '未知语言 / 无语言的两个服务用平台代码图标兜底',
  )

  // 汇总角标：Java 失败 → 红；Python 安装中 / Vue 启动中 → 图标外圈转环；TS 就绪 → 成功点。
  assert.match(html, /class="dsh-task-language-item is-error"[^>]*data-language-provider="java#jdtls"/)
  assert.match(html, /class="dsh-task-language-item is-busy"[^>]*data-language-provider="py#pyright"/)
  assert.match(html, /class="dsh-task-language-item is-ready"[^>]*data-language-provider="ts#server"/)
  assert.ok((html.match(/data-task-language-ring=""/g) ?? []).length >= 2, '安装中 / 启动中显示转圈')
  assert.match(
    html,
    /class="dsh-task-language-ring"[^>]*data-task-language-ring=""/,
  )
  assert.equal(html.includes('dsh-language-indicator is-spinner'), false, '底部图标用外圈转环，不叠加迷你 spinner')
  assert.equal(storeModule.LANGUAGE_SERVER_STATUS_POLL_MS, 1000, '轮询要足够快以捕获短暂的 starting 状态')
})

test('★ SSR：Python 主服务与 companion 共用一个图标，弹层按根只显示一行逻辑服务', () => {
  const servers = [
    {
      providerId: 'python#pyright',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'ready',
      healthy: true,
    },
    {
      providerId: 'python#refactor',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'stopped',
      healthy: false,
    },
    {
      providerId: 'python#pyright',
      root: '/Users/me/other',
      languageId: 'python',
      state: 'ready',
      healthy: true,
    },
  ]
  const providerNames = new Map([
    ['python#pyright', 'Python language server'],
    ['python#refactor', 'Python refactorings'],
  ])
  const providerLanguages = new Map([
    ['python#pyright', ['python']],
    ['python#refactor', ['python']],
  ])
  const entries = entriesOf(servers, { providerNames, providerLanguages })
  const html = renderView({
    entries,
    openProviderId: 'python#pyright',
    onAction() {},
    onToggleLogs() {},
  })
  assert.match(html, /data-language-count="1"/)
  assert.equal((html.match(/data-task-language-trigger=""/g) ?? []).length, 1)
  assert.match(
    html,
    /aria-label="Python language server · 就绪"[^>]*data-language-provider="python#pyright"/,
  )
  assert.match(
    html,
    /data-language-provider="python#pyright"[^>]*data-language-icon="python"/,
  )

  const popover = popoverOf(html)
  assert.match(popover, /data-language-popover-provider="python#pyright"/)
  assert.match(popover, /data-language-root-count="2"/)
  assert.ok(popover.includes('Python language server'))
  assert.equal(popover.includes('Python refactorings'), false, 'companion 不再单独占一行')
  assert.equal(popover.includes('data-language-server="python#refactor::'), false)
  assert.equal(popover.includes('data-language-server-provider="python#refactor"'), false)
  assert.ok(popover.includes('>就绪</span>'))
  assert.equal(popover.includes('>已停止</span>'), false, 'companion 闲置停止不显示在合并行里')
  assert.equal((popover.match(/data-language-server="/g) ?? []).length, 2)
  assert.ok(popover.includes('data-language-server="python#pyright::/Users/me/project"'))
  assert.ok(popover.includes('data-language-server="python#pyright::/Users/me/other"'))
  assert.equal(
    (popover.match(/data-language-server-providers="python#pyright python#refactor"/g) ?? []).length,
    1,
    'project 行携带整组 provider，供统一启停 / 日志使用',
  )
  assert.equal((popover.match(/data-language-server-action="restart"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-action="stop"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-action="logs"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-action="start"/g) ?? []).length, 0)
  assert.equal((popover.match(/data-language-server-provider-code="/g) ?? []).length, 1, '只在单 provider 行显示内部 id')
  assert.ok(popover.includes('data-language-server-key="python#pyright::/Users/me/project"'))
})

test('★ SSR：服务停止后操作区只显示“启动”，就绪时显示重启 / 停止', () => {
  const servers = [
    {
      providerId: 'python#pyright',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'stopped',
      healthy: false,
    },
    {
      providerId: 'python#refactor',
      root: '/Users/me/project',
      languageId: 'python',
      state: 'stopped',
      healthy: false,
    },
  ]
  const providerNames = new Map([
    ['python#pyright', 'Python language server'],
    ['python#refactor', 'Python refactorings'],
  ])
  const providerLanguages = new Map([
    ['python#pyright', ['python']],
    ['python#refactor', ['python']],
  ])
  const entries = entriesOf(servers, { providerNames, providerLanguages })
  const html = renderView({
    entries,
    openProviderId: 'python#pyright',
    onAction() {},
    onToggleLogs() {},
  })
  const popover = popoverOf(html)
  assert.equal((popover.match(/data-language-server="/g) ?? []).length, 1)
  assert.match(popover, /data-language-server-state="stopped"/)
  assert.match(popover, /data-language-server-action="start"/)
  assert.match(popover, /aria-label="启动"/)
  assert.equal(popover.includes('data-language-server-action="restart"'), false)
  assert.equal(popover.includes('data-language-server-action="stop"'), false)
  assert.equal((popover.match(/data-language-server-action="logs"/g) ?? []).length, 1)
  assert.match(popover, /data-language-server-key="python#pyright::\/Users\/me\/project"/)

  const readyServers = [
    { ...servers[0], state: 'ready', healthy: true },
    { ...servers[1], state: 'ready', healthy: true },
  ]
  const readyHtml = renderView({
    entries: entriesOf(readyServers, { providerNames, providerLanguages }),
    openProviderId: 'python#pyright',
    onAction() {},
    onToggleLogs() {},
  })
  const readyPopover = popoverOf(readyHtml)
  assert.equal(readyPopover.includes('data-language-server-action="start"'), false)
  assert.equal((readyPopover.match(/data-language-server-action="restart"/g) ?? []).length, 1)
  assert.equal((readyPopover.match(/data-language-server-action="stop"/g) ?? []).length, 1)
})

test('★ 项目级禁用：disabled 行区分项目禁用，恢复/禁用按钮只对支持的 provider 显示', () => {
  const disabledServers = [
    {
      providerId: 'java#jdtls',
      root: '/Users/me/workspace-a',
      languageId: 'java',
      state: 'disabled',
      healthy: false,
      projectDisabled: true,
    },
    {
      providerId: 'ts#server',
      root: '/Users/me/workspace-a',
      languageId: 'typescript',
      state: 'disabled',
      healthy: false,
    },
  ]
  const entries = entriesOf(disabledServers, {
    projectDisableAvailable: new Set(['java#jdtls', 'ts#server']),
  })
  const java = entries.find((entry) => entry.providerId === 'java#jdtls')
  assert.ok(java)
  assert.equal(java.state, 'disabled')
  assert.equal(java.summary, 'Java Language Server · 已禁用')
  assert.equal(java.items[0].projectDisabled, true)
  assert.equal(java.items[0].canDisableInProject, true)
  const ts = entries.find((entry) => entry.providerId === 'ts#server')
  assert.equal(ts.items[0].projectDisabled, false, '全局禁用不是项目层覆盖')

  const javaHtml = renderView({
    entries,
    openProviderId: 'java#jdtls',
    onAction() {},
    onToggleLogs() {},
  })
  const javaPopover = popoverOf(javaHtml)
  assert.match(javaPopover, /data-language-project-disabled-note=""/)
  assert.match(javaPopover, /已在此项目中禁用/)
  assert.match(
    javaPopover,
    /data-language-server-action="enable-project"[^>]*data-language-server-key="java#jdtls::\/Users\/me\/workspace-a"/,
  )
  assert.ok(javaPopover.includes('重新启用'))
  assert.equal(javaPopover.includes('data-language-server-action="disable-project"'), false)
  assert.equal(javaPopover.includes('data-language-server-action="restart"'), false)
  assert.equal(javaPopover.includes('data-language-server-action="stop"'), false)
  assert.equal((javaPopover.match(/data-language-server-action="logs"/g) ?? []).length, 1)

  const tsHtml = renderView({ entries, openProviderId: 'ts#server', onAction() {} })
  const tsPopover = popoverOf(tsHtml)
  assert.equal(tsPopover.includes('data-language-project-disabled-note'), false)
  assert.equal(tsPopover.includes('disable-project'), false, '全局禁用时不显示项目层开关')
  assert.equal(tsPopover.includes('enable-project'), false)

  // 正常运行的 provider：按钮可用，点击回调仍按 providerId / root 区分。
  const activeEntries = entriesOf(
    [
      {
        providerId: 'java#jdtls',
        root: '/Users/me/workspace-a',
        languageId: 'java',
        state: 'ready',
        healthy: true,
      },
    ],
    { projectDisableAvailable: new Set(['java#jdtls']) },
  )
  const activeHtml = renderView({
    entries: activeEntries,
    openProviderId: 'java#jdtls',
    onAction() {},
    onToggleLogs() {},
  })
  const activePopover = popoverOf(activeHtml)
  assert.match(
    activePopover,
    /data-language-server-action="disable-project"[^>]*data-language-server-key="java#jdtls::\/Users\/me\/workspace-a"/,
  )
  assert.ok(activePopover.includes('在当前项目中禁用'))
  assert.ok(activePopover.includes('aria-label="重启"'))
  assert.ok(activePopover.includes('aria-label="停止"'))
  assert.ok(activePopover.includes('aria-label="查看日志"'))
  assert.ok(activePopover.includes('dsh-language-icon-btn'))
  assert.equal(activePopover.includes('>重启</button>'), false, '操作是图标按钮，不再铺在底部')
  assert.equal((activePopover.match(/data-language-server-action="restart"/g) ?? []).length, 1)
  assert.equal((activePopover.match(/data-language-server-action="stop"/g) ?? []).length, 1)

  // 不支持项目层 enabled 开关的 provider 不显示按钮。
  const unsupported = entriesOf(disabledServers, { projectDisableAvailable: new Set() })
  assert.equal(unsupported.every((entry) => entry.items[0].canDisableInProject === false), true)
})

test('★ SSR 弹层：点某服务只列该 provider 的各 root；切服务只含对应服务；任务中心互斥', () => {
  const html = renderView({ openProviderId: 'java#jdtls', onAction() {}, onToggleLogs() {} })
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 1)
  assert.match(html, /data-language-popover-provider="java#jdtls"/)
  assert.match(html, /aria-label="Java Language Server · 失败"/)
  assert.match(html, /id="dsh-language-service-popover-java-jdtls"/)
  assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 1)
  assert.match(
    html,
    /aria-label="Java Language Server · 失败"[^>]*aria-expanded="true"/,
  )

  const popover = popoverOf(html)
  assert.match(popover, /data-language-popover-provider="java#jdtls"/)
  assert.match(popover, /data-language-root-count="2"/)
  assert.match(popover, /Java Language Server/)
  assert.equal((popover.match(/data-language-server="java#jdtls::/g) ?? []).length, 2)
  assert.ok(popover.includes('/Users/me/workspace-a'))
  assert.ok(popover.includes('/Users/me/workspace-b'))
  assert.match(popover, /launch failed/)
  assert.match(popover, /spawn-failed/)
  assert.match(popover, /data-language-server-logtail=""/)
  assert.ok(popover.includes('stack line one'))
  assert.ok(popover.includes('stack line two'))
  assert.equal((popover.match(/data-language-server-action="restart"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-action="stop"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-action="logs"/g) ?? []).length, 2)
  // 弹层只含 Java：其它服务不在这个弹层里。
  for (const other of ['ts#server', 'py#pyright', 'vue#server', 'disabled#server', 'stopped#server']) {
    assert.equal(popover.includes(`data-language-server-provider="${other}"`), false, `弹层混入 ${other}`)
    assert.equal(popover.includes(`data-language-server="${other}::`), false)
  }
  assert.equal(popover.includes('TypeScript Language Server'), false)
  assert.equal(popover.includes('Python Language Server'), false)
  // 视觉层级：多 root 时头部是语言名 + 数量，每个 root 行头放操作图标；
  // 状态胶囊、健康与服务放在下方，工作区路径独立成一条轻量信息带。
  assert.match(popover, /<span class="dsh-language-popover-title">Java<\/span>/)
  assert.equal(popover.includes('data-language-popover-provider-label'), false)
  assert.equal((popover.match(/class="dsh-language-server-head"/g) ?? []).length, 2)
  assert.equal((popover.match(/data-language-server-provider-code="/g) ?? []).length, 2)
  assert.equal((popover.match(/class="dsh-language-state /g) ?? []).length, 2)
  assert.match(popover, /data-language-server-state-label="ready"/)
  assert.match(popover, /data-language-server-state-label="failed"/)
  assert.ok(popover.includes('>健康</span>'))
  assert.ok(popover.includes('>异常</span>'))
  assert.equal((popover.match(/data-language-server-workspace=""/g) ?? []).length, 2)
  assert.equal((popover.match(/class="dsh-language-server-actions"/g) ?? []).length, 2)

  // 切到 Python：弹层只含 Python 一行，并显示安装中 / 进度 / 消息，不误标异常 / 健康。
  const python = renderView({ openProviderId: 'py#pyright', onAction() {} })
  const pythonPopover = popoverOf(python)
  assert.match(pythonPopover, /data-language-popover-provider="py#pyright"/)
  assert.match(python, /aria-label="Python Language Server · 安装中"/)
  assert.equal(pythonPopover.includes('data-language-popover-state-label'), false)
  assert.match(pythonPopover, /data-language-popover-provider-label=""/)
  assert.match(pythonPopover, /<span class="dsh-language-popover-title">Python<\/span>/)
  assert.equal((pythonPopover.match(/data-language-actions=""/g) ?? []).length, 1)
  assert.equal((pythonPopover.match(/class="dsh-language-server-head"/g) ?? []).length, 0)
  assert.equal(pythonPopover.includes('data-language-root-count'), false, '单 root 不显示冗余计数')
  assert.ok(pythonPopover.includes('Python Language Server'))
  assert.equal((pythonPopover.match(/data-language-server="py#pyright::/g) ?? []).length, 1)
  assert.match(pythonPopover, /data-language-server-state="installing"/)
  assert.match(pythonPopover, /data-language-server-progress=""/)
  assert.match(pythonPopover, /data-language-server-progress-percent="37"/)
  assert.match(pythonPopover, /data-language-server-progress-percent-label=""/)
  assert.ok(pythonPopover.includes('安装进度：37%'))
  assert.match(pythonPopover, /data-language-server-progress-message=""/)
  assert.ok(pythonPopover.includes('downloading pyright'))
  assert.equal(pythonPopover.includes('data-language-server-healthy-label'), false)
  assert.equal(pythonPopover.includes('>健康</span>'), false)
  assert.equal(pythonPopover.includes('>异常</span>'), false)
  assert.equal(pythonPopover.includes('java#jdtls'), false)
  assert.equal(pythonPopover.includes('ts#server'), false)

  // 切到 Vue（启动中）只含 Vue。
  const vue = renderView({ openProviderId: 'vue#server' })
  const vuePopover = popoverOf(vue)
  assert.match(vuePopover, /data-language-popover-provider="vue#server"/)
  assert.match(vuePopover, /data-language-server-state="starting"/)
  assert.match(vuePopover, /启动中/)
  assert.equal((vuePopover.match(/data-language-server="vue#server::/g) ?? []).length, 1)
  assert.equal(vuePopover.includes('data-language-server-progress'), false)

  // openProviderId 指向不存在的服务：不画弹层（图标仍在）。
  const missing = renderView({ openProviderId: 'missing#server' })
  assert.equal(missing.includes('data-language-services-popover'), false)
  assert.equal((missing.match(/data-task-language-trigger=""/g) ?? []).length, 6)

  // 任务中心打开时互斥：图标仍在、弹层不渲染、aria-expanded 全 false。
  const exclusive = renderView({ openProviderId: 'java#jdtls', taskCenterOpen: true, onAction() {} })
  assert.equal(exclusive.includes('data-language-services-popover'), false)
  assert.equal((exclusive.match(/aria-expanded="true"/g) ?? []).length, 0)
  assert.equal((exclusive.match(/data-task-language-trigger=""/g) ?? []).length, 6)

  // 定位：给 position 时用固定坐标；SSR 默认贴右下（无 DOM 测量依赖）。
  const positioned = renderView({
    openProviderId: 'java#jdtls',
    position: { left: 24, bottom: 42 },
    onAction() {},
  })
  assert.match(positioned, /style="left:24px;bottom:42px"/)
  assert.match(
    view.languagePopoverIdOf('vue#server'),
    /^dsh-language-service-popover-vue-server$/,
  )
})

test('★ portal：浏览器入口把弹层挂到 document.body；无 document 回退内联；层级压过底部工作台', () => {
  portalCalls.length = 0
  const portaled = renderView({
    openProviderId: 'java#jdtls',
    position: { left: 24, bottom: 42 },
    portalPopover: true,
    onAction() {},
  })
  assert.equal(portalCalls.length, 1, '入口开启 portalPopover 后必须走 createPortal')
  assert.equal(portalCalls[0].target, document.body, 'portal 目标是 document.body，不是右栏里的局部祖先')
  const node = portalCalls[0].node
  assert.equal(node.props.className, 'dsh-language-popover is-servers')
  assert.equal(node.props.role, 'dialog')
  assert.equal(node.props.id, 'dsh-language-service-popover-java-jdtls')
  assert.equal(node.props['data-language-services-popover'], '')
  assert.deepEqual(node.props.style, { left: 24, bottom: 42 })
  // 桩返回原节点，内容与定位仍能渲染；真实浏览器里这个节点在 body 末尾。
  assert.match(portaled, /data-language-services-popover=""/)
  assert.match(portaled, /style="left:24px;bottom:42px"/)
  assert.equal((portaled.match(/role="dialog"/g) ?? []).length, 1)

  // 纯视图 / SSR 默认不 portal：仍内联在语言服务图标条内（既有 SSR 测试契约不变）。
  portalCalls.length = 0
  const inline = renderView({
    openProviderId: 'java#jdtls',
    position: { left: 24, bottom: 42 },
  })
  assert.equal(portalCalls.length, 0)
  assert.match(inline, /data-task-language-strip=""[\s\S]*data-language-services-popover=""/)

  // 真实 SSR（没有 document）即便入口传了 portalPopover 也回退内联，不会调用 createPortal。
  const savedDocument = globalThis.document
  try {
    globalThis.document = undefined
    portalCalls.length = 0
    const server = renderView({
      openProviderId: 'java#jdtls',
      position: { left: 24, bottom: 42 },
      portalPopover: true,
    })
    assert.equal(portalCalls.length, 0)
    assert.match(server, /data-language-services-popover=""/)
    assert.match(server, /style="left:24px;bottom:42px"/)
  } finally {
    globalThis.document = savedDocument
  }

  // 层叠契约：portal 后弹层在根上下文与工作台宿主（25）/ 面板（40）比较，
  // 必须高于它们，同时仍低于 DSH 自己的菜单 / 对话框（100+）。
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  const block = styles.match(/\.dsh-language-popover \{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(block, /position: fixed/)
  const zIndex = Number(block.match(/z-index:\s*(\d+)/)?.[1])
  assert.ok(zIndex > 40, `弹层 z-index ${zIndex} 必须高于底部工作台面板的 40`)
  assert.ok(zIndex < 100, `弹层 z-index ${zIndex} 不应压过 DSH 的浮层（100+）`)
})

test('★ portal：入口开启 portal，外部点击判定把 body 里的弹层自身算作内部', () => {
  const useStrip = readFileSync(
    new URL('../../src/client/language-service-status/use-strip.ts', import.meta.url),
    'utf8',
  )
  assert.match(useStrip, /portalPopover: true/, 'useLanguageServiceStrip 必须开启 portal')
  assert.match(
    useStrip,
    /popoverRef\.current\?\.contains\(target\) === true/,
    'portal 后弹层不在 strip 子树里：点弹层内部不能被外部点击监听关掉',
  )
  const viewSource = readFileSync(
    new URL('../../src/client/language-service-status/view.tsx', import.meta.url),
    'utf8',
  )
  assert.match(
    viewSource,
    /createPortal\(props\.children, document\.body\)/,
    '浏览器路径必须 portal 到 document.body，才能跳出右栏的层叠上下文',
  )
})

test('★ SSR：任务条里多个服务图标排在任务按钮左侧；没有语言数据时任务条保持旧样', () => {
  const barHtml = renderToStaticMarkup(
    createElement(taskBar.TaskStatusBarView, {
      tasks: [],
      open: false,
      now: 1_700_000_000_000,
      t: (key, params) => {
        const template = locale.zh[key] ?? key
        return params === undefined
          ? template
          : template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
      },
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
      languageStatus: { entries: entriesOf() },
    }),
  )
  assert.equal((barHtml.match(/data-task-language-trigger=""/g) ?? []).length, 6)
  assert.match(barHtml, /data-task-trigger=""/)
  assert.ok(
    barHtml.lastIndexOf('data-task-language-trigger=""') < barHtml.indexOf('data-task-trigger=""'),
    '所有语言图标都在最右的任务按钮之前',
  )
  assert.match(barHtml, /aria-label="Java Language Server · 失败"/)
  const noLanguage = renderToStaticMarkup(
    createElement(taskBar.TaskStatusBarView, {
      tasks: [],
      open: false,
      now: 1,
      t: (key) => locale.zh[key] ?? key,
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
    }),
  )
  assert.equal(noLanguage.includes('data-task-language-strip'), false)
  assert.equal((noLanguage.match(/aria-haspopup="dialog"/gu) ?? []).length, 1)
})

test('★ SSR 弹层：日志 loading / error / 空 / 行；忙碌与操作失败按服务 / root 隔离；快照过期提示', () => {
  const javaRootB = 'java#jdtls::/Users/me/workspace-b'
  const pyKey = 'py#pyright::/Users/me/elsewhere/project'

  const lines = renderView({
    openProviderId: 'java#jdtls',
    logs: { [javaRootB]: { open: true, loading: false, lines: ['log line A', 'log line B'] } },
    onToggleLogs() {},
  })
  const linesPopover = popoverOf(lines)
  assert.match(linesPopover, /data-language-server-logs-panel="java#jdtls::\/Users\/me\/workspace-b"/)
  assert.ok(linesPopover.includes('log line A'))
  assert.ok(linesPopover.includes('aria-label="收起日志"'))
  assert.match(linesPopover, /data-language-server-action="logs"[^>]*aria-expanded="true"/)

  const loading = renderView({
    openProviderId: 'java#jdtls',
    logs: { [javaRootB]: { open: true, loading: true } },
    onToggleLogs() {},
  })
  assert.match(popoverOf(loading), /data-language-server-logs-loading=""/)
  assert.match(popoverOf(loading), /正在读取日志…/)

  const failed = renderView({
    openProviderId: 'java#jdtls',
    logs: { [javaRootB]: { open: true, loading: false, error: 'disk full' } },
    onToggleLogs() {},
  })
  assert.match(popoverOf(failed), /data-language-server-logs-error="java#jdtls::\/Users\/me\/workspace-b"/)
  assert.match(popoverOf(failed), /读取日志失败：disk full/)

  const empty = renderView({
    openProviderId: 'java#jdtls',
    logs: { [javaRootB]: { open: true, loading: false, lines: [] } },
    onToggleLogs() {},
  })
  assert.match(popoverOf(empty), /data-language-server-logs-empty=""/)

  // 忙碌：只有当前弹层里被执行的那个 root 显示忙碌，但当前弹层的操作按钮都禁用。
  const busy = renderView({
    openProviderId: 'java#jdtls',
    busyKey: javaRootB,
    onAction() {},
  })
  const busyPopover = popoverOf(busy)
  assert.equal((busyPopover.match(/data-language-server-busy=""/g) ?? []).length, 1)
  assert.match(busyPopover, /data-language-server="java#jdtls::\/Users\/me\/workspace-b"[^>]*aria-busy="true"/)
  assert.equal((busyPopover.match(/data-language-server-action="restart"[^>]*disabled=""/g) ?? []).length, 2)

  // 操作错误按 server key 隔离：Python 的失败不出现在 Java 弹层里，切到 Python 才显示。
  const javaWithOtherError = renderView({
    openProviderId: 'java#jdtls',
    actionErrors: { [pyKey]: 'restart denied' },
    onAction() {},
  })
  assert.equal(popoverOf(javaWithOtherError).includes('data-language-server-action-error'), false)
  assert.equal(popoverOf(javaWithOtherError).includes('restart denied'), false)
  const pythonWithError = renderView({
    openProviderId: 'py#pyright',
    actionErrors: { [pyKey]: 'restart denied' },
    onAction() {},
  })
  const pyPopover = popoverOf(pythonWithError)
  assert.match(pyPopover, /data-language-server-action-error="py#pyright::\/Users\/me\/elsewhere\/project"/)
  assert.ok(pyPopover.includes('操作失败：restart denied'))
  assert.equal(pyPopover.includes('java#jdtls'), false)

  // 日志错误同理只在所属服务的弹层出现。
  const pyLogs = renderView({
    openProviderId: 'py#pyright',
    logs: { [pyKey]: { open: true, loading: false, error: 'logs boom' } },
    onToggleLogs() {},
  })
  assert.match(popoverOf(pyLogs), /data-language-server-logs-error="py#pyright::\/Users\/me\/elsewhere\/project"/)
  const javaLogs = renderView({
    openProviderId: 'java#jdtls',
    logs: { [pyKey]: { open: true, loading: false, lines: ['py only'] } },
    onToggleLogs() {},
  })
  assert.equal(popoverOf(javaLogs).includes('py only'), false)

  const stale = renderView({
    openProviderId: 'java#jdtls',
    stale: true,
    error: 'HTTP 503',
    onAction() {},
  })
  assert.match(stale, /data-language-stale-note=""/)
  assert.match(stale, /刷新失败，正在显示上一次成功的状态/)
  assert.match(stale, /data-language-status-error=""/)
  assert.ok(stale.includes('语言服务状态暂不可用：HTTP 503'))
})

test('★ 定位：弹层在触发图标上方右对齐，夹在视口内；空间不足翻到下方', () => {
  const below = view.languageServicesPopoverPositionOf(
    { left: 900, right: 924, top: 700, bottom: 724 },
    { width: 1000, height: 760 },
  )
  assert.equal(below.left, 564, '右边缘对齐触发图标（924-360=564）并夹在视口内')
  assert.equal(below.bottom, 66, '760 - 700 + 6 = 66')
  assert.equal(below.top, undefined)

  const nearTop = view.languageServicesPopoverPositionOf(
    { left: 100, right: 124, top: 20, bottom: 44 },
    { width: 1000, height: 760 },
  )
  assert.ok(typeof nearTop.top === 'number' && nearTop.top >= 50, '上方空间不足时翻到下方')
  assert.equal(nearTop.bottom, undefined)
  const narrow = view.languageServicesPopoverPositionOf(
    { left: 0, right: 24, top: 300, bottom: 324 },
    { width: 200, height: 600 },
  )
  assert.equal(narrow.left, 8)
})

// ─────────────────────── 3. store：单飞 / 元数据 / 轮询 ───────────────────────

test('★ store：首次读取 + 名称 / provider 语言元数据；并发 refresh 单飞；失败保留上次快照并标 stale', async () => {
  let resolveServer
  let serverCalls = 0
  let providerCalls = 0
  let mode = 'deferred'
  const store = storeModule.createLanguageServerStatusStore({
    serverLoader: () => {
      serverCalls += 1
      if (mode === 'deferred') {
        return new Promise((resolve) => {
          resolveServer = resolve
        })
      }
      if (mode === 'fail') {
        return Promise.resolve({ ok: false, servers: [], message: 'HTTP 503' })
      }
      return Promise.resolve({ ok: true, servers: SERVERS })
    },
    providerLoader: async () => {
      providerCalls += 1
      return {
        ok: true,
        providers: [
          { providerId: 'java#jdtls', name: 'Java Language Server', languages: ['java'] },
          { providerId: 'ts#server', name: 'TypeScript Language Server', languages: ['typescript'] },
          { providerId: 'only-meta#server', name: '', languages: ['typescript', ' '] },
        ],
        languages: [
          { id: 'java', name: 'Java' },
          { id: 'typescript', name: 'TypeScript' },
        ],
      }
    },
  })
  let notifications = 0
  const off = store.subscribe(() => {
    notifications += 1
  })
  const first = store.getSnapshot()
  assert.equal(first.loaded, false)
  assert.equal(first.loading, false)
  assert.equal(first.servers.length, 0)
  assert.equal(first.providerLanguages.size, 0)

  const refresh1 = store.refresh()
  assert.equal(store.getSnapshot().loading, true, '请求在途 loading=true')
  const refresh2 = store.refresh()
  assert.equal(refresh1, refresh2, '并发 refresh 复用同一在途 promise')
  assert.equal(serverCalls, 1, '并发不重复发请求')
  resolveServer({ ok: true, servers: SERVERS })
  await refresh1
  await store.loadProviderNames()
  const ready = store.getSnapshot()
  assert.equal(ready.loaded, true)
  assert.equal(ready.loading, false)
  assert.equal(ready.stale, false)
  assert.equal(ready.error, undefined)
  assert.deepEqual(ready.servers, SERVERS)
  assert.equal(ready.providerNames.get('java#jdtls'), 'Java Language Server')
  assert.equal(ready.languageNames.get('typescript'), 'TypeScript')
  assert.deepEqual(ready.providerLanguages.get('java#jdtls'), ['java'])
  assert.deepEqual(ready.providerLanguages.get('ts#server'), ['typescript'])
  assert.deepEqual(ready.providerLanguages.get('only-meta#server'), ['typescript'])
  assert.ok(ready.updatedAt > 0)
  assert.equal(providerCalls, 1)
  assert.ok(notifications >= 2)

  // 后续刷新失败：保留上次成功快照，只标记 stale + error。
  mode = 'fail'
  await store.refresh()
  const stale = store.getSnapshot()
  assert.equal(stale.loaded, true)
  assert.equal(stale.stale, true)
  assert.equal(stale.error, 'HTTP 503')
  assert.deepEqual(stale.servers, SERVERS, '失败不能把就绪状态清空')
  assert.equal(stale.providerNames.get('java#jdtls'), 'Java Language Server')
  off()

  // 首次就失败：不假装 loaded，可读错误，空列表不阻断 UI。
  const failing = storeModule.createLanguageServerStatusStore({
    serverLoader: async () => ({ ok: false, servers: [], message: 'network down' }),
    providerLoader: async () => ({ ok: false, providers: [], message: 'providers down' }),
  })
  await failing.refresh()
  await failing.loadProviderNames()
  const failed = failing.getSnapshot()
  assert.equal(failed.loaded, false)
  assert.equal(failed.stale, false)
  assert.equal(failed.error, 'network down')
  assert.deepEqual(failed.servers, [])
  assert.equal(failed.providerNames.size, 0)
  assert.equal(failed.providerLanguages.size, 0)
  assert.equal(providerCalls, 1, 'provider 元数据只读一次')

  const throwing = storeModule.createLanguageServerStatusStore({
    serverLoader: async () => {
      throw new Error('boom')
    },
  })
  await throwing.refresh()
  assert.equal(throwing.getSnapshot().error, 'boom')
})

test('★ 轮询：立即拉一次；隐藏标签页跳过；重新可见 / 聚焦补拉；stop 后不再请求（无重叠）', async () => {
  let calls = 0
  let inFlight = 0
  let maxInFlight = 0
  const store = storeModule.createLanguageServerStatusStore({
    serverLoader: async () => {
      calls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await delay(4)
      inFlight -= 1
      return { ok: true, servers: [] }
    },
  })
  let visible = true
  const target = {
    listeners: new Set(),
    addEventListener(type, listener) {
      if (type === 'visibilitychange') this.listeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange') this.listeners.delete(listener)
    },
    emit() {
      for (const listener of [...this.listeners]) listener()
    },
  }
  let stop
  try {
    stop = storeModule.startLanguageServerStatusPolling(store, {
      intervalMs: 12,
      isVisible: () => visible,
      visibilityTarget: target,
      focusTarget: target,
    })
    await delay(5)
    assert.equal(calls, 1, '启动立即拉一次')
    await delay(40)
    assert.ok(calls >= 2, '可见时按间隔轮询')
    assert.equal(maxInFlight, 1, '刷新单飞，不叠加请求')

    const beforeHidden = calls
    visible = false
    target.emit()
    await delay(40)
    assert.equal(calls, beforeHidden, '隐藏标签页不拉取')

    visible = true
    target.emit()
    assert.equal(calls, beforeHidden + 1, '重新可见时立即补拉一次')
    await delay(4)

    stop()
    stop = undefined
    const afterStop = calls
    await delay(35)
    assert.equal(calls, afterStop, 'stop 后清理 timer 不再请求')
    assert.equal(target.listeners.size, 0, '事件监听也要清理')
  } finally {
    stop?.()
  }
})

// ─────────────────────── 4. 控制器：打开服务 / 切换 / 操作 / 日志 ───────────────────────

test('★ 控制器：按服务打开 / 切换 / 关闭；重启停止成功刷新；失败按 server 隔离；忙碌忽略重复提交', async () => {
  const refreshCalls = { count: 0 }
  const store = {
    async refresh() {
      refreshCalls.count += 1
    },
  }
  const actionCalls = []
  let resolveRestart
  const controller = new controllerModule.LanguageServiceStripController(store, {
    action: (request) => {
      actionCalls.push(request)
      return new Promise((resolve) => {
        resolveRestart = resolve
      })
    },
    logger: async () => ({ ok: true, providerId: 'x', lines: [] }),
  })
  assert.equal(controller.getSnapshot().open, false)
  assert.equal(controller.getSnapshot().openProviderId, undefined)
  controller.openFor('java#jdtls', { left: 100, bottom: 40 })
  assert.equal(controller.getSnapshot().open, true)
  assert.equal(controller.getSnapshot().openProviderId, 'java#jdtls')
  assert.deepEqual(controller.getSnapshot().position, { left: 100, bottom: 40 })
  // 点另一个服务直接切换到它。
  controller.openFor('py#pyright', { left: 80, bottom: 40 })
  assert.equal(controller.getSnapshot().openProviderId, 'py#pyright')
  controller.close()
  assert.equal(controller.getSnapshot().open, false)
  assert.equal(controller.getSnapshot().openProviderId, undefined)
  assert.equal(controller.getSnapshot().position, undefined)

  const first = controller.runAction('lang#server', 'restart', '/repo')
  assert.deepEqual(actionCalls[0], { action: 'restart', providerId: 'lang#server', root: '/repo' })
  const key = controllerModule.languageStripServerKeyOf('lang#server', '/repo')
  assert.equal(key, 'lang#server::/repo')
  assert.equal(controller.getSnapshot().busyKey, key)
  await controller.runAction('lang#server', 'stop', '/repo')
  assert.equal(actionCalls.length, 1, '忙碌期间不再发第二个动作')
  resolveRestart({ ok: true })
  await first
  assert.equal(controller.getSnapshot().busyKey, undefined)
  assert.equal(refreshCalls.count, 1, '操作成功后刷新状态')
  assert.deepEqual(controller.getSnapshot().actionErrors, {})

  controller.runAction('other#server', 'stop')
  resolveRestart({ ok: false, message: 'stop denied' })
  await delay(0)
  controller.runAction('lang#server', 'restart', '/repo')
  resolveRestart({ ok: true })
  await delay(0)
  controller.runAction('other#server', 'stop')
  resolveRestart({ ok: false, message: 'still denied' })
  await delay(0)
  assert.equal(controller.getSnapshot().actionErrors['other#server::'], 'still denied')

  const throwing = new controllerModule.LanguageServiceStripController(store, {
    action: async () => {
      throw new Error('network boom')
    },
    logger: async () => ({ ok: true, providerId: 'x', lines: [] }),
  })
  await throwing.runAction('x#y', 'stop')
  assert.equal(throwing.getSnapshot().actionErrors['x#y::'], 'network boom')
  assert.equal(throwing.getSnapshot().busyKey, undefined)
})

test('★ 控制器：整组 Python 动作 fan-out 到两个 provider；部分失败可读；日志按 provider 合并', async () => {
  const refresh = { count: 0 }
  const store = {
    async refresh() {
      refresh.count += 1
    },
  }
  const actionCalls = []
  const controller = new controllerModule.LanguageServiceStripController(store, {
    action: async (request) => {
      actionCalls.push(request)
      return { ok: true }
    },
    logger: async (request) => ({
      ok: true,
      providerId: request.providerId,
      lines: [request.providerId === 'python#pyright' ? 'pyright log' : 'refactor log'],
    }),
  })
  const target = {
    providerId: 'python#pyright',
    providerIds: ['python#pyright', 'python#refactor'],
    root: '/repo',
  }
  const key = controllerModule.languageStripServerKeyOf('python#pyright', '/repo')
  await controller.runAction(target, 'restart')
  assert.deepEqual(actionCalls, [
    { action: 'restart', providerId: 'python#pyright', root: '/repo' },
    { action: 'restart', providerId: 'python#refactor', root: '/repo' },
  ])
  assert.equal(refresh.count, 1, '整组动作完成后刷新一次状态')
  assert.equal(controller.getSnapshot().busyKey, undefined)

  await controller.runAction(target, 'start')
  assert.deepEqual(
    actionCalls.slice(-2).map((call) => call.action),
    ['start', 'start'],
    '启动同样作用于整组',
  )

  await controller.toggleLogs(target)
  const logs = controller.getSnapshot().logs[key]
  assert.equal(logs.open, true)
  assert.equal(logs.loading, false)
  assert.deepEqual(logs.lines, [
    '[python#pyright]',
    'pyright log',
    '[python#refactor]',
    'refactor log',
  ])
  await controller.toggleLogs(target)
  assert.equal(controller.getSnapshot().logs[key].open, false)

  const partial = new controllerModule.LanguageServiceStripController(store, {
    action: async (request) =>
      request.providerId === 'python#refactor'
        ? { ok: false, message: 'refactor refused' }
        : { ok: true },
    logger: async () => ({ ok: true, providerId: 'x', lines: [] }),
  })
  await partial.runAction(target, 'stop')
  assert.equal(partial.getSnapshot().actionErrors[key], 'python#refactor: refactor refused')
  assert.equal(partial.getSnapshot().busyKey, undefined)
})

test('★ 控制器：日志展开 / 收起 / 成功 / 失败保留旧行；loading 状态正确', async () => {
  const store = { async refresh() {} }
  let resolveLogs
  const controller = new controllerModule.LanguageServiceStripController(store, {
    action: async () => ({ ok: true }),
    logger: (request) => {
      assert.deepEqual(request, { providerId: 'lang#server' })
      return new Promise((resolve) => {
        resolveLogs = resolve
      })
    },
  })
  const key = controllerModule.languageStripServerKeyOf('lang#server', undefined)
  const pending = controller.toggleLogs('lang#server')
  assert.deepEqual(controller.getSnapshot().logs[key], {
    open: true,
    loading: true,
    error: undefined,
  })
  resolveLogs({ ok: true, providerId: 'lang#server', lines: ['line 1', 'line 2'] })
  await pending
  assert.deepEqual(controller.getSnapshot().logs[key], {
    open: true,
    loading: false,
    lines: ['line 1', 'line 2'],
  })

  await controller.toggleLogs('lang#server')
  assert.equal(controller.getSnapshot().logs[key].open, false)
  assert.equal(controller.getSnapshot().logs[key].loading, false)

  const reopen = controller.toggleLogs('lang#server')
  resolveLogs({ ok: false, providerId: 'lang#server', lines: [], message: 'logs failed' })
  await reopen
  const failed = controller.getSnapshot().logs[key]
  assert.equal(failed.open, true)
  assert.equal(failed.loading, false)
  assert.equal(failed.error, 'logs failed')
  assert.deepEqual(failed.lines, ['line 1', 'line 2'], '失败时保留旧日志行')

  const throwing = new controllerModule.LanguageServiceStripController(store, {
    action: async () => ({ ok: true }),
    logger: async () => {
      throw new Error('logs boom')
    },
  })
  await throwing.toggleLogs('x#y')
  assert.equal(throwing.getSnapshot().logs['x#y::'].error, 'logs boom')
  assert.equal(throwing.getSnapshot().logs['x#y::'].open, true)
})

test('★ store：按项目禁用能力来自 settingsSchema 的 enabled 字段，无 Schema 视为可写', async () => {
  const store = storeModule.createLanguageServerStatusStore({
    serverLoader: async () => ({ ok: true, servers: [] }),
    providerLoader: async () => ({
      ok: true,
      providers: [
        {
          providerId: 'schema#enabled',
          name: 'With enabled',
          settingsSchema: {
            type: 'object',
            properties: { enabled: { type: 'boolean', default: true } },
          },
        },
        {
          providerId: 'schema#no-enabled',
          name: 'Without enabled',
          settingsSchema: {
            type: 'object',
            properties: { command: { type: 'string' } },
          },
        },
        { providerId: 'plain#server', name: 'No schema' },
      ],
    }),
  })
  await store.loadProviderNames()
  const ready = store.getSnapshot()
  assert.deepEqual([...ready.projectDisableAvailable].sort(), ['plain#server', 'schema#enabled'])
})
