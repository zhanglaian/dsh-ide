/**
 * tsdown 配置：把 `src/client/index.ts` 打成 DSH 模块加载器认的客户端 bundle。
 *
 * 形状与 dsh-ide-runs / dsh-ide-files 一致：`window.__ModuleLoader__.load({ id, factory })`；
 * bundle id 必须等于包名（加载器按 loader 行名解析包名作为 row.id）。
 */
import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }
const BUNDLE_ID = manifest.name

export default defineConfig({
  entry: ['src/client/index.ts'],
  outDir: 'client',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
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
    alwaysBundle: ['@zhangzhian/dsh-ide-shared', '@zhangzhian/dsh-ide-shared/**'],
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
