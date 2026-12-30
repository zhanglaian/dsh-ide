/**
 * Language Platform v2 —— 宿主 Feature / WorkspaceEdit HTTP 端点（W3）。
 *
 * ## 为什么是裸 HTTP（而不是 Typert Remote）
 *
 * Feature 请求与 WorkspaceEdit 的返回值都是普通 JSON；所有方法都只有一个统一的
 * 请求体，没有需要代码生成的强类型前端调用面。走 `ctx.webServer` 路由可以：
 * - 少一个客户端 `$mount` 贡献（不改 files 既有 Remote 贡献与守卫）；
 * - 在路由上保留宿主默认的 `auth: 'required'`、回环 Host 围栏、`sec-fetch-site`
 *   拒绝与请求体大小上限；
 * - 让请求/响应都成为纯数据，测试可以只测核心端点，也可以起真 HTTP server。
 *
 * 写操作仍然只通过 shared 的 WorkspaceEdit 事务模型（预览 → 原子应用 →
 * 失败回滚 → token revert），端点只负责：
 * - 校验工作区根（绝对路径、真实目录、realpath 规范化、属于允许的工作区集合）；
 * - 把工作区相对 URI 用真实 Node host 映射到根内路径，拒绝 `..` / 绝对路径 /
 *   scheme / 指向根外的软链接；
 * - 把任何失败变成 `{ ok:false, failure/issues }`，绝不把异常栈抛给客户端。
 *
 * ## 边界
 *
 * 请求体里的 `root` 永远不会被直接信任：`allowedRoots`（生产里由插件按会话
 * 工作区 + `process.cwd()` 注入）先规范化成 realpath 再比较；URI 再经
 * `workspaceUriProblem` 与根内 realpath 双重检查。会话 id 只用于挑出允许的根，
 * 不授予额外文件权限。
 */
import { lstat, mkdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  FeatureId,
  FeatureRequest,
  ProviderFailure,
  WorkspaceEdit,
  WorkspaceEditHost,
  WorkspaceEditIssue,
  WorkspaceEditPreview,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  isFeatureId,
  validateWorkspaceEdit,
  workspaceUriProblem,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { FeatureResult, LanguagePlatform } from './kernel.js'
import { MAX_FEATURE_DOCUMENT_BYTES, validateFeatureDocument } from './kernel.js'
import type { LanguageFeatureDocument } from './kernel.js'
import { WorkspaceEditGateway } from './workspace-edit-gateway.js'

/** Feature 路由（POST JSON）。 */
export const LANGUAGE_FEATURE_ROUTE = '/devtools-languages/feature'

/** WorkspaceEdit 路由（POST JSON，`action: 'preview' | 'apply' | 'revert'`）。 */
export const LANGUAGE_WORKSPACE_EDIT_ROUTE = '/devtools-languages/workspace-edit'

/** 语言服务命令路由（POST JSON，`workspace/executeCommand`）。 */
export const LANGUAGE_EXECUTE_COMMAND_ROUTE = '/devtools-languages/execute-command'

/** provider 声明的扩展操作路由（POST JSON，需要参数的 provider 私有重构流程）。 */
export const LANGUAGE_SERVER_OPERATION_ROUTE = '/devtools-languages/server-operation'

/**
 * 请求体上限。Feature 请求可带最多 {@link MAX_FEATURE_DOCUMENT_BYTES} 的文档
 * overlay；JSON 转义最坏膨胀 6 倍（控制字符），再留出请求 DTO 与信封余量，取 16 MiB。
 */
export const MAX_LANGUAGE_ENDPOINT_BODY_BYTES = 16 * 1024 * 1024

export { MAX_FEATURE_DOCUMENT_BYTES }

/** 单次 Feature 请求允许的最长超时（客户端可再设更短的值）。 */
export const MAX_FEATURE_TIMEOUT_MS = 120_000

/** 所有 Feature 请求的线上形状（root 由客户端给，宿主校验）。 */
export interface LanguageFeatureRequestInput {
  readonly root: string
  readonly sessionId?: string
  readonly feature: string
  readonly version?: number
  readonly languageId: string
  readonly request: unknown
  /** 可选：编辑器当前文档 overlay `{ uri, text, version? }`（按不可信数据校验）。 */
  readonly document?: unknown
  readonly timeoutMs?: number
}

/** WorkspaceEdit 请求的公共范围。 */
export interface WorkspaceEditScopeInput {
  readonly root: string
  readonly sessionId?: string
}

/** 预览请求。 */
export interface PreviewWorkspaceEditInput extends WorkspaceEditScopeInput {
  readonly edit: unknown
}

/** 应用请求。 */
export interface ApplyWorkspaceEditInput extends WorkspaceEditScopeInput {
  readonly edit: unknown
}

/** 回滚请求。 */
export interface RevertWorkspaceEditInput extends WorkspaceEditScopeInput {
  readonly token: string
}

/** 宿主注入的 `workspace/executeCommand` 执行器入参（root 已经过白名单校验）。 */
export interface ExecuteServerCommandInput {
  readonly root: string
  readonly providerId: string
  readonly languageId: string
  readonly command: string
  readonly args: readonly unknown[]
  readonly signal?: AbortSignal
}

/** 执行器结果：服务端原始返回值 + 命令期间经 `workspace/applyEdit` 应用的预览。 */
export interface ExecuteServerCommandValue {
  readonly result: unknown
  readonly appliedEdits: readonly WorkspaceEditPreview[]
}

/** 路由请求体（字段按不可信输入校验）。 */
export interface LanguageExecuteCommandInput {
  readonly root: string
  readonly sessionId?: string
  readonly languageId: string
  readonly providerId: string
  readonly command: string
  readonly arguments?: unknown
  readonly timeoutMs?: number
}

/** 命令端点结果。 */
export type EndpointExecuteCommandResult =
  | { readonly ok: true; readonly value: unknown; readonly appliedEdits: readonly WorkspaceEditPreview[] }
  | { readonly ok: false; readonly failure: { readonly code: string; readonly message: string } }

/** 端点 → 宿主注入的扩展操作执行器入参。 */
export interface ExecuteServerOperationInput {
  readonly root: string
  readonly providerId: string
  readonly languageId: string
  readonly operation: string
  readonly input: Readonly<Record<string, unknown>>
}

/** 扩展操作路由请求体。 */
export interface LanguageServerOperationRequestInput {
  readonly root: string
  readonly sessionId?: string
  readonly languageId: string
  readonly providerId: string
  readonly operation: string
  readonly input?: unknown
}

/** 扩展操作端点结果。 */
export type EndpointServerOperationResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly failure: { readonly code: string; readonly message: string } }

