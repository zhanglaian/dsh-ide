/**
 * 仓库发现：一个工作区里到底有几个 git 仓库。
 *
 * **为什么要这一步**：DSH 的 session 只有一个 `workspaceRoot`（`header.cwd`），
 * 而开发者常把父目录当工作区打开 —— 比如打开 `~/codes`，里面有 dsh-electron /
 * dsh-mobile / dsh-plugins 三个独立仓库。VSCode 的 SCM 面板会把这几个仓库**都**
 * 列出来（`git.autoRepositoryDetection`），本插件照做。
 *
 * ★ 阶段 7+ 修掉的坑：**工作区根自己就是仓库时，它里面照样可能有别的仓库。**
 * 真实例子是 `~/codes/dzprint` —— 根目录那个仓库只管文档与方案（`.gitignore` 里
 * 明确写着"嵌套代码仓库（必须忽略）"），好几个代码仓库（`dzpod-web` / `dzprint` /
 * `dzpod-electron` / `dzprint-nuxt` / `vue-fabric-editor` / `yudao-ui-admin-vue3` /
 * `ruoyi-vue-pro` …，用户还在陆续往里克隆）各自带 `.git` 和独立远程挂在它下面。
 * 旧规则"根是仓库就到此为止"的结果是：面板只显示一个几乎空白的根仓库，
 * 用户真正在改的那些项目**一个都看不见**。
 *
 * 规则（对齐 VSCode 的 `Model.traverseWorkspaceFolder` —— 那是一个**纯目录 BFS**，
 * 判断条件只有深度 / 是否目录 / 是否叫 `.git` / 是否在忽略列表，**从不检查该目录
 * 是不是仓库**，所以"根是仓库"与"扫它的子目录"互不抑制）：
 * 1. 先看工作区根自己有没有 `.git`（目录或**文件** —— worktree / submodule 是文件）。
 *    是仓库就记一条（`kind: 'root'`，`id: ''`），**但不再"到此为止"**。
 * 2. 从根往下逐层扫子目录，深度上限 = `git.repositoryScanMaxDepth`
 *    （VSCode 默认 **1**，即只看直属子目录；`-1` 表示不限）。
 * 3. 每个带 `.git` 的目录都是一条（`kind: 'nested'`，`id` = 相对工作区根的路径），
 *    **并且继续往下扫** —— 仓库套仓库（submodule、vendored 副本、dzprint 这种
 *    "一个工作区多个项目"）在深度允许时就该被看见。深度上限才是真正的护栏，
 *    "扫到仓库就停"不是。
 * 4. 忽略 `git.repositoryScanIgnoredFolders`（VSCode 默认只有 `node_modules`），
 *    外加永远忽略 `.git` 自己。
 * 5. 目录数上限 `maxDirs` 兜底：`-1` 深度配上一棵大树时不至于跑飞，
 *    触到上限时结果里带 `truncated: true`，界面照实说"没扫完"。
 *
 * 纯函数 + 结构化 `FsLike`：可以在内存假文件系统上直接单测（见
 * `test/git-repos.test.mjs`）。
 */
