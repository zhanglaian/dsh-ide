// Problems 来源筛选：纯模型（分组 / 筛选 / 计数 / 选中失效）+ locale 八语言 + SSR 静态标记。
//
// v1 / runs 诊断没有来源；v2 聚合诊断带 providerId。没有来源的归入「无来源」分组，
// 不伪造来源；来源筛选只按 providerId 字符串比较，不含语言分支。
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { register } from 'node:module'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

// 与 problems.test.mjs 相同：SSR 只需要 primitives 的导出名存在。
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const IconRefreshOutlineMedium = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const sources = await import('../../.scratch/client/client/editor/diagnostic-sources.js')
const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')
const locale = await import('../../.scratch/client/client/locale/index.js')
const { ProblemsPanel } = await import('../../.scratch/client/client/view/ProblemsPanel.js')

const { UNATTRIBUTED_DIAGNOSTIC_SOURCE } = sources

// SSR 测试里没有宿主 locale 服务：装一个最小替身，让 `{errors}` 之类的参数也被替换
// （真实运行由平台 locale 服务做同一件事；默认 `t()` 只返回 zh 模板不插值）。
locale.installLocale({
  bind() {
    return (key, params) => {
      const template = locale.zh[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (match, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : match,
      )
    }
  },
})

afterEach(() => {
  store.resetDiagnosticsStore()
})

/** 一条诊断（默认 v2 形状：带 providerId）。 */
function diagnostic(overrides = {}) {
  return {
    path: 'src/A.probe',
    line: 1,
    character: 0,
    severity: 'error',
    message: 'boom',
    providerId: 'pack#lint',
    ...overrides,
  }
}

// ───────────────────────────── 纯模型 ─────────────────────────────

test('★ diagnosticSourceOf：providerId 缺失 / 空白归入无来源；有来源原样返回', () => {
  assert.equal(sources.diagnosticSourceOf({ providerId: 'pack#lint' }), 'pack#lint')
  assert.equal(sources.diagnosticSourceOf({ providerId: 'pack#type' }), 'pack#type')
  assert.equal(sources.diagnosticSourceOf({}), UNATTRIBUTED_DIAGNOSTIC_SOURCE)
  assert.equal(sources.diagnosticSourceOf({ providerId: '' }), UNATTRIBUTED_DIAGNOSTIC_SOURCE)
  assert.equal(sources.diagnosticSourceOf({ providerId: '   ' }), UNATTRIBUTED_DIAGNOSTIC_SOURCE)
  assert.equal(sources.diagnosticSourceOf({ providerId: undefined }), UNATTRIBUTED_DIAGNOSTIC_SOURCE)
  // 旧 v1 诊断只有 source 没有 providerId：仍归无来源（不拿 source 冒充 providerId）
  assert.equal(
    sources.diagnosticSourceOf({ source: 'jdtls', providerId: undefined }),
    UNATTRIBUTED_DIAGNOSTIC_SOURCE,
  )
})

test('★ summarizeDiagnosticSources：按 providerId 分组计数、升序、无来源排最后', () => {
  assert.deepEqual(sources.summarizeDiagnosticSources([]), [])
  const items = [
    diagnostic({ providerId: 'pack#b', message: 'b1' }),
    diagnostic({ providerId: undefined, message: 'u1' }),
    diagnostic({ providerId: 'pack#a', severity: 'warning', message: 'a1' }),
    diagnostic({ providerId: 'pack#b', message: 'b2' }),
    diagnostic({ providerId: '', message: 'u2' }),
    diagnostic({ providerId: '   ', message: 'u3' }),
    diagnostic({ providerId: 'pack#a', severity: 'info', message: 'a2' }),
    diagnostic({ providerId: 'pack#b', severity: 'hint', message: 'b3' }),
  ]
  const summary = sources.summarizeDiagnosticSources(items)
  assert.deepEqual(summary, [
    { id: 'pack#a', providerId: 'pack#a', unattributed: false, count: 2 },
    { id: 'pack#b', providerId: 'pack#b', unattributed: false, count: 3 },
    { id: UNATTRIBUTED_DIAGNOSTIC_SOURCE, unattributed: true, count: 3 },
  ])
  assert.equal(summary[2].providerId, undefined)
  assert.equal('providerId' in summary[2], false)
  // 计数包含所有严重级（不是只数 error/warning）
  assert.equal(summary.reduce((total, source) => total + source.count, 0), items.length)
  // 只有无来源时：仍有一个「无来源」分组
  assert.deepEqual(sources.summarizeDiagnosticSources([diagnostic({ providerId: undefined })]), [
    { id: UNATTRIBUTED_DIAGNOSTIC_SOURCE, unattributed: true, count: 1 },
  ])
})

test('★ filterDiagnosticsBySources：全部 / 单来源 / 多来源 / 无来源 / 缺失来源，保持原顺序', () => {
  const items = [
    diagnostic({ providerId: 'pack#lint', message: 'l1' }),
    diagnostic({ providerId: 'pack#type', message: 't1' }),
    diagnostic({ providerId: undefined, message: 'u1' }),
    diagnostic({ providerId: 'pack#lint', message: 'l2' }),
  ]
  assert.equal(sources.filterDiagnosticsBySources(items, 'all'), items)
  assert.equal(sources.filterDiagnosticsBySources(items, []), items, '空选择等价全部')
  assert.deepEqual(
    sources.filterDiagnosticsBySources(items, ['pack#lint']).map((item) => item.message),
    ['l1', 'l2'],
  )
  assert.deepEqual(
    sources.filterDiagnosticsBySources(items, ['pack#type', UNATTRIBUTED_DIAGNOSTIC_SOURCE]).map(
      (item) => item.message,
    ),
    ['t1', 'u1'],
  )
  assert.deepEqual(sources.filterDiagnosticsBySources(items, ['pack#missing']), [])
  assert.equal(sources.diagnosticSourceIsActive('all', 'pack#lint'), false)
  assert.equal(sources.diagnosticSourceIsActive([], 'pack#lint'), false)
  assert.equal(sources.diagnosticSourceIsActive(['pack#lint'], 'pack#lint'), true)
  assert.equal(sources.diagnosticSourceIsActive(['pack#lint'], 'pack#type'), false)
  assert.equal(sources.diagnosticSourceIsActive(['pack#lint'], UNATTRIBUTED_DIAGNOSTIC_SOURCE), false)
})

test('toggleDiagnosticSource：全部 → 单来源；再点取消回全部；未选加入（多选）', () => {
  assert.deepEqual(sources.toggleDiagnosticSource('all', 'pack#lint'), ['pack#lint'])
  assert.equal(sources.toggleDiagnosticSource(['pack#lint'], 'pack#lint'), 'all')
  assert.deepEqual(sources.toggleDiagnosticSource(['pack#lint'], 'pack#type'), ['pack#lint', 'pack#type'])
  assert.deepEqual(sources.toggleDiagnosticSource(['pack#lint', 'pack#type'], 'pack#lint'), ['pack#type'])
  assert.equal(sources.toggleDiagnosticSource(['pack#type'], 'pack#type'), 'all')
  assert.deepEqual(sources.toggleDiagnosticSource('all', UNATTRIBUTED_DIAGNOSTIC_SOURCE), [
    UNATTRIBUTED_DIAGNOSTIC_SOURCE,
  ])
  // 不会产生重复项
  const once = sources.toggleDiagnosticSource('all', 'pack#lint')
  assert.deepEqual(sources.toggleDiagnosticSource(once, 'pack#type'), ['pack#lint', 'pack#type'])
})

test('★ pruneDiagnosticSourceSelection：选中来源消失 → 回退全部；部分消失只保留仍存在的', () => {
  assert.equal(sources.pruneDiagnosticSourceSelection('all', ['pack#lint']), 'all')
  assert.deepEqual(sources.pruneDiagnosticSourceSelection(['pack#lint'], ['pack#lint', 'pack#type']), ['pack#lint'])
  assert.deepEqual(sources.pruneDiagnosticSourceSelection(['pack#lint', 'pack#type'], ['pack#type']), ['pack#type'])
  assert.equal(sources.pruneDiagnosticSourceSelection(['pack#lint'], ['pack#type']), 'all')
  assert.equal(sources.pruneDiagnosticSourceSelection(['pack#lint', 'pack#type'], []), 'all')
  // 接受 Set；保留选择顺序
  assert.deepEqual(
    sources.pruneDiagnosticSourceSelection(['pack#type', 'pack#lint'], new Set(['pack#lint', 'pack#type'])),
    ['pack#type', 'pack#lint'],
  )
})

// ───────────────────────────── locale 八套 ─────────────────────────────

test('★ 八套 locale 都有来源筛选文案；非中文语言不夹中文（日语用假名）', () => {
  const dictionaries = {
    zh: locale.zh,
    en: locale.en,
    ja: locale.ja,
    es: locale.es,
    fr: locale.fr,
    de: locale.de,
    ru: locale.ru,
    pt: locale.pt,
  }
  const keys = [
    'problems.sources.filter',
    'problems.sources.all',
    'problems.sources.unattributed',
    'problems.sources.empty',
  ]
  for (const [code, dictionary] of Object.entries(dictionaries)) {
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${code} 缺 ${key}`)
      assert.ok(dictionary[key].trim().length > 0, `${code} 的 ${key} 是空串`)
    }
  }
  // 非中文 / 非日文的六套语言：值里不能出现 CJK 汉字（防止把中文直接复制过去）
  for (const code of ['en', 'es', 'fr', 'de', 'ru', 'pt']) {
    for (const key of keys) {
      assert.doesNotMatch(dictionaries[code][key], /[\u3400-\u9fff]/u, `${code} 的 ${key} 夹了中文`)
    }
  }
  // 日语：每一条新文案都带假名（确实是日语翻译，而不是照抄中文）
  for (const key of keys) {
    assert.match(dictionaries.ja[key], /[\u3040-\u30ff]/u, `ja 的 ${key} 应该是日语假名文案`)
    assert.notEqual(dictionaries.ja[key], dictionaries.zh[key], `ja 的 ${key} 不能照抄中文`)
  }
  // 没有装 locale 时 t() 退回 zh
  assert.equal(locale.t('problems.sources.all'), '全部')
  assert.equal(locale.t('problems.sources.unattributed'), '无来源')
  assert.equal(locale.t('problems.sources.empty'), '所选来源没有问题')
  assert.equal(locale.t('problems.sources.filter'), '按来源筛选')
})

// ───────────────────────────── ProblemsPanel SSR ─────────────────────────────

test('★ 无快照且没有语言服务：显示不可用空态，不渲染筛选条 / 条目', () => {
  const html = renderToStaticMarkup(createElement(ProblemsPanel, { sessionId: 's-empty' }))
  assert.match(html, /语言服务不可用/)
  assert.doesNotMatch(html, /data-problems-source-filters/)
  assert.doesNotMatch(html, /data-problems-source-filter=/)
  assert.doesNotMatch(html, /<button/)
  assert.doesNotMatch(html, /dsh-files-problems-item/)
})

test('★ 成功返回空 v2 快照（无 runs 桥）：显示「没有问题」而不是「语言服务不可用」', () => {
  store.setV2Diagnostics('s-readable', 'src/A.probe', [])
  const html = renderToStaticMarkup(createElement(ProblemsPanel, { sessionId: 's-readable' }))
  assert.match(html, /没有问题/)
  assert.doesNotMatch(html, /语言服务不可用/, 'loaded 后空数组是「真的没有问题」，不是服务不可用')
  assert.doesNotMatch(html, /data-problems-source-filters/, '没有诊断时不渲染来源筛选条')
  assert.doesNotMatch(html, /<button/)
})

test('★ 只有 v2 诊断（没有 runs 语言服务）：也渲染列表与来源筛选，而不是不可用空态', () => {
  store.setV2Diagnostics('s-v2', 'src/A.probe', [
    diagnostic({ providerId: 'pack#lint', severity: 'error', message: 'lint error' }),
    diagnostic({ providerId: 'pack#lint', severity: 'warning', message: 'lint warning' }),
  ])
  const html = renderToStaticMarkup(createElement(ProblemsPanel, { sessionId: 's-v2' }))
  assert.doesNotMatch(html, /语言服务不可用/)
  assert.match(html, /data-problems-source-filters/)
  assert.match(html, /data-problems-source-filter="pack#lint"/)
  assert.match(html, /class="dsh-files-problems-list" role="list"/)
  assert.match(html, /lint error/)
  assert.match(html, /lint warning/)
  assert.match(html, /1 个错误，1 个警告/, '头部计数按当前可见诊断汇总')
})

test('★ SSR 静态标记：全部 / 按 providerId / 无来源分组的筛选芯片、计数与条目标记', () => {
  const session = 's-markup'
  store.setV2Diagnostics(session, 'src/A.probe', [
    diagnostic({ providerId: 'pack#lint', severity: 'error', message: 'lint error' }),
    diagnostic({ providerId: 'pack#lint', severity: 'warning', message: 'lint warning' }),
    diagnostic({ providerId: 'pack#type', severity: 'info', message: 'type info' }),
    diagnostic({ providerId: 'pack#lint', severity: 'hint', message: 'lint hint' }),
  ])
  store.setV2Diagnostics(session, 'src/B.probe', [
    diagnostic({ path: 'src/B.probe', providerId: undefined, severity: 'error', message: 'no source error' }),
  ])
  const html = renderToStaticMarkup(createElement(ProblemsPanel, { sessionId: session }))

  assert.match(html, /role="group" aria-label="按来源筛选" data-problems-source-filters=""/)
  assert.equal([...html.matchAll(/data-problems-source-filter="/g)].length, 4, '全部 + 2 个 provider + 无来源')
  for (const id of ['all', 'pack#lint', 'pack#type', 'unattributed']) {
    assert.match(html, new RegExp(`data-problems-source-filter="${id.replace('#', '\\#')}"`))
  }
  assert.match(html, /data-problems-source-filter="all" class="dsh-files-problems-filter is-active"[^>]*aria-pressed="true"|class="dsh-files-problems-filter is-active" aria-pressed="true" data-problems-source-filter="all"/)
  assert.equal([...html.matchAll(/aria-pressed="true"/g)].length, 1, '初始只选中「全部」')
  assert.equal([...html.matchAll(/aria-pressed="false"/g)].length, 3)
  assert.match(html, />全部</)
  assert.match(html, />无来源</)
  assert.match(html, /data-problems-source="pack#lint"/)
  assert.match(html, /data-problems-source="pack#type"/)
  assert.match(html, /data-problems-source="unattributed"/)
  // 来源芯片上的计数
  assert.match(
    html,
    /data-problems-source-filter="pack#lint"[^>]*>.*?dsh-files-problems-filter-count">3</,
    'pack#lint 有 3 条（error / warning / hint）',
  )
  assert.match(html, /data-problems-source-filter="pack#type"[^>]*>.*?dsh-files-problems-filter-count">1</)
  assert.match(html, /data-problems-source-filter="unattributed"[^>]*>.*?dsh-files-problems-filter-count">1</)
  // 条目上带来源 text（pack#lint）与 title；无来源条目不显示来源 span
  assert.match(html, /<span class="dsh-files-problems-source" title="pack#lint">pack#lint<\/span>/)
  assert.doesNotMatch(html, /<span class="dsh-files-problems-source" title="unattributed">/)
  // 头部计数（当前可见 = 全部）：error 2 / warning 1
  assert.match(html, />2 个错误，1 个警告</)
  // 条目按文件分组
  assert.match(html, /src\/A\.probe/)
  assert.match(html, /src\/B\.probe/)
})

// ───────────────────────────── 样式 / 接线 ─────────────────────────────

test('★ 新增 CSS class 都在 styles.ts 里；ProblemsPanel 走 prune 回退逻辑', () => {
  const css = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  for (const className of [
    'dsh-files-problems-filters',
    'dsh-files-problems-filter',
    'dsh-files-problems-filter-label',
    'dsh-files-problems-filter-count',
    'dsh-files-problems-source',
  ]) {
    assert.match(css, new RegExp(`\\.${className}\\b`), `styles.ts 缺 .${className}`)
  }
  assert.match(css, /\.dsh-files-problems-filter\.is-active\s*\{/)
  assert.match(css, /\.dsh-files-problems-filter:hover\s*\{/)
  assert.match(css, /\.dsh-files-problems-filter:focus-visible\s*\{/)
  const source = readFileSync(new URL('../../src/client/view/ProblemsPanel.tsx', import.meta.url), 'utf8')
  assert.match(source, /pruneDiagnosticSourceSelection\(/u, '渲染前必须把选中来源收敛到仍存在的集合')
  assert.match(source, /filterDiagnosticsBySources\(diagnostics, activeSelection\)/u)
  assert.match(source, /summarizeDiagnosticSources\(diagnostics\)/u)
  assert.match(
    source,
    /!diagnosticsAvailable && diagnostics\.length === 0 && !loaded/u,
    '空态必须先排除已加载的空快照（v2 provider 目录决定是否有诊断服务）',
  )
  assert.match(source, /problems\.sources\.empty/u, '筛选后为空要有专门空态')
  // Inlay Hint 的 widget 样式在 CodeMirror 主题里（编辑器扩展自带），不额外进 styles.ts
  const inlay = readFileSync(new URL('../../src/client/editor/v2-inlay-hints.ts', import.meta.url), 'utf8')
  assert.match(inlay, /'\.dsh-files-v2-inlay-hint'/)
  assert.match(inlay, /'\.dsh-files-v2-inlay-hint\.is-parameter'/)
})
