/**
 * `ctx.devtoolsFiles` —— 本组件的**写**面。
 *
 * ## 为什么读不在这里
 *
 * 宿主已经有 `ctx.workspaceFiles`（`dsh-api-workspace-files`）：列目录、按行
 * 分页读、按窗口读字节、stat、目录 watch —— 全都实现过，而且带
 * `maxEntries` / `maxBytes` / `maxLines` 这些上限。我们**不重写**，客户端
 * 直接调那个 Remote 命名空间。
 *
 * 那个服务是**只读**的（"this service exposes no mutations"），所以写这一半
 * 归我们。
 *
 * ## 为什么写走 Remote 而不是 HTTP 路由
 *
 * 参考实现自己写了 `POST /write` + 一套 `trust-fence` 来挡 DNS rebinding。
 * 我们不需要：Typert Remote 走的是网关自己的 Host/Origin 围栏，而
 * `@Remote` 的参数校验、错误码、取消都是白送的。自己开一条裸 HTTP 写路由
 * 只会**多**一个需要守的面。
 *
 * ## 原子性与版本守卫**不是我们实现的**
 *
 * `ctx.fs.writeText(target, content, intent, signal, policy)` 的后端契约里
 * 就写着"Atomic create or replace"，而 `intent` 的 `replaceIfVersion` 分支
 * 在**同一个临界区**里做版本比对 + 原子发布。人工编辑器写入固定使用
 * `workspace-write`（绑定本会话工作区），**不继承智能体会话的只读沙箱**；
 * Agent 的文件工具仍走自己的会话策略，不受这里影响。所以：
 *
 * - 我们不需要 tmp+rename（后端做了，而且它做得比我们对着 POSIX 假设更准）
 * - 我们不需要自己读 mtime 比时间戳（`FsVersion` 是高分辨率 stat 身份，
 *   比 mtime 强 —— 同一毫秒内的两次写入它能分开）
 * - 两个并发写不会都通过守卫（临界区在后端）
 *
 * 我们**只**负责三件后端不该管的事：**工作区围栏**（`guard.ts`）、
 * **人工编辑器的写入策略**（见 {@link editorWritePolicy}）和
 * **行尾还原**（编辑器是 LF，磁盘可能是 CRLF）。
 *
 * ## 参数名是线上契约
 *
 * 每个 `@Remote` 方法的第一个参数必须逐字叫 `workspaceFileScope` ——
 * 网关的 SRC 回退按名字命中 `dsh-api-workspace-files` 注册的 lookup，
 * 把线上的 session id 换成 `{ sessionId, workspaceRoot }`。改名即断链。
 * 后面的参数名同理（`prepareInvocation` 按描述符里的 `wire` 名装配实参）。
 */
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, Remote, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
// 纯类型导入：只为拉进 `ctx.fs` / `ctx.sessions` / `ctx.sandboxPolicy` 的模块增强。
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { oneShotText, pickModelRoute, sessionModelRoutesFromHost } from '@zhangzhian/dsh-ide-shared/llm'
import {
  FORCE_WRITE,
  HISTORY_MAX_SNAPSHOT_BYTES,
  INLINE_ASSIST_MAX_OUTPUT_TOKENS,
  INLINE_ASSIST_TIMEOUT_MS,
  OPS_MAX_PATHS,
  baseName,
  joinRelativePath,
  nameProblem,
  normalizeEol,
  splitRelativePath,
  type FilesCaps,
  type FilesEol,
  type FilesHistoryList,
  type FilesHistoryReason,
  type FilesHistoryRestoreResult,
  type FilesHistorySnapshot,
  type FilesInlineAssistRequest,
  type FilesInlineAssistResult,
  type FilesInlineAssistStatus,
  type FilesOpResult,
  type FilesRemoveFailure,
  type FilesRemoveResult,
  type FilesRootInfo,
  type FilesWriteResult,
} from './contract.js'
import type { FilesConfig } from './config.js'
import {
  applyEol,
  assertNotRoot,
  detectEol,
  entryPath,
  messageOf,
  resolveTarget,
  resolveWorkspace,
  type WorkspacePaths,
} from './guard.js'
import { HistoryStoreError, LocalHistoryStore } from './local-history.js'
import { declarationKeyOf } from './search/declaration-keys.js'
import { isDeclarationSource } from './search/declarations.js'
import type { DeclarationIndex, DeclarationIndexChange } from './search/declaration-index.js'
import {
  INLINE_ASSIST_DETAIL_MAX,
  buildInlineAssistPrompt,
  classifyInlineAssistError,
  inlineAssistMessage,
  normalizeInlineEditOutput,
  resolveInlineAssistBudget,
} from './inline-assist.js'

