/**
 * 浏览器端唯一的 CodeMirror 6 / Lezer 运行时出口。
 *
 * ## 为什么需要这层
 *
 * DSH 的客户端模块加载器按**整包**分发客户端 bundle，每个 bundle 都是独立的
 * rolldown 产物。语言包（`dsh-ide-builtin-syntax` / `dsh-ide-lang-*`）各自把
 * `@codemirror/state` 之类的依赖内联一份，进入编辑器时就会因为 `instanceof`
 * 检查失败而抛：
 *
 *   Unrecognized extension value in extension set (...) — multiple instances of
 *   @codemirror/state are loaded
 *
 * 所以 CodeMirror / Lezer 运行时只在 files 的客户端 bundle 里保留一份，其余
 * bundle 通过 tsdown 的 resolveId 插件把运行时 import 改写成
 * `require("@zhangzhian/dsh-ide-files/client")`，从本模块取同一实例。
 *
 * ## 维护约束
 *
 * 新增语法包 / legacy 模式时，必须同时在这里导出，并核对
 * `scripts/codemirror-runtime.mjs` 的共享说明符清单；消费包不允许再内联
 * `@codemirror/*` / `@lezer/*` 的运行时副本。回归测试见
 * `test/client/codemirror-runtime.test.mjs`。
 */
// 核心运行时：消费包的 `@codemirror/state` / `view` / `language` 等 import 经
// 构建插件的重映射全部指到这里，保证 `instanceof` 检查看到的是同一批构造器。
export * from '@codemirror/state'
export * from '@codemirror/view'
export * from '@codemirror/language'
export * from '@codemirror/commands'
export * from '@codemirror/autocomplete'
export * from '@codemirror/search'
export * from '@codemirror/lint'

// Lezer 语法（LanguageSupport）入口。只导出语言工厂，避免 lang-html 与
// lang-javascript 的 `autoCloseTags` 等同名导出冲突。
export { css } from '@codemirror/lang-css'
export { html } from '@codemirror/lang-html'
export { json } from '@codemirror/lang-json'
export { markdown } from '@codemirror/lang-markdown'
export { yaml } from '@codemirror/lang-yaml'
export { java } from '@codemirror/lang-java'
export { python } from '@codemirror/lang-python'
export { javascript } from '@codemirror/lang-javascript'

// legacy-modes 的 StreamParser 模式（builtin-syntax 使用的全部子路径）。
// 保持与 `@codemirror/legacy-modes/mode/*` 原模块同名的扁平导出，消费包源码
// 不用改，由构建期 resolveId 插件改指向本模块。
export { c, cpp, csharp, dart, kotlin, objectiveC, scala } from '@codemirror/legacy-modes/mode/clike'
export { shell } from '@codemirror/legacy-modes/mode/shell'
export { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
export { rust } from '@codemirror/legacy-modes/mode/rust'
export { go } from '@codemirror/legacy-modes/mode/go'
export { standardSQL } from '@codemirror/legacy-modes/mode/sql'
export { xml } from '@codemirror/legacy-modes/mode/xml'
export { ruby } from '@codemirror/legacy-modes/mode/ruby'
export { swift } from '@codemirror/legacy-modes/mode/swift'
export { lua } from '@codemirror/legacy-modes/mode/lua'
export { perl } from '@codemirror/legacy-modes/mode/perl'
export { r } from '@codemirror/legacy-modes/mode/r'
export { toml } from '@codemirror/legacy-modes/mode/toml'
export { properties } from '@codemirror/legacy-modes/mode/properties'
export { clojure } from '@codemirror/legacy-modes/mode/clojure'
export { haskell } from '@codemirror/legacy-modes/mode/haskell'
export { julia } from '@codemirror/legacy-modes/mode/julia'
export { erlang } from '@codemirror/legacy-modes/mode/erlang'
export { nginx } from '@codemirror/legacy-modes/mode/nginx'
export { diff } from '@codemirror/legacy-modes/mode/diff'
export { pascal } from '@codemirror/legacy-modes/mode/pascal'
export { scheme } from '@codemirror/legacy-modes/mode/scheme'
export { tcl } from '@codemirror/legacy-modes/mode/tcl'
export { vb } from '@codemirror/legacy-modes/mode/vb'
export { powerShell } from '@codemirror/legacy-modes/mode/powershell'
export { sass } from '@codemirror/legacy-modes/mode/sass'
export { stylus } from '@codemirror/legacy-modes/mode/stylus'
export { pug } from '@codemirror/legacy-modes/mode/pug'
