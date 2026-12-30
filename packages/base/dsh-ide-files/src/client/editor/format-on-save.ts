/**
 * 保存时格式化（Language Platform v2 formatting 的保存链路消费）。
 *
 * ## 开关从哪来
 *
 * 每个用户的保存习惯，存浏览器本地（`dsh-devtools:files:format-on-save:v1`），
 * **默认关闭**。设置页后续可以直接用 {@link readFormatOnSave} /
 * {@link writeFormatOnSave} 驱动同一个键；这里不按语言写分支，也不保存语言列表。
 *
 * ## 为什么不感知 provider 能力位
 *
 * v2 的 formatting 候选解析与能力收窄在宿主完成，客户端目前没有能力矩阵端点
 * 可查。用户打开开关后，保存时如实发出一次 `formatting` 请求：宿主没有可用
 * provider / 失败 / 超时都安静返回 `undefined`，调用方按**原文**继续保存。
 * {@link formatBeforeSave} 自身仍遵守 `shouldFormatOnSave(settings)` 的
 * 「设置开启且支持位为真」双重闸门，将来能力清单接入后可以传入真实值。
 *
 * ## 不阻塞 / 不覆盖用户新输入
 *
 * - 纯函数 {@link formatBeforeSave} 只返回「应落盘的文本」，不改编辑器、不写盘；
 * - {@link formatTextBeforeSave} 是保存入口的可测调用点（可注入开关与上下文）；
 * - {@link shouldApplyFormattedSaveText} 是保存链路接受格式化结果的唯一判定：
 *   只有「确实格式化成功 + 文本有变化 + 等待期间用户没有再输入」才接受；
 * - 超时默认 {@link SAVE_FORMAT_TIMEOUT_MS}（比通用 Feature 超时短，避免保存时
 *   干等）；任何异常都退化为原文本。
 *
 * ## 已知契约边界（截至 v2.0 目录）
 *
 * `FormatRequest` 只有 `{ uri, options }`，没有文档内容 / 版本字段；宿主的 LSP
 * 文档源按 URI 读盘。因此请求返回的 TextEdit 是相对**宿主读到的文本**的坐标，
 * 客户端只能对当前缓冲区做边界 / 重叠校验后再应用（越界 / 重叠整组拒绝、回退
 * 原文）。要让「未保存的缓冲区」在保存前被准确格式化，需要宿主在 Feature 请求
 * 里接受文档内容 / 版本并同步给 provider —— 那是 shared / host 的契约扩展，不在
 * files 客户端所有权内。这里保留「保存前请求 + 单次写盘」的消费语义。
 */
import { baseName } from '../../contract.js'
import { defaultPreferenceStorage, type PreferenceStorage } from '../prefs.js'
import { resolveV2EditorContext } from './v2-context.js'
import {
  formatDocumentViaV2,
  resolveRequestUri,
  shouldFormatOnSave,
  textEditsToChanges,
  type FormatOnSaveSettings,
  type LanguageFeatureBridge,
  type V2FormattingOptions,
} from './v2-features.js'

/** 保存时格式化的本地偏好键（默认关闭）。 */
export const FORMAT_ON_SAVE_KEY = 'dsh-devtools:files:format-on-save:v1'

/** 保存链路等待格式化的默认上限（毫秒）；超时按原文继续保存。 */
export const SAVE_FORMAT_TIMEOUT_MS = 2000

/**
 * 读取保存时格式化开关；没有存储 / 没写过的键 → `false`（默认关闭）。
 *
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 是否开启。
 */
