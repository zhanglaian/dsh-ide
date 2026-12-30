/**
 * GitRunner —— 本插件唯一的 git 进程入口。
 *
 * 纪律（对照设计文档第 17 条）：
 * - **只用 `ctx.subprocess`**，绝不用 `node:child_process`
 * - **argv 数组，永不经过 shell** —— 路径/分支名里的空格、引号、`$` 都不会被解释
 * - cwd 由调用方给（来自 session 的 workspace root，不用 `process.cwd()`）
 *
 * ⚠️ 与实施方案 §3.4 伪代码的三处出入（已按实际 d.ts 核实）：
 * 1. `spawn(spec)` **是同步的**，直接返回 handle，不是 Promise
 * 2. 退出事实在 `handle.done`（`Promise<SubprocessOutcome>`）；
 *    `handle.waitForExit()` 返回的是 `boolean`（托管进程组是否清空），**不是** exit 事实
 * 3. `terminalEnvironment()` 返回 `{platform, defaultShell}`，**不是** 环境变量表。
 *    provider 自己会把 `scrubbedParentEnv()` 作为基底并合并 spec 的 `env`，所以这里
 *    默认不传 `env` —— 也就自动继承了 `SSH_AUTH_SOCK`（见 §3.2 验证 1）。
 */
import type { Context } from '@deepseek-ai/cordis'
// 只为拉进 `ctx.subprocess` 的模块增强（纯类型，运行时不留导入）。
import type {} from '@deepseek-ai/dsh-subprocess'

/** 一次 git 调用的输入。 */
export interface GitRunOptions {
  /** 工作目录：必须是某个 session 的 workspace root。 */
  readonly cwd: string
  /** 额外环境变量；provider 会把它合并到已清洗的父环境之上。 */
  readonly env?: Readonly<Record<string, string>>
  /** 写进子进程 stdin 的内容（如 `commit -F -` 的提交消息）。 */
  readonly stdin?: string
  /** 单条流的内存上限，默认 1 MiB；溢出保留尾部并置 truncated。 */
  readonly maxBytes?: number
  /** 超时；到点走 provider 的终止流程。 */
  readonly timeoutMs?: number
  /** 调用方取消。 */
  readonly signal?: AbortSignal
}

/** 一次 git 调用的结果。 */
export interface GitRunResult {
  /** 退出码；被信号杀死时为 -1。 */
  readonly exitCode: number
  /** 终止信号；正常退出为 null。 */
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  /** 任一条流被截断。 */
  readonly truncated: boolean
}

/** git 调用失败（非零退出或 spawn 失败）。 */
export class GitError extends Error {
  /**
   * @param message - 诊断正文。
   * @param result - 失败调用的结果快照。
   */
  constructor(
    message: string,
    readonly result: GitRunResult,
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** 单条流的内存上限：状态与 diff 都是文本，1 MiB 足够，溢出时明确标记。 */
const DEFAULT_MAX_BYTES = 1024 * 1024

/** 终止流程的宽限时间。 */
const GRACE_MS = 5000

/**
 * 每条 git 调用都带的全局选项。
 *
 * - `--no-pager`：输出走管道，但显式关掉分页更保险
 * - `-c core.quotepath=false`：**关键**。默认 git 会把非 ASCII 路径写成
 *   `"\344\270\255\346\226\207"` 这种八进制转义，关掉之后路径原样是 UTF-8
 */
const BASE_ARGS = ['--no-pager', '-c', 'core.quotepath=false'] as const

/**
 * 每条 git 调用都注入的环境变量。
 *
 * ★ 这三个都是**阶段 7 才发现的必需项**，缺一个就会出现"命令永远不返回"：
 *
 * - `GIT_TERMINAL_PROMPT=0`：子进程的 stdin 是 `ignore`，但 git 仍然会去
 *   `/dev/tty` 上问用户名密码 —— 在没有控制终端的宿主里表现为**卡死**。
 *   关掉之后 git 立刻失败并给出 `could not read Username`，我们才有机会
 *   把它分类成 `auth-required` 并弹凭据框。
 * - `GIT_EDITOR=true`：`rebase --continue`、`merge`（非 fast-forward 且需要
 *   写提交信息）都会拉起编辑器。`true` 这个命令什么都不做、退出码 0，
 *   等价于"用默认消息继续"，正是我们要的。
 * - `GIT_SEQUENCE_EDITOR=true`：同上，交互式 rebase 的待办清单。
 */
const BASE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  /**
   * ★ **读命令不许写索引**。
   *
   * `git status` / `git diff` 在索引的 stat 缓存过期时会顺手把刷新后的索引写回
   * （optional lock）。面板的 `workspaceStream` 每 `pollMs` 一次、外加每次文件变动
   * debounce 150ms 就会跑一次 status，而用户刚写完文件（新增 + 修改）马上点提交时，
   * `git add -A` / `git commit` 正好和这次 status 撞在 `.git/index.lock` 上：
   *
   *     fatal: Unable to create '…/.git/index.lock': File exists.
   *
   * 表现就是「第一次提交报错，再点一次就好了」（第一次的 add 常常已经把改动写进
   * 索引）。`GIT_OPTIONAL_LOCKS=0` 让所有 **optional** 锁直接跳过 —— 必需锁
   * （add/commit/fetch 真正写仓库时）不受影响，属于 git 官方给后台轮询类工具的
   * 推荐用法。写入方仍然有 `mutate()` 的串行队列 + index.lock 重试兜底。
   */
  GIT_OPTIONAL_LOCKS: '0',
}

/** 一次调用的记录（给「Git 输出」视图用）。 */
export interface GitRunRecord {
  readonly args: readonly string[]
  readonly cwd: string
  readonly exitCode: number
  readonly durationMs: number
  /** 失败时的 stderr/stdout 摘要（前几行）。 */
  readonly error?: string
  readonly truncated: boolean
}

/**
 * 把一次 git 调用跑成一个结果。
 *
 * 无状态、可共享；`git` 可执行文件路径解析一次后缓存。
 */
export class GitRunner {
  /** 解析到的 git 绝对路径；进程生命周期内不变。 */
  private executable: Promise<string> | undefined

