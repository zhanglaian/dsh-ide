/**
 * diff 渲染：**复用平台原语 `DiffBlock`**。
 *
 * 对话里工具改文件时看到的就是 `DiffBlock`（`dsh-client-ui-tool` 的 ToolRow
 * 用的也是它），源代码管理里的 diff 用同一个组件渲染 —— 同一份改动在两处
 * 长得一样，用户不用学两套样式。
 *
 * 这里只做两件事：
 * 1. 把服务端解析好的 git hunk 转成 `DiffBlock` 要的"改前/改后全文"。
 * 2. 复制 diff 原文（`git apply` 能直接吃的那种）。
 *
 * ⚠️ 曾经自己画过一套（行号、内联/并排切换、折行开关、逐块暂存按钮）。
 * 用户看过之后的要求是"太复杂了，复用 DSH 默认的" —— 已删。
 */
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DiffHunk as PlatformDiffHunk } from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitFileDiff } from '../../contract.js'

/**
 * 把一个 git hunk 转成平台 `DiffBlock` 要的形状。
 *
 * `DiffBlock` 收的是"改前全文 + 改后全文"（工具调用卡片就是这么喂它的），
 * 不是 unified diff 的行 —— 所以这里按 hunk 把上下文行摊成两份：
 * 旧侧 = 上下文 + 删除行，新侧 = 上下文 + 新增行。
 *
 * `meta` 行（`\ No newline at end of file`）两边都不算正文，丢掉。
 *
 * @param hunk - 解析好的 git hunk。
 * @returns 旧侧/新侧文本。
 */
function sides(hunk: GitFileDiff['hunks'][number]): { oldText: string; newText: string } {
  const oldLines: string[] = []
  const newLines: string[] = []
  for (const line of hunk.lines) {
    if (line.kind === 'meta') continue
    if (line.kind !== 'add') oldLines.push(line.text)
    if (line.kind !== 'del') newLines.push(line.text)
  }
  return { oldText: oldLines.join('\n'), newText: newLines.join('\n') }
}

/**
 * 把一份文件 diff 转成平台 `DiffBlock` 的输入。
 *
 * ★ 这里刻意**复用平台的 `DiffBlock`**：对话里工具改文件时看到的就是它，
 * 同一份改动在源代码管理和对话里长得一样，用户不用学两套。
 * 自己画的那套（行号、内联/并排切换、逐块暂存）已经删掉 —— 太复杂，
 * 而且和平台默认样式不一致。
 *
 * @param diff - 服务端给的解析结果。
 * @returns 每个 hunk 一项；`raw` 型 diff 返回空数组（正文另外渲染）。
 */
export function toDiffHunks(diff: GitFileDiff): PlatformDiffHunk[] {
  return diff.hunks.map((hunk) => ({
    path: diff.path,
    ...sides(hunk),
  }))
}

/** 把一份 diff 还原成 unified diff 文本（复制按钮用）。 */
export function diffToText(diff: GitFileDiff): string {
  if (diff.raw !== undefined) return diff.raw
  const head = `--- a/${diff.path}\n+++ b/${diff.path}\n`
  /*
   * 用 `headerLine`（`@@ -a,b +c,d @@` 整行），不是 `header`（`@@` 后面的
   * 函数上下文，可能为空）。用错字段时复制的补丁缺 hunk 头，`git apply` 吃不下 ——
   * 官方数据翻过来的 hunk 只有 `headerLine` 有意义（见 `official-diff.ts`）。
   */
  const body = diff.hunks
    .map((hunk) => [hunk.headerLine, ...hunk.raw].join('\n'))
    .join('\n')
  return `${head}${body}\n`
}

/** 复制到剪贴板（走平台的实现，兼容非安全上下文）。 */
export function copyText(text: string): void {
  void writeClipboard(text)
}
