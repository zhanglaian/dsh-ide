/**
 * 发布工具的**纯逻辑**（不读盘、不联网）：选包、内部依赖闭包、拓扑排序、命名。
 *
 * 为什么单独一层：`scripts/publish.mjs` 直接操作 npm / git / 文件系统，没法单测；
 * 「哪些包该发」「哪个先发」「tag / tarball 叫什么」这些错了会静默发错版本的
 * 部分全部放在这里，由 `test/release-tooling.test.mjs` 直接钉住。
 */

/**
 * 一个工作区包的发布视图。
 * @typedef {{
 *   dir: string,
 *   manifest: {
 *     name: string,
 *     version: string,
 *     dependencies?: Record<string, string>,
 *     optionalDependencies?: Record<string, string>,
 *   },
 * }} WorkspacePackage
 */

/**
 * package.json 里的这个包是不是已经在该版本发布过。
 * @typedef {(name: string, version: string) => boolean} PublishedPredicate
 */

/**
 * 每个包一个的 git tag 名（与 Changesets 的 per-package tag 约定一致）。
 * @param {string} name - 包名（带 scope）。
 * @param {string} version - 版本号。
 * @returns {string} tag 名（如 `@zhangzhian/dsh-ide-lang-java@0.9.0`）。
 */
export function tagNameOf(name, version) {
  return `${name}@${version}`
}

/**
 * 一个包的 npm tarball 文件名（scope 的 @ 去掉、/ 换成 -）。
 * @param {{ name: string, version: string }} manifest - 包 manifest。
 * @returns {string} tarball 文件名。
 */
export function tarballNameOf(manifest) {
  return `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`
}

/**
 * 解析 `--filter a,b` 里的包名列表（去空白、去空项、去重）。
 * @param {string} value - 逗号分隔的包名。
 * @returns {readonly string[]} 包名列表。
 */
/**
 * 包 README 里主界面图的仓库相对路径：仓库内预览使用本地文档图，打包时改写为 CDN。
 */
export const README_HERO_LOCAL_PATH = '../../../docs/images/dsh-ide-main.png'

/**
 * 把 README 里的本地主图路径改写成发布 tarball 使用的 jsDelivr 绝对地址。
 * @param {string} text - README 文本。
 * @param {string} baseVersion - `@zhangzhian/dsh-ide` 本次发布的版本。
 * @returns {string} 改写后的文本。
 */
export function rewriteReadmeHeroForPublish(text, baseVersion) {
  const cdn = `https://cdn.jsdelivr.net/npm/@zhangzhian/dsh-ide@${baseVersion}/images/dsh-ide-main.png`
  return text.replaceAll(README_HERO_LOCAL_PATH, cdn)
}

export function parsePackageList(value) {
  return [...new Set(value.split(',').map((part) => part.trim()).filter((part) => part.length > 0))]
}

/**
 * 这个包在 workspace 内的运行时依赖（dependencies / optionalDependencies）。
 * 发布时只认这两类：devDependencies 不进 tarball 的运行依赖，peerDependencies 由宿主解析。
 * @param {WorkspacePackage} pkg - 工作区包。
 * @param {ReadonlySet<string>} workspaceNames - 全部工作区包名。
 * @returns {readonly string[]} 内部运行时依赖的包名。
 */
export function workspaceDependencyNames(pkg, workspaceNames) {
  const names = [
    ...Object.keys(pkg.manifest.dependencies ?? {}),
    ...Object.keys(pkg.manifest.optionalDependencies ?? {}),
  ]
  return [...new Set(names.filter((name) => workspaceNames.has(name)))]
}

/**
 * 目标包的发布顺序：内部依赖在前，依赖它的包在后。
 * @param {readonly WorkspacePackage[]} packages - 要发的包。
 * @returns {readonly WorkspacePackage[]} 排好序的新数组。
 * @throws 内部依赖成环时抛错（这种情况发布顺序无解，必须响亮失败）。
 */
export function publishOrderOf(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]))
  const names = new Set(byName.keys())
  /** @type {WorkspacePackage[]} */
  const out = []
  const seen = new Set()
  const visiting = new Set()
  const visit = (pkg) => {
    const name = pkg.manifest.name
    if (seen.has(name)) return
    if (visiting.has(name)) {
      throw new Error(`workspace dependency cycle: ${[...visiting, name].join(' → ')}`)
    }
    visiting.add(name)
    for (const dep of workspaceDependencyNames(pkg, names)) {
      visit(/** @type {WorkspacePackage} */ (byName.get(dep)))
    }
    visiting.delete(name)
    seen.add(name)
    out.push(pkg)
  }
  for (const pkg of packages) visit(pkg)
  return out
}

/**
 * 一个包的全部工作区内传递依赖（不含自己，按发现顺序去重）。
 *
 * 用来判断「自己目录没改、但共享的 shared / runtime-node 改了」：
 * `shared` 会被内联进客户端 bundle，依赖它的包产物同样会变。
 * @param {WorkspacePackage} pkg - 工作区包。
 * @param {readonly WorkspacePackage[]} packages - 全部工作区包。
 * @returns {readonly string[]} 传递依赖的包名。
 */
