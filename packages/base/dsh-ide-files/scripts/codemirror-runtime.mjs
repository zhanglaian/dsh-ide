/**
 * CodeMirror / Lezer 共享运行时的构建期契约。
 *
 * files 的客户端 bundle 是浏览器里唯一的 CodeMirror 运行时提供方（见
 * `src/client/editor/codemirror-runtime.ts`）。builtin-syntax 与四个语言包的
 * tsdown 配置都使用这里的插件，把 `@codemirror/*` / `@lezer/*` 运行时 import
 * 改写为对 `@zhangzhian/dsh-ide-files/client` 的 external 请求，避免各自内联
 * 一份 `@codemirror/state` 导致扩展被 `instanceof` 拒绝。
 *
 * ## 为什么用 resolveId 插件而不是 tsdown 的 alias
 *
 * tsdown 的 `deps` 插件（负责把依赖标成 external）排在用户插件之前：
 * - 生产依赖里的 `@codemirror/lang-*` 会被它直接 external 成原模块（不会走
 *   alias，浏览器里 `require("@codemirror/lang-java")` 直接失败）；
 * - 用 `alwaysBundle` 让原模块进入解析后，`alias` 指向的 files 包又会被解析成
 *   真实的 `client/client.js` 文件并尝试内联（它不是标准 CJS，导出分析失败）。
 *
 * 这里在 `alwaysBundle` 让原模块进入解析后，由我们的 resolveId 插件直接返回
 * `{ id: FILES_CLIENT_MODULE, external: true }`：既不内联任何 CodeMirror 副本，
 * 也保持输出里的 `require("@zhangzhian/dsh-ide-files/client")` 说明符。
 *
 * 同时把清单以纯数据形式暴露出来，回归测试可以核对“源码里出现的所有
 * `@codemirror/*` 运行时说明符都被映射、bundle 里不再有内联副本”。
 */

/** 浏览器模块图里 files 客户端半的模块 id（= 包名 + `/client`）。 */
export const FILES_CLIENT_MODULE = '@zhangzhian/dsh-ide-files/client'

/**
 * 需要重映射到 files 共享运行时的模块前缀。
 *
 * 覆盖 `@codemirror/*` 与 `@lezer/*` 的所有运行时入口（含 legacy-modes 子路径）。
 * 类型专用 import（`import type ...`）在构建时会被擦除，不会触发映射。
 */
export const CODEMIRROR_RUNTIME_PREFIXES = ['@codemirror/', '@lezer/']

/**
 * 当前消费包源码实际使用的运行时说明符（用于回归测试核对映射覆盖与产物外部化）。
 *
 * builtin-syntax 的 legacy-modes 子路径逐个列出；若源码新增了别的
 * `@codemirror/*` 子路径，前缀映射仍会生效，但测试会要求把它同步记录在这里。
 */
export const CODEMIRROR_RUNTIME_SPECIFIERS = [
  '@codemirror/state',
  '@codemirror/view',
  '@codemirror/language',
  '@codemirror/commands',
  '@codemirror/autocomplete',
  '@codemirror/search',
  '@codemirror/lint',
  '@codemirror/lang-css',
  '@codemirror/lang-html',
  '@codemirror/lang-json',
  '@codemirror/lang-markdown',
  '@codemirror/lang-yaml',
  '@codemirror/lang-java',
  '@codemirror/lang-python',
  '@codemirror/lang-javascript',
  '@codemirror/legacy-modes/mode/clike',
  '@codemirror/legacy-modes/mode/shell',
  '@codemirror/legacy-modes/mode/dockerfile',
  '@codemirror/legacy-modes/mode/rust',
  '@codemirror/legacy-modes/mode/go',
  '@codemirror/legacy-modes/mode/sql',
  '@codemirror/legacy-modes/mode/xml',
  '@codemirror/legacy-modes/mode/ruby',
  '@codemirror/legacy-modes/mode/swift',
  '@codemirror/legacy-modes/mode/lua',
  '@codemirror/legacy-modes/mode/perl',
  '@codemirror/legacy-modes/mode/r',
  '@codemirror/legacy-modes/mode/toml',
  '@codemirror/legacy-modes/mode/properties',
  '@codemirror/legacy-modes/mode/clojure',
  '@codemirror/legacy-modes/mode/haskell',
  '@codemirror/legacy-modes/mode/julia',
  '@codemirror/legacy-modes/mode/erlang',
  '@codemirror/legacy-modes/mode/nginx',
  '@codemirror/legacy-modes/mode/diff',
  '@codemirror/legacy-modes/mode/pascal',
  '@codemirror/legacy-modes/mode/scheme',
  '@codemirror/legacy-modes/mode/tcl',
  '@codemirror/legacy-modes/mode/vb',
  '@codemirror/legacy-modes/mode/powershell',
  '@codemirror/legacy-modes/mode/sass',
  '@codemirror/legacy-modes/mode/stylus',
  '@codemirror/legacy-modes/mode/pug',
]

/** 消费包 `package.json` 的 `dsh.client.external` 必须声明的模块 id。 */
export const CODEMIRROR_EXTERNALS = [FILES_CLIENT_MODULE]

/**
 * 判断一个模块说明符是否属于必须共享 files 运行时的 CodeMirror / Lezer 模块。
 * @param source - import / require 的模块说明符。
 * @returns 是否应改写到 files 客户端半。
 */
export function isSharedCodemiRuntimeSpecifier(source) {
  if (source === FILES_CLIENT_MODULE) return true
  return CODEMIRROR_RUNTIME_PREFIXES.some((prefix) => source.startsWith(prefix))
}

/**
 * tsdown / rolldown 插件：把 CodeMirror / Lezer 运行时 import 改指向 files 客户端半。
 *
 * 注意：消费包的 tsdown 配置仍需把原 `@codemirror/*` 依赖放进
 * `deps.alwaysBundle`，否则 tsdown 的 deps 插件会在本插件之前把它们按生产依赖
 * 直接 external 成原模块。builtin-syntax 的 ALWAYS_BUNDLE 正则天然覆盖它们。
 * @returns rolldown 插件对象。
 */
export function sharedCodeMirrorRuntimePlugin() {
  return {
    name: 'dsh-ide:shared-codemirror-runtime',
    resolveId(source) {
      if (!isSharedCodemiRuntimeSpecifier(source)) return null
      return { id: FILES_CLIENT_MODULE, external: true }
    },
  }
}