/** 应用成功的结果（不下发 journal，减少线上体积；回滚由 token 完成）。 */
export type EndpointApplyWorkspaceEditResult =
  | { readonly ok: true; readonly token: string; readonly preview: WorkspaceEditPreview }
  | { readonly ok: false; readonly issues: readonly WorkspaceEditIssue[]; readonly rolledBack?: boolean }

/** 回滚结果。 */
export interface EndpointRevertWorkspaceEditResult {
  readonly ok: boolean
  readonly issues: readonly WorkspaceEditIssue[]
}

/** 端点失败时返回的 FeatureResult（feature 可能是未通过校验的原始字符串）。 */
export type EndpointFeatureResult =
  | Extract<FeatureResult, { readonly ok: true }>
  | { readonly ok: false; readonly feature: string; readonly failure: ProviderFailure }

/** 会话 / 工作区的最小结构面（只用于挑允许的根）。 */
export interface SessionStoreLike {
  get?(id: string): { readonly header?: { readonly cwd?: unknown } } | undefined
  list?(): readonly { readonly header?: { readonly cwd?: unknown } }[]
}

/** 端点构造选项。 */
export interface LanguageFeatureEndpointOptions {
  /** 语言平台；缺席 / 返回 undefined 时所有 Feature 请求返回可读失败。 */
  readonly platform?: LanguagePlatform | (() => LanguagePlatform | undefined)
  /** 工作区根白名单（每次请求现算；结果会再次 realpath 规范化）。省略 = 只做根合法性校验（仅供单测）。 */
  readonly allowedRoots?: (input: {
    readonly root: string
    readonly sessionId?: string
  }) => readonly string[] | Promise<readonly string[]>
  /** host 工厂（默认真实 Node host；测试可注入内存 host）。 */
  readonly hostFactory?: (root: string) => WorkspaceEditHost
  /** 每根一个网关的缓存上限。 */
  readonly maxGateways?: number
  /** 宿主注入的 `workspace/executeCommand` 执行器（省略 = 端点回可读 unsupported）。 */
  readonly executeCommand?: (input: ExecuteServerCommandInput) => Promise<ExecuteServerCommandValue>
  /** 宿主注入的 provider 扩展操作执行器（省略 = 端点回可读 unsupported）。 */
  readonly serverOperation?: (input: ExecuteServerOperationInput) => Promise<unknown>
}