  /**
   * @param ctx - 承载 subprocess 服务的 host 上下文。
   * @param onRun - 每次调用结束后的回调（「Git 输出」视图与日志用）。
   */
  constructor(
    private readonly ctx: Context,
    private readonly onRun?: (record: GitRunRecord) => void,
  ) {}

  /**
   * 跑一条 git 子命令。
   * @param args - 不含 `git` 本身的参数数组。
   * @param opts - cwd、env、stdin、上限、超时与取消。
   * @returns 退出码与两条流的文本。
   * @throws {GitError} spawn 失败时。
   */
  async run(args: readonly string[], opts: GitRunOptions): Promise<GitRunResult> {
    const exe = await this.resolve()
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
    // 超时用 AbortSignal.timeout 表达，和调用方自己的 signal 合成一条。
    const deadline =
      opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs)
    const signal =
      deadline === undefined
        ? opts.signal
        : opts.signal === undefined
          ? deadline
          : AbortSignal.any([opts.signal, deadline])

    const startedAt = Date.now()
    let handle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [exe, ...BASE_ARGS, ...args],
        cwd: opts.cwd,
        stdio: {
          stdin: opts.stdin === undefined ? 'ignore' : 'pipe',
          stdout: { maxBytes },
          stderr: { maxBytes },
        },
        graceMs: GRACE_MS,
        // 调用方给的 env 覆盖在默认注入之上（`GIT_SSH_COMMAND` 之类要能改）。
        env: { ...BASE_ENV, ...opts.env },
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (cause) {
      this.record(args, opts.cwd, -1, startedAt, String(cause), false)
      throw new GitError(`spawn git ${args.join(' ')} failed: ${String(cause)}`, {
        exitCode: -1,
        signal: null,
        stdout: '',
        stderr: String(cause),
        truncated: false,
      })
    }

    if (opts.stdin !== undefined) {
      handle.stdin?.write(opts.stdin)
      handle.stdin?.end()
    }

    const outcome = await handle.done
    const out = handle.collected.stdout?.readFrom(0)
    const err = handle.collected.stderr?.readFrom(0)
    const result: GitRunResult = {
      exitCode: outcome.exitCode ?? -1,
      signal: outcome.signal,
      stdout: out?.text ?? '',
      stderr: err?.text ?? '',
      truncated: (out?.lossy ?? false) || (err?.lossy ?? false),
    }
    this.record(
      args,
      opts.cwd,
      result.exitCode,
      startedAt,
      result.exitCode === 0 ? undefined : (result.stderr.trim() === '' ? result.stdout : result.stderr),
      result.truncated,
    )
    return result
  }

  /** 把一次调用记进「Git 输出」（回调由 GitService 提供）。 */
  private record(
    args: readonly string[],
    cwd: string,
    exitCode: number,
    startedAt: number,
    error: string | undefined,
    truncated: boolean,
  ): void {
    this.onRun?.({
      args,
      cwd,
      exitCode,
      durationMs: Date.now() - startedAt,
      ...(error === undefined || error.trim() === ''
        ? {}
        : { error: error.trim().split('\n').slice(0, 6).join('\n') }),
      truncated,
    })
  }

  /**
   * 跑一条 git 子命令，非零退出即抛。
   * @param args - 不含 `git` 本身的参数数组。
   * @param opts - 同 {@link run}。
   * @returns 成功的结果。
   * @throws {GitError} 退出码非 0，或 spawn 失败。
   */
  async runOrThrow(args: readonly string[], opts: GitRunOptions): Promise<GitRunResult> {
    const result = await this.run(args, opts)
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() === '' ? result.stdout.trim() : result.stderr.trim()
      throw new GitError(`git ${args.join(' ')} exited ${String(result.exitCode)}: ${detail}`, result)
    }
    return result
  }

  /**
   * 这个目录是不是 git 仓库（有 worktree）。
   * @param cwd - 待检目录。
   * @param signal - 取消。
   * @returns `git rev-parse --is-inside-work-tree` 是否回 `true`。
   */
  async isRepository(cwd: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.run(['rev-parse', '--is-inside-work-tree'], {
      cwd,
      ...(signal === undefined ? {} : { signal }),
    })
    return result.exitCode === 0 && result.stdout.trim() === 'true'
  }

  /**
   * 解析并缓存 `git` 可执行文件路径。
   * @returns git 的绝对路径。
   */
  private resolve(): Promise<string> {
    const cached = this.executable
    if (cached !== undefined) return cached
    const resolved = this.ctx.subprocess.resolveExecutable('git')
    this.executable = resolved
    return resolved
  }
}