/** 一次写入请求的全部输入（内部用，避免方法签名太长）。 */
interface WriteRequest {
  readonly scope: WorkspaceFileScope
  readonly path: string
  readonly content: string
  /** `null` = 新建（要求目标不存在）；字符串 = 覆盖（要求版本一致）。 */
  readonly expectedVersion: string | null
  /** 这次写前旧版本记进本地历史时的原因；普通保存用 `save`。 */
  readonly historyReason?: FilesHistoryReason
}

/**
 * 写面服务。
 *
 * 只有四个方法，都是**变更**：读全在宿主的 `workspaceFiles` 里。
 */
export class DevtoolsFilesService extends TypertRemoteService {
  static inject = ['typert', 'fs', 'sandboxPolicy']

  /**
   * 变更操作的串行队列。
   *
   * `writeText` 不需要（后端临界区保证了守卫的原子性），但
   * "先 stat 再 rm" 这种两段式（`removeEntries` / `renameEntry`）需要：
   * 两个并发删除同一个目录，第二个会在 stat 和 rm 之间被抢占，报出难看的
   * ENOENT。串行化把它们排成队，语义就变成"第二个看到第一个的结果"。
   */
  private queue: Promise<unknown> = Promise.resolve()

  /** 生效配置（只有客户端要的那部分会通过 {@link effectiveConfig} 下发）。 */
  private readonly config: FilesConfig

  /** 本地历史存储（IDE 数据根下，按工作区/路径隔离）。 */
  private readonly history = new LocalHistoryStore()

  /**
   * @param ctx - 宿主上下文。
   * @param config - Loader 校验过的配置。
   */
  constructor(ctx: Context, config: FilesConfig) {
    super(ctx, 'devtoolsFiles', { namespace: 'devtoolsFiles' })
    this.config = config
  }

  // ─────────────────────────────── 配置 ───────────────────────────────

  /**
   * 下发客户端需要的那部分配置。
   *
   * 客户端在 `apply()` 里拉一次就够 —— 配置在插件生命周期内不变。
   * 这比把上限在两端各写一份常量安全：改一处就够，不会分叉。
   *
   * @returns 体积上限、预览开关与默认打开方式。
   */
  @Remote
  effectiveConfig(): FilesCaps {
    return {
      maxEditableBytes: this.config.maxEditableBytes,
      pageBytes: this.config.pageBytes,
      uploadMaxBytes: this.config.uploadMaxBytes,
      htmlPreview: this.config.htmlPreview,
      wordWrap: this.config.wordWrap,
      previewMode: this.config.previewMode,
    }
  }

  /**
   * 回传工作区根的绝对路径。
   *
   * 客户端拿它做三件事：给 `list` 拼根目录的线上路径、把相对路径拼成绝对路径、
   * 以及 `fileUrl()` 这类需要绝对路径的入口。**没有它文件树能显示但点不开** ——
   * 打开文件那条路要求根已知。
   *
   * @param workspaceFileScope - 网关按 session id 换出的工作区作用域。
   * @returns 规范化后的绝对根。
   * @throws {RemoteError} `devtools-files/io` 根不可访问时。
   */
  @Remote
  async workspaceRoot(workspaceFileScope: WorkspaceFileScope): Promise<FilesRootInfo> {
    const paths = await resolveWorkspace(this.ctx, workspaceFileScope)
    return { root: paths.rootPath }
  }

  // ───────────────────────────── Inline Assistant ─────────────────────────────

  /**
   * Inline Assistant 是否可用（工具栏据此禁用/提示）。
   *
   * @returns 配置开关与宿主是否挂载 `ctx.llm`。
   */
  @Remote
  inlineAssistStatus(): FilesInlineAssistStatus {
    return {
      enabled: this.config.inlineAssistEnabled !== false,
      available: this.ctx.get('llm') !== undefined,
    }
  }

