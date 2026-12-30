/**
 * 语言中立的**悬停查询**（票 04 泛化自 `lookupJavaHover`）。
 *
 * 顺序：能力位 / 语言服务存在 → 语言服务状态可用 → 调试暂停让路 → 请求 hover →
 * 按本地语法表拆签名 / 文档。任何一步失败都归一成 undefined（不显示空卡、不报错）。
 *
 * 「哪些词能悬停」「hover 文本怎么拆」是语言/协议形状：从 `local-syntax.ts` 的
 * 本地语法表取（Java 条目的实现就在 `java-hover.ts`）。本模块不认识任何具体语言。
 */
import {
  debugHoverOwns,
  shouldRequestHover,
  type HoverPause,
  type HoverTarget,
} from './hover-model.js'
import {
  languageUsable,
  type EditorLanguageApi,
  type EditorLanguageStatus,
} from './editor-language.js'
import { isDocumentUri } from '../documents/registry.js'
import type { LocalEditorSyntax } from './local-syntax.js'

/**
 * 悬停需要的最小语法面：识别指针下的词 + 拆 hover 文本。
 *
 * 工作区文件用 `local-syntax.ts` 的语言条目；外部只读文档用语言中立的
 * {@link DOCUMENT_HOVER_SYNTAX}（不新造 hover UI，只换目标识别）。
 */
export type HoverSyntax = Pick<LocalEditorSyntax, 'hoverTargetAt' | 'parseHover'>

/** 一次悬停查询的输入。 */
export interface HoverRequest {
  readonly sessionId: string
  readonly path: string
  readonly target: HoverTarget
  /** 当前调试暂停位置（没暂停 / 没装 runs 时 undefined）。 */
  readonly paused: HoverPause | undefined
}

/**
 * 问一次悬停信息（可注入假桥，纯行为）。
 *
 * @param api - 通用语言路由面。
 * @param request - 会话 + 文件 + 符号位置 + 暂停状态。
 * @param syntax - 这个文件的本地语法（目标识别 / hover 文本拆解）。
 * @returns 解析好的内容；不显示时 undefined。
 */
export async function lookupHover(
  api: EditorLanguageApi,
  request: HoverRequest,
  syntax: HoverSyntax,
): Promise<ReturnType<LocalEditorSyntax['parseHover']>> {
  if (typeof api.hover !== 'function') return undefined
  let status: EditorLanguageStatus
  try {
    status = await api.status(request.sessionId, request.path)
  } catch {
    return undefined
  }
  const gate = shouldRequestHover({
    target: request.target,
    servicePresent: true,
    serviceUsable: languageUsable(status),
    debugPausedHere: debugHoverOwns({
      paused: request.paused,
      path: request.path,
      line: request.target.line,
    }),
  })
  if (!gate) return undefined
  let raw: string | undefined
  try {
    if (isDocumentUri(request.path)) {
      const location = api.documentLocation
      if (location === undefined) return undefined
      const result = await location.call(
        api,
        request.sessionId,
        request.path,
        request.target.line,
        request.target.character,
        'hover',
      )
      if (result?.kind !== 'hover') return undefined
      raw = result.text
    } else {
      raw = await api.hover(request.sessionId, request.path, request.target.line, request.target.character)
    }
  } catch {
    return undefined
  }
  return syntax.parseHover(raw)
}
