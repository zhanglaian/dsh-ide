/**
 * Language Platform v2 诊断 → 会话诊断 store 的桥接层（W7 起唯一诊断来源）。
 *
 * 编辑器打开 / 文档变更 debounce / 保存后，按当前文件请求 v2 `diagnostics`
 * Feature（aggregate，结果带 `providerId`），映射成 `EditorLanguageDiagnostic`
 * （带 `providerId` / `code` / `tags`）后写入 `diagnostics-store`。Problems 与
 * 编辑器内联标注读同一份快照；旧 runs `devtoolsEditor.diagnostics()` 轮询已移除。
 *
 * 失败 / 超时 / 无 provider：返回 `undefined` 且**保留**该文件上一份 v2 诊断
 * （与 v1 轮询失败保留旧快照同口径）；成功返回空数组才清空该文件。
 * 不抛、不阻塞编辑 / 保存。
 */
import { baseName } from '../../contract.js'
import { normalizeDiagnosticPath } from '@zhangzhian/dsh-ide-shared/diagnostics'
import type { Extension } from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import { setV2Diagnostics } from './diagnostics-store.js'
import type { EditorLanguageDiagnostic } from './editor-language.js'
import {
  resolveV2EditorContext,
  type V2EditorContextProps,
  type V2EditorRequestContext,
} from './v2-context.js'
import {
  diagnosticsViaV2,
  isSafeRelativeUri,
  isV2Diagnostic,
  resolveRequestUri,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
  type V2Diagnostic,
} from './v2-features.js'

/** 文档变更后请求 v2 诊断的 debounce（毫秒）。 */
export const V2_DIAGNOSTICS_DEBOUNCE_MS = 500

/** 编辑器后台诊断请求超时（毫秒）。 */
export const V2_DIAGNOSTICS_TIMEOUT_MS = 5000

/** v2 诊断严重级 → store 词表（`information` → `info`）。 */
function severityOf(value: V2Diagnostic['severity']): EditorLanguageDiagnostic['severity'] {
  return value === 'information' ? 'info' : value
}

/** 诊断码：字符串或有限数字，其余形状忽略。 */
function codeOf(value: unknown): string | number | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

/**
 * 诊断标签：只保留 shared `DiagnosticTag` 词表里的值（数组形状非法则忽略）。
 * 宿主响应是不可信 JSON；不透传会让 store 的去重比较遇到非数组 `.length`。
 */
function tagsOf(value: unknown): readonly ('unnecessary' | 'deprecated')[] | undefined {
  if (!Array.isArray(value)) return undefined
  const tags: ('unnecessary' | 'deprecated')[] = []
  for (const tag of value) {
    if (tag === 'unnecessary' || tag === 'deprecated') tags.push(tag)
  }
  return tags.length === 0 ? undefined : tags
}

/**
 * 一条 v2 ProviderDiagnostic → 现有 `EditorLanguageDiagnostic`。
 *
 * URI 必须是工作区相对 URI（绝对路径 / scheme / `..` 丢弃）；`providerId`
 * 缺失或空白时不写该字段（Problems 归入「无来源」，不伪造来源）。
 *
 * @param item - v2 诊断（不可信结构）。
 * @returns 归一诊断或 `undefined`。
 */
export function v2DiagnosticToEditorDiagnostic(
  item: V2Diagnostic,
): EditorLanguageDiagnostic | undefined {
  if (!isV2Diagnostic(item)) return undefined
  if (!isSafeRelativeUri(item.uri)) return undefined
  const providerId = typeof item.providerId === 'string' && item.providerId.trim() !== '' ? item.providerId.trim() : undefined
  const source = typeof item.source === 'string' && item.source.trim() !== '' ? item.source.trim() : undefined
  const code = codeOf(item.code)
  const tags = tagsOf(item.tags)
  return {
    path: normalizeDiagnosticPath(item.uri),
    line: item.range.start.line,
    character: item.range.start.character,
    endLine: item.range.end.line,
    endCharacter: item.range.end.character,
    severity: severityOf(item.severity),
    message: item.message,
    ...(source === undefined ? {} : { source }),
    ...(providerId === undefined ? {} : { providerId }),
    ...(code === undefined ? {} : { code }),
    ...(tags === undefined ? {} : { tags }),
  }
}

/**
 * 一组不可信 v2 诊断 → 归一诊断列表（非法项丢弃）。
 *
 * @param items - 宿主返回的 ProviderDiagnostic[]。
 * @returns 归一诊断列表。
 */
