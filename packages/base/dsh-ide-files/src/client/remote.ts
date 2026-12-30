/**
 * 客户端侧的 Typert Remote 契约（手写，代替生成产物）—— **只有
 * `devtoolsFiles` 命名空间**。
 *
 * 描述符外壳（strict codec / SCOPE_PARAMETER / 方法外壳）来自
 * `@zhangzhian/dsh-ide-shared/client-kit`。
 *
 * ## ⚠️ 参数名是线上契约
 *
 * host 侧的 SRC 回退**从函数源码里抠参数名**，而 `prepareInvocation` 按描述符
 * 的 `wire` 名装配实参。两边差一个字就是 `assertExactArguments` 拒绝。
 * 所以这里每个 `jsonParameter` 的第二个实参，都必须和 `src/service.ts` 里
 * 那个方法的形参名**逐字相同**。
 *
 * ## 读不在这里
 *
 * 列目录 / 读文本 / 读字节 / stat / watch 走宿主的 `workspaceFiles` 命名空间
 * （`dsh-api-workspace-files` 的客户端半已经 `$mount` 过了），见 `api.ts`。
 */
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SCOPE_PARAMETER, jsonParameter, methodDescriptor } from '@zhangzhian/dsh-ide-shared/client-kit'
import type {
  FilesCaps,
  FilesHistoryList,
  FilesHistoryRestoreResult,
  FilesHistorySnapshot,
  FilesInlineAssistRequest,
  FilesInlineAssistResult,
  FilesInlineAssistStatus,
  FilesOpResult,
  FilesRemoveResult,
  FilesRootInfo,
  FilesWriteResult,
} from '../contract.js'

/**
 * 把本组件的 Remote 命名空间并进客户端类型表。
 *
 * 第一个参数是 **session id**，不是路径：host 侧网关会把它交给
 * `workspaceFileScope` lookup，换成 `{ sessionId, workspaceRoot }` 再进方法体。
 * 第二个参数 `path` 是**相对工作区根的路径**（空串 = 工作区根本身）。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /** 文件组件的写面。 */
    readonly devtoolsFiles: {
      /** 下发客户端需要的体积上限与默认打开方式（无作用域参数）。 */
      effectiveConfig(): Promise<RemoteResult<FilesCaps>>
      /** 工作区根的绝对路径（客户端自己算不出来，见 `FilesRootInfo`）。 */
      workspaceRoot(sessionId: string): Promise<RemoteResult<FilesRootInfo>>
      /** 原子写入；`expectedVersion` 为 `null` 表示"这是新建"。 */
      writeText(
        sessionId: string,
        path: string,
        content: string,
        expectedVersion: string | null,
      ): Promise<RemoteResult<FilesWriteResult>>
      /** 新建空文件或目录。 */
      createEntry(
        sessionId: string,
        path: string,
        kind: 'file' | 'directory',
      ): Promise<RemoteResult<FilesOpResult>>
      /** 重命名 / 移动（目标已存在时拒绝）。 */
      renameEntry(
        sessionId: string,
        from: string,
        to: string,
      ): Promise<RemoteResult<FilesOpResult>>
      /** 批量删除；逐条报错。 */
      removeEntries(
        sessionId: string,
        pathsToRemove: string[],
      ): Promise<RemoteResult<FilesRemoveResult>>
      /** 列出当前文件的本地历史（从新到旧）。 */
      listHistory(sessionId: string, path: string): Promise<RemoteResult<FilesHistoryList>>
      /** 读取一条本地历史快照的完整内容。 */
      readHistory(
        sessionId: string,
        path: string,
        historyId: string,
      ): Promise<RemoteResult<FilesHistorySnapshot>>
      /** 把一个本地历史版本写回工作区。 */
      restoreHistory(
        sessionId: string,
        path: string,
        historyId: string,
      ): Promise<RemoteResult<FilesHistoryRestoreResult>>
      /** Inline Assistant 是否可用（配置开关 + 宿主 ctx.llm）。 */
      inlineAssistStatus(): Promise<RemoteResult<FilesInlineAssistStatus>>
      /** 针对编辑器选区生成一次替换文本（不写盘；取消走末尾 signal）。 */
      inlineAssist(
        sessionId: string,
        path: string,
        request: FilesInlineAssistRequest,
        signal?: AbortSignal,
      ): Promise<RemoteResult<FilesInlineAssistResult>>
    }
  }
}

/** 描述符 id / codec 类型符号的前缀，也是贡献的 `package` 字段。 */
const OWNER = 'dsh-ide-files'

/** `devtoolsFiles` 命名空间下每个方法的共同外壳。 */
function filesDescriptor(method: string, extra: Record<string, unknown>) {
  return methodDescriptor(OWNER, 'devtoolsFiles', method, extra)
}

