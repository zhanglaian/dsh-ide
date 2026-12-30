/**
 * 「查找引用 / 查找实现 / 转到声明 / 转到类型声明」的**通用编辑器入口**（票 04 泛化）。
 *
 * ## 键位（IDEA 肌肉记忆；编辑器焦点内优先，编辑器外平台键位照旧）
 *
 * | 键 | 动作 |
 * |---|---|
 * | `Shift+F12` | 查找引用 |
 * | `Ctrl+B` / `Cmd+B`（`Mod-b`） | 转到声明（能力未声明 / 结果为空时降级定义） |
 * | `Ctrl+Alt+B` / `Cmd+Alt+B`（`Mod-Alt-b`） | 转到实现 |
 * | `Ctrl+Shift+B` / `Cmd+Shift+B` | 转到类型声明 |
 *
 * ## 路由判据（ADR-0023 第 5 条）
 *
 * 只认「语言能力位 + 语言服务状态 + 端点结果」，**不认具体语言**：
 *
 * - `navigation` 没声明 / 没有语言服务 → 入口本来就被隐藏（命令表返回 false）；
 * - 有入口但服务在 starting/indexing → 给可读进度提示；
 * - 服务失败 → 给可读原因；
 * - 端点 / 能力不支持 → 明确说「不支持」，不冒充「没有找到」；
 * - 结果为空 → 明确说「没有找到」；
 * - 命中工作区外 / 类文件目标 → 打开只读源码页签或说明「在工作区外」。
 *
 * 提供者声明了「文档内导航」的文档（今天只有 jdt 类源码）身份是 URI，走
 * `class-navigate.ts`（旧 Java 桥的类文件专有能力）；本模块只处理工作区文件。
 */
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { showEditorNotice } from './notice.js'
import { declarationNameAt } from './declaration-site.js'
import { planLocateResponse, shouldListUsages, type LocatePlan } from './location-choice.js'
import { pushEditorPosition } from './nav-history.js'
import { templateKey } from '../keymap/template.js'
import {
  editorCapabilitiesOfFile,
  getEditorLanguageApi,
  languageUsable,
  type EditorLanguageApi,
  type EditorLanguageLocation,
  type EditorLanguageStatus,
} from './editor-language.js'
import { localSyntaxFor } from './local-syntax.js'
import { documentNavigationChannelOf } from '../documents/registry.js'
import { dispatchLocatePlan } from './locate-dispatch.js'
import { openableLocationOf, performLocationOpen, planLocationOpen } from './open-location.js'

// 公开 API 仍在 navigate 上（既有测试 / 兄弟模块从它取）。
export { setLocationChooserOpener } from './location-chooser-opener.js'
export type { LocationChooserOpener } from './location-chooser-opener.js'

/** 三种位置类导航动作（+ 类型声明）。 */
export type LocateKind = 'references' | 'implementation' | 'declaration' | 'typeDefinition'

/** 导航需要知道的编辑器身份。 */
export interface LocateOptions {
  /** 当前会话（宿主用它解析工作区根）。 */
  readonly sessionId: string
  /** 当前文件的工作区相对路径。 */
  readonly path: string
}

/** 一条位置类请求的输入（0-based 行 / 列）。 */
export interface LocatePosition {
  readonly line: number
  readonly character: number
}

/**
 * 四个快捷键（导出给测试 / 帮助文案用）。
 *
 * 票 02 起**值从命令表派生**（`template.ts` 是唯一默认值来源）；键没有变。
 */
export const NAVIGATE_KEYS = {
  references: templateKey('editor.gotoReferences'),
  declaration: templateKey('editor.gotoDeclaration'),
  implementation: templateKey('editor.gotoImplementation'),
} as const

/** 「没有 declaration 能力已降级」提示只弹一次（否则每次 Ctrl+B 都刷屏）。 */
let declarationFallbackNoticeShown = false

/** 声明请求的结果 + 它是怎么来的（用于给用户可读提示）。 */
export interface DeclarationLookup {
  readonly locations: readonly EditorLanguageLocation[]
  readonly via: 'declaration' | 'definition' | 'none'
}

/**
 * 「转到声明」的请求与降级（纯逻辑，可单测）。
 *
 * 顺序：**先声明、再定义**。`declared` = 语言能力位是否声明了 declaration；
 * 未声明（旧注册 / 服务端不支持）或声明结果为空都降级 definition —— 与 0.6 的
 * Java 行为一致，只是判据从「端点在不在」换成「能力位 + 结果」。
 *
 * @param api - 通用语言路由面。
 * @param declared - 这个文件的语言有没有声明 declaration 能力位。
 * @param input - 会话 + 位置。
 * @returns 位置列表 + 来源。
 */