export function convertV2Diagnostics(items: readonly unknown[]): readonly EditorLanguageDiagnostic[] {
  if (!Array.isArray(items)) return []
  const out: EditorLanguageDiagnostic[] = []
  for (const raw of items) {
    if (!isV2Diagnostic(raw)) continue
    const converted = v2DiagnosticToEditorDiagnostic(raw)
    if (converted !== undefined) out.push(converted)
  }
  return out
}

/** {@link syncV2Diagnostics} 的入参。 */
export interface SyncV2DiagnosticsParams {
  readonly bridge: LanguageFeatureBridge | undefined
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly sessionId: string
  readonly uri?: string
  readonly version?: number
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly timeoutMs?: number
  /**
   * 是否仍应把结果写入 store（默认总是）。编辑器控制器在文档再次变更 / 重新
   * 配置 / 卸载后用它丢弃迟到的旧响应，避免旧快照覆盖新快照。
   */
  readonly isCurrent?: () => boolean
}

/** `isCurrent` 回调抛错时按「已过期」处理（宁可丢弃，不误写）。 */
function stillCurrent(params: SyncV2DiagnosticsParams): boolean {
  if (params.isCurrent === undefined) return true
  try {
    return params.isCurrent()
  } catch {
    return false
  }
}

/** 一次 v2 诊断同步的结果。 */
export interface V2DiagnosticsSyncResult {
  /** 请求文档在 store 里的归一化路径键。 */
  readonly path: string
  /** 该文档本次拿到的 v2 诊断。 */
  readonly diagnostics: readonly EditorLanguageDiagnostic[]
}

/**
 * 请求一次 v2 `diagnostics` 并写入 store。
 *
 * - 请求失败 / 超时 / 无 provider → `undefined`，store 保持不变；
 * - 成功：请求文档的路径总是被替换（空数组即清空）；响应里其它路径的诊断
 *   按路径分别写入。
 *
 * @param params - 见 {@link SyncV2DiagnosticsParams}。
 * @returns 请求文档的结果或 `undefined`。
 */