/** 从路由选项里拿到的 webServer 最小面。 */
export interface WebServerRouteLike {
  readonly host?: string | undefined
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

const DEFAULT_GATEWAY_CACHE_MAX = 16

/** 把任意异常转成可读文本（不回传栈）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 规范化 payload 里的 root（不信任客户端）：必须是绝对路径且不含 `..` 段。 */
function rootSyntaxProblem(root: unknown): string | undefined {
  if (typeof root !== 'string' || root.trim() === '') return 'root must be a non-empty absolute path'
  const value = root.trim()
  if (!isAbsolute(value)) return `workspace root "${value}" must be an absolute path`
  if (value.replaceAll('\\', '/').split('/').includes('..')) {
    return `workspace root "${value}" must not contain ".." segments`
  }
  return undefined
}

/** 把已存在的目录根规范成 realpath；失败返回可读原因。 */
async function canonicalDirectory(raw: string): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string }> {
  let info
  try {
    info = await stat(raw)
  } catch {
    return { ok: false, message: `workspace root "${raw}" does not exist` }
  }
  if (!info.isDirectory()) return { ok: false, message: `workspace root "${raw}" is not a directory` }
  try {
    return { ok: true, root: await realpath(raw) }
  } catch (error) {
    return { ok: false, message: `workspace root "${raw}" cannot be resolved: ${messageOf(error)}` }
  }
}

/** 候选路径是否在根内（用规范化后的绝对路径做词法包含判定）。 */
function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 把一个工作区相对 URI 拆成安全段；非法返回 undefined。 */
function uriSegments(uri: unknown): readonly string[] | undefined {
  if (workspaceUriProblem(uri) !== undefined) return undefined
  return (uri as string).split('/')
}

/**
 * 校验 URI 并确认目标在根内（不跟随末段软链接）。
 *
 * 返回的绝对路径的父目录已经过 realpath 校验；末段只是干净的单段名。
 * 目标可以不存在（创建 / 改名的目标）。
 */
async function entryInsideRoot(root: string, uri: unknown): Promise<{ readonly path: string; readonly uri: string } | undefined> {
  const segments = uriSegments(uri)
  if (segments === undefined) return undefined
  const path = resolve(root, ...segments)
  if (!within(root, path)) return undefined
  /*
   * 找到最近一个**已存在**的祖先并 realpath 它，再把剩余段（已由
   * `uriSegments` 保证是干净的单段名）拼回去。创建 / rename 的目标可能位于还
   * 没建出来的目录里（`generated/new.txt`），此时不能要求父目录存在；真正写盘
   * 前 `createFile` / `rename` 还会在 mkdir 之后再次 realpath 校验父目录，避免
   * 中途出现的软链接把写操作带出根外。
   */
  let probe = dirname(path)
  const remaining: string[] = [basename(path)]
  for (;;) {
    try {
      const real = await realpath(probe)
      if (!within(root, real)) return undefined
      return { path: join(real, ...remaining), uri: uri as string }
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return undefined
      remaining.unshift(basename(probe))
      probe = parent
    }
  }
}

