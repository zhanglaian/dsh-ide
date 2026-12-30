/**
 * **位置 → 打开目标**的唯一解析（ADR-0028 D1/D2）。
 *
 * Ctrl+点击、`Ctrl+B` 式定位、引用列表三条入口过去各写一份「工作区外」分支：
 * 先找有 `path` 的结果，再单独认 `jdt://`，剩下的弹提示。每加一种外部来源就要
 * 再抄一遍。现在只有这里做决定：
 *
 * ```
 * 位置 { path?, uri, external? }
 *   ├── path（且不是 external）      → 工作区文件（openAt，可编辑）
 *   ├── uri 有提供者认领             → 只读文档（openDocumentAt）
 *   └── 其余                         → unsupported（调用方给可读提示）
 * ```
 *
 * 老宿主没有 `external` 时按「有 path = 区内、无 path = 外部」降级（见
 * `isExternalLocation`），因此行为与今天一致；新宿主显式标记后不再靠猜。
 */
import { documentRefOf } from '../documents/registry.js'
import { openAt, openDocumentAt } from '../view/nav.js'
import { isExternalLocation } from './editor-language.js'
import type { LocationChoice } from './location-choice.js'

/** 打开目标所需的最小位置形状（`line` 是 0-based）。 */
export interface OpenableLocation {
  readonly path?: string | undefined
  readonly uri: string
  readonly line: number
  readonly character?: number | undefined
  readonly external?: boolean | undefined
}

/** 解析结果（纯数据，可单测）。 */
export type LocationOpenPlan =
  /** 工作区文件（`line` 是 1-based）。 */
  | { readonly kind: 'file'; readonly path: string; readonly line: number }
  /** 提供者认领的只读文档（`line` 是 1-based）。 */
  | { readonly kind: 'document'; readonly uri: string; readonly line: number }
  /** 没有提供者能打开这个 URI（调用方给「打不开」提示）。 */
  | { readonly kind: 'unsupported'; readonly uri: string }

/** 路径归一（只用于比较；与编辑器其它地方的判据一致）。 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/')
}

/**
 * 位置 → 打开计划（**不产生副作用**）。
 *
 * @param location - 语言服务返回的位置（0-based 行）。
 * @returns 计划（`line` 已转成 1-based）。
 */
export function planLocationOpen(location: OpenableLocation): LocationOpenPlan {
  const line = Math.max(1, Math.trunc(location.line) + 1)
  if (!isExternalLocation(location) && location.path !== undefined && location.path !== '') {
    return { kind: 'file', path: normalizePath(location.path), line }
  }
  if (documentRefOf(location.uri) !== undefined) return { kind: 'document', uri: location.uri, line }
  return { kind: 'unsupported', uri: location.uri }
}

/**
 * 执行一个打开计划。
 *
 * @param sessionId - 会话 id。
 * @param plan - {@link planLocationOpen} 的结果。
 */
export function performLocationOpen(sessionId: string, plan: LocationOpenPlan): void {
  if (plan.kind === 'file') {
    openAt(sessionId, plan.path, plan.line)
    return
  }
  if (plan.kind === 'document') openDocumentAt(sessionId, plan.uri, plan.line)
}

/**
 * 列表行 → 位置打开输入（列表行是 1-based，位置是 0-based）。
 *
 * `kind` 决定带不带工作区路径：`file` 行可以被 `openAt` 打开；`document` 行只能由
 * 提供者认领，显式带 `external: true` 让 `planLocationOpen` 不走"路径"分支。
 *
 * @param choice - 列表行。
 * @returns `planLocationOpen` 的输入。
 */
export function openableLocationOf(choice: LocationChoice): OpenableLocation {
  return choice.kind === 'file'
    ? { path: choice.path, uri: choice.uri, line: choice.line - 1, character: choice.character }
    : { uri: choice.uri, line: choice.line - 1, character: choice.character, external: true }
}

/**
 * 引用列表里选中一行 → 打开计划并执行。
 *
 * 与 Ctrl+点击 / `Ctrl+B` 共用 `planLocationOpen`：区外目标不会因为「在列表里
 * 选中」而绕过提供者分派。
 *
 * @param sessionId - 会话 id。
 * @param choice - 列表行。
 * @returns 计划；`unsupported` 时调用方展示可读提示。
 */
export function openLocationChoice(sessionId: string, choice: LocationChoice): LocationOpenPlan {
  const plan = planLocationOpen(openableLocationOf(choice))
  performLocationOpen(sessionId, plan)
  return plan
}
