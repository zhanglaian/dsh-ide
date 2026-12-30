// 编辑器接线（`CodeEditor.tsx` + 两个 ViewPlugin 扩展）的源码级回归。
//
// 真实 React 挂载 / 真实 EditorView 需要浏览器 GUI 验收（这里没有 jsdom 渲染器）。
// 所以在 Node 里钉住「接线面」：舱位、按 v2 语言门控、绑定文档 / 关闭生命周期。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (relative) => readFileSync(new URL(`../../src/client/${relative}`, import.meta.url), 'utf8')
const editor = read('editor/CodeEditor.tsx')
const inlay = read('editor/v2-inlay-hints.ts')
const diagnostics = read('editor/v2-diagnostics.ts')
const semantic = read('editor/v2-semantic-tokens.ts')
const signature = read('editor/v2-signature-help.ts')

test('★ CodeEditor：Inlay Hints / v2 诊断各自一个 Compartment，初始空、挂载后按当前 props 安装', () => {
  assert.match(editor, /import \{ inlayHintsExtension \} from '\.\/v2-inlay-hints\.js'/u)
  assert.match(editor, /import \{ v2DiagnosticsExtension \} from '\.\/v2-diagnostics\.js'/u)
  assert.match(editor, /inlayHints: new Compartment\(\),/u)
  assert.match(editor, /v2Diagnostics: new Compartment\(\),/u)
  assert.match(editor, /compartments\.current\.inlayHints\.of\(\[\]\)/u)
  assert.match(editor, /compartments\.current\.v2Diagnostics\.of\(\[\]\)/u)
  assert.match(editor, /compartments\.current\.inlayHints\.reconfigure\(inlayHintsFor\(props\)\)/u)
  assert.match(editor, /compartments\.current\.v2Diagnostics\.reconfigure\(v2DiagnosticsFor\(props\)\)/u)
})

test('★ CodeEditor：只有会话 / 路径齐全且文件解析到 v2 语言才安装（非 v2 文件不请求）', () => {
  const inlayFor = editor.slice(editor.indexOf('function inlayHintsFor('), editor.indexOf('function v2DiagnosticsFor('))
  assert.match(inlayFor, /if \(props\.sessionId === undefined \|\| props\.path === undefined\) return \[\]/u)
  assert.match(inlayFor, /if \(v2LanguageIdForFile\(props\.fileName\) === undefined\) return \[\]/u)
  assert.match(inlayFor, /inlayHintsExtension\(\{\s*getContext: \(\) => resolveV2EditorContext\(contextProps\),?\s*\}\)/u)
  const diagnosticsFor = editor.slice(editor.indexOf('function v2DiagnosticsFor('), editor.indexOf('function languageSyncFor('))
  assert.match(diagnosticsFor, /if \(props\.sessionId === undefined \|\| props\.path === undefined\) return \[\]/u)
  assert.match(diagnosticsFor, /if \(v2LanguageIdForFile\(props\.fileName\) === undefined\) return \[\]/u)
  assert.match(diagnosticsFor, /v2DiagnosticsExtension\(\{\s*getContext: \(\) => resolveV2EditorContext\(contextProps\),?\s*\}\)/u)
  // 不再用会回落到 legacy / runs 语言表的 editorLanguageIdForFile 决定 v2 动作
  assert.doesNotMatch(editor, /editorLanguageIdForFile/u)
  assert.equal([...editor.matchAll(/v2LanguageIdForFile\(props\.fileName\)/gu)].length >= 4, true)
})

