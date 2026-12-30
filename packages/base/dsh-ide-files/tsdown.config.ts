/**
 * tsdown 配置：两个互不相干的产物。
 *
 * ## ① `client/client.js` —— DSH 模块加载器认的客户端 bundle
 *
 * 形状（对照 `dsh-ide-git`）：
 *
 *   window.__ModuleLoader__.load({
 *     id: '@zhangzhian/dsh-ide-files',
 *     factory: (require) => { ...rolldown 的 cjs 产物... },
 *   })
 *
 * ## ② `client/chunk-*.js` —— 重依赖的**懒加载块**
 *
 * mermaid（约 3 MB）和 xterm 不该进启动路径。DSH 的加载器只认 ①，没有
 * 代码分割的能力（factory 里 `require` 不到网络上的块），所以自己搭一层：
 *
 * - 这里用 `iife` 单独打，每个块自己把导出注册进
 *   `globalThis.__devtoolsFilesChunk__`（见 `src/client/chunks/*.ts`）
 * - host 半用 `GET /devtools-files/bundle/<name>.js` 把这些文件发出去
 * - 客户端 `chunk-loader.ts` 插 `<script>` 再取全局
 *
 * ⚠️ 两个配置必须分开写：banner/footer 的模块加载器外壳**只能**包在 ① 上，
 * 包到 ② 上会让块自己去 `__ModuleLoader__.load()`，加载器里根本没有它的行。
 */
import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'

/**
 * bundle id **必须等于包名**：加载器按 loader 行名解析出包名当 `row.id`，
 * 而工厂是 bundle 自己用 `__ModuleLoader__.load({ id })` 注册的。id 对不上就
 * 永远等不到 factory，报 `loaded without registering "<包名>"`。
 *
 * 从 package.json 现读而不是写死：改包名只动一处。
 */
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
 * 除种子模块外**全部内联**。
 *
 * tsdown 默认把写进 `dependencies` 的包当外部依赖（产物里留 `require("mermaid")`），
 * 而浏览器里只有 9 个种子模块 —— 所以必须反过来：显式声明"没有 @deepseek-ai/*
 * 也没有 react* 的东西可以留在外面"。`neverBundle` 优先级更高，两者不冲突。
 */
const ALWAYS_BUNDLE = [/^(?!@deepseek-ai\/|react$|react\/|react-dom)/]

export default defineConfig([
  {
    entry: ['src/client/index.tsx'],
    outDir: 'client',
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    sourcemap: true,
    clean: false,
    deps: {
      // 列白名单而不是 `/^@deepseek-ai\//`：**故意**让"import 了非种子包"在构建期
      // 就炸掉，而不是等到浏览器里 `require` 失败。
      neverBundle: SEED_MODULES,
      alwaysBundle: ALWAYS_BUNDLE,
    },
    outputOptions: {
      entryFileNames: 'client.js',
      /*
       * ★ 主 bundle 必须是**单文件**：DSH 加载器只加载 `client/client.js`，不会
       *   去拉同目录的 `.cjs` 分块（源码里的动态 import 会被 rolldown 拆块，产物
       *   里留下 `require("./xxx-HASH.cjs")` → 浏览器里直接 NOT_FOUND）。
       *   重依赖的懒加载走下面单独的 `chunk-*.js` IIFE 机制，不走代码分割。
       */
      inlineDynamicImports: true,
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
  },
  chunk('chunk-mermaid', 'src/client/chunks/mermaid.ts'),
  chunk('chunk-terminal', 'src/client/chunks/terminal.ts'),
  /*
   * 表格分块**连 React 一起打**（不放进 SEED_MODULES 的外部表）。
   *
   * 原因：我们的分块加载器是 `<script src>` 的 IIFE，没有 `require`；而
   * FortuneSheet 是 React 组件，离不开 React。如果让 React 外部化，IIFE 里会
   * 留下 `require("react")` 这种在浏览器里不存在的调用。自己带一份 React、
   * 用 `createRoot` 单独挂一个 root，就不会和主包的 hooks dispatcher 打架。
   */
  {
    entry: ['src/client/chunks/sheet.ts'],
    outDir: 'client',
    format: 'iife' as const,
    platform: 'browser' as const,
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: false,
    deps: {
      neverBundle: [],
      alwaysBundle: [/.*/],
    },
    outputOptions: {
      entryFileNames: 'chunk-sheet.js',
    },
    tsconfig: 'tsconfig.client.json',
    define: {
      'process.env.NODE_ENV': '"production"',
      global: 'globalThis',
    },
  },
])

/**
 * 造一个懒加载块的配置。
 *
 * ⚠️ **一个块一个配置**，不能把两个块塞进同一个配置的 `entry` 里：那样 rolldown
 * 会开启代码分割，而 `iife` 格式**不支持**代码分割（报
 * `UMD and IIFE are not supported for code-splitting builds`）。单入口时
 * rolldown 自然不分割，产物就是一个自包含的 IIFE。
 *
 * 拆开还有个附带好处：mermaid 和 xterm 各自独立，加载一个不会顺带把另一个
 * 的依赖拉进来。
 *
 * @param name - 产物文件名（不含 `.js`），必须与 `chunk-loader.ts` 的 SCRIPTS 一致。
 * @param entry - 入口源文件。
 * @returns tsdown 配置。
 */
function chunk(name: string, entry: string) {
  return {
    entry: [entry],
    outDir: 'client',
    format: 'iife' as const,
    platform: 'browser' as const,
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: false,
    deps: {
      neverBundle: SEED_MODULES,
      alwaysBundle: ALWAYS_BUNDLE,
    },
    outputOptions: {
      entryFileNames: `${name}.js`,
    },
    tsconfig: 'tsconfig.client.json',
  }
}