  /**
   * 针对编辑器选区生成一次替换文本（不写盘）。
   *
   * 模型只在本机 Host 调用：`ctx.llm` 走「配置 → 会话 → 部署默认」路由，消费
   * `stream` 的文本增量与终态。无模型 / 无路由 / 取消 / 超时 / 模型错误 / 空结果 /
   * 截断 / 选区超预算都返回带 `code` 的结构化失败，**不抛到 Remote 层，也不谎报成功**。
   * 路径仍走工作区围栏；非法路径/越界与其它写方法一样抛 `RemoteError`。
   *
   * @param workspaceFileScope - 网关按 session id 换出的工作区作用域。
   * @param path - 工作区相对路径（只做围栏校验，正文用请求里的编辑器快照）。
   * @param request - 指令、文档快照与选区。
   * @param signal - 调用方取消（网关绑定）。
   * @returns 成功时含 `replacement`，失败时含可读失败码。
   * @throws {RemoteError} 路径非法 / 越界 / 工作区根不可访问。
   */
  @Remote
  async inlineAssist(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    request: FilesInlineAssistRequest,
    signal?: AbortSignal,
  ): Promise<FilesInlineAssistResult> {
    if (this.config.inlineAssistEnabled === false) {
      return { ok: false, code: 'disabled', message: inlineAssistMessage('disabled') }
    }
    if (typeof path !== 'string') {
      throw new RemoteError('devtools-files/invalid-path', '非法路径：路径必须是字符串', {
        path: String(path),
        reason: '路径必须是字符串',
      })
    }
    const paths = await resolveWorkspace(this.ctx, workspaceFileScope)
    assertNotRoot(path)
    await resolveTarget(this.ctx, paths, path)

    if (typeof request !== 'object' || request === null) {
      return { ok: false, code: 'invalid-input', message: inlineAssistMessage('invalid-input') }
    }

    const llm = this.ctx.get('llm')
    if (llm === undefined) {
      return {
        ok: false,
        code: 'no-model',
        message: inlineAssistMessage('no-model'),
        detail: 'The host has no ctx.llm mounted',
      }
    }

    const routes = sessionModelRoutesFromHost(this.ctx, workspaceFileScope.sessionId)
    const picked = pickModelRoute({
      configured: {
        provider: this.config.inlineAssistProvider ?? '',
        model: this.config.inlineAssistModel ?? '',
        reasoningEffort: this.config.inlineAssistReasoningEffort ?? '',
      },
      session: routes.session,
      fallback: routes.fallback,
    })
    if (picked === undefined) {
      return {
        ok: false,
        code: 'no-route',
        message: inlineAssistMessage('no-route'),
        detail:
          'No provider/model is configured for Inline Assistant and the current session has no model selected.',
      }
    }
    const route = picked.route
    const routeSource = picked.source
    const aborted = (): boolean => (signal as AbortSignal | undefined)?.aborted === true
    if (aborted()) {
      return { ok: false, code: 'canceled', message: inlineAssistMessage('canceled'), route, routeSource }
    }

    const budgetBytes = await resolveInlineAssistBudget(llm, route, signal)
    if (aborted()) {
      return { ok: false, code: 'canceled', message: inlineAssistMessage('canceled'), route, routeSource }
    }
    const built = buildInlineAssistPrompt({
      instruction: request.instruction,
      document: request.document,
      selection: request.selection,
      path,
      languageId: request.languageId,
      budgetBytes,
      documentMaxBytes: this.config.maxEditableBytes,
    })
    if (!built.ok) {
      return { ok: false, code: built.code, message: built.message, route, routeSource }
    }

    try {
      const raw = await oneShotText({
        llm,
        route,
        prompt: built.prompt,
        sessionId: workspaceFileScope.sessionId,
        signal,
        timeoutMs: INLINE_ASSIST_TIMEOUT_MS,
        maxTokens: INLINE_ASSIST_MAX_OUTPUT_TOKENS,
      })
      if (raw.partial) {
        return {
          ok: false,
          code: 'truncated-output',
          message: inlineAssistMessage('truncated-output'),
          detail: raw.text.slice(0, INLINE_ASSIST_DETAIL_MAX),
          route,
          routeSource,
        }
      }
      const replacement = normalizeInlineEditOutput(raw.text, {
        targetEndsWithNewline: built.selectedText.endsWith('\n'),
      })
      if (replacement.trim() === '') {
        return {
          ok: false,
          code: 'empty-output',
          message: inlineAssistMessage('empty-output'),
          detail: raw.text.slice(0, INLINE_ASSIST_DETAIL_MAX),
          route,
          routeSource,
        }
      }
      return { ok: true, replacement, route, routeSource }
    } catch (error) {
      const failure = classifyInlineAssistError(error, signal)
      return {
        ok: false,
        code: failure.code,
        message: inlineAssistMessage(failure.code),
        detail: failure.detail,
        route,
        routeSource,
      }
    }
  }

