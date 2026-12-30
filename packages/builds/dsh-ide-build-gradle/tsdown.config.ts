/**
 * tsdown 配置：把 `src/client/index.tsx` 打成 DSH 模块加载器认的客户端 bundle。
 *
 * 目标产物形状（与 Maven / runs 的 client.js 一致）：
 *
 *   window.__ModuleLoader__.load({
 *     id: '<发布包名>',
 *     factory: (require) => { ... rolldown 的 cjs 产物 ... },
 *   });
 *
 * 加载器按 `id` 记住 factory，等依赖到齐再 materialize —— id 必须等于包名。
 */
import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'

/** bundle id 从 package.json 现读（改包名只动一处）。 */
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
  // 平台在运行时只提供这 9 个种子模块；非种子包会在构建期炸掉（这是故意的）。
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
    ],
    // ⚠️ 工作区私有包默认会被当成外部依赖，产物里留下
    // `require("@zhangzhian/dsh-ide-shared/client-kit")` —— 浏览器里没有这个模块。
    // 必须写成 glob（tsdown 用 picomatch，裸包名匹配不上子路径导入）。
    alwaysBundle: ['@zhangzhian/dsh-ide-shared', '@zhangzhian/dsh-ide-shared/**'],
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