export async function syncV2Diagnostics(
  params: SyncV2DiagnosticsParams,
): Promise<V2DiagnosticsSyncResult | undefined> {
  if (params.bridge === undefined) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const raw = await diagnosticsViaV2(params.bridge, {
    root: params.root,
    fileName: params.fileName,
    languageId: params.languageId,
    uri,
    sessionId: params.sessionId,
    ...(params.document === undefined ? {} : { document: params.document }),
    ...(params.version === undefined ? {} : { version: params.version }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (raw === undefined) return undefined
  if (!stillCurrent(params)) return undefined
  const converted = convertV2Diagnostics(raw)
  const byPath = new Map<string, EditorLanguageDiagnostic[]>()
  for (const item of converted) {
    const list = byPath.get(item.path)
    if (list === undefined) byPath.set(item.path, [item])
    else list.push(item)
  }
  const target = normalizeDiagnosticPath(uri)
  const result = byPath.get(target) ?? []
  setV2Diagnostics(params.sessionId, target, result)
  for (const [path, items] of byPath) {
    if (path !== target) setV2Diagnostics(params.sessionId, path, items)
  }
  return { path: target, diagnostics: result }
}

/**
 * 保存链路 / 外部触发的便捷入口：按会话 + 路径解析上下文并同步一次 v2 诊断。
 *
 * 没有桥 / 没有 v2 语言 / 根未知 / 请求失败都返回 `undefined`（安静）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param options - 可选超时。
 * @returns 同步结果或 `undefined`。
 */
export async function syncV2DiagnosticsForFile(
  sessionId: string,
  path: string,
  options: SyncV2DiagnosticsForFileOptions = {},
): Promise<V2DiagnosticsSyncResult | undefined> {
  const fileName = baseName(path)
  let context: V2EditorRequestContext | undefined
  try {
    context = await (options.resolveContext ?? resolveV2EditorContext)({ sessionId, path, fileName })
  } catch {
    context = undefined
  }
  if (context === undefined) return undefined
  return await syncV2Diagnostics({
    bridge: context.bridge,
    root: context.root,
    fileName,
    languageId: context.languageId,
    uri: path,
    sessionId,
    ...(options.document === undefined ? {} : { document: options.document }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}

/** {@link syncV2DiagnosticsForFile} 的可选参数（测试可注入上下文解析）。 */
export interface SyncV2DiagnosticsForFileOptions {
  readonly timeoutMs?: number
  /** 当前编辑器文档（保存链路 / 宿主触发时可用）；省略则服务端按 URI 读文件。 */
  readonly document?: V2FeatureDocument
  /** 省略 = 真实上下文解析（v2 语言注册表 + 全局桥 + 工作区根）。 */
  readonly resolveContext?: (props: V2EditorContextProps) => Promise<V2EditorRequestContext | undefined>
}

// ─────────────────────────────── 编辑器控制器 / 扩展 ───────────────────────────────

/** 控制器选项（打开 / 变更节流触发）。 */
export interface V2DiagnosticsControllerOptions {
  /** 解析请求上下文；无桥 / 无语言 / 根未知返回 undefined。 */
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  /** 读取当前编辑器文本（扩展会传 `view.state.doc.toString()`）；省略不发送 overlay。 */
  readonly readText?: () => string
  /** 文档变更后的 debounce；省略 = {@link V2_DIAGNOSTICS_DEBOUNCE_MS}。 */
  readonly debounceMs?: number
  /** 单次请求超时；省略 = {@link V2_DIAGNOSTICS_TIMEOUT_MS}。 */
  readonly timeoutMs?: number
}

/** 诊断控制器。 */
export interface V2DiagnosticsController {
  /** 立即请求一次（打开文件 / 重新配置）。 */
  refresh(): void
  /** 文档变更：debounce 后请求；旧请求结果作废。 */
  notifyDocChanged(): void
  /** 卸载：取消定时器并作废旧请求。 */
  dispose(): void
}

/**
 * 创建 v2 诊断控制器（不依赖视图 / DOM，可直接用假桥测试）。
 *
 * @param options - 见 {@link V2DiagnosticsControllerOptions}。
 * @returns 控制器。
 */
export function createV2DiagnosticsController(
  options: V2DiagnosticsControllerOptions,
): V2DiagnosticsController {
  const debounceMs = options.debounceMs ?? V2_DIAGNOSTICS_DEBOUNCE_MS
  const timeoutMs = options.timeoutMs ?? V2_DIAGNOSTICS_TIMEOUT_MS
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let token = 0

  const cancelTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const run = async (current: number): Promise<void> => {
    if (disposed || current !== token) return
    let context: V2EditorRequestContext | undefined
    try {
      context = await options.getContext()
    } catch {
      context = undefined
    }
    if (disposed || current !== token || context === undefined) return
    let text: string | undefined
    try {
      text = options.readText?.()
    } catch {
      text = undefined
    }
    const resolvedUri = resolveRequestUri(context.root, context.uri, context.fileName)
    const document =
      typeof text === 'string' && resolvedUri !== undefined ? { uri: resolvedUri, text } : undefined
    try {
      await syncV2Diagnostics({
        bridge: context.bridge,
        root: context.root,
        fileName: context.fileName,
        languageId: context.languageId,
        uri: context.uri ?? context.fileName,
        sessionId: context.sessionId,
        ...(document === undefined ? {} : { document }),
        timeoutMs,
        isCurrent: () => !disposed && token === current,
      })
    } catch {
      // 诊断请求失败不打断编辑。
    }
  }

  return {
    refresh() {
      cancelTimer()
      token += 1
      if (disposed) return
      void run(token)
    },
    notifyDocChanged() {
      cancelTimer()
      token += 1
      const current = token
      if (disposed) return
      timer = setTimeout(() => {
        timer = undefined
        void run(current)
      }, debounceMs)
    },
    dispose() {
      if (disposed) return
      disposed = true
      cancelTimer()
      token += 1
    },
  }
}

/** `v2DiagnosticsExtension` 的选项。 */
export interface V2DiagnosticsExtensionOptions {
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  readonly debounceMs?: number
  readonly timeoutMs?: number
}

/**
 * 编辑器 v2 诊断扩展：打开文件立即请求一次；文档变更 debounce 后请求。
 *
 * 仅作为副作用插件存在（不画装饰）；只在文件有 v2 languageId 时由 CodeEditor
 * 安装。卸载 / 重配时销毁控制器，在途结果作废。
 *
 * @param options - 见 {@link V2DiagnosticsExtensionOptions}。
 * @returns CodeMirror 扩展。
 */
export function v2DiagnosticsExtension(options: V2DiagnosticsExtensionOptions): Extension {
  return ViewPlugin.fromClass(
    class {
      readonly controller: V2DiagnosticsController

      /**
       * @param _view - 编辑器视图（诊断不读文档内容，只依赖上下文）。
       */
      constructor(view: EditorView) {
        this.controller = createV2DiagnosticsController({
          getContext: options.getContext,
          readText: () => view.state.doc.toString(),
          ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
        this.controller.refresh()
      }

      /**
       * 文档变更：节流后刷新。
       *
       * @param update - 视图更新。
       */
      update(update: ViewUpdate): void {
        if (update.docChanged) this.controller.notifyDocChanged()
      }

      destroy(): void {
        this.controller.dispose()
      }
    },
  )
}