/**
 * 手写的客户端贡献。
 *
 * 三条约束决定了它长这样（都在 `dsh-api-gateway/lib/client.js` 里可查）：
 * 1. `validateContribution` → `requireStrictInputs` 对 **parameters / uplink /
 *    context 三处**的 codec 强制 `mode === 'strict'`，否则 `$mount` 直接抛。
 * 2. `result` 走 SRC：调用点只在 `result.mode === 'strict' && decode !== undefined`
 *    时才解，其余原样返回 `result.value`。所以 `{ mode: 'src-json' }` 就行。
 * 3. `prepareInvocation` 按 `descriptor.parameters` 的 `wire` 名装配 args。
 */
export const TYPERT_REMOTE = {
  package: OWNER,
  descriptors: [
    filesDescriptor('effectiveConfig', { parameters: [] }),
    filesDescriptor('workspaceRoot', { parameters: [SCOPE_PARAMETER] }),
    filesDescriptor('writeText', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/writeText'),
        jsonParameter(OWNER, 'content', 'devtoolsFiles/writeText'),
        jsonParameter(OWNER, 'expectedVersion', 'devtoolsFiles/writeText'),
      ],
    }),
    filesDescriptor('createEntry', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/createEntry'),
        jsonParameter(OWNER, 'kind', 'devtoolsFiles/createEntry'),
      ],
    }),
    filesDescriptor('renameEntry', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'from', 'devtoolsFiles/renameEntry'),
        jsonParameter(OWNER, 'to', 'devtoolsFiles/renameEntry'),
      ],
    }),
    filesDescriptor('removeEntries', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'pathsToRemove', 'devtoolsFiles/removeEntries'),
      ],
    }),
    filesDescriptor('listHistory', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/listHistory'),
      ],
    }),
    filesDescriptor('readHistory', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/readHistory'),
        jsonParameter(OWNER, 'historyId', 'devtoolsFiles/readHistory'),
      ],
    }),
    filesDescriptor('restoreHistory', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/restoreHistory'),
        jsonParameter(OWNER, 'historyId', 'devtoolsFiles/restoreHistory'),
      ],
    }),
    filesDescriptor('inlineAssistStatus', { parameters: [] }),
    filesDescriptor('inlineAssist', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'path', 'devtoolsFiles/inlineAssist'),
        jsonParameter(OWNER, 'request', 'devtoolsFiles/inlineAssist'),
      ],
      cancellation: { parameter: 'signal' },
    }),
  ],
} as unknown as TypertRemoteContribution

/**
 * 本组件用到的那部分调用面。
 *
 * 只列真的调的方法 —— 描述符里多写一个方法而这里没接线，运行时是"方法不存在"；
 * 反过来这里写了而描述符里没有，`$mount` 校验时才会发现。
 */
export interface FilesClientFace {
  readonly effectiveConfig: () => Promise<RemoteResult<FilesCaps>>
  readonly workspaceRoot: (sessionId: string) => Promise<RemoteResult<FilesRootInfo>>
  readonly writeText: (
    sessionId: string,
    path: string,
    content: string,
    expectedVersion: string | null,
  ) => Promise<RemoteResult<FilesWriteResult>>
  readonly createEntry: (
    sessionId: string,
    path: string,
    kind: 'file' | 'directory',
  ) => Promise<RemoteResult<FilesOpResult>>
  readonly renameEntry: (
    sessionId: string,
    from: string,
    to: string,
  ) => Promise<RemoteResult<FilesOpResult>>
  readonly removeEntries: (
    sessionId: string,
    pathsToRemove: string[],
  ) => Promise<RemoteResult<FilesRemoveResult>>
  readonly listHistory: (
    sessionId: string,
    path: string,
  ) => Promise<RemoteResult<FilesHistoryList>>
  readonly readHistory: (
    sessionId: string,
    path: string,
    historyId: string,
  ) => Promise<RemoteResult<FilesHistorySnapshot>>
  readonly restoreHistory: (
    sessionId: string,
    path: string,
    historyId: string,
  ) => Promise<RemoteResult<FilesHistoryRestoreResult>>
  readonly inlineAssistStatus: () => Promise<RemoteResult<FilesInlineAssistStatus>>
  readonly inlineAssist: (
    sessionId: string,
    path: string,
    request: FilesInlineAssistRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<FilesInlineAssistResult>>
}

/** 当前已挂载的调用面；未挂载时为 undefined。 */
let face: FilesClientFace | undefined

/**
 * 由 apply() 在 Remote 命名空间就绪后调用。
 * @param next - 命名空间对象上本组件用到的方法。
 */
export function installFilesClient(next: FilesClientFace): void {
  face = next
}

/**
 * 取当前调用面。
 * @returns 调用面，或 undefined（Remote 尚未就绪 / 已卸载）。
 */
export function filesClient(): FilesClientFace | undefined {
  return face
}

/** 卸载时清掉调用面（避免组件在插件停用后还拿着旧命名空间）。 */
export function uninstallFilesClient(): void {
  face = undefined
}