export function readFormatOnSave(
  storage: PreferenceStorage | null | undefined = undefined,
): boolean {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return false
  try {
    return store.getItem(FORMAT_ON_SAVE_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * 写入保存时格式化开关（设置页占位入口）。
 *
 * @param enabled - 是否开启。
 * @param storage - 测试可注入；省略 = localStorage。
 */
export function writeFormatOnSave(
  enabled: boolean,
  storage: PreferenceStorage | null | undefined = undefined,
): void {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return
  try {
    if (enabled) store.setItem(FORMAT_ON_SAVE_KEY, '1')
    else store.removeItem(FORMAT_ON_SAVE_KEY)
  } catch {
    // 存不下（隐私模式）时只是这次会话不生效；不影响编辑 / 保存。
  }
}

/**
 * 保存时格式化判定输入。
 *
 * 客户端没有 provider 能力矩阵可读：开关打开时把支持位视为「允许尝试」，
 * 真正的可用性由宿主 feature 解析结果回答（失败回退原文保存）。
 *
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 供 {@link shouldFormatOnSave} 使用的设置。
 */
export function formatOnSaveSettings(
  storage: PreferenceStorage | null | undefined = undefined,
): FormatOnSaveSettings {
  const formatOnSave = readFormatOnSave(storage)
  return formatOnSave
    ? { formatOnSave: true, supportsFormatting: true }
    : { formatOnSave: false, supportsFormatting: false }
}

/** 保存前格式化的结果（失败 / 关闭时 `text` 就是原文）。 */
export interface FormatBeforeSaveResult {
  /** 即将保存的文本。 */
  readonly text: string
  /** 是否真的把格式化编辑应用到了文本上（文本有变化）。 */
  readonly formatted: boolean
  /** 是否实际上发出过 formatting 请求。 */
  readonly requested: boolean
  /** 结果分类（便于调用方 / 测试区分未请求与请求失败）。 */
  readonly outcome: 'skipped' | 'unchanged' | 'formatted' | 'failed' | 'invalid'
}

/**
 * 保存链路是否接受这次格式化结果。
 *
 * 三个条件同时满足才接受：
 * 1. 结果确实改动了文本（`formatted === true` 且 `text !== snapshotText`）；
 * 2. `latestText === snapshotText` —— 发起格式化时的快照仍是当前文本。用户在
 *    等待格式化（最长 {@link SAVE_FORMAT_TIMEOUT_MS}）期间又敲了字时，这个条件
 *    不成立：丢弃格式化结果、按原快照保存，新输入留在 dirty 缓冲区里，绝不被
 *    迟到的格式化覆盖。
 *
 * @param snapshotText - 发起保存 / 格式化时捕获的文本。
 * @param result - {@link formatTextBeforeSave}（或 {@link formatBeforeSave}）的结果。
 * @param latestText - 结果返回时**同步**最新的缓冲区文本。
 * @returns 是否写入格式化结果。
 */
export function shouldApplyFormattedSaveText(
  snapshotText: string,
  result: FormatBeforeSaveResult,
  latestText: string,
): boolean {
  return result.formatted && result.text !== snapshotText && latestText === snapshotText
}

/** {@link formatBeforeSave} 的入参。 */
export interface FormatBeforeSaveParams {
  readonly bridge: LanguageFeatureBridge | undefined
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly text: string
  readonly uri?: string
  readonly sessionId?: string
  readonly settings: FormatOnSaveSettings | undefined
  readonly options?: Partial<V2FormattingOptions>
  readonly timeoutMs?: number
}

/**
 * 保存前格式化纯函数：请求 `formatting`，把 TextEdit[] 应用到当前文本。
 *
 * - `shouldFormatOnSave(settings)` 为假 / 无桥 / 非法 URI：不发请求，原样返回；
 * - 请求失败 / 超时 / 无 provider / 响应形状非法：原样返回（`outcome: 'failed'`）；
 * - 空编辑或编辑不改变文本：原样返回（`unchanged`）；
 * - 越界 / 重叠 TextEdit：整组拒绝（`failed`），不返回半截文本。
 *
 * @param params - 见 {@link FormatBeforeSaveParams}。
 * @returns 即将保存的文本与结果分类（永不抛）。
 */
export async function formatBeforeSave(
  params: FormatBeforeSaveParams,
): Promise<FormatBeforeSaveResult> {
  const original = params.text
  if (!shouldFormatOnSave(params.settings)) {
    return { text: original, formatted: false, requested: false, outcome: 'skipped' }
  }
  if (params.bridge === undefined) {
    return { text: original, formatted: false, requested: false, outcome: 'skipped' }
  }
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) {
    return { text: original, formatted: false, requested: false, outcome: 'invalid' }
  }
  let edits
  try {
    edits = await formatDocumentViaV2(params.bridge, {
      root: params.root,
      fileName: params.fileName,
      languageId: params.languageId,
      content: original,
      // 保存时格式化基于发起保存那一刻的 snapshot 文本（不读编辑器当前 draft）。
      document: { uri, text: original },
      uri,
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      ...(params.options === undefined ? {} : { options: params.options }),
      timeoutMs: params.timeoutMs ?? SAVE_FORMAT_TIMEOUT_MS,
    })
  } catch {
    edits = undefined
  }
  if (edits === undefined) {
    return { text: original, formatted: false, requested: true, outcome: 'failed' }
  }
  if (edits.length === 0) {
    return { text: original, formatted: false, requested: true, outcome: 'unchanged' }
  }
  const applied = textEditsToChanges(original, edits)
  if (!applied.ok) {
    return { text: original, formatted: false, requested: true, outcome: 'failed' }
  }
  if (applied.text === original) {
    return { text: original, formatted: false, requested: true, outcome: 'unchanged' }
  }
  return { text: applied.text, formatted: true, requested: true, outcome: 'formatted' }
}

/** 保存链路解析出的格式化上下文。 */
export interface SaveFormatContext {
  readonly bridge: LanguageFeatureBridge | undefined
  readonly root: string
  readonly languageId: string
  readonly fileName: string
  readonly uri?: string
}

/** {@link formatTextBeforeSave} 的可注入依赖（测试替身）。 */
export interface FormatTextBeforeSaveDeps {
  /** 设置开关读取；省略 = localStorage 键（默认关闭）。 */
  readonly readEnabled?: () => boolean
  /** 上下文解析；省略 = 当前会话桥 + 工作区根 + 语言表。 */
  readonly resolveContext?: (
    sessionId: string,
    path: string,
  ) => Promise<SaveFormatContext | undefined>
  readonly options?: Partial<V2FormattingOptions>
  readonly timeoutMs?: number
}

/**
 * 保存链路的**可测调用点**：读开关 → 解析上下文 → {@link formatBeforeSave}。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（同时作为 store 的文档键）。
 * @param text - 即将保存的文本。
 * @param deps - 测试可注入依赖；省略使用真实 localStorage / 桥。
 * @returns 格式化结果（任何失败都回退为原文本，不抛）。
 */
export async function formatTextBeforeSave(
  sessionId: string | undefined,
  path: string,
  text: string,
  deps: FormatTextBeforeSaveDeps = {},
): Promise<FormatBeforeSaveResult> {
  const skipped: FormatBeforeSaveResult = {
    text,
    formatted: false,
    requested: false,
    outcome: 'skipped',
  }
  const readEnabled = deps.readEnabled ?? (() => readFormatOnSave())
  let enabled = false
  try {
    enabled = readEnabled()
  } catch {
    enabled = false
  }
  if (!enabled) return skipped
  if (sessionId === undefined || sessionId === '') return skipped
  let context: SaveFormatContext | undefined
  try {
    const resolve = deps.resolveContext ?? defaultSaveFormatContext
    context = await resolve(sessionId, path)
  } catch {
    context = undefined
  }
  if (context === undefined || context.bridge === undefined) return skipped
  return await formatBeforeSave({
    bridge: context.bridge,
    root: context.root,
    fileName: context.fileName,
    languageId: context.languageId,
    text,
    ...(context.uri === undefined ? {} : { uri: context.uri }),
    sessionId,
    // 开关已打开；能力位由宿主 feature 解析回答（不伪造可用 provider）。
    settings: { formatOnSave: true, supportsFormatting: true },
    ...(deps.options === undefined ? {} : { options: deps.options }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  })
}

/**
 * 默认上下文解析：复用通用 v2 编辑器上下文，路径 → 文件名。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 上下文或 `undefined`。
 */
async function defaultSaveFormatContext(
  sessionId: string,
  path: string,
): Promise<SaveFormatContext | undefined> {
  const fileName = baseName(path)
  const context = await resolveV2EditorContext({ sessionId, path, fileName })
  if (context === undefined) return undefined
  return {
    bridge: context.bridge,
    root: context.root,
    languageId: context.languageId,
    fileName,
    uri: path,
  }
}