/** 已存在目标（跟随根内软链接）的绝对路径；越界 / 不存在返回 undefined。 */
async function existingInsideRoot(root: string, uri: unknown): Promise<string | undefined> {
  const entry = await entryInsideRoot(root, uri)
  if (entry === undefined) return undefined
  try {
    const real = await realpath(entry.path)
    return within(root, real) ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * 真实 Node WorkspaceEditHost。
 *
 * 根必须已经是 realpath 规范目录（端点传入）。所有文件操作都先验证 URI 与
 * 根内位置：读 / 写跟随根内软链接但目标必须仍在根内；删除 / 改名不跟随末段
 * 软链接（删的是链接本身），父目录仍必须在根内。
 */
export function createNodeWorkspaceEditHost(root: string): WorkspaceEditHost {
  const failOutside = (uri: unknown): never => {
    throw new Error(`workspace edit target "${String(uri)}" is invalid or escapes the workspace root`)
  }
  return {
    async readFile(uri: string): Promise<string | undefined> {
      const target = await existingInsideRoot(root, uri)
      if (target === undefined) return undefined
      try {
        return await readFile(target, 'utf8')
      } catch {
        return undefined
      }
    },
    async exists(uri: string): Promise<boolean> {
      const target = await existingInsideRoot(root, uri)
      if (target !== undefined) return true
      // 悬空软链接：lstat 能看到它，但它不能被当作普通可写目标。
      const entry = await entryInsideRoot(root, uri)
      if (entry === undefined) return false
      try {
        await lstat(entry.path)
        return true
      } catch {
        return false
      }
    },
    async writeFile(uri: string, content: string): Promise<void> {
      const target = await existingInsideRoot(root, uri)
      if (target === undefined) failOutside(uri)
      await writeFile(target as string, content, 'utf8')
    },
    async deleteFile(uri: string, recursive?: boolean): Promise<void> {
      const entry = await entryInsideRoot(root, uri)
      if (entry === undefined) failOutside(uri)
      const info = await lstat((entry as { path: string }).path)
      if (info.isDirectory()) {
        if (recursive === true) await rm((entry as { path: string }).path, { recursive: true, force: false })
        else await rm((entry as { path: string }).path, { recursive: false, force: false })
      } else {
        await unlink((entry as { path: string }).path)
      }
    },
    async rename(oldUri: string, newUri: string, overwrite?: boolean): Promise<void> {
      const from = await entryInsideRoot(root, oldUri)
      const to = await entryInsideRoot(root, newUri)
      if (from === undefined || to === undefined) failOutside(to === undefined ? newUri : oldUri)
      const fromPath = (from as { path: string }).path
      const toPath = (to as { path: string }).path
      try {
        await lstat(fromPath)
      } catch {
        throw new Error(`workspace edit rename source "${String(oldUri)}" does not exist`)
      }
      if (fromPath === toPath) return
      // 目标父目录不存在时按需建（共享模型允许 rename 到新目录）。
      try {
        await mkdir(dirname(toPath), { recursive: true })
      } catch (error) {
        throw new Error(`cannot create rename target directory: ${messageOf(error)}`)
      }
      const parentReal = await realpath(dirname(toPath))
      if (!within(root, parentReal)) failOutside(newUri)
      const targetPath = join(parentReal, basename(toPath))
      if (overwrite !== true) {
        try {
          await lstat(targetPath)
          throw new Error(`rename target "${String(newUri)}" already exists`)
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('already exists')) {
            // ENOENT：目标不存在，继续。
          } else {
            throw error
          }
        }
      } else {
        // overwrite：删掉旧目标（不跟随末段软链接）。
        try {
          const old = await lstat(targetPath)
          if (old.isDirectory()) await rm(targetPath, { recursive: true, force: true })
          else await unlink(targetPath)
        } catch {
          // 目标不存在。
        }
      }
      await rename(fromPath, targetPath)
    },
    async createFile(uri: string, overwrite?: boolean): Promise<void> {
      const entry = await entryInsideRoot(root, uri)
      if (entry === undefined) failOutside(uri)
      const path = (entry as { path: string }).path
      const parent = dirname(path)
      if (!within(root, parent)) failOutside(uri)
      await mkdir(parent, { recursive: true })
      const parentReal = await realpath(parent)
      if (!within(root, parentReal)) failOutside(uri)
      const target = join(parentReal, basename(path))
      let exists = true
      try {
        await lstat(target)
      } catch {
        exists = false
      }
      if (exists) {
        if (overwrite !== true) throw new Error(`workspace edit create target "${String(uri)}" already exists`)
        const real = await realpath(target)
        if (!within(root, real)) failOutside(uri)
        const info = await lstat(target)
        if (info.isDirectory()) throw new Error(`workspace edit create target "${String(uri)}" is a directory`)
        await writeFile(real, '', 'utf8')
        return
      }
      await writeFile(target, '', { encoding: 'utf8', flag: 'wx' })
    },
  }
}

/** 仅保留可 JSON 序列化的 failure 字段（去掉 cause / 栈）。 */
export function serializeProviderFailure(failure: ProviderFailure): ProviderFailure {
  const out: { -readonly [K in keyof ProviderFailure]: ProviderFailure[K] } = {
    domain: failure.domain,
    code: failure.code,
    message: failure.message,
  }
  if (typeof failure.providerId === 'string') out.providerId = failure.providerId
  if (typeof failure.logTail === 'string') out.logTail = failure.logTail
  return out
}

/**
 * 从会话存储 + 服务自身根推出本次请求允许的工作区根（原始路径，端点会再
 * realpath 规范化）。给定 sessionId 时只允许那个会话的 cwd；不给时允许全部
 * live 会话 + 平台根 `process.cwd()`。
 */
export function workspaceRootsForRequest(
  sessions: SessionStoreLike | undefined,
  sessionId?: string,
  platformRoot: string = process.cwd(),
): string[] {
  const roots: string[] = []
  if (sessions !== undefined) {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const cwd = typeof sessions.get === 'function' ? sessions.get(sessionId)?.header?.cwd : undefined
      if (typeof cwd === 'string' && cwd !== '') roots.push(cwd)
    } else if (typeof sessions.list === 'function') {
      for (const session of sessions.list()) {
        const cwd = session?.header?.cwd
        if (typeof cwd === 'string' && cwd !== '') roots.push(cwd)
      }
    }
  }
  roots.push(platformRoot)
  return roots
}

interface PreviewFailure {
  readonly ok: false
  readonly issues: readonly WorkspaceEditIssue[]
}

