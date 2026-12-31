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
import { join } from 'node:path'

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
 * 手动指定的 Git 路径候选。
 *
 * 用户既可以填可执行文件本身（`C:\Program Files\Git\cmd\git.exe`），也可以填
 * 安装目录（`C:\Program Files\Git` 或它的 `cmd` / `bin` 子目录）。目录的形态
 * 交给 `ctx.subprocess.resolveExecutable()` 判断，不自己读文件系统。
 *
 * @param configured - 用户填写的路径。
 * @returns 依次尝试的候选（包含原值）。
 */
function configuredGitCandidates(configured: string): string[] {
  return [
    configured,
    join(configured, 'cmd', 'git.exe'),
    join(configured, 'cmd', 'git'),
    join(configured, 'bin', 'git.exe'),
    join(configured, 'bin', 'git'),
    join(configured, 'git.exe'),
    join(configured, 'git'),
  ]
}

/**
 * PATH 里找不到 Git 时的兜底安装位置。
 *
 * 典型场景：DSH 启动时机器上还没装 Git，用户装好之后进程的 PATH 不会自动刷新。
 * 常见安装位置能覆盖绝大多数 Windows 安装（系统级 / 用户级），Windows 之外也补
 * 上 Homebrew 与系统目录，免得 GUI 拉起的进程 PATH 不完整。
 *
 * @returns 候选可执行文件路径。
 */
function fallbackGitCandidates(): string[] {
  if (process.platform === 'win32') {
    const bases = [
      process.env['ProgramW6432'],
      process.env['ProgramFiles'],
      process.env['ProgramFiles(x86)'],
    ].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    const candidates = bases.flatMap((base) => [
      join(base, 'Git', 'cmd', 'git.exe'),
      join(base, 'Git', 'bin', 'git.exe'),
    ])
    const local = process.env['LOCALAPPDATA']
    if (local !== undefined && local.trim() !== '') {
      candidates.push(join(local, 'Programs', 'Git', 'cmd', 'git.exe'))
    }
    return candidates
  }
  if (process.platform === 'darwin') {
    return ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']
  }
  return ['/usr/bin/git', '/usr/local/bin/git']
}

/**
 * 把一次 git 调用跑成一个结果。
 *
 * 无状态、可共享；`git` 可执行文件路径解析一次后缓存。
 */
export class GitRunner {
  /** 解析到的 git 绝对路径；成功后缓存，失败会被清掉以便下次重试。 */
  private executable: Promise<string> | undefined
  /** 用户手动设置的 Git 路径；undefined = 自动查找。 */
  private configuredPath: string | undefined

  /**
   * @param ctx - 承载 subprocess 服务的 host 上下文。
   * @param onRun - 每次调用结束后的回调（「Git 输出」视图与日志用）。
   */
  constructor(
    private readonly ctx: Context,
    private readonly onRun?: (record: GitRunRecord) => void,
  ) {}

  /**
   * 设置或清除手动指定的 Git 路径。
   *
   * 变更后清掉已缓存的解析结果，下一次调用立刻按新路径重新查找（不需要重启 DSH）。
   * @param path - Git 可执行文件或安装目录；空串 / undefined = 自动查找。
   */
  setConfiguredPath(path: string | undefined): void {
    const normalized = path?.trim()
    this.configuredPath = normalized === undefined || normalized === '' ? undefined : normalized
    this.executable = undefined
  }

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
      // 缓存的路径可能已经不在了（卸载 / 移动了 Git）；清掉让下次重新解析。
      this.executable = undefined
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
   *
   * ⚠️ 只缓存**成功**的解析：Promise 一旦 reject（还没装 Git、配错路径）就清掉，
   * 下次调用重新查找 —— 否则装好 Git 之后整个 DSH 进程都会一直复用这个失败。
   * @returns git 的绝对路径。
   */
  private resolve(): Promise<string> {
    const cached = this.executable
    if (cached !== undefined) return cached
    const pending = this.resolveExecutable()
    this.executable = pending
    void pending.catch(() => {
      if (this.executable === pending) this.executable = undefined
    })
    return pending
  }

  /**
   * 按「手动路径 → PATH → 常见安装位置」的顺序解析 git。
   * @returns git 的绝对路径。
   */
  private async resolveExecutable(): Promise<string> {
    const configured = this.configuredPath
    if (configured !== undefined) {
      for (const candidate of configuredGitCandidates(configured)) {
        try {
          return await this.ctx.subprocess.resolveExecutable(candidate)
        } catch {
          // 填的是安装目录时 git 可能在 cmd/ 或 bin/ 下，继续试下一个候选。
        }
      }
      throw new Error(`Configured Git path is not usable: ${configured}`)
    }
    try {
      return await this.ctx.subprocess.resolveExecutable('git')
    } catch (primary) {
      // DSH 启动时 PATH 里没有 Git、之后才装好：进程环境不会自动刷新，
      // 所以按常见安装位置再探一次，让“装完 Git 不重启”真的成立。
      for (const candidate of fallbackGitCandidates()) {
        try {
          return await this.ctx.subprocess.resolveExecutable(candidate)
        } catch {
          // 继续探测下一个候选。
        }
      }
      throw primary
    }
  }
}