test('CodeEditor：v2 扩展随文件 / 会话 / v2 注册表变化重配，不依赖 runs 语言表就绪', () => {
  const effectOf = (compartment) => {
    const index = editor.indexOf(`compartments.current.${compartment}.reconfigure`)
    assert.ok(index > 0, `找不到 ${compartment} 的 reconfigure effect`)
    const start = editor.lastIndexOf('useEffect(() => {', index)
    const end = editor.indexOf('})', editor.indexOf('}, [', index))
    return editor.slice(start, end)
  }
  for (const compartment of ['inlayHints', 'v2Diagnostics', 'semanticTokens', 'signatureHelp']) {
    const effect = effectOf(compartment)
    assert.match(effect, /props\.fileName/u, `${compartment} 必须在切文件时重配`)
    assert.match(effect, /props\.path/u)
    assert.match(effect, /props\.sessionId/u)
    assert.match(effect, /languageRegistryRevision/u, `${compartment} 必须跟随 v2 语言注册表变化`)
    assert.doesNotMatch(effect, /languageRevision|props\.language\?\.api/u, '不应因 runs 语言表就绪重复安装 / 请求')
  }
})

test('★ InlayHints 扩展生命周期：构造时 reconfigure；docChanged → debounce；destroy → dispose', () => {
  assert.match(inlay, /this\.controller\.reconfigure\(\)/u)
  assert.match(inlay, /if \(update\.docChanged\) this\.controller\.scheduleAfterDocChange\(\)/u)
  assert.doesNotMatch(inlay, /if \(update\.docChanged\) this\.controller\.notifyDocChanged\(\)/u, 'update 内不得同步 dispatch 清空装饰')
  assert.match(inlay, /destroy\(\): void \{\s*this\.controller\.dispose\(\)/u)
  assert.match(inlay, /return \[inlayHintsField, plugin, INLAY_HINT_THEME\]/u)
  assert.match(inlay, /view\.dispatch\(\{ effects: setInlayHints\.of\(specs\) \}\)/u)
  assert.match(inlay, /view\.dispatch\(\{ effects: setInlayHints\.of\(\[\]\) \}\)/u, '清空走同一组 effect')
})

test('★ v2 诊断扩展生命周期：构造时 refresh；docChanged → debounce；destroy → dispose', () => {
  assert.match(diagnostics, /this\.controller\.refresh\(\)/u)
  assert.match(diagnostics, /if \(update\.docChanged\) this\.controller\.notifyDocChanged\(\)/u)
  assert.match(diagnostics, /destroy\(\): void \{\s*this\.controller\.dispose\(\)/u)
  // 控制器在请求发出后必须再校验令牌（isCurrent），否则过期响应会写 store
  assert.match(diagnostics, /isCurrent: \(\) => !disposed && token === current/u)
})

test('★ CodeEditor：Semantic Tokens / Signature Help 各自一个 Compartment，初始空、按 props 安装与重配', () => {
  assert.match(editor, /import \{ semanticTokensExtension \} from '\.\/v2-semantic-tokens\.js'/u)
  assert.match(editor, /import \{ signatureHelpExtension \} from '\.\/v2-signature-help\.js'/u)
  assert.match(editor, /semanticTokens: new Compartment\(\),/u)
  assert.match(editor, /signatureHelp: new Compartment\(\),/u)
  assert.match(editor, /compartments\.current\.semanticTokens\.of\(\[\]\)/u)
  assert.match(editor, /compartments\.current\.signatureHelp\.of\(\[\]\)/u)
  assert.match(editor, /compartments\.current\.semanticTokens\.reconfigure\(semanticTokensFor\(props\)\)/u)
  assert.match(editor, /compartments\.current\.signatureHelp\.reconfigure\(signatureHelpFor\(props\)\)/u)
})

test('★ CodeEditor：语义高亮 / 签名提示只在会话 / 路径齐全且解析到 v2 语言时安装（非 v2 文件不请求）', () => {
  const semanticFor = editor.slice(
    editor.indexOf('function semanticTokensFor('),
    editor.indexOf('function signatureHelpFor('),
  )
  assert.match(semanticFor, /if \(props\.sessionId === undefined \|\| props\.path === undefined\) return \[\]/u)
  assert.match(semanticFor, /if \(v2LanguageIdForFile\(props\.fileName\) === undefined\) return \[\]/u)
  assert.match(
    semanticFor,
    /semanticTokensExtension\(\{\s*getContext: \(\) => resolveV2EditorContext\(contextProps\),?\s*\}\)/u,
  )
  const signatureFor = editor.slice(
    editor.indexOf('function signatureHelpFor('),
    editor.indexOf('function languageSyncFor('),
  )
  assert.match(signatureFor, /if \(props\.sessionId === undefined \|\| props\.path === undefined\) return \[\]/u)
  assert.match(signatureFor, /if \(v2LanguageIdForFile\(props\.fileName\) === undefined\) return \[\]/u)
  assert.match(
    signatureFor,
    /signatureHelpExtension\(\{\s*getContext: \(\) => resolveV2EditorContext\(contextProps\),?\s*\}\)/u,
  )
})

test('★ Semantic Tokens 扩展生命周期：构造 reconfigure；docChanged → notifyDocChanged；destroy → dispose', () => {
  assert.match(semantic, /this\.controller\.reconfigure\(\)/u)
  assert.match(semantic, /if \(update\.docChanged\) this\.controller\.notifyDocChanged\(\)/u)
  assert.match(semantic, /destroy\(\): void \{\s*this\.controller\.dispose\(\)/u)
  assert.match(semantic, /return \[semanticTokensField, plugin\]/u)
  assert.match(semantic, /transaction\.docChanged \? Decoration\.none : decorations/u)
  // 覆盖层只用 Decoration.mark（不替换 / 不改文档）
  assert.match(semantic, /builder\.add\(spec\.from, spec\.to, Decoration\.mark\(\{ class: spec\.className \}\)\)/u)
  assert.doesNotMatch(semantic, /Decoration\.replace|Decoration\.widget/u)
})

test('★ Signature Help 扩展生命周期：构造 reconfigure + blur 捕获；docChanged / selectionSet；destroy 清理', () => {
  assert.match(signature, /this\.controller\.reconfigure\(\)/u)
  assert.match(signature, /addEventListener\('blur', this\.onBlur, true\)/u)
  assert.match(signature, /if \(update\.docChanged\) this\.controller\.notifyDocChanged\(\)\s*else if \(update\.selectionSet\) this\.controller\.notifySelectionChanged\(\)/u)
  assert.match(signature, /destroy\(\): void \{\s*this\.view\.dom\.removeEventListener\('blur', this\.onBlur, true\)\s*this\.controller\.dispose\(\)/u)
  assert.match(signature, /return \[signatureHelpStateField, plugin, escape\]/u)
  assert.match(signature, /showTooltip\.from\(field/u)
  assert.match(signature, /key: 'Escape'/u)
  assert.match(signature, /view\.plugin\(plugin\)\?\.controller\.dismiss\(\) === true/u)
})

test('★ 代码动作命令 / overlay 接线：CodeEditor 执行键位命令；各 v2 控制器把当前文档文本发给请求', () => {
  assert.match(editor, /executeKeymapCommand\(target, command, args\)/u)
  // 本地 keymap 命令优先；其余命令经宿主 workspace/executeCommand 路由到来源 provider。
  assert.match(editor, /canExecuteCommand: \(command, args, commandContext\) =>\s*hasKeymapCommand\(command, args\)/u)
  assert.match(editor, /executeLspCommandViaV2\(context\.bridge, \{/u)
  assert.match(editor, /import \{[\s\S]*?executeKeymapCommand[\s\S]*?\} from '\.\.\/keymap\/index\.js'/u)
  assert.match(diagnostics, /readText: \(\) => view\.state\.doc\.toString\(\)/u)
  assert.match(inlay, /\{ uri, text: doc\.toString\(\) \}/u)
  assert.match(semantic, /\{ uri, text: view\.state\.doc\.toString\(\) \}/u)
  assert.match(signature, /\{ uri, text: doc\.toString\(\) \}/u)
})
