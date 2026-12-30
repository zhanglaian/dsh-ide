// Problems 面板（票 19）的纯逻辑 + 降级 SSR 回归。
//
// 用户的症状定义：
// - jdtls 诊断躺在宿主里没有 UI → 改完代码不知道哪里红；
// - 没装 runs / jdtls 没起时面板报错 → 文件插件不能因为兄弟插件缺席而坏掉。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { register } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

/*
 * 平台 `dsh-client-ui-primitives` 在浏览器里是**种子模块**；本机 `node_modules`
 * 里那份只有产物、不带自己的传递依赖（clsx / simple-icons），裸 Node 里 import
 * 会直接 ERR_MODULE_NOT_FOUND —— 但 SSR 测试只需要它的导出名存在。这里用 ESM
 * loader 桩掉**这一个**说明符（其余解析照旧），别让"测试环境装不全种子模块"
 * 挡掉 Problems 的降级渲染回归。
 */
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

const { ProblemsPanel, groupDiagnostics, countBySeverity } = await import(
  '../../.scratch/client/client/view/ProblemsPanel.js'
)
const { NAVIGATE_KEYS: JAVA_LOCATE_KEYS } = await import('../../.scratch/client/client/editor/navigate.js')
const { EDITOR_COMMANDS, createKeymapRegistry, dispatchGesture } = await import(
  '../../.scratch/client/client/keymap/index.js'
)

test('★ 按文件分组、文件内按行号排序、文件按路径排序', () => {
  const groups = groupDiagnostics([
    { path: 'b/B.java', line: 9, character: 1, severity: 'error', message: 'b2' },
    { path: 'a/A.java', line: 5, character: 1, severity: 'warning', message: 'a2' },
    { path: 'a/A.java', line: 2, character: 1, severity: 'error', message: 'a1' },
  ])
  assert.deepEqual(
    groups.map(([path, items]) => [path, items.map((item) => item.line)]),
    [
      ['a/A.java', [2, 5]],
      ['b/B.java', [9]],
    ],
  )
})

test('计数只数 error / warning（info/hint 不噪音）', () => {
  assert.deepEqual(
    countBySeverity([
      { severity: 'error' },
      { severity: 'error' },
      { severity: 'warning' },
      { severity: 'info' },
      { severity: 'hint' },
    ]),
    { error: 2, warning: 1 },
  )
})

test('★ 语言服务不可用（没装 runs/jdtls）时给可读空态，不报错', () => {
  const html = renderToStaticMarkup(createElement(ProblemsPanel, { sessionId: 's-1' }))
  assert.match(html, /data-problems/)
  assert.match(html, /语言服务不可用/)
  assert.doesNotMatch(html, /dsh-files-problems-item/)
  assert.doesNotMatch(html, /<button/, '空态不渲染操作按钮')
})

test('★ 查找引用 / 转到声明 / 转到实现有快捷键入口（Shift+F12 / Ctrl+B / Ctrl+Alt+B）', () => {
  assert.equal(JAVA_LOCATE_KEYS.references, 'Shift-F12')
  assert.equal(JAVA_LOCATE_KEYS.declaration, 'Mod-b')
  // 票 11：实现从 Mod-F12（和大纲 Ctrl+F12 撞键）改成 Mod-Alt-b。
  assert.equal(JAVA_LOCATE_KEYS.implementation, 'Mod-Alt-b')
  // 票 02：三条命令在命令表里，由同一个分派器匹配。
  const ids = EDITOR_COMMANDS.map((command) => command.id)
  for (const id of ['editor.gotoReferences', 'editor.gotoDeclaration', 'editor.gotoImplementation']) {
    assert.ok(ids.includes(id), `命令表里没有 ${id}`)
  }
  const registry = createKeymapRegistry({ platform: 'linux' })
  const gestureOf = (code, modifiers) => ({
    code,
    ctrlKey: modifiers.includes('ctrl'),
    altKey: modifiers.includes('alt'),
    shiftKey: modifiers.includes('shift'),
    metaKey: modifiers.includes('meta'),
  })
  assert.equal(dispatchGesture(registry.model(), gestureOf('KeyB', ['ctrl'])).command.id, 'editor.gotoDeclaration')
  assert.equal(dispatchGesture(registry.model(), gestureOf('KeyB', ['ctrl', 'alt'])).command.id, 'editor.gotoImplementation')
  assert.equal(dispatchGesture(registry.model(), gestureOf('F12', ['shift'])).command.id, 'editor.gotoReferences')
})

test('★ 票 04：Problems 消费会话级诊断 store，不再自己 setInterval（避免双轮询）', () => {
  const source = readFileSync(new URL('../../src/client/view/ProblemsPanel.tsx', import.meta.url), 'utf8')
  // 注释里可以解释"为什么不再自己轮询"，所以只扫去掉注释后的代码。
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
  assert.doesNotMatch(code, /setInterval/u, 'Problems 不能再有第二张轮询表：与编辑器共用 store')
  assert.match(source, /from '\.\.\/editor\/diagnostics-store\.js'/u, '必须从诊断 store 取数据')
  assert.match(source, /useSessionDiagnostics/u)
  assert.doesNotMatch(source, /refreshSessionDiagnostics|externalDiagnostics/u, '面板没有手动刷新或外部检查入口')
})

test('★ 面板只保留标题与计数：不渲染「运行检查」按钮和刷新图标', () => {
  const source = readFileSync(new URL('../../src/client/view/ProblemsPanel.tsx', import.meta.url), 'utf8')
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /data-problems-run-checks|externalDiagnostics|IconRefresh|problems\.reload/u)
  assert.doesNotMatch(source, /dsh-files-problems-actions|dsh-files-problems-btn/u)
  assert.doesNotMatch(styles, /\.dsh-files-problems-(?:actions|btn)\b/u)
  assert.match(source, /className="dsh-files-problems-summary"/u)
  assert.match(source, /data-problems-count/u)
})
