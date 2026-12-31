/**
 * 客户端侧的 Typert Remote 契约（手写，代替生成产物）—— **只有 `git` 命名空间**。
 *
 * 拆包前这个文件同时写了 `devtools` / `git` / `runs` 三个命名空间。现在
 * `runs` 那一半归 `dsh-ide-runs`（见那个包的 `client/remote.ts`），
 * 两个包各自 `$mount` 自己那一份 —— 关掉一个组件，另一个的 remote 不受影响。
 *
 * 描述符外壳（strict codec / SCOPE_PARAMETER / 方法外壳）来自
 * `@zhangzhian/dsh-ide-shared/client-kit`：两个包逐字相同，没必要各写一遍。
 *
 * 等这个包自己产出 `./typert`（由 @deepseek-ai/dsh-typert-generator 生成）之后，
 * 这个文件应该被生成物取代。
 */
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SCOPE_PARAMETER, jsonParameter, methodDescriptor } from '@zhangzhian/dsh-ide-shared/client-kit'
import type {
  GitDiagnostics,
  GitFileDiff,
  GitWorkspaceFrame,
  GitCommandOutcome,
  GitBranch,
  GitRemote,
  GitStashEntry,
  GitTag,
  GitCommit,
  GitCommitFile,
  GitCommandLogEntry,
  GitIdentity,
  GitPullMode,
  GitPatchDirection,
  GitCommitMessageRequest,
  GitCommitMessageResult,
  GitCommitMessageSettings,
  GitCommitMessageSettingsPatch,
  GitCommitMessageCatalog,
  GitCommitMessageRoute,
  GitCommitMessageReasoning,
  GitPathSettings,
  GitPathSettingsPatch,
} from '../contract.js'

