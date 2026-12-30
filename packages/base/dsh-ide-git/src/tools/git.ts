/**
 * 阶段 6：把 Git 面板的能力注册成 Agent 工具（阶段 7：多仓库）。
 *
 * §8.4：**VSCode 的 Git 面板对 Agent 不可用。** Agent 只能自己拼
 * `git diff --stat` 之类的命令再解析输出，既容易出错又和面板看到的不一致。
 * 这里把面板用的同一套解析（`parseStatusV2` / `parseUnifiedDiff`）暴露出去，
 * Agent 拿到的就是**人看到的那份数据**。
 *
 * ⚠️ 写操作（stage / commit）**不做二次确认** —— 它们和面板上的按钮
 * 走的是同一个 `mutate()`，一样会串行化、一样会被 `invalidRepoPaths`
 * 拦住越界路径。真正的护栏在 DSH 的审批层（`tools/pre-execute`），
 * 不在这里重复发明一套。
 *
 * ★ 多仓库之后每个工具都多了一个**可选** `repo` 参数：工作区里只有一个仓库时
 * 模型不用管它；有多个时必须点名（`git_status` 会把仓库列表和各自的改动都列出来，
 * 模型照抄就行）。
 */
import { defineTool, type ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { GitService } from '../service.js'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { GitFileStatus } from '../status.js'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { pickRepo } from '../pick.js'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'

/** 文件状态压成模型看得懂的形状。 */
function slimFile(file: GitFileStatus): Record<string, unknown> {
  return {
    path: file.path,
    code: file.code,
    ...(file.origPath === undefined ? {} : { origPath: file.origPath }),
  }
}

/**
 * 取一次工作区帧并挑出目标仓库。
 *
 * 挑仓库的规则在 `../git/pick.ts`（纯函数，单独有测试）—— 重名时它宁可报错
 * 让模型改用路径，也不替它猜一个仓库：猜错的后果是把改动提交到别的项目上。
 */
async function resolveRepo(
  service: GitService,
  scope: WorkspaceFileScope,
  requested: string | undefined,
): Promise<{ repo: string; frame: Awaited<ReturnType<GitService['workspace']>> }> {
  const frame = await service.workspace(scope)
  const repo = pickRepo(
    frame.repos.map((entry) => ({ id: entry.repo.id, name: entry.repo.name, root: entry.repo.root })),
    requested,
  )
  return { repo, frame }
}

/**
 * 注册全部 git 工具。
 *
 * @param ctx - 插件上下文。
 * @param service - 已经挂上的 `GitService`。
 */
export function registerGitTools(ctx: Context, service: GitService): void {
  const tools: ToolRuntime = ctx.tools

  tools.register(
    defineTool({
      name: 'git_status',
      description:
        'Inspect the working tree: which repositories exist, their branches, ahead/behind, and the staged/unstaged/untracked files.' +
        'Look before you edit and again after — never guess what you changed.' +
        'Note that an `MM` file shows up in both the staged and the unstaged list; that is git semantics, not double counting.' +
        'With several repositories in the workspace each entry carries a repo field (the workspace-root repository has an empty repo, ' +
        'shown as "workspace root"); later tools use it to address the repository.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            root: { type: 'string', required: true },
            repositories: { type: 'array', required: true, items: { type: 'json' } },
          },
        },
        render: (_args, value) => {
          if (value.repositories.length === 0) return textBlock('No git repository in this workspace.')
          // 多仓库时把"哪个是工作区根"直接写在脸上：根仓库的 repo 是空串，
          // 光看名字（dzprint 的根仓库和它里面的代码仓库都叫 dzprint）分不出来。
          const multi = value.repositories.length > 1
          const parts = value.repositories.map((raw) => {
            const repo = raw as Record<string, JsonValue>
            const name = String(repo.name)
            // 子目录仓库把相对路径也写上：重名时（dzprint 的根仓库与代码仓库同名）
            // 光有目录名模型没法点名。
            const id = typeof repo.repo === 'string' ? repo.repo : ''
            const label = id === '' ? (multi ? `${name} (workspace root)` : name) : `${name}（${id}）`
            if (typeof repo.error === 'string') return `${label}: failed to read (${repo.error})`
            const branch = repo.branch === undefined ? 'unknown branch' : String(repo.branch)
            const bits: string[] = []
            for (const [key, groupLabel] of [
              ['conflicted', 'conflicted'],
              ['staged', 'staged'],
              ['unstaged', 'unstaged'],
              ['untracked', 'untracked'],
            ] as const) {
              const list = repo[key]
              if (Array.isArray(list) && list.length > 0) bits.push(`${String(list.length)} ${groupLabel}`)
            }
            const track =
              repo.upstream === undefined
                ? ''
                : ` ↑${String(repo.ahead ?? 0)} ↓${String(repo.behind ?? 0)}`
            return `${label} (${branch}${track}): ${bits.length === 0 ? 'clean' : bits.join(', ')}`
          })
          return textBlock(parts.join('\n'))
        },
      },
      // 只读：模型可以并行发几个查询，不必一个一个排队
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const frame = await service.workspace(await agentScope(exec, ctx))
        return {
          root: frame.root,
          repositories: frame.repos.map((entry) => {
            const repo: Record<string, JsonValue> = {
              repo: entry.repo.id,
              name: entry.repo.name,
              kind: entry.repo.kind,
              path: entry.repo.root,
            }
            if (entry.error !== undefined) {
              repo.error = entry.error
              return repo
            }
            const snapshot = entry.frame?.snapshot
            const groups = entry.frame?.groups
            if (snapshot === undefined || groups === undefined) return repo
            if (snapshot.branch.head !== undefined) repo.branch = snapshot.branch.head
            if (snapshot.branch.upstream !== undefined) repo.upstream = snapshot.branch.upstream
            repo.ahead = snapshot.branch.ahead
            repo.behind = snapshot.branch.behind
            repo.clean = snapshot.files.length === 0
            repo.conflicted = groups.conflicted.map((file) => slimFile(file) as unknown as JsonValue)
            repo.staged = groups.staged.map((file) => slimFile(file) as unknown as JsonValue)
            repo.unstaged = groups.unstaged.map((file) => slimFile(file) as unknown as JsonValue)
            repo.untracked = groups.untracked.map((file) => slimFile(file) as unknown as JsonValue)
            return repo
          }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'git_diff',
      description:
        'Inspect one file\'s changes (unified diff, already parsed into structured data).' +
        'Use this to review your own edits — easier to read than a raw diff and never truncated by terminal width.' +
        'Untracked files work too (they are read and reported as fully added).',
      parameters: {
        path: { type: 'string', required: true, description: 'Path relative to the repository root.' },
        repo: {
          type: 'string',
          description:
            'Workspace-relative path, absolute path, or repository directory name; may be omitted when there is only one repository (write `.` for the root repository).',
        },
        staged: { type: 'boolean', description: 'true = show the staged version; omitted = show the working tree.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            repo: { type: 'string', required: true },
            binary: { type: 'boolean', required: true },
            synthesized: { type: 'boolean', required: true },
            added: { type: 'integer', required: true },
            removed: { type: 'integer', required: true },
            truncated: { type: 'boolean', required: true },
            hunks: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  header: { type: 'string', required: true },
                  lines: { type: 'array', required: true, items: { type: 'string' } },
                },
              },
            },
            raw: { type: 'string' },
            rawReason: { type: 'string' },
          },
        },
        render: (_args, value) =>
          textBlock(
            // ★ 多仓库时把仓库名写在最前面：同一个相对路径可能存在于好几个仓库里
            //   （实测模型看到 `pnpm-lock.yaml：+7446 −0` 时没法确认读的是哪个仓库，
            //   还得再查一次）。根仓库的 repo 是空串，所以只有嵌套仓库才加前缀。
            (value.repo === '' ? '' : `${value.repo}/`) +
              (value.binary
                ? `${value.path}: binary file, no diff available.`
                : `${value.path}：+${String(value.added)} −${String(value.removed)}` +
                    (value.raw === undefined ? '' : ' (no line diff; the raw content is included)')),
          ),
      },
      // 只读：模型可以并行发几个查询，不必一个一个排队
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const { repo } = await resolveRepo(service, scope, args.repo)
        const diff = await service.diff(scope, repo, args.path, args.staged ?? false)
        return {
          path: diff.path,
          repo,
          binary: diff.binary,
          synthesized: diff.synthesized,
          added: diff.totals.added,
          removed: diff.totals.removed,
          truncated: diff.truncated,
          hunks: diff.hunks.map((hunk) => ({
            header: hunk.header,
            lines: hunk.lines.map(
              (line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`,
            ),
          })),
          ...(diff.raw === undefined ? {} : { raw: diff.raw }),
          ...(diff.rawReason === undefined ? {} : { rawReason: diff.rawReason }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'git_stage',
      description:
        'Add files to the index (equivalent to git add).' +
        'To stage only your own files, **list them explicitly** — never use . and sweep up other people\'s changes.',
      parameters: {
        paths: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: 'List of paths relative to the repository root.',
        },
        repo: {
          type: 'string',
          description:
            'Workspace-relative path, absolute path, or repository directory name; may be omitted when there is only one repository (write `.` for the root repository).',
        },
        unstage: { type: 'boolean', description: 'true = unstage instead of stage.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            summary: { type: 'string', required: true },
            repo: { type: 'string', required: true },
          },
        },
        render: (_args, value) =>
          textBlock(
            `${value.repo === '' ? '' : `${value.repo}：`}${value.summary}`,
          ),
      },
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const { repo } = await resolveRepo(service, scope, args.repo)
        const outcome =
          args.unstage === true
            ? await service.unstage(scope, repo, [...args.paths])
            : await service.stage(scope, repo, [...args.paths])
        return { ok: outcome.ok, summary: outcome.summary, repo }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'git_commit',
      description:
        'Commit what is in the index. State **why** in message, not just what changed.' +
        'Run git_status first to confirm the index holds only what you intend to commit.' +
        'When the working tree still has unstaged changes (including **untracked** new files), commit everything with all: true — ' +
        'it is VSCode\'s "Stage All Changes and Commit".',
      parameters: {
        message: { type: 'string', required: true, description: 'Commit message.' },
        repo: {
          type: 'string',
          description:
            'Workspace-relative path, absolute path, or repository directory name; may be omitted when there is only one repository (write `.` for the root repository).',
        },
        amend: { type: 'boolean', description: 'true = amend the previous commit (--amend).' },
        all: {
          type: 'boolean',
          description:
            'true = stage every change (untracked files included) and commit in one step.' +
            'Do not call git_stage first — this parameter does exactly that.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            summary: { type: 'string', required: true },
            repo: { type: 'string', required: true },
            head: { type: 'string' },
            hint: { type: 'string' },
          },
        },
        render: (_args, value) =>
          textBlock(
            `${value.repo === '' ? '' : `${value.repo}：`}` +
              (value.hint === undefined ? value.summary : `${value.summary}（${value.hint}）`),
          ),
      },
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const { repo } = await resolveRepo(service, scope, args.repo)
        const outcome = await service.commit(
          scope,
          repo,
          args.message,
          args.amend ?? false,
          args.all ?? false,
        )
        return {
          ok: outcome.ok,
          summary: outcome.summary,
          repo,
          ...(outcome.head === undefined ? {} : { head: outcome.head }),
          ...(outcome.hint === undefined ? {} : { hint: outcome.hint }),
        }
      },
    }),
  )
}
