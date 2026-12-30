/**
 * tsdown 配置：把 `src/client/index.tsx` 打成 DSH 模块加载器认的客户端 bundle。
 *
 * 目标产物形状（对照 dshmarket/client/client.js 与
 * @deepseek-ai/dsh-client-ui-plan/lib/client.js）：
 *
 *   window.__ModuleLoader__.load({
 *     id: '@zhangzhian/dsh-ide-runs',
 *     factory: (require) => {
 *       var module = { exports: {} };
 *       var exports = module.exports;
 *       ... rolldown 的 cjs 产物 ...
 *       return module.exports;
 *     }
 *   });
 *
 * 也就是「rolldown 的 cjs 输出」+ banner/footer 包一层工厂壳。
 * 加载器只认这个形状：它按 `id` 记住 factory，等依赖到齐再 materialize。
 */
import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'
import {
  FILES_CLIENT_MODULE,
  sharedCodeMirrorRuntimePlugin,
} from '../../base/dsh-ide-files/scripts/codemirror-runtime.mjs'

/**
 * bundle id **必须等于包名**（现在是 `@zhangzhian/dsh-ide-runs`），加载器按它建图。
 *
 * 依据是加载器的查找路径：宿主按 loader 行名解析出包名当 `row.id`，浏览器里
 * `arrive(row)` 要求 `factories.has(row.id)` —— 而工厂是 bundle 自己用
 * `__ModuleLoader__.load({ id })` 注册的。id 对不上就永远等不到 factory，
 * 报的是 `could not load "<包名>": ... loaded without registering "<包名>"`。
 *
 * 所以从 package.json 现读，而不是写死：改包名（换 scope、改名）只动一处。
 */
const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }
const BUNDLE_ID = manifest.name

export default defineConfig({
  entry: ['src/client/index.tsx'],
  outDir: 'client',
  // cjs：产物里出现 `require("react")`，正好是工厂函数的入参。
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  // 浏览器端 bundle 的类型检查由 tsconfig.client.json 的 tsc --noEmit 负责。
  dts: false,
  sourcemap: true,
  clean: false,
  // 语法扩展必须用 files bundle 里的 CodeMirror 运行时（同一实例），不能在
  // 本 bundle 内联第二份 @codemirror/state（否则扩展会被 instanceof 检查拒绝）。
  plugins: [sharedCodeMirrorRuntimePlugin()],
  // 平台在运行时只提供这 9 个种子模块（dsh-client-modules 的 seed 表）。
  // 列成白名单而不是 `/^@deepseek-ai\//`：**故意**让"import 了非种子包"在构建期
  // 就炸掉（rolldown 会去打包那个包，撞上它的 .module.css 直接报错），
  // 而不是等到浏览器里 `require` 失败。
  deps: {
    neverBundle: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-dockkit',
      FILES_CLIENT_MODULE,
    ],
    // ⚠️ 工作区私有包（写在 package.json 的 dependencies 里）默认会被 tsdown 当成
    // 外部依赖，产物里留下 `require("@zhangzhian/dsh-ide-shared/client-kit")` —— 浏览器里
    // 没有这个模块（平台只提供 9 个种子），运行时直接炸。所以必须显式内联。
    // ⚠️ 必须写成 glob：tsdown 用 picomatch 匹配，`'@zhangzhian/dsh-ide-shared'` 匹配不上
    // 子路径导入 `@zhangzhian/dsh-ide-shared/client-kit`。
    alwaysBundle: [
      '@zhangzhian/dsh-ide-shared',
      '@zhangzhian/dsh-ide-shared/**',
      // 必须先进入解析，才能被 sharedCodeMirrorRuntimePlugin 改写成 files/client；
      // 否则 tsdown 的 deps 插件会按生产依赖把它直接 external 成原模块。
      '@codemirror/lang-javascript',
      '@codemirror/lang-javascript/**',
    ],
  },
  outputOptions: {
    entryFileNames: 'client.js',
  },
  // tsdown 读 tsconfig.client.json 才能拿到 jsx: react-jsx。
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