export async function declarationLocations(
  api: Pick<EditorLanguageApi, 'definition'> & Partial<Pick<EditorLanguageApi, 'declaration'>>,
  declared: boolean,
  input: LocatePosition & { readonly sessionId: string; readonly path: string },
): Promise<DeclarationLookup> {
  const { sessionId, path, line, character } = input
  if (!declared || api.declaration === undefined) {
    const fallback = await api.definition(sessionId, path, line, character)
    return { locations: fallback, via: fallback.length > 0 ? 'definition' : 'none' }
  }
  const declaredLocations = await api.declaration(sessionId, path, line, character)
  if (declaredLocations.length > 0) return { locations: declaredLocations, via: 'declaration' }
  const fallback = await api.definition(sessionId, path, line, character)
  return { locations: fallback, via: fallback.length > 0 ? 'definition' : 'none' }
}

/**
 * 外部只读文档上的位置类请求（ADR-0028 票 03）。
 *
 * 支持 declaration / references（definition 作为声明的降级）；typeDefinition /
 * implementation 不在这条通道上 —— 给可读的"不支持"，不假装没有结果。
 *
 * @param view - 编辑器。
 * @param kind - 动作。
 * @param options - 会话 + 文档 URI。
 * @param position - 请求位置（0-based）。
 */
async function documentLocate(
  view: EditorView,
  kind: LocateKind,
  options: LocateOptions,
  position: LocatePosition,
): Promise<void> {
  const api = getEditorLanguageApi()
  const call = api?.documentLocation
  if (api === undefined || call === undefined) {
    showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: options.path }))
    return
  }
  if (kind === 'implementation') {
    showEditorNotice(view, t('symbol.implementationUnsupported'))
    return
  }
  if (kind === 'typeDefinition') {
    showEditorNotice(view, t('symbol.typeDeclarationUnsupported'))
    return
  }
  /** 发一次文档位置请求；旧宿主 / 失败都归成空列表。 */
  const request = async (
    requestKind: 'definition' | 'declaration' | 'references',
  ): Promise<readonly EditorLanguageLocation[]> => {
    try {
      const result = await call.call(
        api,
        options.sessionId,
        options.path,
        position.line,
        position.character,
        requestKind,
      )
      return result?.kind === 'hover' || result === undefined ? [] : result.locations
    } catch {
      return []
    }
  }

  let locations = await request(kind)
  if (kind === 'declaration' && locations.length === 0) locations = await request('definition')
  if (!view.dom.isConnected) return

  const plan: LocatePlan = planLocateResponse({
    document: { path: options.path, text: view.state.doc.toString() },
    kind,
    documentNavigation: true,
    declarationName: undefined,
    locations,
  })

  dispatchLocatePlan({
    view,
    sessionId: options.sessionId,
    plan,
    beforeOpen: () => pushEditorPosition(view, options),
    onEmpty: () => {
      const target = locations[0]
      if (target === undefined) {
        showEditorNotice(view, t(plan.emptyMessageKey))
        return
      }
      // 列表为空但有位置：可能是老宿主没标记的外部目标，或提供者不认识这个 URI。
      const locationPlan = planLocationOpen(target)
      if (locationPlan.kind === 'unsupported') {
        showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: target.uri }))
        return
      }
      pushEditorPosition(view, options)
      performLocationOpen(options.sessionId, locationPlan)
    },
  })
}

/**
 * 发一条位置类请求并按结果分派（键盘与鼠标共用）。
 *
 * @param view - 编辑器。
 * @param kind - 动作。
 * @param options - 会话 + 文件。
 * @param position - 请求位置（0-based）。
 */
