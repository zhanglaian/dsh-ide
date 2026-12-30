/**
 * 「提交」这一步要跑的 git 命令序列。
 *
 * ## 为什么单独一个纯函数
 *
 * 面板上的「提交」有多种入口（提交按钮、⌘/Ctrl+Enter、菜单里的「提交」、仓库行那个 ✓），
 * 第十轮起它们默认都先 `git add -A` 再提交；「只提交已暂存文件」是唯一的 staged-only
 * 入口。背后都是同一个 `GitService.commit()`。它的参数组合里藏着一条**很容易写错、
 * 又很难在界面上看出来**的规则：`all` 到底包不包含**未跟踪文件**。
 *
 * 实测过的坑（用户报的："这个 git 提交插件有问题"）：
 *
 *   `git commit -a` 的 `-a` **只覆盖已跟踪文件**。工作区里全是未跟踪文件时
 *   （新写的脚本、新加的配置），它一个都不带，直接失败：
 *
 *     nothing added to commit but untracked files present (use "git add" to track)
 *
 *   用户看到的画面就是"填了消息、点了提交、弹了错误"—— 而 VSCode 的
 *   `git.suggestSmartCommit`（默认开）在这里会问一句「是否要暂存所有更改并直接
 *   提交?」，答"是"之后走的是 **`git add -A` + `git commit`**，未跟踪文件照样进。
 *
 * 所以 `all` 的语义统一定义成 **"先把所有改动写进索引，再提交"**，不再用 `-a`。
 * 这段逻辑抽成纯函数，`test/git-commit.test.mjs` 会拿真 git 仓库跑一遍
 * （`-a` 的回归代价太高：它是"静默少提交"，不是报错）。
 */

/** 提交序列里的一步。 */
export interface GitStep {
  /** 命令日志与提示里显示的动作名。 */
  readonly label: string
  /** 不含 `git` 本身的参数。 */
  readonly args: readonly string[]
  /** `message` = 这一步要把提交消息写进 stdin（`commit -F -`）。 */
  readonly stdin?: 'message'
  /** 失败分类用的动作名（`暂存` / `提交`）。 */
  readonly action: string
}

/**
 * 提交时可叠加的规范件（对齐 VSCode 的 `git.commitSigned` / `git.commitNoVerify`
 * / `git.commitEmpty` 这一簇命令）。
 *
 * 三个都是**独立**的 git 选项，可以任意组合：署名 + 跳过钩子 + 允许空提交
 * 一起传是合法的（`git commit --signoff --no-verify --allow-empty`）。
 */
export interface GitCommitFlags {
  /** 加 `--signoff`（提交信息尾部带 `Signed-off-by:`）。 */
  readonly signoff?: boolean
  /** 加 `--no-verify`（跳过 pre-commit / commit-msg 钩子）。 */
  readonly noVerify?: boolean
  /** 加 `--allow-empty`（没有改动也建一个空提交）。 */
  readonly allowEmpty?: boolean
}

/**
 * 按 `all` / `amend` / `flags` 给出要跑的步骤。
 *
 * - `all`：先 `git add -A`（尊重 `.gitignore`，含**未跟踪**文件与删除），再提交。
 *   两步之间理论上有被别的写操作插进来的窗口，但 `GitService` 的写队列是
 *   `mutate()` 级别串行的，界面在这期间也是 busy —— 和 VSCode 一样的取舍。
 * - `amend`：`--amend` 改写 HEAD，不新建提交。
 * - `flags`：`--signoff` / `--no-verify` / `--allow-empty`（见 `GitCommitFlags`）。
 *
 * ⚠️ 选项顺序按 git 的习惯排（先 `--amend` 再规范件），但这只是可读性 ——
 * git 不在乎顺序，而**测试会逐字断言 argv**，所以顺序变了测试会红，这是故意的。
 * @param all - 是否先把所有改动（含未跟踪）暂存起来。
 * @param amend - 是否改写 HEAD。
 * @param flags - 规范件（默认一个都不加）。
 * @returns 要按顺序跑的步骤。
 */
export function commitSteps(
  all: boolean,
  amend: boolean,
  flags: GitCommitFlags = {},
): readonly GitStep[] {
  return [
    ...(all
      ? ([{ label: 'Stage all changes', args: ['add', '-A'], action: 'Stage' }] as const)
      : []),
    {
      label: amend ? 'Rewrite commit' : 'Commit',
      args: [
        'commit',
        '-F',
        '-',
        ...(amend ? ['--amend'] : []),
        ...(flags.signoff === true ? ['--signoff'] : []),
        ...(flags.noVerify === true ? ['--no-verify'] : []),
        ...(flags.allowEmpty === true ? ['--allow-empty'] : []),
      ],
      stdin: 'message',
      action: 'Commit',
    },
  ]
}