  // ─────────────────────────────── 写 ───────────────────────────────

  /**
   * 原子写入一个文本文件。
   *
   * @param workspaceFileScope - 网关按 session id 换出的工作区作用域。
   * @param path - 相对工作区根的路径。
   * @param content - **一律 LF** 的完整内容（编辑器文档模型）。
   * @param expectedVersion - 客户端持有的版本；`null` 表示"这是新建"。
   * @returns 新版本令牌与落盘字节数。
   * @throws {RemoteError} `devtools-files/outside-workspace` / `invalid-path` /
   *   `not-a-file` / `stale-version` / `exists` / `too-large`。
   */
  @Remote
  async writeText(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    content: string,
    expectedVersion: string | null,
  ): Promise<FilesWriteResult> {
    return this.write({ scope: workspaceFileScope, path, content, expectedVersion })
  }

  /**
   * 写入的实体（`writeText` 只是它的线上外壳）。
   *
   * @param request - 输入。
   * @returns 写入结果。
   */
  private async write(request: WriteRequest): Promise<FilesWriteResult> {
    const { scope, path, content, expectedVersion } = request
    const paths = await resolveWorkspace(this.ctx, scope)
    assertNotRoot(path)
    const target = await resolveTarget(this.ctx, paths, path)

    const existing = await this.ctx.fs.stat(target)
    if (existing !== undefined && existing.type !== 'file') {
      throw new RemoteError('devtools-files/not-a-file', `不是普通文件：${path}`, { path })
    }

    // 行尾：只有**覆盖已存在的文件**才需要探测 —— 新文件没有"原来的风格"。
    const eol: FilesEol = existing === undefined ? 'lf' : await detectEol(this.ctx, target)
    const payload = applyEol(content, eol)
    const nextText = normalizeEol(content)
    /*
     * 旧正文优先取 `ctx.fs.writeText` 返回的 `outcome.before`（与写入同一临界区，
     * 并发修改也不会记错）；老后端 / 测试替身不返回它时退回写前现读一份。
     * 读旧内容失败（二进制、无权限、太大）只跳过历史，绝不影响保存。
     */
    const priorText =
      existing !== undefined && existing.type === 'file'
        ? await this.capturePriorText(target, existing.size, nextText)
        : undefined

    // 三种语义见 `contract.ts` 的 `FORCE_WRITE`：null = 新建，
    // '*' = 用户显式选了"仍然覆盖"（无意图 = 无条件），其余 = 版本守卫。
    const intent =
      expectedVersion === null
        ? ({ kind: 'createIfAbsent' } as const)
        : expectedVersion === FORCE_WRITE
          ? undefined
          : ({ kind: 'replaceIfVersion', version: FsVersion(expectedVersion) } as const)

    let outcome
    try {
      outcome = await this.ctx.fs.writeText(
        target,
        payload,
        intent,
        undefined,
        this.editorWritePolicy(paths.rootPath),
      )
    } catch (error) {
      throw this.classify(error, path, expectedVersion)
    }

    const version = String(outcome.version)
    const bytes = Buffer.byteLength(payload, 'utf8')
    const beforeText =
      typeof outcome.before === 'string' ? normalizeEol(outcome.before) : priorText
    if (beforeText !== undefined && beforeText !== nextText) {
      await this.recordHistory(paths, path, beforeText, request.historyReason ?? 'save')
    }
    // 写成功之后才 patch：失败路径上磁盘没变，快照也不该变。
    await this.patchWritten(paths.root, path, payload, bytes, version)
    return { version, operation: outcome.operation, bytes, eol }
  }

  // ─────────────────────────────── 本地历史 ───────────────────────────────

  /**
   * 列出当前文件的历史版本（按时间从新到旧；只含元数据合法的条目）。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param path - 工作区相对路径。
   * @returns 历史摘要列表；没有历史时是空数组。
   * @throws {RemoteError} `invalid-path` / `outside-workspace` / `workspace-root` / `io`。
   */
  @Remote
  async listHistory(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
  ): Promise<FilesHistoryList> {
    const { paths, rel } = await this.historyLocation(workspaceFileScope, path)
    try {
      const entries = await this.history.list({ workspaceKey: paths.root.targetKey, path: rel })
      return { path: rel, entries }
    } catch (error) {
      throw this.classifyHistory(error, rel, '')
    }
  }

