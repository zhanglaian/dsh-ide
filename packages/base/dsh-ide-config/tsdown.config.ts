/**
 * tsdown 配置（对照 `dsh-devtools-settings/tsdown.config.ts` 的说明）。
 *
 * 只有一个产物：`client/client.js` —— DSH 模块加载器认的客户端 bundle，形状
 *
 *   window.__ModuleLoader__.load({
 *     id: '@zhangzhian/dsh-ide-config',
 *     factory: (require) => { ...rolldown 的 cjs 产物... },
 *   })
 *
 * 这个包**没有**懒加载块：它只画左侧栏一条入口和一个 main 面板，面板内容全在本
 * bundle 里。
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
 * tsdown 默认把写进 `dependencies` 的包当外部依赖（产物里留 `require("...")`），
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
])
