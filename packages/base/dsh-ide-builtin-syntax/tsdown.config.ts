/**
 * tsdown 配置：把 `src/client/index.ts` 打成 DSH 模块加载器认的客户端 bundle。
 *
 * 形状与 dsh-ide-languages / dsh-ide-files 一致：`window.__ModuleLoader__.load({ id, factory })`；
 * bundle id 必须等于包名（加载器按 loader 行名解析包名作为 row.id）。
 *
 * ⚠️ `dependencies` 里的 CodeMirror 与 @lezer 传递依赖默认会被 tsdown 当作外部依赖
 * （产物留 `require("@codemirror/...")`），而浏览器只提供 9 个种子模块 —— 所以除
 * 种子模块与 files 的共享 CodeMirror 运行时外一律内联。`neverBundle` 优先级更高，
 * 两者不冲突。
 *
 * ⚠️ CodeMirror / Lezer 运行时**不能**在本 bundle 里再内联一份：语言包产出的
 * `LanguageSupport` 扩展进入 files 的 CodeMirror 时，`instanceof` 检查必须看到
 * files bundle 里的同一个 `@codemirror/state` 实例，否则会抛
 * `Unrecognized extension value in extension set (...)`。所以这里用 resolveId 插件把
 * 所有 `@codemirror/*` 运行时 import 改写成 `require("@zhangzhian/dsh-ide-files/client")`，
 * 由 files 的共享运行时模块提供同一实例（见 files 的
 * `src/client/editor/codemirror-runtime.ts` 与 `scripts/codemirror-runtime.mjs`）。
 */
import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'
import {
  FILES_CLIENT_MODULE,
  sharedCodeMirrorRuntimePlugin,
} from '../dsh-ide-files/scripts/codemirror-runtime.mjs'

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }
const BUNDLE_ID = manifest.name

/** 平台在运行时提供的 9 个种子模块；其余一律内联。 */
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

/**
 * 除种子模块与 files 客户端半外**全部内联**（含 @zhangzhian/dsh-ide-shared）。
 * CodeMirror / @lezer 先经
 * `deps.alwaysBundle` 进入解析，再由 `sharedCodeMirrorRuntimePlugin` 改写成对
 * `@zhangzhian/dsh-ide-files/client` 的 external 请求（见文件头）。
 */
const ALWAYS_BUNDLE = [/^(?!@deepseek-ai\/|react$|react\/|react-dom|@zhangzhian\/dsh-ide-files(?:\/|$))/]

export default defineConfig({
  entry: ['src/client/index.ts'],
  outDir: 'client',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  // 所有 CodeMirror / Lezer 运行时 import 共享 files 客户端 bundle 里的那一份。
  plugins: [sharedCodeMirrorRuntimePlugin()],
  deps: {
    // files 客户端半是运行时依赖，必须保持 external（由 DSH 模块图按
    // package.json 的 dsh.client.external 排序并解析 `require`）。
    neverBundle: [...SEED_MODULES, FILES_CLIENT_MODULE],
    alwaysBundle: ALWAYS_BUNDLE,
  },
  outputOptions: {
    entryFileNames: 'client.js',
  },
  tsconfig: 'tsconfig.client.json',
  banner: [
    'window.__ModuleLoader__.load({',
    `\tid: ${JSON.stringify(BUNDLE_ID)},`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
  ].join('\n'),
  footer: ['\t\treturn module.exports;', '\t}', '});'].join('\n'),
})