export async function locateAt(
  view: EditorView,
  kind: LocateKind,
  options: LocateOptions,
  position: LocatePosition,
): Promise<void> {
  // 提供者文档的定位按提供者声明的**通道**分派：通用语言服务通道 → 文档位置端点。
  // 编辑器不认识 scheme / 提供者 id。
  const channel = documentNavigationChannelOf(options.path)
  if (channel === 'language-service') {
    await documentLocate(view, kind, options, position)
    return
  }
  const api = getEditorLanguageApi()
  if (api === undefined) {
    showEditorNotice(view, t('symbol.javaServiceUnavailable'))
    return
  }
  const status = await api.status(options.sessionId, options.path)
  if (!view.dom.isConnected) return
  if (!languageUsable(status)) {
    if (status.phase === 'starting' || status.phase === 'indexing') {
      showEditorNotice(view, t('symbol.javaStarting', { status: status.message ?? status.phase, name: '' }))
    } else {
      showEditorNotice(view, t('symbol.javaUnavailable', { reason: status.message ?? 'unknown' }))
    }
    return
  }
  const capabilities = editorCapabilitiesOfFile(options.path)
  if (capabilities === undefined) {
    showEditorNotice(view, t('symbol.javaServiceUnavailable'))
    return
  }
  // 「转到实现」：能力位由握手矩阵细粒度判断（服务端没声明 implementationProvider
  // 时明确说「不支持」，不报「没有找到实现」）。
  if (kind === 'implementation' && !supportsEndpoint(status, 'implementation')) {
    showEditorNotice(view, t('symbol.implementationUnsupported'))
    return
  }
  // 「转到类型声明」：能力位没声明 / 服务端没声明都不降级 definition（语义不同）。
  if (kind === 'typeDefinition' && (capabilities.typeDefinition !== true || !supportsEndpoint(status, 'typeDefinition'))) {
    showEditorNotice(view, t('symbol.typeDeclarationUnsupported'))
    return
  }
  if (kind === 'references' && capabilities.references !== true) {
    showEditorNotice(view, t('symbol.javaServiceUnavailable'))
    return
  }

  const text = view.state.doc.toString()
  const positionOffset = offsetOfPosition(view.state, position)
  const syntax = localSyntaxFor(options.path)
  const syntaxTree = syntax?.treeOf(view.state)
  const declarationName =
    kind === 'declaration' && syntaxTree !== undefined
      ? declarationNameAt(syntaxTree, text, positionOffset)
      : undefined
  const listingUsages =
    shouldListUsages(kind, declarationName, false) && capabilities.references === true

  let locations: readonly EditorLanguageLocation[]
  let via: DeclarationLookup['via'] | 'direct' = 'direct'
  if (listingUsages || kind === 'references') {
    // 引用请求：声明处 Ctrl+B 的「列用法」与 Shift+F12 是同一条端点。
    locations = await api.references(
      options.sessionId,
      options.path,
      position.line,
      position.character,
    )
  } else if (kind === 'typeDefinition') {
    locations = await api.typeDefinition(
      options.sessionId,
      options.path,
      position.line,
      position.character,
    )
  } else if (kind === 'implementation') {
    locations = await api.implementation(
      options.sessionId,
      options.path,
      position.line,
      position.character,
    )
  } else if (kind === 'declaration') {
    const lookup = await declarationLocations(api, capabilities.declaration === true, {
      sessionId: options.sessionId,
      path: options.path,
      line: position.line,
      character: position.character,
    })
    locations = lookup.locations
    via = lookup.via
  } else {
    showEditorNotice(view, t('symbol.javaServiceUnavailable'))
    return
  }
  if (!view.dom.isConnected) return

  const plan: LocatePlan = planLocateResponse({
    document: { path: options.path, text },
    kind,
    documentNavigation: false,
    declarationName,
    locations,
  })

  dispatchLocatePlan({
    view,
    sessionId: options.sessionId,
    plan,
    beforeOpen: () => pushEditorPosition(view, options),
    onEmpty: () => {
      const target = locations[0]
      if (target === undefined) {
        showEditorNotice(view, t(plan.emptyMessageKey))
        return
      }
      // 列表为空但有位置：可能是老宿主没标记的外部目标，或提供者不认识这个 URI。
      const locationPlan = planLocationOpen(target)
      if (locationPlan.kind === 'unsupported') {
        showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: target.uri }))
        return
      }
      pushEditorPosition(view, options)
      performLocationOpen(options.sessionId, locationPlan)
    },
    afterOpen: () => {
      if (!listingUsages && kind === 'declaration' && via === 'definition' && !declarationFallbackNoticeShown) {
        declarationFallbackNoticeShown = true
        showEditorNotice(view, t('symbol.declarationFallback'))
      }
    },
  })
}

/**
 * 服务端握手矩阵里有没有某个位置能力。
 * @param status - 语言服务状态。
 * @param name - `implementation` / `typeDefinition`。
 * @returns 声明了时为 true。
 */
function supportsEndpoint(status: EditorLanguageStatus, name: 'implementation' | 'typeDefinition'): boolean {
  return status.capabilities[name] === true
}

/**
 * 语言服务有没有某个位置类方法（结构兼容；通用桥始终有方法，这里做防御性判定）。
 *
 * @param api - 通用语言路由面。
 * @param kind - 端点种类。
 * @returns 有这个方法时为 true。
 */
export function locateEndpointAvailable(
  api: Partial<Pick<EditorLanguageApi, 'implementation' | 'references' | 'typeDefinition'>>,
  kind: 'implementation' | 'references' | 'typeDefinition',
): boolean {
  return typeof api[kind] === 'function'
}

/**
 * 0-based 行 / 列 → 绝对偏移（夹到行内，越界不抛）。
 * @param state - 编辑器状态。
 * @param position - 0-based 行 / 列。
 * @returns 绝对偏移。
 */
function offsetOfPosition(state: EditorState, position: LocatePosition): number {
  const line = state.doc.line(Math.min(Math.max(Math.trunc(position.line) + 1, 1), state.doc.lines))
  return Math.min(line.from + Math.max(Math.trunc(position.character), 0), line.to)
}

/**
 * 键盘路径：以光标位置发起请求。
 * @param view - 编辑器。
 * @param kind - 动作。
 * @param options - 会话 + 文件。
 */
export function locateCaret(view: EditorView, kind: LocateKind, options: LocateOptions): void {
  const head = view.state.selection.main.head
  const docLine = view.state.doc.lineAt(head)
  void locateAt(view, kind, options, { line: docLine.number - 1, character: head - docLine.from })
}
