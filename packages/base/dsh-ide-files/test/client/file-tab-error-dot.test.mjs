// 票 05：文件页签上的**错误点**（rail 之外的第二处入口可见性）。
//
// 验收口径（票面 + spec §5 T5）：
// 1. 同一编辑器分组里该文件有 **error** 时，页签显示错误点（dirty 点旁）；
// 2. **warning 不算**（票面明确"仅 error"）——只报警告的文件页签保持干净；
// 3. 数据来自票 04 的会话级诊断 store（与 Problems / 编辑器同一份快照，不新起轮询）；
// 4. 错误点是纯展示节点（`aria-hidden`），不影响页签的关闭 / 拖动交互。
//
// 跑法：`npm test`（脚本先 build，再把 client 编译到 `.scratch/client/`）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach, beforeEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

installDom()

const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')
const { FileTabErrorDot, hasTabError } = await import('../../.scratch/client/client/tabs/error-dot.js')

/** 本包根（源码守卫用）。 */
const packageRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

/** 一条诊断（形状与 runs 契约一致）。 */
function diagnostic(overrides = {}) {
  return { path: 'src/A.java', line: 3, character: 2, severity: 'error', message: 'boom', ...overrides }
}

/**
 * 直接写入 v2 诊断快照（W7 后 store 只由 v2 诊断同步写入）。
 *
 * @param items - 宿主返回的诊断列表。
 * @returns 退订函数。
 */
function installWithDiagnostics(items) {
  const byPath = new Map()
  for (const item of items) {
    const path = item.path ?? 'src/A.java'
    const list = byPath.get(path) ?? []
    list.push(item)
    byPath.set(path, list)
  }
  for (const [path, list] of byPath) store.setV2Diagnostics('s-1', path, list)
  const unsubscribe = store.subscribeSessionDiagnostics('s-1', () => {})
  return unsubscribe
}

beforeEach(() => {
  delete globalThis.document.visibilityState
  store.resetDiagnosticsStore()
})

afterEach(async () => {
  store.resetDiagnosticsStore()
})

test('★ 纯函数：只有 error 算错误点（warning/info/hint 都不算）', () => {
  assert.equal(hasTabError([]), false)
  assert.equal(hasTabError([diagnostic({ severity: 'warning' })]), false)
  assert.equal(hasTabError([diagnostic({ severity: 'error' })]), true)
  assert.equal(
    hasTabError([diagnostic({ severity: 'warning' }), diagnostic({ severity: 'error', line: 7 })]),
    true,
    '混着 warning 时只要有一条 error 就点亮',
  )
})

test('★ SSR：文件有 error → 页签画出错误点（稳定 data 钩子 + aria-hidden）', () => {
  const unsubscribe = installWithDiagnostics([
    diagnostic({ path: 'src/A.java' }),
    diagnostic({ path: 'src/B.java', severity: 'warning' }),
  ])
  const html = renderToStaticMarkup(
    createElement(FileTabErrorDot, { sessionId: 's-1', path: 'src/A.java' }),
  )
  unsubscribe()
  assert.match(html, /dsh-files-group-tab-error/)
  assert.match(html, /data-files-tab-error=""/)
  assert.match(html, /aria-hidden="true"/, '错误点是纯装饰：可访问名仍由页签 / 关闭按钮提供')
})

test('★ SSR：只有 warning / 没有诊断 → 不渲染错误点', () => {
  const unsubscribe = installWithDiagnostics([
    diagnostic({ path: 'src/A.java', severity: 'warning' }),
  ])
  const warningOnly = renderToStaticMarkup(
    createElement(FileTabErrorDot, { sessionId: 's-1', path: 'src/A.java' }),
  )
  const clean = renderToStaticMarkup(createElement(FileTabErrorDot, { sessionId: 's-1', path: 'src/B.java' }))
  unsubscribe()
  assert.equal(warningOnly, '', 'warning 不算错误点')
  assert.equal(clean, '', '没有诊断的文件页签保持干净')
})

test('★ 页签视图：GroupTab 在关闭按钮旁渲染错误点（源码守卫）', () => {
  const source = readFileSync(join(packageRoot, 'src/client/tabs/FileTabView.tsx'), 'utf8')
  assert.match(source, /import \{ FileTabErrorDot \} from '\.\/error-dot\.js'/u, 'GroupTab 必须复用可测的错误点组件')
  assert.match(
    source,
    /<FileTabErrorDot sessionId=\{tab\.target\.sessionId\} path=\{tab\.target\.path\} \/>\s*<button/u,
    '错误点必须紧挨关闭按钮（dirty 点旁）',
  )
})

test('★ 样式：错误点用错误色令牌、固定小圆点（不改页签布局）', () => {
  const styles = readFileSync(join(packageRoot, 'src/client/styles.ts'), 'utf8')
  const rule = /\.dsh-files-group-tab-error \{([^}]*)\}/u.exec(styles)
  assert.ok(rule !== null, 'styles.ts 缺 .dsh-files-group-tab-error 规则')
  const body = rule[1]
  assert.match(body, /flex: none/u, '错误点不参与伸缩（页签挤窄时不压名字）')
  assert.match(body, /border-radius: 50%/u, '错误点是圆点（与 dirty 点同形态、不同颜色）')
  assert.match(body, /background: var\(--dsw-alias-state-error-primary\)/u)
})