/**
 * 把本组件的 Remote 命名空间并进客户端类型表。
 *
 * 生成产物（`./typert`）会由生成器写这段（还会一并 augment `TypertRemoteMap`）；
 * 我们手写贡献，就自己写最小的一份。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /**
     * git 命名空间。
     *
     * 第一个参数是 **session id**，不是路径：host 侧网关会把它交给
     * `workspaceFileScope` lookup，换成 `{ sessionId, workspaceRoot }` 再进方法体。
     * 第二个参数 `repo` 是**仓库相对工作区根的路径**（空串 = 工作区根本身）——
     * 一个工作区里可能有多个 git 仓库。
     */
    readonly git: {
      diagnostics(sessionId: string): Promise<RemoteResult<GitDiagnostics>>
      workspace(sessionId: string): Promise<RemoteResult<GitWorkspaceFrame>>
      workspaceStream(
        sessionId: string,
        signal?: AbortSignal,
      ): RemoteStreamHandle<GitWorkspaceFrame, never>
      diff(
        sessionId: string,
        repo: string,
        path: string,
        staged: boolean,
      ): Promise<RemoteResult<GitFileDiff>>
      branches(sessionId: string, repo: string): Promise<RemoteResult<GitBranch[]>>
      remotes(sessionId: string, repo: string): Promise<RemoteResult<GitRemote[]>>
      stashList(sessionId: string, repo: string): Promise<RemoteResult<GitStashEntry[]>>
      tags(sessionId: string, repo: string): Promise<RemoteResult<GitTag[]>>
      history(sessionId: string, repo: string, limit: number, all: boolean): Promise<RemoteResult<GitCommit[]>>
      /** 提交图：拓扑序 + 全名装饰（「图表」视图专用）。 */
      graph(sessionId: string, repo: string, limit: number, all: boolean): Promise<RemoteResult<GitCommit[]>>
      /** 一条提交改了哪些文件（在提交图上展开那条提交）。 */
      commitFiles(sessionId: string, repo: string, sha: string): Promise<RemoteResult<GitCommitFile[]>>
      /** 某条提交里某个文件的 diff（在展开的文件列表里点一个文件）。 */
      commitDiff(
        sessionId: string,
        repo: string,
        sha: string,
        path: string,
      ): Promise<RemoteResult<GitFileDiff>>
      commandLog(sessionId: string): Promise<RemoteResult<GitCommandLogEntry[]>>
      identity(sessionId: string, repo: string): Promise<RemoteResult<GitIdentity>>
      init(sessionId: string, dir: string): Promise<RemoteResult<GitCommandOutcome>>
      stage(sessionId: string, repo: string, paths: string[]): Promise<RemoteResult<GitCommandOutcome>>
      unstage(
        sessionId: string,
        repo: string,
        paths: string[],
      ): Promise<RemoteResult<GitCommandOutcome>>
      discard(
        sessionId: string,
        repo: string,
        paths: string[],
      ): Promise<RemoteResult<GitCommandOutcome>>
      deleteUntracked(
        sessionId: string,
        repo: string,
        paths: string[],
      ): Promise<RemoteResult<GitCommandOutcome>>
      applyPatch(
        sessionId: string,
        repo: string,
        path: string,
        direction: GitPatchDirection,
        patch: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      commit(
        sessionId: string,
        repo: string,
        message: string,
        amend: boolean,
        all: boolean,
        flags?: GitCommitFlags,
      ): Promise<RemoteResult<GitCommandOutcome>>
      undoLastCommit(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      switchBranch(
        sessionId: string,
        repo: string,
        name: string,
        create: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      checkoutRef(
        sessionId: string,
        repo: string,
        ref: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      createBranch(
        sessionId: string,
        repo: string,
        name: string,
        from: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      renameBranch(
        sessionId: string,
        repo: string,
        from: string,
        to: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      deleteBranch(
        sessionId: string,
        repo: string,
        name: string,
        force: boolean,
        remote: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      setUpstream(
        sessionId: string,
        repo: string,
        branch: string,
        upstream: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      merge(
        sessionId: string,
        repo: string,
        ref: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      mergeAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    cherryPickAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    cherryPickContinue(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      cherryPickAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      cherryPickContinue(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      rebase(
        sessionId: string,
        repo: string,
        ref: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      rebaseAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      rebaseContinue(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      cherryPick(
        sessionId: string,
        repo: string,
        ref: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      fetch(
        sessionId: string,
        repo: string,
        remote: string,
        prune: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      pull(
        sessionId: string,
        repo: string,
        rebase: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      push(
        sessionId: string,
        repo: string,
        setUpstream: boolean,
        force: boolean,
        tags: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      sync(sessionId: string, repo: string, rebase: boolean): Promise<RemoteResult<GitCommandOutcome>>
      addRemote(
        sessionId: string,
        repo: string,
        name: string,
        url: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      removeRemote(
        sessionId: string,
        repo: string,
        name: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      setRemoteUrl(
        sessionId: string,
        repo: string,
        name: string,
        url: string,
        push: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      stashPush(
        sessionId: string,
        repo: string,
        includeUntracked: boolean,
        message: string,
        keepIndex: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      stashApply(
        sessionId: string,
        repo: string,
        index: number,
        pop: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      stashDrop(
        sessionId: string,
        repo: string,
        index: number,
      ): Promise<RemoteResult<GitCommandOutcome>>
      /** 清空所有 stash（`git stash clear`）—— 不可逆，界面要过一次勾选确认。 */
      stashClear(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
      createTag(
        sessionId: string,
        repo: string,
        name: string,
        ref: string,
        message: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      deleteTag(
        sessionId: string,
        repo: string,
        name: string,
      ): Promise<RemoteResult<GitCommandOutcome>>
      setIdentity(
        sessionId: string,
        repo: string,
        userName: string,
        userEmail: string,
        global: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      storeCredential(
        sessionId: string,
        repo: string,
        host: string,
        protocol: string,
        username: string,
        password: string,
        persist: boolean,
      ): Promise<RemoteResult<GitCommandOutcome>>
      addToGitignore(
        sessionId: string,
        repo: string,
        paths: string[],
      ): Promise<RemoteResult<GitCommandOutcome>>
      /** 这一行 loader 喂进来的生效配置（设置页用）。 */
      effectiveConfig(): Promise<RemoteResult<GitEffectiveConfig>>
      /** IDE 配置「Git 路径」：当前手动设置（空串 = 自动查找）。 */
      gitPathSettings(): Promise<RemoteResult<GitPathSettings>>
      /** IDE 配置「Git 路径」：保存或清除手动路径。 */
      saveGitPathSettings(patch: GitPathSettingsPatch): Promise<RemoteResult<GitPathSettings>>
      /**
       * AI 写提交信息的当前生效设置。
       *
       * 无参数：设置是**插件级**的，和会话/仓库无关。
       */
      commitMessageSettings(): Promise<RemoteResult<GitCommitMessageSettings>>
      /** 模型下拉数据源（provider 分组 + 各自的模型）。 */
      commitMessageCatalog(): Promise<RemoteResult<GitCommitMessageCatalog>>
      /**
       * 某个 provider/model 上可选的推理等级。
       *
       * 单独一个端点（不在 catalog 里）：等级只有 `resolveModelInfo` 知道，
       * 给目录里每个模型都 resolve 一遍会让设置页变慢。
       */
      commitMessageReasoning(
        route: GitCommitMessageRoute,
        signal?: AbortSignal,
      ): Promise<RemoteResult<GitCommitMessageReasoning>>
      /** 保存 AI 设置（`reset: true` = 回到 loader 默认）。 */
      saveCommitMessageSettings(
        patch: GitCommitMessageSettingsPatch,
      ): Promise<RemoteResult<GitCommitMessageSettings>>
      /**
       * 让 AI 写一条提交信息。
       *
       * `signal` 走**传输取消**（描述符里的 `cancellation`），不进业务参数 ——
       * 所以它在 `parameters` 里没有对应项，客户端可以省。
       */
      generateCommitMessage(
        sessionId: string,
        repo: string,
        request: GitCommitMessageRequest,
        signal?: AbortSignal,
      ): Promise<RemoteResult<GitCommitMessageResult>>
    }
  }
}

/** 描述符 id / codec 类型符号的前缀，也是贡献的 `package` 字段。 */
const OWNER = 'dsh-ide-git'

/** `git` 命名空间下每个方法的共同外壳。 */
function gitDescriptor(method: string, extra: Record<string, unknown>): Record<string, unknown> {
  return methodDescriptor(OWNER, 'git', method, extra)
}

/**
 * 手写的客户端贡献。
 *
 * 三条约束决定了它长这样（都在 `dsh-api-gateway/lib/client.js` 里可查）：
 * 1. `validateContribution` → `requireStrictInputs` 对 **parameters / uplink /
 *    context 三处**的 codec 强制 `mode === 'strict'`，否则 `$mount` 直接抛。
 * 2. `result` 走 SRC：调用点只在 `result.mode === 'strict' && decode !== undefined`
 *    时才解，其余原样返回 `result.value`。所以 `{ mode: 'src-json' }` 就行。
 * 3. `prepareInvocation` 按 `descriptor.parameters` 的 `wire` 名装配 args，
 *    按 `descriptor.cancellation` 判断「最后一个参数是不是 AbortSignal」。
 *    这些名字必须和 host 侧 SRC 推导出的名字逐字相同 —— 即函数源码里的参数名。
 */
export const TYPERT_REMOTE = {
  package: OWNER,
  descriptors: [
    gitDescriptor('diagnostics', {
      parameters: [SCOPE_PARAMETER],
    }),
    gitDescriptor('workspace', {
      parameters: [SCOPE_PARAMETER],
    }),
    gitDescriptor('workspaceStream', {
      mode: 'stream',
      parameters: [SCOPE_PARAMETER],
      cancellation: { parameter: 'signal' },
    }),
    gitDescriptor('diff', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/diff'), jsonParameter(OWNER, 'path', 'git/diff'), jsonParameter(OWNER, 'staged', 'git/diff')],
    }),
    gitDescriptor('branches', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/branches')],
    }),
    gitDescriptor('remotes', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/remotes')],
    }),
    gitDescriptor('stashList', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stashList')],
    }),
    gitDescriptor('tags', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/tags')],
    }),
    gitDescriptor('history', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'repo', 'git/history'),
        jsonParameter(OWNER, 'limit', 'git/history'),
        jsonParameter(OWNER, 'all', 'git/history'),
      ],
    }),
    gitDescriptor('graph', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'repo', 'git/graph'),
        jsonParameter(OWNER, 'limit', 'git/graph'),
        jsonParameter(OWNER, 'all', 'git/graph'),
      ],
    }),
    gitDescriptor('commitFiles', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/commitFiles'), jsonParameter(OWNER, 'sha', 'git/commitFiles')],
    }),
    gitDescriptor('commitDiff', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'repo', 'git/commitDiff'),
        jsonParameter(OWNER, 'sha', 'git/commitDiff'),
        jsonParameter(OWNER, 'path', 'git/commitDiff'),
      ],
    }),
    gitDescriptor('commandLog', {
      parameters: [SCOPE_PARAMETER],
    }),
    gitDescriptor('identity', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/identity')],
    }),
    gitDescriptor('init', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'dir', 'git/init')],
    }),
    gitDescriptor('stage', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stage'), jsonParameter(OWNER, 'paths', 'git/stage')],
    }),
    gitDescriptor('unstage', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/unstage'), jsonParameter(OWNER, 'paths', 'git/unstage')],
    }),
    gitDescriptor('discard', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/discard'), jsonParameter(OWNER, 'paths', 'git/discard')],
    }),
    gitDescriptor('deleteUntracked', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/deleteUntracked'), jsonParameter(OWNER, 'paths', 'git/deleteUntracked')],
    }),
    gitDescriptor('applyPatch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/applyPatch'), jsonParameter(OWNER, 'path', 'git/applyPatch'), jsonParameter(OWNER, 'direction', 'git/applyPatch'), jsonParameter(OWNER, 'patch', 'git/applyPatch')],
    }),
    gitDescriptor('commit', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/commit'), jsonParameter(OWNER, 'message', 'git/commit'), jsonParameter(OWNER, 'amend', 'git/commit'), jsonParameter(OWNER, 'all', 'git/commit'), jsonParameter(OWNER, 'flags', 'git/commit')],
    }),
    gitDescriptor('undoLastCommit', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/undoLastCommit')],
    }),
    gitDescriptor('switchBranch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/switchBranch'), jsonParameter(OWNER, 'name', 'git/switchBranch'), jsonParameter(OWNER, 'create', 'git/switchBranch')],
    }),
    gitDescriptor('checkoutRef', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/checkoutRef'), jsonParameter(OWNER, 'ref', 'git/checkoutRef')],
    }),
    gitDescriptor('createBranch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/createBranch'), jsonParameter(OWNER, 'name', 'git/createBranch'), jsonParameter(OWNER, 'from', 'git/createBranch')],
    }),
    gitDescriptor('renameBranch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/renameBranch'), jsonParameter(OWNER, 'from', 'git/renameBranch'), jsonParameter(OWNER, 'to', 'git/renameBranch')],
    }),
    gitDescriptor('deleteBranch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/deleteBranch'), jsonParameter(OWNER, 'name', 'git/deleteBranch'), jsonParameter(OWNER, 'force', 'git/deleteBranch'), jsonParameter(OWNER, 'remote', 'git/deleteBranch')],
    }),
    gitDescriptor('setUpstream', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/setUpstream'), jsonParameter(OWNER, 'branch', 'git/setUpstream'), jsonParameter(OWNER, 'upstream', 'git/setUpstream')],
    }),
    gitDescriptor('merge', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/merge'), jsonParameter(OWNER, 'ref', 'git/merge')],
    }),
    gitDescriptor('cherryPickAbort', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/cherryPickAbort')],
    }),
    gitDescriptor('cherryPickContinue', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/cherryPickContinue')],
    }),
    gitDescriptor('mergeAbort', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/mergeAbort')],
    }),
    gitDescriptor('rebase', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/rebase'), jsonParameter(OWNER, 'ref', 'git/rebase')],
    }),
    gitDescriptor('rebaseAbort', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/rebaseAbort')],
    }),
    gitDescriptor('rebaseContinue', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/rebaseContinue')],
    }),
    gitDescriptor('cherryPick', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/cherryPick'), jsonParameter(OWNER, 'ref', 'git/cherryPick')],
    }),
    gitDescriptor('fetch', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/fetch'), jsonParameter(OWNER, 'remote', 'git/fetch'), jsonParameter(OWNER, 'prune', 'git/fetch')],
    }),
    gitDescriptor('pull', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/pull'), jsonParameter(OWNER, 'rebase', 'git/pull')],
    }),
    gitDescriptor('push', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/push'), jsonParameter(OWNER, 'setUpstream', 'git/push'), jsonParameter(OWNER, 'force', 'git/push'), jsonParameter(OWNER, 'tags', 'git/push')],
    }),
    gitDescriptor('sync', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/sync'), jsonParameter(OWNER, 'rebase', 'git/sync')],
    }),
    gitDescriptor('addRemote', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/addRemote'), jsonParameter(OWNER, 'name', 'git/addRemote'), jsonParameter(OWNER, 'url', 'git/addRemote')],
    }),
    gitDescriptor('removeRemote', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/removeRemote'), jsonParameter(OWNER, 'name', 'git/removeRemote')],
    }),
    gitDescriptor('setRemoteUrl', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/setRemoteUrl'), jsonParameter(OWNER, 'name', 'git/setRemoteUrl'), jsonParameter(OWNER, 'url', 'git/setRemoteUrl'), jsonParameter(OWNER, 'push', 'git/setRemoteUrl')],
    }),
    gitDescriptor('stashPush', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stashPush'), jsonParameter(OWNER, 'includeUntracked', 'git/stashPush'), jsonParameter(OWNER, 'message', 'git/stashPush'), jsonParameter(OWNER, 'keepIndex', 'git/stashPush')],
    }),
    gitDescriptor('stashApply', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stashApply'), jsonParameter(OWNER, 'index', 'git/stashApply'), jsonParameter(OWNER, 'pop', 'git/stashApply')],
    }),
    gitDescriptor('stashDrop', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stashDrop'), jsonParameter(OWNER, 'index', 'git/stashDrop')],
    }),
    gitDescriptor('stashClear', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/stashClear')],
    }),
    gitDescriptor('createTag', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/createTag'), jsonParameter(OWNER, 'name', 'git/createTag'), jsonParameter(OWNER, 'ref', 'git/createTag'), jsonParameter(OWNER, 'message', 'git/createTag')],
    }),
    gitDescriptor('deleteTag', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/deleteTag'), jsonParameter(OWNER, 'name', 'git/deleteTag')],
    }),
    gitDescriptor('setIdentity', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/setIdentity'), jsonParameter(OWNER, 'userName', 'git/setIdentity'), jsonParameter(OWNER, 'userEmail', 'git/setIdentity'), jsonParameter(OWNER, 'global', 'git/setIdentity')],
    }),
    gitDescriptor('storeCredential', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/storeCredential'), jsonParameter(OWNER, 'host', 'git/storeCredential'), jsonParameter(OWNER, 'protocol', 'git/storeCredential'), jsonParameter(OWNER, 'username', 'git/storeCredential'), jsonParameter(OWNER, 'password', 'git/storeCredential'), jsonParameter(OWNER, 'persist', 'git/storeCredential')],
    }),
    gitDescriptor('addToGitignore', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'repo', 'git/addToGitignore'), jsonParameter(OWNER, 'paths', 'git/addToGitignore')],
    }),
    // ── 设置页：把这一行生效的配置读出来 ──
    gitDescriptor('effectiveConfig', { parameters: [] }),
    // ── IDE 配置：手动指定 Git 路径 ──
    gitDescriptor('gitPathSettings', { parameters: [] }),
    gitDescriptor('saveGitPathSettings', {
      parameters: [jsonParameter(OWNER, 'patch', 'git/saveGitPathSettings')],
    }),
    // ── AI 写提交信息 ──
    // 三个无业务参数的端点：参数列表为空数组，和 `effectiveConfig` 同一个形状。
    gitDescriptor('commitMessageSettings', { parameters: [] }),
    gitDescriptor('commitMessageCatalog', { parameters: [] }),
    // 推理等级：一个业务参数（provider/model 那对） + 末尾的取消信号。
    gitDescriptor('commitMessageReasoning', {
      parameters: [jsonParameter(OWNER, 'route', 'git/commitMessageReasoning')],
      cancellation: { parameter: 'signal' },
    }),
    gitDescriptor('saveCommitMessageSettings', {
      parameters: [jsonParameter(OWNER, 'patch', 'git/saveCommitMessageSettings')],
    }),
    // ⚠️ `cancellation` 必须写：host 侧 SRC 从源码里认出末尾的 `signal` 参数并
    //    把它排除出业务参数，客户端这边只有声明了 `cancellation`，
    //    `prepareInvocation` 才会把 AbortSignal 追加到实参末尾。
    gitDescriptor('generateCommitMessage', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'repo', 'git/generateCommitMessage'),
        jsonParameter(OWNER, 'request', 'git/generateCommitMessage'),
      ],
      cancellation: { parameter: 'signal' },
    }),
  ],
} as unknown as TypertRemoteContribution