  /**
   * 读取一条历史快照的完整正文（校验大小与 SHA-256）。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param path - 工作区相对路径。
   * @param historyId - `listHistory` 返回的快照 id。
   * @returns 快照（含元数据与正文）。
   * @throws {RemoteError} `history-not-found`（缺失/过期）、`history-corrupt`（损坏）、
   *   以及路径/作用域错误。
   */
  @Remote
  async readHistory(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    historyId: string,
  ): Promise<FilesHistorySnapshot> {
    const { paths, rel } = await this.historyLocation(workspaceFileScope, path)
    try {
      return await this.history.read({ workspaceKey: paths.root.targetKey, path: rel, historyId })
    } catch (error) {
      throw this.classifyHistory(error, rel, historyId)
    }
  }

  /**
   * 把一个历史版本写回工作区。
   *
   * 走正常的 `write` 通道（后端原子写 + 原有行尾还原 + 编辑器写入策略）；覆盖前
   * 会把当前磁盘上的版本记进本地历史（`before-restore`）。快照损坏或已过期时在
   * 改动文件之前就失败。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param path - 工作区相对路径。
   * @param historyId - 要恢复的快照 id。
   * @returns 写入结果（新版本令牌、字节数、行尾）与恢复的快照 id。
   * @throws {RemoteError} `history-not-found` / `history-corrupt` / 写路径的错误码。
   */
  @Remote
  async restoreHistory(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    historyId: string,
  ): Promise<FilesHistoryRestoreResult> {
    const { paths, rel } = await this.historyLocation(workspaceFileScope, path)
    let snapshot: FilesHistorySnapshot
    try {
      snapshot = await this.history.read({ workspaceKey: paths.root.targetKey, path: rel, historyId })
    } catch (error) {
      throw this.classifyHistory(error, rel, historyId)
    }
    const result = await this.write({
      scope: workspaceFileScope,
      path: rel,
      content: snapshot.content,
      expectedVersion: FORCE_WRITE,
      historyReason: 'before-restore',
    })
    return { ...result, snapshotId: snapshot.id }
  }

  /**
   * 解析并校验一次历史请求的位置（工作区作用域 + 工作区内相对路径）。
   *
   * 历史读也不能只信哈希后的存储路径：先用现有 `resolveWorkspace` +
   * `resolveTarget` 做工作区围栏（软链接逃逸在这里就被拒绝），再做存储查询。
   */
  private async historyLocation(
    scope: WorkspaceFileScope,
    path: string,
  ): Promise<{ readonly paths: WorkspacePaths; readonly rel: string }> {
    const paths = await resolveWorkspace(this.ctx, scope)
    assertNotRoot(path)
    await resolveTarget(this.ctx, paths, path)
    const parts = splitRelativePath(path)
    if (parts === null || parts.length === 0) {
      throw new RemoteError('devtools-files/invalid-path', `非法路径：${path}`, {
        path,
        reason: '路径必须是工作区内的相对路径，且不能包含 `..`',
      })
    }
    return { paths, rel: joinRelativePath(parts) }
  }

  /**
   * 写前抓一份旧正文（后端不返回 `before` 时的兜底）。
   *
   * 只读不超过单条上限的普通文件；二进制（NUL / 非 UTF-8 由 `readText` 抛错）
   * 与内容未变化的返回 `undefined`。
   */
  private async capturePriorText(
    target: FsTarget,
    size: number | undefined,
    nextText: string,
  ): Promise<string | undefined> {
    if (size !== undefined && size > HISTORY_MAX_SNAPSHOT_BYTES) return undefined
    try {
      const prior = normalizeEol(await this.ctx.fs.readText(target))
      if (prior === nextText || prior.includes('\u0000')) return undefined
      if (Buffer.byteLength(prior, 'utf8') > HISTORY_MAX_SNAPSHOT_BYTES) return undefined
      return prior
    } catch {
      return undefined
    }
  }

  /** 写成功后记录旧版本；任何失败都吞掉（不能改变保存语义）。 */
  private async recordHistory(
    paths: WorkspacePaths,
    path: string,
    text: string,
    reason: FilesHistoryReason,
  ): Promise<void> {
    try {
      await this.history.record({
        workspaceKey: paths.root.targetKey,
        workspaceRoot: paths.rootPath,
        path,
        text,
        reason,
      })
    } catch {
      // 本地历史是附加便利：磁盘空间不足 / 无权限 / 竞态删除都不该让保存失败。
    }
  }

