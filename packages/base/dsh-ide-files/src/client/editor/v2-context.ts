/**
 * Language Platform v2 编辑器请求上下文（通用，不含任何具体语言）。
 *
 * 把「会话 → 已安装的 HTTP 桥 → 文件语言 id → 工作区根」收敛成一处：
 * 格式化保存、Inlay Hints、签名帮助、诊断同步都只需要这一份上下文。
 * 任一环节缺席（无桥 / 文件没有 v2 语言 / 根未知）返回 `undefined`，调用方
 * 安静降级，不发注定失败的请求。
 *
 * ## 语言 id 只从 v2 注册表来
 *
 * 旧 `editorLanguageIdForFile` 会回落到 legacy 静态表 / runs 语言表 —— 那些
 * 语言不一定有 v2 provider，拿它们的 id 发 Feature 请求就是一轮注定
 * `unsupported` 的网络往返。v2 请求只认 `EditorLanguageRegistry` 解析出的
 * descriptor / contribution：不在 v2 语言表里的文件没有 v2 上下文。
 */
import { cachedWorkspaceRoot, workspaceRootOf } from '../api.js'
import { getEditorLanguageRegistry } from './languages.js'
import {
  v2FeatureBridgeForSession,
  type LanguageFeatureBridge,
} from './v2-features.js'

/** 一次 v2 Feature 请求所需的会话上下文。 */
export interface V2EditorRequestContext {
  readonly bridge: LanguageFeatureBridge
  readonly root: string
  readonly languageId: string
  readonly fileName: string
  readonly sessionId: string
  readonly uri?: string
}

/** 解析上下文需要的编辑器 props 子集。 */
export interface V2EditorContextProps {
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
  readonly fileName: string
}

/**
 * 解析上下文的可注入依赖（测试替身；省略一律用真实实现）。
 *
 * `resolveV2EditorContext` 的默认实现会读模块级注册表 / 全局桥 / 工作区根
 * 缓存；单测不必安装整套宿主服务，注入这三个函数即可覆盖全部分支。
 */
export interface V2EditorContextDeps {
  /** 会话 → v2 Feature 桥；省略 = 当前安装的全局桥（按会话作用域）。 */
  readonly bridgeForSession?: (sessionId: string) => LanguageFeatureBridge | undefined
  /** 文件名 → v2 语言 id；省略 = {@link v2LanguageIdForFile}。 */
  readonly languageIdForFile?: (fileName: string) => string | undefined
  /** 会话 → 工作区根；省略 = 缓存 + 宿主懒解析。 */
  readonly rootForSession?: (sessionId: string) => Promise<string | undefined>
}

/**
 * 文件解析到的**纯 v2** 语言 id（只认 EditorLanguageRegistry 的 descriptor /
 * contribution，不回落 legacy 静态表 / runs 语言表）。
 *
 * @param fileName - 文件名。
 * @returns v2 语言 id 或 undefined。
 */
export function v2LanguageIdForFile(fileName: string): string | undefined {
  const registry = getEditorLanguageRegistry()
  if (registry === undefined) return undefined
  try {
    const resolved = registry.resolveFile(fileName)
    return resolved?.descriptor?.id ?? resolved?.contribution?.languageId
  } catch {
    return undefined
  }
}

/**
 * 为当前文件解析 v2 请求上下文。
 *
 * 工作区根优先取同步缓存（已打开过文件时无需等待），否则向宿主懒解析一次；
 * 根解析失败 / 桥未安装 / 文件不属于任何 v2 语言 → `undefined`。
 *
 * @param props - 会话、工作区相对路径与文件名。
 * @param deps - 可注入依赖（测试用；省略用真实实现）。
 * @returns 上下文或 `undefined`。
 */
export async function resolveV2EditorContext(
  props: V2EditorContextProps,
  deps: V2EditorContextDeps = {},
): Promise<V2EditorRequestContext | undefined> {
  const sessionId = props.sessionId
  if (sessionId === undefined || sessionId === '') return undefined
  let languageId: string | undefined
  try {
    languageId = (deps.languageIdForFile ?? v2LanguageIdForFile)(props.fileName)
  } catch {
    languageId = undefined
  }
  if (languageId === undefined) return undefined
  let bridge: LanguageFeatureBridge | undefined
  try {
    bridge = (deps.bridgeForSession ?? v2FeatureBridgeForSession)(sessionId)
  } catch {
    bridge = undefined
  }
  if (bridge === undefined) return undefined
  let root: string | undefined
  try {
    root =
      deps.rootForSession !== undefined
        ? await deps.rootForSession(sessionId)
        : cachedWorkspaceRoot(sessionId) ?? (await workspaceRootOf(sessionId))
  } catch {
    root = undefined
  }
  if (root === undefined) return undefined
  return {
    bridge,
    root,
    languageId,
    fileName: props.fileName,
    sessionId,
    ...(props.path === undefined ? {} : { uri: props.path }),
  }
}