/**
 * 本组件用到的调用面。
 *
 * UI 组件不能自己去读 `ctx.remote.git`：那是个服务键，必须在一个声明了它的
 * `ctx.inject([...], cb)` 作用域里读。apply() 里读一次、抓住对象、存到这里，
 * 组件再从这里取。
 */
export interface GitClientFace {
  /** git 调用面：多仓库的读 + 写 + 远程。 */
  readonly git: {
    diagnostics(sessionId: string): Promise<RemoteResult<GitDiagnostics>>
    workspace(sessionId: string): Promise<RemoteResult<GitWorkspaceFrame>>
    workspaceStream(
      sessionId: string,
      signal?: AbortSignal,
    ): RemoteStreamHandle<GitWorkspaceFrame, never>
    diff(
      sessionId: string,
      repo: string,
      path: string,
      staged: boolean,
    ): Promise<RemoteResult<GitFileDiff>>
    branches(sessionId: string, repo: string): Promise<RemoteResult<GitBranch[]>>
    remotes(sessionId: string, repo: string): Promise<RemoteResult<GitRemote[]>>
    stashList(sessionId: string, repo: string): Promise<RemoteResult<GitStashEntry[]>>
    tags(sessionId: string, repo: string): Promise<RemoteResult<GitTag[]>>
    history(sessionId: string, repo: string, limit: number, all: boolean): Promise<RemoteResult<GitCommit[]>>
    /** 提交图：拓扑序 + 全名装饰（「图表」视图专用，见 host 侧 `graph`）。 */
    graph(sessionId: string, repo: string, limit: number, all: boolean): Promise<RemoteResult<GitCommit[]>>
    commitFiles(sessionId: string, repo: string, sha: string): Promise<RemoteResult<GitCommitFile[]>>
    commitDiff(
      sessionId: string,
      repo: string,
      sha: string,
      path: string,
    ): Promise<RemoteResult<GitFileDiff>>
    commandLog(sessionId: string): Promise<RemoteResult<GitCommandLogEntry[]>>
    identity(sessionId: string, repo: string): Promise<RemoteResult<GitIdentity>>
    init(sessionId: string, dir: string): Promise<RemoteResult<GitCommandOutcome>>
    stage(sessionId: string, repo: string, paths: string[]): Promise<RemoteResult<GitCommandOutcome>>
    unstage(sessionId: string, repo: string, paths: string[]): Promise<RemoteResult<GitCommandOutcome>>
    discard(sessionId: string, repo: string, paths: string[]): Promise<RemoteResult<GitCommandOutcome>>
    deleteUntracked(
      sessionId: string,
      repo: string,
      paths: string[],
    ): Promise<RemoteResult<GitCommandOutcome>>
    applyPatch(
      sessionId: string,
      repo: string,
      path: string,
      direction: GitPatchDirection,
      patch: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    commit(
      sessionId: string,
      repo: string,
      message: string,
      amend: boolean,
      all: boolean,
      flags?: GitCommitFlags,
    ): Promise<RemoteResult<GitCommandOutcome>>
    undoLastCommit(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    switchBranch(
      sessionId: string,
      repo: string,
      name: string,
      create: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    checkoutRef(sessionId: string, repo: string, ref: string): Promise<RemoteResult<GitCommandOutcome>>
    createBranch(
      sessionId: string,
      repo: string,
      name: string,
      from: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    renameBranch(
      sessionId: string,
      repo: string,
      from: string,
      to: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    deleteBranch(
      sessionId: string,
      repo: string,
      name: string,
      force: boolean,
      remote: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    setUpstream(
      sessionId: string,
      repo: string,
      branch: string,
      upstream: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    merge(sessionId: string, repo: string, ref: string): Promise<RemoteResult<GitCommandOutcome>>
    mergeAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    cherryPickAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    cherryPickContinue(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    rebase(sessionId: string, repo: string, ref: string): Promise<RemoteResult<GitCommandOutcome>>
    rebaseAbort(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    rebaseContinue(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    cherryPick(sessionId: string, repo: string, ref: string): Promise<RemoteResult<GitCommandOutcome>>
    fetch(
      sessionId: string,
      repo: string,
      remote: string,
      prune: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    pull(sessionId: string, repo: string, rebase: boolean): Promise<RemoteResult<GitCommandOutcome>>
    push(
      sessionId: string,
      repo: string,
      setUpstream: boolean,
      force: boolean,
      tags: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    sync(sessionId: string, repo: string, rebase: boolean): Promise<RemoteResult<GitCommandOutcome>>
    addRemote(
      sessionId: string,
      repo: string,
      name: string,
      url: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    removeRemote(
      sessionId: string,
      repo: string,
      name: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    setRemoteUrl(
      sessionId: string,
      repo: string,
      name: string,
      url: string,
      push: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    stashPush(
      sessionId: string,
      repo: string,
      includeUntracked: boolean,
      message: string,
      keepIndex: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    stashApply(
      sessionId: string,
      repo: string,
      index: number,
      pop: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    stashDrop(sessionId: string, repo: string, index: number): Promise<RemoteResult<GitCommandOutcome>>
    /** 清空所有 stash（`git stash clear`）—— 不可逆，界面要过一次勾选确认。 */
    stashClear(sessionId: string, repo: string): Promise<RemoteResult<GitCommandOutcome>>
    createTag(
      sessionId: string,
      repo: string,
      name: string,
      ref: string,
      message: string,
    ): Promise<RemoteResult<GitCommandOutcome>>
    deleteTag(sessionId: string, repo: string, name: string): Promise<RemoteResult<GitCommandOutcome>>
    setIdentity(
      sessionId: string,
      repo: string,
      userName: string,
      userEmail: string,
      global: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    storeCredential(
      sessionId: string,
      repo: string,
      host: string,
      protocol: string,
      username: string,
      password: string,
      persist: boolean,
    ): Promise<RemoteResult<GitCommandOutcome>>
    addToGitignore(
      sessionId: string,
      repo: string,
      paths: string[],
    ): Promise<RemoteResult<GitCommandOutcome>>
    /** 这一行 loader 喂进来的生效配置（设置页用）。 */
    effectiveConfig(): Promise<RemoteResult<GitEffectiveConfig>>
    /** IDE 配置「Git 路径」：当前手动设置（空串 = 自动查找）。 */
    gitPathSettings(): Promise<RemoteResult<GitPathSettings>>
    /** IDE 配置「Git 路径」：保存或清除手动路径。 */
    saveGitPathSettings(patch: GitPathSettingsPatch): Promise<RemoteResult<GitPathSettings>>
    /** AI 写提交信息：当前生效设置（设置页用）。 */
    commitMessageSettings(): Promise<RemoteResult<GitCommitMessageSettings>>
    /** AI 写提交信息：模型下拉数据源。 */
    commitMessageCatalog(): Promise<RemoteResult<GitCommitMessageCatalog>>
    /** AI 写提交信息：某个 provider/model 上可选的推理等级。 */
    commitMessageReasoning(
      route: GitCommitMessageRoute,
      signal?: AbortSignal,
    ): Promise<RemoteResult<GitCommitMessageReasoning>>
    /** AI 写提交信息：保存设置。 */
    saveCommitMessageSettings(
      patch: GitCommitMessageSettingsPatch,
    ): Promise<RemoteResult<GitCommitMessageSettings>>
    /** AI 写提交信息：生成（`signal` 走传输取消，不是业务参数）。 */
    generateCommitMessage(
      sessionId: string,
      repo: string,
      request: GitCommitMessageRequest,
      signal?: AbortSignal,
    ): Promise<RemoteResult<GitCommitMessageResult>>
  }
}

/**
 * 设置页要摊开的那几项。
 *
 * 与 host 侧 `GitConfig` 对齐 —— 和当初 `DevtoolsHello` 一样，跨 host/client
 * 边界的形状两边各写一份（客户端不 import host 的 `config.ts`：那个文件会
 * 读 `process.platform`，而客户端 bundle 里没有 node）。
 */
export interface GitEffectiveConfig {
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  readonly panel: boolean
  readonly tools: boolean
  readonly maxStatusBytes: number
  readonly maxDiffBytes: number
  readonly debounceMs: number
  readonly pollMs: number
  readonly mutateTimeoutMs: number
  readonly repositoryScanMaxDepth: number
  readonly repositoryScanIgnoredFolders: readonly string[]
  readonly pullMode: 'merge' | 'rebase' | 'ff-only'
  readonly untrackedChanges: 'mixed' | 'separate' | 'hidden'
  readonly credentialHelper: string
  /** 同步时用变基整合（VSCode 的 `git.rebaseWhenSync`，默认 false）。 */
  readonly rebaseWhenSync: boolean
  /** 推送被拒时自动 fetch + pull 再重推一次（默认 true）。 */
  readonly pushAutoSync: boolean
  /** 是否允许强制推送（VSCode 的 `git.allowForcePush`，默认 **false**）。 */
  readonly allowForcePush: boolean
  /** 强推前弹确认框（VSCode 的 `git.confirmForcePush`，默认 true）。 */
  readonly confirmForcePush: boolean
  /** 强推 argv 带 `--force-if-includes`（VSCode 的 `git.useForcePushIfIncludes`）。 */
  readonly useForcePushIfIncludes: boolean
  /** 每次提交都带 `--signoff`（VSCode 的 `git.alwaysSignOff`，默认 false）。 */
  readonly alwaysSignOff: boolean
  /** 是否允许 `--no-verify`（VSCode 的 `git.allowNoVerifyCommit`，默认 false）。 */
  readonly allowNoVerifyCommit: boolean
  /** 空提交前弹确认框（VSCode 的 `git.confirmEmptyCommits`，默认 true）。 */
  readonly confirmEmptyCommits: boolean
  /** AI 写提交信息：部署默认（用户改过的话，实际生效值见 `commitMessageSettings()`）。 */
  readonly commitMessageEnabled: boolean
  readonly commitMessageProvider: string
  readonly commitMessageModel: string
  readonly commitMessagePrompt: string
}

/**
 * 提交时可叠加的规范件。
 *
 * 与 host 侧 `commit.ts` 的 `GitCommitFlags` 对齐 —— 跨 host/client 边界的形状
 * 两边各写一份（客户端不 import host 的 `commit.ts`：那个文件属于宿主那一半，
 * 客户端 bundle 里不该有它）。
 */
export interface GitCommitFlags {
  /** 加 `--signoff`。 */
  readonly signoff?: boolean
  /** 加 `--no-verify`（受 `allowNoVerifyCommit` 门控）。 */
  readonly noVerify?: boolean
  /** 加 `--allow-empty`。 */
  readonly allowEmpty?: boolean
}

/** 当前已挂载的调用面；未挂载时为 undefined。 */
let face: GitClientFace | undefined

/**
 * 由 apply() 在 Remote 命名空间就绪后调用。
 * @param next - 命名空间对象上本组件用到的方法。
 */
export function installGitClient(next: GitClientFace): void {
  face = next
}

/**
 * 取当前调用面。
 * @returns 调用面，或 undefined（Remote 尚未就绪 / 已卸载）。
 */
export function gitClient(): GitClientFace | undefined {
  return face
}
