/**
 * 调试的两条行底色 + gutter 的左右次序（用户 2026-12-10 的真机反馈）。
 *
 * 三条真机要求，逐条钉在这里：
 * 1. **行号栏里不许有空白的竖条**（图 1）：断点行号右边空出一段，是因为 gutter
 *    次序是「行号 → 运行 ▶ → 折箭」，两条多为空的窄列夹在行号与正文之间。现在
 *    次序是「▶ → 行号 → 折箭」，行号紧贴折箭列 / 正文；没有 ▶ 的文件里 ▶ 列宽度
 *    收成 0。
 * 2. **断点行要有底色**（图 3，IDEA 的淡红底）。
 * 3. **暂停行要有另一种底色**（图 4，IDEA 的蓝底），而且**点一下、把光标放上去
 *    都不许变色** —— 所以两条规则都是两个类的选择器（`.cm-line.xxx`），拼得过
 *    CodeMirror 基础主题里后注入的 `.cm-activeLine`；暂停行排在断点行之后，两者
 *    同时在时蓝色赢。
 *
 * 这里只测源码口径（仓库测试零依赖，没有 jsdom 布局）；真实渲染由
 * `.scratch/editor-debug-ux/` 的 headless 截图验收。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/** 读源码（Windows 检出是 CRLF，统一归一成 LF 再匹配）。 */
const readSource = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n')

const styles = readSource('../../src/client/styles.ts')
const debugSource = readSource('../../src/client/editor/debug.ts')
const editorSource = readSource('../../src/client/editor/CodeEditor.tsx')

test('★ 没有 ▶ 的文件里运行列不占宽度（`.dsh-files-run-gutter:not(:has(.dsh-files-run-mark))`）', () => {
  const collapsed = /\.dsh-files-run-gutter:not\(:has\(\.dsh-files-run-mark\)\)\s*\{\s*\n\s*width:\s*0;/u
  assert.match(styles, collapsed, '没有锚点的文件里 ▶ 列必须收成 0 宽（否则就是一段空白）')
  // 有 ▶ 的时候仍然是 14px：图标 12px + 两侧各 1px。
  assert.match(styles, /\.dsh-files-run-gutter\s*\{\s*\n\s*width:\s*14px;/u)
})

test('★ 断点行有淡红底（`.cm-line.dsh-files-breakpoint-line`）', () => {
  assert.match(
    styles,
    /\.cm-line\.dsh-files-breakpoint-line\s*\{\s*\n\s*background:\s*color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) 7%, transparent\);/u,
    '断点行必须是错误色的淡底（不透明的红会把正文压住）',
  )
})

test('★ 暂停行是 IDEA 那种蓝底，且点击 / 输入到那一行也不变色', () => {
  /* 两个类的选择器 + 平台的"选中文本"蓝：拼得过基础主题后注入的 `.cm-activeLine`。 */
  assert.match(
    styles,
    /\.cm-line\.dsh-files-debug-line,\s*\n\.cm-line\.cm-activeLine\.dsh-files-debug-line\s*\{\s*\n\s*background:\s*var\(--dsw-alias-bg-document-selection\);/u,
    '暂停行要用蓝底，并且有一条显式的 `.cm-line.cm-activeLine.dsh-files-debug-line` 规则',
  )
  const breakpointAt = styles.indexOf('.cm-line.dsh-files-breakpoint-line')
  const pausedAt = styles.indexOf('.cm-line.dsh-files-debug-line,')
  assert.ok(breakpointAt !== -1 && pausedAt !== -1)
  assert.ok(breakpointAt < pausedAt, '暂停行规则必须排在断点行之后：停在断点上时两个类同时在，蓝底要赢')
})

test('★ 行号栏不跟着光标变色（点哪一行，那一格都不许变灰 / 不被选中色刷）', () => {
  const theme = readSource('../../src/client/editor/theme.ts')
  // ① 不装 `highlightActiveLineGutter()`：那一层灰底就是它画的。
  assert.doesNotMatch(
    editorSource,
    /^\s*highlightActiveLineGutter\(\)/mu,
    'CodeEditor 又装回 highlightActiveLineGutter 了：点哪一行，行号格就会跟着变色',
  )
  assert.doesNotMatch(
    theme,
    /\.cm-activeLineGutter/u,
    'theme 里不该再有 .cm-activeLineGutter 规则（没有扩展会挂这个类了）',
  )
  // ② 行号栏不可选中：从正文往左拖着选不能把行号带上 `::selection` 的选中色。
  assert.match(
    theme,
    /\.cm-gutters': \{[^}]*userSelect: 'none'/u,
    '行号栏要 user-select: none（否则拖选会把行号一起选上，看起来也是"行号栏变色"）',
  )
})

test('★ 断点行底色是编辑器的 line 装饰，跟着文本走', () => {
  assert.match(debugSource, /Decoration\.line\(\{ class: 'dsh-files-breakpoint-line' \}\)/u, '断点行必须是 line 装饰')
  assert.match(debugSource, /const breakpointLinesField = StateField\.define<DecorationSet>/u)
  assert.match(debugSource, /const pausedField = StateField\.define<DecorationSet>/u)
  assert.match(
    debugSource,
    /if \(effect\.is\(setBreakpointLines\)\) return breakpointDecoration\(transaction\.state\.doc, effect\.value\)\s*\n\s*\}\s*\n\s*return value\.map\(transaction\.changes\)/u,
    '编辑时必须 map 过 changes：在上面插一行不能把底色留在旧行',
  )
})