/**
 * 宿主 Feature / WorkspaceEdit 核心端点（不依赖 Cordis / HTTP，便于单测）。
 *
 * 所有公开方法都不抛：输入非法、根越界、平台缺席、host 写盘失败都返回可读的
 * `{ ok:false, ... }`。
 */
export class LanguageFeatureEndpoint {
  private readonly platform: LanguagePlatform | (() => LanguagePlatform | undefined) | undefined
  private readonly allowedRoots: LanguageFeatureEndpointOptions['allowedRoots']
  private readonly hostFactory: (root: string) => WorkspaceEditHost
  private readonly maxGateways: number
  private readonly executeCommandHandler: LanguageFeatureEndpointOptions['executeCommand']
  private readonly serverOperationHandler: LanguageFeatureEndpointOptions['serverOperation']
  private readonly gateways = new Map<string, WorkspaceEditGateway>()

  constructor(options: LanguageFeatureEndpointOptions = {}) {
    this.platform = options.platform
    this.allowedRoots = options.allowedRoots
    this.hostFactory = options.hostFactory ?? createNodeWorkspaceEditHost
    this.maxGateways = Math.max(1, options.maxGateways ?? DEFAULT_GATEWAY_CACHE_MAX)
    this.executeCommandHandler = options.executeCommand
    this.serverOperationHandler = options.serverOperation
  }

