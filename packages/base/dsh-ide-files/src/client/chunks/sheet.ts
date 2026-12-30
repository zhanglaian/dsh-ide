/**
 * **表格分块** —— 官方同款栈：ExcelJS 解析 + FortuneSheet 渲染。
 *
 * ## 为什么在分块里
 *
 * 这两样加起来好几 MB。官方也是把它们放进懒加载 chunk（`client.excel.js`，
 * 点开第一个表格时才下载），主包只留一个 `React.lazy`。我们的加载器是自研的
 * IIFE 分块（见 `chunk-loader.ts`），所以这里连 React 一起打进来、自己建 root：
 * 分块是**独立 React root**，不会和主包的 React 抢 hooks dispatcher。
 *
 * ## 为什么和官方一模一样的参数
 *
 * `allowEdit: false`（只读）、`showToolbar: false`、`showFormulaBar: true`、
 * `showSheetTabs: true`、`cellContextMenu: ["copy"]` —— 全部照抄官方
 * `ExcelBody` 的调用（`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`
 * 的 `lib/client.excel.js`）。差别只在数据来源：官方从共享 store 拿字节，
 * 我们从文件页签的读面拿。
 *
 * ## 样式
 *
 * FortuneSheet 的 CSS 是独立文件（64 KB），JS 里不会自己注入。构建时把它复制到
 * `client/fortune-sheet.css`，由宿主路由 `/devtools-files/bundle/fortune-sheet.css`
 * 发出来；这里按需 `<link>` 一次（按 id 去重）。
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { Workbook } from '@fortune-sheet/react'
import ExcelJS from 'exceljs'
import { bundleUrl } from '../api.js'
import { convertWorkbook } from '../view/sheet/convert.js'
import type { SheetMount, SheetMountHandle, SheetMountOptions } from '../view/sheet/chunk-api.js'

/** `<link>` 的 id（按它去重）。 */
const STYLE_ID = 'dsh-devtools-fortune-sheet-css'

/**
 * 确保 FortuneSheet 的样式已经就绪。
 *
 * @returns 样式加载完成。
 * @throws 样式请求失败（分块调用方会把它变成一句可重试的错误）。
 */
function ensureStyles(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.getElementById(STYLE_ID) !== null) {
      resolve()
      return
    }
    const link = document.createElement('link')
    link.id = STYLE_ID
    link.rel = 'stylesheet'
    link.href = bundleUrl('fortune-sheet.css')
    link.onload = () => {
      resolve()
    }
    link.onerror = () => {
      link.remove()
      reject(new Error('FortuneSheet 样式加载失败'))
    }
    document.head.append(link)
  })
}

/**
 * 挂载一个表格。
 *
 * @param host - 承载网格的容器（调用方负责给它高度）。
 * @param options - 字节、语言、截断回调。
 * @returns 句柄（`dispose()` 卸载）。
 */
export async function mountSheet(host: HTMLElement, options: SheetMountOptions): Promise<SheetMountHandle> {
  await ensureStyles()
  const bytes = new Uint8Array(options.data)
  const workbook = new ExcelJS.Workbook()
  // ExcelJS 的浏览器入口接受 ArrayBuffer；复制一份避免它保留调用方的视图。
  await workbook.xlsx.load(bytes.buffer as ArrayBuffer)
  const conversion = convertWorkbook(workbook)
  options.onTruncated?.(conversion.truncated)
  const root = createRoot(host)
  /*
   * ★ `forceFormulaRef` **不在** FortuneSheet 的 `Settings` 类型里：它只在运行时的
   * context 上被读（`patches/@fortune-sheet__react@1.0.4.patch` 的只读补丁读的就是
   * 它）。所以直接写进 `createElement` 的字面量就是 TS2769「多余属性」。
   *
   * 而 build 脚本里 `tsc -p tsconfig.client.json` 排在 `tsdown` **前面** —— 类型一红，
   * `client/` 就不会被产出（脚本开头已经把它 rm 了），dsh 下次启动直接
   * `client bundles not found`，客户端面板上只剩一句「启动后没读到端口与令牌」。
   *
   * 所以选项先落到一个**具名**对象上：具名变量不走多余属性检查，形状就是本包真实
   * 用法 = `ComponentProps<typeof Workbook>` 再加上那个只存在于运行时的字段。
   */
  const workbookOptions: React.ComponentProps<typeof Workbook> & { forceFormulaRef?: boolean } = {
    data: conversion.sheets,
    lang: options.lang,
    allowEdit: false,
    showToolbar: false,
    showFormulaBar: true,
    showSheetTabs: true,
    forceCalculation: false,
    // FortuneSheet 1.0.4 在 allowEdit=false 时会在 InputBox 的 layout effect 里
    // 无条件 setContext（官方仓库对它有只读补丁）。我们的 patches/ 打了同样的补丁，
    // 这里再显式关掉 forceFormulaRef（只读预览不需要公式引用高亮），双保险。
    forceFormulaRef: false,
    cellContextMenu: ['copy'],
    headerContextMenu: [],
    sheetTabContextMenu: [],
    filterContextMenu: [],
  }
  root.render(React.createElement(Workbook, workbookOptions))
  /*
   * 官方 `ExcelBody` 也做了这件事：容器尺寸变化时给 `window` 补一个 resize。
   *
   * FortuneSheet 在挂载时按当时的尺寸画 canvas；我们这个宿主是在内容区页签里
   * 被 flex 撑开的，挂载那一刻可能还是 0×0（页签刚切过来），不补这一次
   * resize 就是一片空白 —— 右侧面板打开 / 分栏拖动时同理。
   */
  const observer =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(() => {
          window.dispatchEvent(new Event('resize'))
        })
  observer?.observe(host)
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'))
  })
  return {
    dispose() {
      observer?.disconnect()
      root.unmount()
    },
  }
}

// ── 自注册（契约见 `chunk-loader.ts`） ──────────────────────────────
;(globalThis as { __devtoolsFilesChunk__?: Record<string, unknown> }).__devtoolsFilesChunk__ ??= {}
;((globalThis as { __devtoolsFilesChunk__: Record<string, unknown> }).__devtoolsFilesChunk__).sheet =
  mountSheet satisfies SheetMount
