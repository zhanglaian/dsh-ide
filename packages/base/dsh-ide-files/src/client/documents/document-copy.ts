/**
 * 外部只读文档的**文案归属**（ADR-0028 票 05）。
 *
 * 打不开时要分成两类说：
 *
 * | 事实 | 文案键 | 用户该怎么理解 |
 * |---|---|---|
 * | 语言服务给出了目标，编辑器打不开 | `symbol.externalDocumentUnavailable` | 这是服务自带的存根 / 工具链源码，本该是只读页签 |
 * | 目标不在许可清单里 | `symbol.externalTargetNotAllowed` | 工作区外不打开，是设计边界 |
 *
 * 为什么单独一层：失败码 → 文案键的映射和「端点 reason 不吞掉」都是纯逻辑，
 * 可以直接单测；视图只负责渲染。许可清单的判据在 runs，这里只决定怎么说。
 */
import type {
  EditorLanguageDocumentFailureCode,
  EditorLanguageSourceDocument,
} from '../editor/editor-language.js'

/** 端点给的失败（`undefined` = 旧宿主根本没有 documentContent 端点）。 */
export interface DocumentFailureInput {
  /** 5 个内容失败码之一；抛错 / 旧宿主时可能缺。 */
  readonly code?: EditorLanguageDocumentFailureCode | undefined
  /** 端点写的那句可读原因（英文；原样给用户，不吞）。 */
  readonly reason?: string | undefined
}

/** 一次失败该用哪句主文案、带什么技术细节。 */
export interface DocumentFailureNotice {
  readonly messageKey: 'symbol.externalTargetNotAllowed' | 'symbol.externalDocumentUnavailable'
  /** `code: reason`（端点答过才有）；视图作为第二行展示。 */
  readonly detail?: string
}

/**
 * 失败 → 文案键 + 技术细节。
 *
 * 判据只有失败码：`not-allowed` 是许可清单拒绝（设计边界），其余都是
 * 「语言服务给了目标但编辑器打不开」。旧宿主没有端点时按后者降级。
 *
 * @param failure - 端点失败（省略 = 旧宿主 / 抛错且没有码）。
 * @returns 文案键与 `code: reason` 细节。
 */
export function documentFailureNoticeOf(failure: DocumentFailureInput = {}): DocumentFailureNotice {
  const messageKey =
    failure.code === 'not-allowed' ? 'symbol.externalTargetNotAllowed' : 'symbol.externalDocumentUnavailable'
  const detail = failureDetailOf(failure.code, failure.reason)
  return { messageKey, ...(detail === undefined ? {} : { detail }) }
}

/**
 * `code: reason` 的技术细节行。
 *
 * @param code - 失败码。
 * @param reason - 可读原因。
 * @returns 细节行；两者都没有时 undefined。
 */
function failureDetailOf(
  code: EditorLanguageDocumentFailureCode | undefined,
  reason: string | undefined,
): string | undefined {
  if (code !== undefined && reason !== undefined && reason !== '') return `${code}: ${reason}`
  if (code !== undefined) return code
  if (reason !== undefined && reason !== '') return reason
  return undefined
}

/** 只读文档的来源分类（与 runs 的 `DocumentOrigin` 同形）。 */
export type DocumentOrigin = EditorLanguageSourceDocument['origin']

/** 来源副标题的文案键。 */
export type OriginDetailKey = 'document.origin.server' | 'document.origin.toolchain' | 'document.origin.dependency'

/**
 * 来源分类 → 兜底副标题文案键。
 *
 * 只在宿主**没有**给出具体来源名时使用（只靠「语言服务刚返回过」打开的文档）：
 * 那种情况下能说的只有「这文件是哪来的」这一层。`workspace` 在外部文档里不
 * 出现（返回 undefined，标题旁不显示副标题）。
 *
 * @param origin - 来源分类。
 * @returns 文案键；工作区来源没有副标题。
 */
export function originDetailKeyOf(origin: DocumentOrigin): OriginDetailKey | undefined {
  switch (origin) {
    case 'server':
      return 'document.origin.server'
    case 'toolchain':
      return 'document.origin.toolchain'
    case 'dependency':
      return 'document.origin.dependency'
    case 'workspace':
      return undefined
  }
}

/**
 * 只读文档的来源副标题（ADR-0028 D5：标题带来源）。
 *
 * 宿主按命中的可信根回答具体来源名（`pyright · typeshed` / `Python interpreter`），
 * 它比通用分类更能回答「这份存根是哪来的」。来源名缺失（只靠「服务返回过」打开、
 * 或旧宿主没有 `detail` 字段）时退到通用分类，两者都没有就不显示副标题。
 *
 * @param source - 端点返回的正文元数据（只需要来源字段）。
 * @param fallback - 通用分类文案（已本地化；没有分类时 undefined）。
 * @returns 副标题；两者都缺失时 undefined。
 */
export function documentSourceDetailOf(
  source: { readonly detail?: string | undefined; readonly origin: DocumentOrigin },
  fallback: string | undefined,
): string | undefined {
  const detail = source.detail?.trim()
  if (detail !== undefined && detail !== '') return detail
  return fallback
}