  /** 规范化并校验工作区根；失败返回可读原因。 */
  private async resolveRoot(
    root: unknown,
    sessionId?: unknown,
  ): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly code: string; readonly message: string }> {
    const syntax = rootSyntaxProblem(root)
    if (syntax !== undefined) return { ok: false, code: 'invalid-root', message: syntax }
    const canonical = await canonicalDirectory((root as string).trim())
    if (!canonical.ok) return { ok: false, code: 'invalid-root', message: canonical.message }
    if (this.allowedRoots !== undefined) {
      let allowed: readonly string[]
      try {
        allowed = await this.allowedRoots({
          root: canonical.root,
          ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
        })
      } catch (error) {
        return {
          ok: false,
          code: 'permission-denied',
          message: `cannot determine allowed workspace roots: ${messageOf(error)}`,
        }
      }
      let matched = false
      for (const candidate of allowed) {
        if (typeof candidate !== 'string' || candidate.trim() === '') continue
        const other = await canonicalDirectory(candidate.trim())
        if (other.ok && other.root === canonical.root) {
          matched = true
          break
        }
      }
      if (!matched) {
        return {
          ok: false,
          code: 'permission-denied',
          message: `workspace root "${canonical.root}" is not an allowed workspace`,
        }
      }
    }
    return canonical
  }

  /**
   * 校验并规范化工作区根（与 Feature / WorkspaceEdit 请求共用同一白名单与错误码）。
   *
   * 供宿主侧只读入口（如语言 Agent 诊断扫描）复用：不触发任何 provider 调用；
   * 失败时返回可读 `{ ok:false, code, message }`。省略 `allowedRoots` 时只做根合法性校验。
   */
  async validateRoot(
    root: unknown,
    sessionId?: unknown,
  ): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly code: string; readonly message: string }> {
    return this.resolveRoot(root, sessionId)
  }

  /** 取（或创建）某个规范化根的门关；LRU 淘汰只影响 token 记录，不影响文件。 */
  getGateway(root: string): WorkspaceEditGateway {
    const hit = this.gateways.get(root)
    if (hit !== undefined) {
      this.gateways.delete(root)
      this.gateways.set(root, hit)
      return hit
    }
    const gateway = new WorkspaceEditGateway(this.hostFactory(root))
    this.gateways.set(root, gateway)
    while (this.gateways.size > this.maxGateways) {
      const oldest = this.gateways.keys().next()
      if (oldest.done === true) break
      this.gateways.delete(oldest.value)
    }
    return gateway
  }

  /** 当前缓存的根网关数量（生命周期测试用）。 */
  gatewayCount(): number {
    return this.gateways.size
  }

  /** 丢弃全部网关与 apply journal（插件卸载时调用）。 */
  dispose(): void {
    this.gateways.clear()
  }

  /** 取语言平台；缺席返回 undefined。 */
  private platformOf(): LanguagePlatform | undefined {
    const value = typeof this.platform === 'function' ? this.platform() : this.platform
    return value
  }

  /**
   * 通用 v2 Feature 请求。
   *
   * @param input - 客户端给的根 / feature / 请求 DTO（按不可信数据校验）。
   * @returns FeatureResult（失败时 `ok:false, failure`；从不抛）。
   */
  async requestFeature(input: LanguageFeatureRequestInput): Promise<EndpointFeatureResult> {
    const rawFeature = typeof input?.feature === 'string' ? input.feature : ''
    const failed = (feature: string, failure: ProviderFailure): EndpointFeatureResult => ({
      ok: false,
      feature,
      failure: serializeProviderFailure(failure),
    })
    try {
      const root = await this.resolveRoot(input?.root, input?.sessionId)
      if (!root.ok) return failed(rawFeature, { domain: 'feature', code: root.code, message: root.message })
      if (!isFeatureId(rawFeature)) {
        return failed(rawFeature, {
          domain: 'feature',
          code: 'invalid-request',
          message: `feature "${rawFeature}" is not in the feature catalog`,
        })
      }
      const feature: FeatureId = rawFeature
      if (typeof input.languageId !== 'string' || input.languageId.trim() === '') {
        return failed(feature, {
          domain: 'feature',
          code: 'invalid-request',
          message: 'languageId must be a non-empty string',
        })
      }
      if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1)) {
        return failed(feature, {
          domain: 'feature',
          code: 'invalid-request',
          message: 'version must be a positive integer',
        })
      }
      if (
        input.timeoutMs !== undefined &&
        (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs < 0)
      ) {
        return failed(feature, {
          domain: 'feature',
          code: 'invalid-request',
          message: 'timeoutMs must be a non-negative finite number',
        })
      }
      const documentProblem = validateFeatureDocument(input.document, input.request)
      if (documentProblem !== undefined) {
        return failed(feature, {
          domain: 'feature',
          code: 'invalid-request',
          message: documentProblem,
        })
      }
      const platform = this.platformOf()
      if (platform === undefined) {
        return failed(feature, {
          domain: 'feature',
          code: 'unsupported',
          message: 'language platform is not available in this host',
        })
      }
      const timeoutMs =
        input.timeoutMs === undefined ? undefined : Math.min(Math.floor(input.timeoutMs), MAX_FEATURE_TIMEOUT_MS)
      const result = await platform.requestFeature({
        root: root.root,
        feature,
        ...(input.version === undefined ? {} : { version: input.version }),
        languageId: input.languageId,
        request: input.request as FeatureRequest<FeatureId>,
        ...(input.document === undefined ? {} : { document: input.document as LanguageFeatureDocument }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      if (!result.ok) return failed(result.feature, result.failure)
      const out: Extract<EndpointFeatureResult, { readonly ok: true }> = {
        ok: true,
        feature: result.feature,
        strategy: result.strategy,
        providers: result.providers,
        value: result.value,
        ...(result.byProvider === undefined ? {} : { byProvider: result.byProvider }),
      }
      return out
    } catch (error) {
      return failed(rawFeature, {
        domain: 'feature',
        code: 'provider-failed',
        message: `language feature request failed: ${messageOf(error)}`,
      })
    }
  }

  /**
   * 执行语言服务声明的 `workspace/executeCommand`。
   *
   * 与 Feature / WorkspaceEdit 共用同一套根白名单；providerId / languageId / command
   * 必填，arguments 缺省为空数组（必须是数组）。失败统一为可读 `{ok:false, failure}`，
   * 不回传异常栈。
   */
  async executeCommand(input: LanguageExecuteCommandInput): Promise<EndpointExecuteCommandResult> {
    const failed = (code: string, message: string): EndpointExecuteCommandResult => ({
      ok: false,
      failure: { code, message },
    })
    try {
      const root = await this.resolveRoot(input?.root, input?.sessionId)
      if (!root.ok) return failed(root.code, root.message)
      if (typeof input.providerId !== 'string' || input.providerId.trim() === '') {
        return failed('invalid-request', 'providerId must be a non-empty string')
      }
      if (typeof input.languageId !== 'string' || input.languageId.trim() === '') {
        return failed('invalid-request', 'languageId must be a non-empty string')
      }
      if (typeof input.command !== 'string' || input.command.trim() === '') {
        return failed('invalid-request', 'command must be a non-empty string')
      }
      let args: readonly unknown[] = []
      if (input.arguments !== undefined) {
        if (!Array.isArray(input.arguments)) return failed('invalid-request', 'arguments must be an array')
        args = input.arguments
      }
      if (this.executeCommandHandler === undefined) {
        return failed('unsupported', 'workspace/executeCommand is not available on this host')
      }
      const value = await this.executeCommandHandler({
        root: root.root,
        providerId: input.providerId,
        languageId: input.languageId,
        command: input.command,
        args,
      })
      return { ok: true, value: value.result, appliedEdits: value.appliedEdits }
    } catch (error) {
      return failed('provider-failed', messageOf(error))
    }
  }

  /**
   * 执行 provider 声明的编辑器扩展操作（例如需要表单输入的 Change Signature）。
   *
   * 根白名单、必填字段与 input 形状校验同 executeCommand；provider 是否声明了该
   * 操作由引擎（provider.operations）判定，端点不认具体语言。
   */
  async serverOperation(input: LanguageServerOperationRequestInput): Promise<EndpointServerOperationResult> {
    const failed = (code: string, message: string): EndpointServerOperationResult => ({
      ok: false,
      failure: { code, message },
    })
    try {
      const root = await this.resolveRoot(input?.root, input?.sessionId)
      if (!root.ok) return failed(root.code, root.message)
      if (typeof input.providerId !== 'string' || input.providerId.trim() === '') {
        return failed('invalid-request', 'providerId must be a non-empty string')
      }
      if (typeof input.languageId !== 'string' || input.languageId.trim() === '') {
        return failed('invalid-request', 'languageId must be a non-empty string')
      }
      if (typeof input.operation !== 'string' || input.operation.trim() === '') {
        return failed('invalid-request', 'operation must be a non-empty string')
      }
      if (input.input !== undefined && !isRecord(input.input)) {
        return failed('invalid-request', 'input must be an object')
      }
      if (this.serverOperationHandler === undefined) {
        return failed('unsupported', 'provider operations are not available on this host')
      }
      const value = await this.serverOperationHandler({
        root: root.root,
        providerId: input.providerId,
        languageId: input.languageId,
        operation: input.operation,
        input: input.input === undefined ? {} : input.input,
      })
      return { ok: true, value }
    } catch (error) {
      return failed('provider-failed', messageOf(error))
    }
  }

  private async gatewayFor(
    input: WorkspaceEditScopeInput,
  ): Promise<{ readonly ok: true; readonly root: string; readonly gateway: WorkspaceEditGateway } | PreviewFailure> {
    const root = await this.resolveRoot(input?.root, input?.sessionId)
    if (!root.ok) {
      return { ok: false, issues: [{ code: root.code, message: root.message }] }
    }
    return { ok: true, root: root.root, gateway: this.getGateway(root.root) }
  }

  private static editIssues(edit: unknown): { readonly ok: true; readonly edit: WorkspaceEdit } | PreviewFailure {
    const issues = validateWorkspaceEdit(edit as WorkspaceEdit)
    if (issues.length > 0) return { ok: false, issues }
    return { ok: true, edit: edit as WorkspaceEdit }
  }

  /** 预览 WorkspaceEdit（不写盘）；结构 / 根 / 冲突问题都在 `issues` 里。 */
  async previewWorkspaceEdit(input: PreviewWorkspaceEditInput): Promise<WorkspaceEditPreview> {
    try {
      const scope = await this.gatewayFor(input)
      if (!scope.ok) return { ok: false, issues: scope.issues, files: [], affected: [] }
      const validated = LanguageFeatureEndpoint.editIssues(input.edit)
      if (!validated.ok) return { ok: false, issues: validated.issues, files: [], affected: [] }
      return await scope.gateway.preview(validated.edit)
    } catch (error) {
      return {
        ok: false,
        issues: [{ code: 'preview-failed', message: messageOf(error) }],
        files: [],
        affected: [],
      }
    }
  }

  /** 原子应用 WorkspaceEdit；成功返回 token 与预览，冲突整体拒绝。 */
  async applyWorkspaceEdit(input: ApplyWorkspaceEditInput): Promise<EndpointApplyWorkspaceEditResult> {
    try {
      const scope = await this.gatewayFor(input)
      if (!scope.ok) return { ok: false, issues: scope.issues }
      const validated = LanguageFeatureEndpoint.editIssues(input.edit)
      if (!validated.ok) return { ok: false, issues: validated.issues }
      const result = await scope.gateway.apply(validated.edit)
      if (!result.ok) {
        return {
          ok: false,
          issues: result.issues,
          ...(result.rolledBack === undefined ? {} : { rolledBack: result.rolledBack }),
        }
      }
      return { ok: true, token: result.token, preview: result.preview }
    } catch (error) {
      return { ok: false, issues: [{ code: 'apply-failed', message: messageOf(error) }] }
    }
  }

  /** 按 apply token 回滚；未知 / 已用 token 返回 `unknown-token`。 */
  async revertWorkspaceEdit(input: RevertWorkspaceEditInput): Promise<EndpointRevertWorkspaceEditResult> {
    try {
      const root = await this.resolveRoot(input?.root, input?.sessionId)
      if (!root.ok) return { ok: false, issues: [{ code: root.code, message: root.message }] }
      if (typeof input.token !== 'string' || input.token === '') {
        return {
          ok: false,
          issues: [{ code: 'invalid-request', message: 'revert needs a non-empty token' }],
        }
      }
      const gateway = this.getGateway(root.root)
      return await gateway.revert(input.token)
    } catch (error) {
      return { ok: false, issues: [{ code: 'revert-failed', message: messageOf(error) }] }
    }
  }
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/**
 * Host 头是否是回环（或宿主显式绑定所有网卡）；挡 DNS rebinding。
 * 导出给同一插件内的其它 HTTP 端点（如 W4 设置端点）共用同一围栏口径。
 */
export function hostTrusted(req: IncomingMessage, host: string | undefined): boolean {
  const header = req.headers.host
  if (typeof header !== 'string' || header === '') return false
  const hostname = header.startsWith('[')
    ? (header.slice(0, header.indexOf(']') + 1) || header)
    : (header.split(':')[0] ?? header)
  if (LOOPBACK_HOSTS.has(hostname)) return true
  return host === '0.0.0.0'
}

/** 写 JSON 响应（`no-store` + `nosniff`）。 */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

export interface BodyResult {
  readonly ok: true
  readonly value: unknown
}

/** 限长读取 JSON 请求体；失败时已写响应并返回 undefined。 */
export async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<BodyResult | undefined> {
  let size = 0
  const chunks: Buffer[] = []
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string)
      size += buffer.length
      if (size > MAX_LANGUAGE_ENDPOINT_BODY_BYTES) {
        sendJson(res, 413, { ok: false, error: 'request body too large' })
        return undefined
      }
      chunks.push(buffer)
    }
  } catch {
    sendJson(res, 400, { ok: false, error: 'cannot read request body' })
    return undefined
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') {
    sendJson(res, 400, { ok: false, error: 'empty request body' })
    return undefined
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
    return undefined
  }
}

