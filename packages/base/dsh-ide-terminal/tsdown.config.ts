/**
 * tsdown 配置（与 `dsh-ide-workbench` 同构，只换了产物名与路由前缀）。
 *
 * 两个产物：
 *
 * - `client/client.js` —— DSH 加载器认的客户端 bundle（banner/footer 包一层
 *   `__ModuleLoader__.load`）；
 * - `client/chunk-terminal.js` —— xterm + FitAddon 的懒加载块。
 *
 * 为什么 xterm 必须懒加载：xterm 加样式大约 400 KB，而大多数会话根本不开终端；
 * 放进启动路径就是让每个用户都付这笔钱。为什么不能只用平台的 xterm：平台把
 * xterm 内联在 `dsh-client-ui-sidebar-terminal` 的**私有**懒加载块里，既不在
 * 种子模块表里也没有导出，拿不到 —— 只能自己打一份。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig } from 'tsdown'

/** bundle id **必须等于包名**（加载器按包名解析）。 */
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

/** 除种子模块外全部内联（浏览器里只有那 9 个能 require）。 */
const ALWAYS_BUNDLE = [/^(?!@deepseek-ai\/|react$|react\/|react-dom)/]

const require_ = createRequire(import.meta.url)

/** xterm 样式表的虚拟模块 id（内联成字符串，跟 JS 一起下发）。 */
const XTERM_CSS_ID = 'virtual:xterm-css'

/** 把 `@xterm/xterm/css/xterm.css` 变成一个导出字符串的虚拟模块。 */
const xtermCssPlugin = {
  name: 'dsh-devtools-terminal:inline-xterm-css',
  resolveId(id: string): string | null {
    return id === XTERM_CSS_ID ? `\0${XTERM_CSS_ID}` : null
  },
  load(id: string): string | null {
    if (id !== `\0${XTERM_CSS_ID}`) return null
    const css = readFileSync(require_.resolve('@xterm/xterm/css/xterm.css'), 'utf8')
    return `export default ${JSON.stringify(css)}`
  },
}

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
      neverBundle: SEED_MODULES,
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
  },
  {
    // 单入口 → 不启用代码分割 → iife 合法（多入口 + iife 会报错）。
    entry: ['src/client/chunks/terminal.ts'],
    outDir: 'client',
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: false,
    deps: {
      neverBundle: SEED_MODULES,
      alwaysBundle: ALWAYS_BUNDLE,
    },
    outputOptions: {
      entryFileNames: 'chunk-terminal.js',
    },
    tsconfig: 'tsconfig.client.json',
    plugins: [xtermCssPlugin],
  },
])