export function transitiveWorkspaceDependenciesOf(pkg, packages) {
  const byName = new Map(packages.map((item) => [item.manifest.name, item]))
  const names = new Set(byName.keys())
  /** @type {string[]} */
  const out = []
  const seen = new Set()
  const visit = (current) => {
    for (const depName of workspaceDependencyNames(current, names)) {
      if (seen.has(depName)) continue
      seen.add(depName)
      out.push(depName)
      visit(/** @type {WorkspacePackage} */ (byName.get(depName)))
    }
  }
  visit(pkg)
  return out
}

/**
 * 计算一次发布的实际目标包。
 *
 * 规则：
 * - 不传 `filter` / `all`：默认挑「当前版本还没在 npm 上」的包（`changeset version` 刚升过
 *   版本的就是这些包）。
 * - `filter`：显式点名。点名的包当前版本已经发过 → 报错（防止本地改了东西却忘了升版），
 *   除非 `resume: true`（重试已发过一部分的批次）。
 * - `all`：全部包都当显式点名（同理，已发布的版本要 `resume: true` 才能跳过）。
 * - 依赖闭包：目标包依赖的**工作区内包**如果当前版本也还没发布，自动加进目标并排在前面；
 *   依赖已经发布则不需要重发（插件可以独立于 shared 升级）。
 * @param {readonly WorkspacePackage[]} packages - 全部工作区包。
 * @param {{
 *   filter?: readonly string[],
 *   all?: boolean,
 *   resume?: boolean,
 *   isPublished: PublishedPredicate,
 * }} options - 选择条件 + registry 查询函数。
 * @returns {{
 *   targets: readonly WorkspacePackage[],
 *   skippedPublished: readonly WorkspacePackage[],
 *   explicit: boolean,
 * }} 发布计划（targets 已按依赖顺序排好）。
 */
export function selectPublishPlan(packages, options) {
  const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]))
  const names = new Set(byName.keys())
  const { filter, all = false, resume = false, isPublished } = options
  if (filter !== undefined && all) throw new Error('--filter 与 --all 不能同时使用')
  if (filter !== undefined && filter.length === 0) throw new Error('--filter 不能为空')

  const explicitNames =
    filter !== undefined ? [...new Set(filter)] : all ? packages.map((pkg) => pkg.manifest.name) : undefined
  const explicit = explicitNames !== undefined

  /** @type {WorkspacePackage[]} */
  const initial = []
  /** @type {WorkspacePackage[]} */
  const skippedPublished = []
  if (explicit) {
    for (const name of explicitNames) {
      const pkg = byName.get(name)
      if (pkg === undefined) throw new Error(`unknown workspace package: ${name}`)
      if (!isPublished(pkg.manifest.name, pkg.manifest.version)) {
        initial.push(pkg)
        continue
      }
      if (resume) {
        skippedPublished.push(pkg)
        continue
      }
      throw new Error(
        `${pkg.manifest.name}@${pkg.manifest.version} 已经在 npm 上，不能重发；` +
          '请先用 changeset 升版本（或重试已发过一部分的批次时加 --resume）',
      )
    }
  } else {
    for (const pkg of packages) {
      if (!isPublished(pkg.manifest.name, pkg.manifest.version)) initial.push(pkg)
    }
  }

  // 依赖闭包：目标包依赖的本地包如果当前版本还没上 npm，也必须一起发（且在它前面）。
  const targetsByName = new Map(initial.map((pkg) => [pkg.manifest.name, pkg]))
  const queue = [...targetsByName.values()]
  for (let index = 0; index < queue.length; index += 1) {
    const pkg = queue[index]
    for (const depName of workspaceDependencyNames(pkg, names)) {
      if (targetsByName.has(depName)) continue
      const dep = /** @type {WorkspacePackage} */ (byName.get(depName))
      if (isPublished(dep.manifest.name, dep.manifest.version)) continue
      targetsByName.set(depName, dep)
      queue.push(dep)
    }
  }

  const targets = publishOrderOf([...targetsByName.values()])
  return { targets, skippedPublished, explicit }
}

/**
 * 发布台账（`docs/releases.json`）里一条记录的唯一键。
 * @param {string} name - 包名。
 * @param {string} version - 版本号。
 * @returns {string} 唯一键。
 */
export function releaseKeyOf(name, version) {
  return tagNameOf(name, version)
}

/**
 * 把新发布的记录合并进已有台账（同 name@version 幂等，保留旧记录）。
 * @param {readonly Record<string, unknown>[]} existing - 已有记录。
 * @param {readonly Record<string, unknown>[]} added - 新记录（必须带 name/version）。
 * @returns {Record<string, unknown>[]} 合并后的数组（按输入顺序）。
 */
export function mergeReleaseLedger(existing, added) {
  const byKey = new Map()
  for (const entry of [...existing, ...added]) {
    const name = entry.name
    const version = entry.version
    if (typeof name !== 'string' || typeof version !== 'string') continue
    byKey.set(releaseKeyOf(name, version), entry)
  }
  return [...byKey.values()]
}
