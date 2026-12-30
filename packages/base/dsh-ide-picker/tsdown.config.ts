/**
 * tsdown 配置：把 `src/client/index.ts` 打成 DSH 模块加载器认的客户端 bundle。
 *
 * 本包客户端没有运行时 import（只把 `renderFactorySlot` 转发给官方 browse
 * Factory），所以不需要外部 seed 模块；仍按仓库其它组件包同一套 banner/footer
 * 包出 `window.__ModuleLoader__.load({ id, factory })`。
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
