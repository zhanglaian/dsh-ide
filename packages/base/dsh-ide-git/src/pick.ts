/**
 * 「模型说的那个仓库到底是哪个」—— **纯函数，零 import**。
 *
 * 单独成文件是因为它值得被单独测：多仓库工作区里点错仓库的后果很具体 ——
 * `git_commit` 会把改动提交到**另一个项目**上。而它出错的方式又很隐蔽：
 * 目录名重名（dzprint 的根仓库和它里面的代码仓库都叫 `dzprint`）时，
 * "按名字找第一个"会静默地选中错误的那个。
 *
 * 匹配优先级（**顺序本身就是规则**）：
 * 1. 工作区相对路径（`repo` 字段）—— 规范身份，天然唯一，精确命中就用它
 * 2. 绝对路径 —— `git_status` 返回的 `path` 就是这个，模型可以直接照抄
 * 3. 目录名 —— 可能重名；重名时**拒绝猜**，报错让模型改用路径
 * 4. 省略时：只有一个仓库就直接用；多个仓库时报错并列出候选
 *
 * ⚠️ 为什么"相对路径"要排在"目录名"前面：dzprint 里嵌套仓库的路径恰好是
 * `dzprint`，而根仓库的**名字**也是 `dzprint` —— 两个条件同时命中两个不同的
 * 仓库。路径是身份、名字只是标签，所以按路径赢。
 * 根仓库的路径是空串（等于"没给"），所以它只能靠名字或绝对路径点名；
 * 也可以显式写 `.`（`git -C .` 的直觉）。
 */

/** 工具里能用来点名一个仓库的三样东西。 */
export interface RepoRef {
  /** 相对工作区根的路径；工作区根本身是空串。 */
  readonly id: string
  /** 目录名（可能重名）。 */
  readonly name: string
  /** 绝对路径。 */
  readonly root: string
}

/**
 * 候选仓库的展示文案（错误信息里用，直接给模型能照抄的值）。
 *
 * 根仓库的路径是空串、没法当 `repo` 传，所以给它绝对路径（`. ` 也收，
 * 但标签里只写一个能照抄的形式，免得模型在两种写法之间犹豫）。
 * @param repo - 候选仓库。
 * @returns 一行文案。
 */
export function repoLabel(repo: RepoRef): string {
  return repo.id === '' ? `${repo.name} (workspace root: ${repo.root})` : `${repo.name}（repo=${repo.id}）`
}

/**
 * 解析工具里的 `repo` 参数。
 * @param repos - 当前工作区的仓库列表。
 * @param requested - 模型给的 `repo`。
 * @returns 仓库相对路径（工作区根仓库是空串）。
 * @throws 无法唯一确定时（不存在、或目录名重名）。
 */
export function pickRepo(repos: readonly RepoRef[], requested: string | undefined): string {
  const want = requested?.trim() ?? ''
  if (want !== '') {
    // ① 相对路径：规范身份，精确命中即用（`.` 是根仓库的显式写法）。
    if (want === '.') {
      const root = repos.find((repo) => repo.id === '')
      if (root !== undefined) return ''
    }
    const byId = repos.find((repo) => repo.id !== '' && repo.id === want)
    if (byId !== undefined) return byId.id

    // ② 绝对路径：`git_status` 里的 `path` 字段。
    const byRoot = repos.find((repo) => repo.root === want)
    if (byRoot !== undefined) return byRoot.id

    // ③ 目录名：重名时拒绝替模型选一个。
    const byName = repos.filter((repo) => repo.name === want)
    if (byName.length === 1) return byName[0]?.id ?? ''
    if (byName.length > 1) {
      throw new Error(
        `"${want}" matches ${String(byName.length)} repositories (duplicate names); use a relative or absolute path instead:` +
          byName.map(repoLabel).join('、'),
      )
    }
    throw new Error(`No repository named "${want}". Available: ${repos.map(repoLabel).join(', ')}`)
  }

  if (repos.length === 1) return repos[0]?.id ?? ''
  if (repos.length === 0) throw new Error('No git repository in this workspace')
  throw new Error(
    `This workspace has ${String(repos.length)} repositories; name one with the repo parameter:` +
      repos.map(repoLabel).join('、'),
  )
}