/**
 * 路由共同围栏：回环 Host、POST、非跨站、JSON content-type。
 * 导出给同一插件内的其它 POST 端点（如 W4 设置端点）复用。
 */
export function gateRoute(req: IncomingMessage, res: ServerResponse, host: string | undefined): boolean {
  if (!hostTrusted(req, host)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return false
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { ok: false, error: 'cross-site requests are not allowed' })
    return false
  }
  const contentType = req.headers['content-type']
  if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return false
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 注册 v2 Feature / WorkspaceEdit 路由。
 *
 * 路由不显式声明 `auth`，沿用宿主默认的 `'required'`（与 files 的浏览器路由一致）。
 * 返回卸载函数：插件卸载时把两条路由都摘掉。
 *
 * @param webServer - 宿主 webServer（或测试替身）。
 * @param endpoint - 核心端点。
 * @returns 卸载函数。
 */
export function registerLanguageFeatureRoutes(
  webServer: WebServerRouteLike,
  endpoint: LanguageFeatureEndpoint,
): () => void {
  const disposers: (() => void)[] = []

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_FEATURE_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
            return
          }
          const result = await endpoint.requestFeature(body.value as unknown as LanguageFeatureRequestInput)
          sendJson(res, 200, result)
        })().catch(() => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
          else res.end()
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_WORKSPACE_EDIT_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
            return
          }
          const payload = body.value
          const action = payload.action
          if (action === 'preview') {
            sendJson(
              res,
              200,
              await endpoint.previewWorkspaceEdit({
                root: payload.root as string,
                ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
                edit: payload.edit,
              }),
            )
            return
          }
          if (action === 'apply') {
            sendJson(
              res,
              200,
              await endpoint.applyWorkspaceEdit({
                root: payload.root as string,
                ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
                edit: payload.edit,
              }),
            )
            return
          }
          if (action === 'revert') {
            sendJson(
              res,
              200,
              await endpoint.revertWorkspaceEdit({
                root: payload.root as string,
                ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
                token: typeof payload.token === 'string' ? payload.token : '',
              }),
            )
            return
          }
          sendJson(res, 400, { ok: false, error: 'unknown workspace edit action' })
        })().catch(() => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
          else res.end()
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_EXECUTE_COMMAND_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
            return
          }
          const payload = body.value
          const result = await endpoint.executeCommand({
            root: payload.root as string,
            ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
            languageId: payload.languageId as string,
            providerId: payload.providerId as string,
            command: payload.command as string,
            ...(payload.arguments === undefined ? {} : { arguments: payload.arguments }),
          })
          sendJson(res, 200, result)
        })().catch(() => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
          else res.end()
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_SERVER_OPERATION_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
            return
          }
          const payload = body.value
          const result = await endpoint.serverOperation({
            root: payload.root as string,
            ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
            languageId: payload.languageId as string,
            providerId: payload.providerId as string,
            operation: payload.operation as string,
            ...(payload.input === undefined ? {} : { input: payload.input }),
          })
          sendJson(res, 200, result)
        })().catch(() => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
          else res.end()
        })
      },
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载期间的重复摘除不应影响其它清理。
      }
    }
  }
}