import type { FsDirEntryLike, FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { listDirIfPresent } from '@zhangzhian/dsh-ide-shared/fs-util'

/** 一个被发现的仓库。 */
export interface RepoDiscovery {
  /**
   * 仓库身份：**相对工作区根**的路径。
   *
   * 工作区根本身就是仓库时是空串；子目录仓库是 `sub/dir` 这种相对路径。
   * 线上所有 git 端点的可选 `repo` 参数收的就是它。
   */
  readonly id: string
  /** 展示名：目录名（VSCode 用文件夹名当仓库名）。 */
  readonly name: string
  /** 绝对路径。 */
  readonly root: string
  /** 工作区根自己，还是扫出来的子目录仓库。 */
  readonly kind: 'root' | 'nested'
  /**
   * 相对工作区根的层数：根仓库 `0`，直属子目录里的仓库 `1`，再往下递增。
   *
   * 排序不靠它（`id` 排序已经保证"根在前、其余按路径"），它回答的是另一个问题：
   * "这个仓库埋得多深" —— 深度上限调小之后哪个仓库会消失，看它就知道。
   * 单测里也用它钉住深度语义（`web/vendor/lib` 是深度 3）。
   */
  readonly depth: number
}

/** 一次扫描的元信息，给界面写"为什么没看到我的仓库"。 */
export interface GitScanInfo {
  /** 生效的深度上限；`-1` 表示不限。 */
  readonly maxDepth: number
  /** 实际列过的目录数。 */
  readonly visited: number
  /** 因为黑名单而整棵跳过的目录名（去重，便于界面解释）。 */
  readonly skipped: readonly string[]
  /** 触到目录数上限提前收工。 */
  readonly truncated: boolean
  /**
   * 扫到几个**子目录里的**仓库（`kind === 'nested'`，不含工作区根那一个）。
   *
   * ⚠️ 两种"多仓库"都会让它 > 0，界面要分开说：
   * - 工作区根**不是**仓库（`~/codes` 里三个项目）→ 全部仓库都是 nested
   * - 工作区根**是**仓库（dzprint）→ nested 就是"根仓库里面套着的那几个"，
   *   靠 `repos` 里有没有 `kind === 'root'` 区分
   */
  readonly nested: number
}

/** 发现结果。 */
export interface RepoDiscoveryResult {
  readonly repos: readonly RepoDiscovery[]
  readonly scan: GitScanInfo
}

/** 扫描选项。 */
export interface RepoScanOptions {
  /** 深度上限：`1` 只看直属子目录；`-1` 不限。 */
  readonly maxDepth: number
  /** 目录名黑名单（`.git` 永远在内）。 */
  readonly ignoredFolders: readonly string[]
  /** 列目录总数上限，防止 `-1` 深度在大树上跑飞。 */
  readonly maxDirs: number
  readonly signal?: AbortSignal | undefined
}

/** 默认跳过的目录名（对齐 VSCode 的 `git.repositoryScanIgnoredFolders`）。 */
export const DEFAULT_IGNORED_FOLDERS: readonly string[] = ['node_modules']

/** 列目录总数上限。默认深度只有 1，这个数只在有人把深度设成 -1 时才可能触到。 */
export const DEFAULT_MAX_DIRS = 2000

/** 取路径最后一段；根路径（`/`）退化成原串。 */
export function baseName(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const last = cut >= 0 ? trimmed.slice(cut + 1) : trimmed
  return last === '' ? path : last
}

/**
 * 这层目录项里有没有 `.git`。
 *
 * **目录和文件都算**：普通仓库的 `.git` 是目录，而 `git worktree` 与 submodule
 * 里的 `.git` 是一个写着 `gitdir: …` 的**文件**。只认目录会把这两类漏掉。
 * @param entries - 一层目录项。
 * @returns 有没有 `.git`。
 */
export function hasGitEntry(entries: readonly FsDirEntryLike<unknown>[]): boolean {
  return entries.some((entry) => entry.name === '.git')
}

/**
 * 扫出工作区里的全部 git 仓库。
 * @param fs - 文件系统（`ctx.fs` 结构上满足）。
 * @param root - 工作区根的绝对路径。
 * @param options - 深度、黑名单与上限。
 * @returns 仓库列表（根仓库在首位，其余按路径排序）与扫描元信息。
 */
export async function discoverRepos<T>(
  fs: FsLike<T>,
  root: string,
  options: RepoScanOptions,
): Promise<RepoDiscoveryResult> {
  const ignored = new Set<string>([...options.ignoredFolders, '.git'])
  const skipped = new Set<string>()
  let visited = 0
  let truncated = false

  const rootEntries = await listDirIfPresent(fs, root, '', options.signal)
  visited += 1

  const repos: RepoDiscovery[] = []
  // ⚠️ 根是仓库时**不再提前返回**：它下面的嵌套仓库正是 dzprint 那种工作区里
  //    用户真正在改的东西（见文件头注释）。
  if (hasGitEntry(rootEntries)) {
    repos.push({ id: '', name: baseName(root), root, kind: 'root', depth: 0 })
  }

  /** 从一层目录项里挑出可以继续看的子目录（跳过黑名单）。 */
  const subdirs = (
    entries: readonly FsDirEntryLike<T>[],
    dir: string,
  ): Array<{ id: string; name: string }> => {
    const out: Array<{ id: string; name: string }> = []
    for (const entry of entries) {
      if (entry.type !== 'directory') continue
      if (ignored.has(entry.name)) {
        skipped.add(entry.name)
        continue
      }
      out.push({ id: dir === '' ? entry.name : `${dir}/${entry.name}`, name: entry.name })
    }
    return out
  }

  // 广度优先：`depth` 是从工作区根算起的层数（直属子目录 = 1）。
  // 每个目录**只列一次** —— 同一次 `listDir` 既回答"这里是不是仓库"，
  // 也回答"再往下有哪些目录"。
  let candidates = subdirs(rootEntries, '')
  let depth = 1
  while (candidates.length > 0 && (options.maxDepth === -1 || depth <= options.maxDepth)) {
    const next: Array<{ id: string; name: string }> = []
    for (const candidate of candidates) {
      if (options.signal?.aborted === true) {
        return finish(repos, visited, skipped, options, truncated)
      }
      if (visited >= options.maxDirs) {
        truncated = true
        break
      }
      const entries = await listDirIfPresent(fs, root, candidate.id, options.signal)
      visited += 1
      if (hasGitEntry(entries)) {
        repos.push({
          id: candidate.id,
          name: candidate.name,
          root: `${root}/${candidate.id}`,
          kind: 'nested',
          depth,
        })
      }
      // 深度还允许就继续往下：仓库内部的嵌套仓库（submodule / vendored / dzprint
      // 的兄弟项目）同样要能看见。
      if (options.maxDepth === -1 || depth < options.maxDepth) {
        next.push(...subdirs(entries, candidate.id))
      }
    }
    candidates = next
    depth += 1
  }

  // 根仓库（`id === ''`）永远排第一，其余按相对路径排序 —— 同一棵目录树下的
  // 仓库顺序因此是稳定的，不随扫描顺序（BFS 的偶然次序）漂移。
  repos.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return finish(repos, visited, skipped, options, truncated)
}

/** 把扫描中间量折成结果（提前返回与正常返回共用一份）。 */
function finish(
  repos: readonly RepoDiscovery[],
  visited: number,
  skipped: ReadonlySet<string>,
  options: RepoScanOptions,
  truncated: boolean,
): RepoDiscoveryResult {
  return {
    repos,
    scan: {
      maxDepth: options.maxDepth,
      visited,
      skipped: [...skipped].sort(),
      truncated,
      nested: repos.filter((repo) => repo.kind === 'nested').length,
    },
  }
}
