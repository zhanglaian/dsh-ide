/**
 * tsdown 配置（对照 `dsh-ide-files/tsdown.config.ts` 的说明）。
 *
 * 两个产物：
 *
 * - `client/client.js` —— DSH 加载器认的客户端 bundle（banner/footer 包一层
 *   `__ModuleLoader__.load`）；
 * - `client/chunk-terminal.js` —— xterm + FitAddon 的懒加载块。
 *
 * 为什么 xterm 必须懒加载：xterm 加 CSS 大约 400 KB，而**绝大多数会话根本不
 * 打开终端**。放进启动路径就是让每个用户都付这笔钱。
 *
 * 为什么不能只用平台的 xterm：平台把 xterm 内联在
 * `dsh-client-ui-sidebar-terminal` 的**私有**懒加载块里（`client.terminal.js`），
 * 既不在 9 个种子模块表里，也没有导出。所以只能自己打一份。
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

/**
 * xterm 样式表的虚拟模块 id。
 *
 * ## 为什么要把 CSS 内联进 JS
 *
 * xterm **不带自己的样式就不工作**：它的 DOM 结构靠 xterm.css 定位
 * （`.xterm-helper-textarea` 要 `position:absolute; opacity:0; width:0`，
 * `.xterm-helpers` 要 `position:absolute`，`.xterm-viewport` 要撑满）。
 * 少了它，输入用的 textarea 会**当普通元素渲染出来**（屏幕上就是一个带斜线
 * 的小方框），`.xterm-helpers` 还会把终端正文往下挤 50px，滚动视口塌成 0 高。
 *
 * ## 为什么不用 `import '@xterm/xterm/css/xterm.css'`
 *
 * 那条路要装 `@tsdown/css`，而且会把样式**拆成单独的文件** —— 我们的懒加载块是
 * 一个 `<script src>`，不会顺带把旁边的 CSS 拉进来，等于还是没样式。
 * 所以这里用一个 rolldown 插件把样式表变成模块里的一个字符串常量，跟着 JS
 * 一起下发（平台自己的终端块也是这么干的）。
 *
 * ## 为什么不手抄一份规则
 *
 * 手抄会和 `@xterm/xterm` 的版本漂移，而且是"少一条就出怪状"的那种漂移。
 * 这里直接从装好的包里读，版本永远一致。
 */
const XTERM_CSS_ID = 'virtual:xterm-css'

/** 把 `@xterm/xterm/css/xterm.css` 变成一个导出字符串的虚拟模块。 */
const xtermCssPlugin = {
  name: 'dsh-devtools-workbench:inline-xterm-css',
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
    // 单入口 → rolldown 不启用代码分割 → iife 合法（多入口 + iife 会报错）。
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