  /** 把存储层失败翻译成本组件稳定的 RemoteError 码。 */
  private classifyHistory(error: unknown, path: string, historyId: string): RemoteError {
    if (error instanceof HistoryStoreError) {
      if (error.code === 'history-not-found') {
        return new RemoteError(
          'devtools-files/history-not-found',
          error.message,
          { path, historyId },
          { cause: error },
        )
      }
      return new RemoteError(
        'devtools-files/history-corrupt',
        error.message,
        { path, historyId, reason: error.message },
        { cause: error },
      )
    }
    return new RemoteError(
      'devtools-files/io',
      `读取本地历史失败：${path} —— ${messageOf(error)}`,
      { path, reason: messageOf(error) },
      { cause: error },
    )
  }

  // ────────────────────────── 新建 / 重命名 / 删除 ──────────────────────────

  /**
   * 新建一个空文件或一个目录。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param path - 相对工作区根的路径。
   * @param kind - `'file'` 建空文件（`wx` 独占），`'directory'` 建目录（非递归，
   *   父目录必须已存在 —— 界面上就是"在这个文件夹里新建"）。
   * @returns 目标相对路径。
   * @throws {RemoteError} `devtools-files/exists` / `not-found`（父目录不在）。
   */
  @Remote
  async createEntry(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    kind: 'file' | 'directory',
  ): Promise<FilesOpResult> {
    return this.serial(async () => {
      const paths = await resolveWorkspace(this.ctx, workspaceFileScope)
      assertNotRoot(path)
      // ★ 可移植名字校验（见 `contract.ts` 的 `nameProblem`）：故意比本机 OS 严，
      //   换掉"文件提交上去之后 Windows 同事签不出来"这类隔天才会发现的故障。
      const problem = nameProblem(baseName(path))
      if (problem !== null) {
        throw new RemoteError('devtools-files/invalid-path', `非法名字：${problem}`, { path, reason: problem })
      }
      const { absolute } = await entryPath(this.ctx, paths, path)
      try {
        if (kind === 'directory') await mkdir(absolute)
        // `wx`：目标存在就 EEXIST，不会悄悄清空一个已有文件。
        else await writeFile(absolute, '', { flag: 'wx' })
      } catch (error) {
        throw this.classifyIo(error, path)
      }
      return { path }
    })
  }

  /**
   * 重命名 / 移动一个条目。
   *
   * 用**不跟随末段**的解析：重命名一个软链接应该改链接的名字，不是改它指向
   * 的东西。目标已存在时**拒绝**（POSIX 的 `rename` 会静默覆盖，那太危险）。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param from - 源相对路径。
   * @param to - 目标相对路径。
   * @returns 目标相对路径。
   * @throws {RemoteError} `devtools-files/exists` / `not-found`。
   */
  @Remote
  async renameEntry(
    workspaceFileScope: WorkspaceFileScope,
    from: string,
    to: string,
  ): Promise<FilesOpResult> {
    return this.serial(async () => {
      const paths = await resolveWorkspace(this.ctx, workspaceFileScope)
      // 新名字同样要过可移植校验（改名的目的是"换个名字"，不是绕过规则）。
      const renameProblem = nameProblem(baseName(to))
      if (renameProblem !== null) {
        throw new RemoteError('devtools-files/invalid-path', `非法名字：${renameProblem}`, { path: to, reason: renameProblem })
      }
      assertNotRoot(from)
      assertNotRoot(to)
      const source = await entryPath(this.ctx, paths, from)
      const destination = await entryPath(this.ctx, paths, to)
      if (await this.exists(destination.absolute)) {
        throw new RemoteError('devtools-files/exists', `目标已存在：${to}`, { path: to })
      }
      if (!(await this.exists(source.absolute))) {
        throw new RemoteError('devtools-files/not-found', `源不存在：${from}`, { path: from })
      }
      try {
        await rename(source.absolute, destination.absolute)
      } catch (error) {
        throw this.classifyIo(error, to)
      }
      /*
       * 改名是唯一"没有现成正文"的写路径（保存有正文、删除只要摘），所以索引
       * 得自己去读新位置。目录改名也走这条：索引按前缀迁移整棵子树。
       *
       * 索引跟不上（`resolve` 失败之类）**不**该让已经成功的改名变成报错 ——
       * 下一轮校验会把新位置补上。
       */
      try {
        const moved = await this.ctx.fs.resolve(destination.absolute)
        await this.patchDeclarations(paths.root, {
          kind: 'rename',
          from: declarationKeyOf(from),
          to: declarationKeyOf(to),
          target: moved,
        })
      } catch {
        // 只剩下一轮校验兜底。
      }
      return { path: to }
    })
  }

