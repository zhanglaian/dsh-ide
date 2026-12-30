#!/usr/bin/env node
/**
 * 把 FortuneSheet 的全局样式复制到 `client/`，让宿主能像发分块一样发它。
 *
 * ## 为什么要复制
 *
 * `@fortune-sheet/react` 的 JS 不注入自己的 CSS（CSS 是独立文件），而我们的
 * 分块是不带 CSS 的 IIFE。所以构建时把依赖里的 `dist/index.css` 原样搬到
 * `client/fortune-sheet.css`，运行时 `<link href="/devtools-files/bundle/fortune-sheet.css">`。
 *
 * ## 为什么是脚本而不是手抄一份
 *
 * 手抄的 CSS 会随着依赖升级悄悄过期。这里每次 build 都从**已安装的依赖**里
 * 复制，升级 `@fortune-sheet/react` 后样式自动跟着走。
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const target = dirname(fileURLToPath(new URL('../client/fortune-sheet.css', import.meta.url)))
try {
  const source = require.resolve('@fortune-sheet/react/dist/index.css')
  if (!existsSync(target)) mkdirSync(target, { recursive: true })
  copyFileSync(source, fileURLToPath(new URL('../client/fortune-sheet.css', import.meta.url)))
  console.log('fortune-sheet.css: copied from', source)
} catch (error) {
  console.error('fortune-sheet.css: 复制失败（@fortune-sheet/react 没装？）', error instanceof Error ? error.message : error)
  process.exitCode = 1
}