  /**
   * 批量删除（文件、目录树、软链接本身）。
   *
   * **逐条报错**而不是整体失败：多选删 20 个文件，其中 1 个被占用不该让
   * 另外 19 个也不动。
   *
   * @param workspaceFileScope - 工作区作用域。
   * @param pathsToRemove - 相对路径数组；超过 {@link OPS_MAX_PATHS} 直接拒绝
   *   （客户端必须自己分块 —— 上限两端共用同一个常量）。
   * @returns 成功的与失败的。
   * @throws {RemoteError} `devtools-files/too-large` —— 路径条数超限。
   */
  @Remote
  async removeEntries(
    workspaceFileScope: WorkspaceFileScope,
    pathsToRemove: string[],
  ): Promise<FilesRemoveResult> {
    if (pathsToRemove.length > OPS_MAX_PATHS) {
      throw new RemoteError(
        'devtools-files/too-large',
        `一次最多删除 ${String(OPS_MAX_PATHS)} 个条目`,
        { path: pathsToRemove[0] ?? '', limit: OPS_MAX_PATHS },
      )
    }
    return this.serial(async () => {
      const paths = await resolveWorkspace(this.ctx, workspaceFileScope)
      const removed: string[] = []
      const failed: FilesRemoveFailure[] = []
      for (const rel of pathsToRemove) {
        try {
          assertNotRoot(rel)
          const { absolute } = await entryPath(this.ctx, paths, rel)
          // `recursive` 对文件、目录、软链接都成立：软链接只会被 unlink，
          // 不会顺着它把目标目录删掉。
          await rm(absolute, { recursive: true, force: false })
          removed.push(rel)
          // 删目录按前缀摘整棵子树 —— `applyWrite` 的 remove 分支就是这么定义的。
          await this.patchDeclarations(paths.root, { kind: 'remove', path: declarationKeyOf(rel) })
        } catch (error) {
          failed.push({ path: rel, ...describeFailure(error) })
        }
      }
      return { removed, failed }
    })
  }

  // ─────────────────────────────── 内部 ───────────────────────────────

  /**
   * 取声明索引。
   *
   * 用 `ctx.get` 而不是属性访问 + `inject`：索引由外层插件作用域提供，把它写进
   * `inject` 会让"没提供索引"变成"服务整个不加载"。这里要的语义刚好相反 ——
   * 索引缺席时写面照常工作，只是不更新它（下一次校验会补上）。
   *
   * @returns 索引；没提供时为 `undefined`。
   */
  private declarationIndex(): DeclarationIndex | undefined {
    return this.ctx.get('devtoolsDeclarationIndex')
  }

  /**
   * 把一次写路径变更推给索引。
   *
   * **只在写操作成功之后调**：磁盘上没发生的事，快照里也不该出现。索引缺席时
   * 静默跳过 —— 不存在"为了更新索引让写失败"的道理。
   *
   * @param root - 工作区根目标（索引的 root 键）。
   * @param change - 变更内容。
   */
  private async patchDeclarations(
    root: FsTarget,
    change: DeclarationIndexChange,
  ): Promise<void> {
    const index = this.declarationIndex()
    if (index === undefined) return
    await index.applyWrite(root.targetKey, change)
  }

  /**
   * 把一次「写入了正文」推给索引。
   *
   * 白名单之外的扩展名（图片、二进制、日志）不值得解析，但同一路径上可能压着
   * 上一次的条目（比如用户把 `a.py` 覆盖成了一坨二进制），所以走摘除而不是跳过。
   *
   * @param root - 工作区根目标。
   * @param path - 线上给的相对路径。
   * @param text - 落盘后的正文。
   * @param size - 落盘字节数。
   * @param version - 落盘后的后端版本（拿不到就省略）。
   */
  private async patchWritten(
    root: FsTarget,
    path: string,
    text: string,
    size: number,
    version?: string,
  ): Promise<void> {
    const key = declarationKeyOf(path)
    if (!isDeclarationSource({ name: baseName(path), size })) {
      await this.patchDeclarations(root, { kind: 'remove', path: key })
      return
    }
    await this.patchDeclarations(root, { kind: 'write', path: key, text, size, version })
  }

  /**
   * 串行执行一段变更。
   *
   * 队首失败不能污染队列（否则后面全部连带失败），所以链上挂的是**吞掉异常**
   * 的版本，真正的结果由返回的 Promise 送出去。
   *
   * @param work - 要执行的变更。
   * @returns 变更结果。
   */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 人工编辑器写入的策略：固定为当前工作区可写，不读取会话的 Agent 沙箱模式。
   *
   * 编辑器缓存里的人工编辑是用户动作，不应该被智能体会话的 `read-only` /
   * `workspace-write` / `danger-full-access` 拦住；但写入仍受本服务的
   * `resolveTarget` 工作区围栏约束，并在这里再交给文件沙箱按 `workspace-write`
   * 复核一次规范路径（防软链接逃逸）。Agent 工具仍使用自己的会话策略。
   *
   * @param workspaceRoot - 已解析的会话工作区根（绝对路径）。
   * @returns 本次写入的沙箱策略。
   */
  private editorWritePolicy(workspaceRoot: string): SandboxExecutionPolicy {
    const base = this.ctx.sandboxPolicy.resolve({ mode: 'workspace-write' })
    return { ...base, mode: 'workspace-write', workspaceRoot }
  }

  /**
   * 判断一个绝对路径当前是否存在（`lstat`，不跟随末段）。
   *
   * @param absolute - 绝对路径。
   * @returns 存在时为 `true`。
   */
  private async exists(absolute: string): Promise<boolean> {
    try {
      await lstat(absolute)
      return true
    } catch {
      return false
    }
  }

  /**
   * 把 `writeText` 抛出的底层错误翻译成本组件的错误码。
   *
   * 认的是**错误码字符串**而不是类：`dsh-fs` 的错误类可能来自不同的模块实例。
   *
   * @param error - 底层抛出物。
   * @param path - 相对路径。
   * @param expectedVersion - 客户端声明的期望版本（用于诊断信息）。
   * @returns 可直接 throw 的 `RemoteError`。
   */
  private classify(error: unknown, path: string, expectedVersion: string | null): RemoteError {
    const code = errorCodeOf(error)
    if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED') {
      return new RemoteError(
        'devtools-files/stale-version',
        expectedVersion === null
          ? `文件已经存在了：${path}`
          : `文件在磁盘上已经变了：${path}`,
        { path, expected: expectedVersion ?? '(absent)', actual: '(changed)' },
        { cause: error },
      )
    }
    if (code === 'FS_TOO_LARGE') {
      return new RemoteError('devtools-files/too-large', `文件太大：${path}`, { path, limit: 0 }, { cause: error })
    }
    return new RemoteError(
      'devtools-files/io',
      `写入失败：${path} —— ${messageOf(error)}`,
      { path, reason: messageOf(error) },
      { cause: error },
    )
  }

  /**
   * 把 node:fs 的错误翻译成本组件的错误码。
   *
   * @param error - 底层抛出物。
   * @param path - 相对路径。
   * @returns 可直接 throw 的 `RemoteError`。
   */
  private classifyIo(error: unknown, path: string): RemoteError {
    const code = errorCodeOf(error)
    if (code === 'EEXIST') {
      return new RemoteError('devtools-files/exists', `已经存在：${path}`, { path }, { cause: error })
    }
    if (code === 'ENOENT') {
      return new RemoteError('devtools-files/not-found', `不存在：${path}`, { path }, { cause: error })
    }
    return new RemoteError(
      'devtools-files/io',
      `操作失败：${path} —— ${messageOf(error)}`,
      { path, reason: messageOf(error) },
      { cause: error },
    )
  }
}

/**
 * 取一个错误的稳定码。
 * @param error - 任意抛出物。
 * @returns 错误码；没有时为空串。
 */
function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

/**
 * 把批量删除里的单条失败压成线上形状。
 * @param error - 抛出物。
 * @returns 码与消息。
 */
function describeFailure(error: unknown): { code: string; message: string } {
  if (error instanceof RemoteError) return { code: String(error.code), message: error.message }
  const code = errorCodeOf(error)
  return { code: code === '' ? 'devtools-files/io' : code, message: messageOf(error) }
}
