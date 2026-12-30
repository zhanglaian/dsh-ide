/**
 * **Maven 工具窗的纯展示逻辑**（票 15 返工：UI/交互要可测）。
 *
 * 面板（`maven-pane.tsx`）只负责渲染；下面这些"输入状态 → 输出状态"的决策都放在
 * 这里，`test/client/maven-view.test.mjs` 直接单测行为（不是源码快照）：
 *
 * - 多模块树：扁平化成按目录缩进的行（含选中态、模块行标题）；
 * - 行模型：Lifecycle / Plugins / Profiles 与依赖树的行（选中态、弱化标记）；
 * - 依赖树：`dependencyRows` 按 depth 嵌套 + 折叠、`mergeDependencyRows` 合并
 *   两段式数据（本地直接依赖 + `dependency:tree` 传递依赖）、
 *   `dependencyLoadDecision` / `dependencyQueue*` 决定「什么时候跑一次」与 FIFO
 *   队列、`visibleDependencyWindow` 给固定行高的可见区间（票 03）。
 *
 * 工具窗**不再有**工具栏状态 / 执行记录模型：执行状态与取消都在「构建」窗。
 */
import type {
  MavenDependencyNode,
  MavenDirectDependency,
  MavenModuleInfo,
} from '../contract.js'

/** 模块树里的一行（已按目录深度缩进）。 */
export interface MavenModuleRow {
  readonly dir: string
  /** 显示名：artifactId，缺省用目录名/根标记。 */
  readonly label: string
  /** 缩进层数（根 = 0）。 */
  readonly depth: number
  readonly selected: boolean
  readonly packaging: string
  /** 悬停提示（pom 路径）。 */
  readonly title: string
}

/**
 * 模块列表 → 树行（扁平、按目录稳定排序：深度优先、同层按名字）。
 *
 * 为什么前端自己扁平化：host 的 `mavenTree` 只给模块列表（读 pom 的 `<modules>`
 * 能丢孤儿模块），树形由「目录路径」推导最稳；`order-service/api` 自然缩进一层。
 * @param modules - host 返回的模块。
 * @param selectedDir - 当前选中模块（工作区相对）。
 * @returns 树行。
 */
export function moduleRows(
  modules: readonly MavenModuleInfo[],
  selectedDir: string,
): MavenModuleRow[] {
  const sorted = [...modules].sort((left, right) => {
    const leftDepth = left.dir === '' ? 0 : left.dir.split('/').length
    const rightDepth = right.dir === '' ? 0 : right.dir.split('/').length
    if (leftDepth !== rightDepth) return leftDepth - rightDepth
    return left.dir.localeCompare(right.dir)
  })
  return sorted.map((module) => ({
    dir: module.dir,
    label: module.artifactId ?? (module.dir === '' ? '(root)' : module.dir),
    depth: module.dir === '' ? 0 : module.dir.split('/').length,
    selected: module.dir === selectedDir,
    packaging: module.packaging,
    title: `${module.dir === '' ? '.' : module.dir}/pom.xml`,
  }))
}

/**
 * 模块树节点（票 01：IDEA 式项目 → 模块 → 子模块）。
 *
 * 和 {@link moduleRows} 的区别：`moduleRows` 只是按目录深度缩进的扁平列表（保留给
 * 既有消费方），这里是**真正的树** —— 子模块挂在聚合 pom 下，深度由递归得出。
 */
export interface MavenModuleTreeNode {
  /** 工作区相对目录（已 normalize；根是空串）。 */
  readonly dir: string
  /** 显示名：artifactId，缺省用目录名/根标记。 */
  readonly label: string
  /** 悬停提示（pom 路径）。 */
  readonly title: string
  readonly packaging: string
  /** 树深度（项目根 = 0）。 */
  readonly depth: number
  /** 该节点对应的原始模块（分组内容从这里取）。 */
  readonly module: MavenModuleInfo
  readonly children: readonly MavenModuleTreeNode[]
}

/**
 * 工作区相对目录的 canonical 形式（`/` 分隔、去掉 `.`、折叠 `..`）。
 *
 * host 的 `dir` 与 pom 的 `<module>` 都可能写 `./x`、`a/../b` 或（Windows 习惯的）
 * 反斜杠；建树与声明比对必须在同一形式上做。越过工作区根的 `..` 返回 `undefined`
 * （那是工作区外的目录，永远不该匹配到列表里的模块）。
 * @param dir - 原始目录。
 * @returns canonical 目录；越界时 `undefined`。
 */
function normalizeModuleDir(dir: string): string | undefined {
  const segments: string[] = []
  for (const segment of dir.split(/[\\/]+/u)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

/**
 * 模块列表 → 模块树（**纯函数**，票 01 的唯一建树入口）。
 *
 * 规则（与 spec「层级与建边」一致）：
 * 1. 父子边优先取每个 pom 的 `<modules>` 声明：`normalize(join(父 dir, 声明值))`
 *    在模块列表里存在才算数 —— 声明了但目录不存在的模块**不产生幽灵行**；
 * 2. 同一个子模块先到先得（host 的模块/pom 顺序）；声明成环时断开形成环的那条边，
 *    保证递归有限、每个模块恰好出现一次；
 * 3. 没有声明（或声明无效）的模块回退到**最近的目录前缀祖先**；
 * 4. 顶层节点 = 没有父的模块：有根 pom（`dir === ''`）时根排第一，否则按目录名排序。
 * @param modules - host `mavenTree` 返回的模块列表（顺序即 pom 顺序）。
 * @returns 顶层节点（空输入返回 `[]`）。
 */
export function moduleTree(modules: readonly MavenModuleInfo[]): MavenModuleTreeNode[] {
  /** canonical 目录 → 原始模块（同一目录只认第一个，保证「每个模块恰好一次」）。 */
  const byDir = new Map<string, MavenModuleInfo>()
  /** 稳定的模块顺序（host 顺序，用于子节点与「先到先得」）。 */
  const order: string[] = []
  for (const module of modules) {
    const dir = normalizeModuleDir(module.dir)
    if (dir === undefined || byDir.has(dir)) continue
    byDir.set(dir, module)
    order.push(dir)
  }

  /** 子目录 → 父目录（一个模块只允许一条父边）。 */
  const parentOf = new Map<string, string>()

  /**
   * 从 `start` 沿父链向上，是否到达 `target`。
   * @param start - 起点目录。
   * @param target - 目标目录。
   * @returns 是否可达。
   */
  const reaches = (start: string, target: string): boolean => {
    const visited = new Set<string>()
    let cursor: string | undefined = start
    while (cursor !== undefined) {
      if (cursor === target) return true
      // 防御：父链本身若有环（理论上不会），也当作可达，避免死循环。
      if (visited.has(cursor)) return true
      visited.add(cursor)
      cursor = parentOf.get(cursor)
    }
    return false
  }

  // ① 声明建边（优先、先到先得、成环终止）。
  for (const dir of order) {
    const module = byDir.get(dir)
    if (module === undefined) continue
    for (const declaration of module.modules) {
      const childDir = normalizeModuleDir(`${dir}/${declaration}`)
      if (childDir === undefined || childDir === dir) continue
      if (!byDir.has(childDir)) continue // 声明了但目录不存在：静默跳过，不留幽灵行
      if (parentOf.has(childDir)) continue // 先到先得
      if (reaches(dir, childDir)) continue // 接上会成环：断开这条声明
      parentOf.set(childDir, dir)
    }
  }

  // ② 目录兜底：挂到最近的、列表里存在的目录前缀祖先。
  for (const dir of order) {
    if (dir === '' || parentOf.has(dir)) continue
    const segments = dir.split('/')
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const prefix = segments.slice(0, index).join('/')
      if (!byDir.has(prefix)) continue
      parentOf.set(dir, prefix)
      break
    }
  }

  // ③ 组装子节点与顶层节点。
  const childrenOf = new Map<string, string[]>()
  const roots: string[] = []
  for (const dir of order) {
    const parent = parentOf.get(dir)
    if (parent === undefined) {
      roots.push(dir)
      continue
    }
    const children = childrenOf.get(parent) ?? []
    children.push(dir)
    childrenOf.set(parent, children)
  }
  roots.sort((left, right) => {
    if (left === '') return -1
    if (right === '') return 1
    return left.localeCompare(right)
  })

  /**
   * 递归建节点。
   * @param dir - canonical 目录。
   * @param depth - 深度。
   * @returns 节点。
   */
  const build = (dir: string, depth: number): MavenModuleTreeNode => {
    const module = byDir.get(dir)
    // byDir 一定命中：roots/childrenOf 的键都来自 order。
    const info = module ?? {
      dir,
      packaging: 'pom',
      modules: [],
      profiles: [],
      plugins: [],
      repositories: [],
      dependencies: [],
    }
    return {
      dir,
      label: info.artifactId ?? (dir === '' ? '(root)' : dir),
      title: `${dir === '' ? '.' : dir}/pom.xml`,
      packaging: info.packaging,
      depth,
      module: info,
      children: (childrenOf.get(dir) ?? []).map((child) => build(child, depth + 1)),
    }
  }

  return roots.map((dir) => build(dir, 0))
}

/**
 * 模块下固定三个分组的顺序（devtools-ux-pass 票 02：四组 → 三组）。
 *
 * 有意推翻上一批 `maven-module-tree` 票 02 的「四个分组」口径：`repositories`
 * 从分组枚举 / 行模型 / 渲染 / 样式 / 文案里整体移除（宿主契约里的
 * `MavenModuleInfo.repositories` 字段保留不动，只是 UI 不再渲染）。
 */
export const MAVEN_MODULE_GROUP_IDS = ['lifecycle', 'plugins', 'repositories', 'dependencies'] as const
export type MavenModuleGroupId = (typeof MAVEN_MODULE_GROUP_IDS)[number]

/**
 * 分组折叠状态的稳定 key（模块目录 + 分组 id；票 04）。
 * @param dir - 模块目录。
 * @param group - 分组 id。
 * @returns key。
 */
export function moduleGroupKey(dir: string, group: MavenModuleGroupId): string {
  return `${dir}\u0000${group}`
}

/**
 * 在模块树里找某个目录的祖先链（含自己），用于首次打开时展开「根 → 当前模块」。
 * @param nodes - 顶层节点。
 * @param dir - 目标目录。
 * @returns 目录链；找不到返回 `[]`。
 */
export function moduleChain(nodes: readonly MavenModuleTreeNode[], dir: string): string[] {
  /**
   * 递归查找。
   * @param list - 当前层。
   * @param trail - 已走过的目录。
   * @returns 目录链或 undefined。
   */
  const walk = (list: readonly MavenModuleTreeNode[], trail: readonly string[]): string[] | undefined => {
    for (const node of list) {
      const next = [...trail, node.dir]
      if (node.dir === dir) return next
      const found = walk(node.children, next)
      if (found !== undefined) return found
    }
    return undefined
  }
  return walk(nodes, []) ?? []
}

/**
 * 模块的 Maven 坐标 `groupId:artifactId:version`（票 06 Copy Coordinates）。
 *
 * host 的 `MavenModuleInfo` 只给 pom 里**直接写**的字段；子模块常从父 pom 继承
 * groupId / version，所以调用方把祖先的坐标作为 `inherited` 传进来兜底。
 * @param module - 模块。
 * @param dir - 模块目录（artifactId 缺失时用目录名兜底）。
 * @param inherited - 父链继承到的 groupId / version。
 * @returns 坐标串。
 */
export function moduleCoordinate(
  module: Pick<MavenModuleInfo, 'groupId' | 'artifactId' | 'version'>,
  dir: string,
  inherited?: { readonly groupId?: string; readonly version?: string },
): string {
  const artifactId = module.artifactId ?? (dir === '' ? '' : (dir.split('/').pop() ?? dir))
  const groupId = module.groupId ?? inherited?.groupId ?? ''
  const version = module.version ?? inherited?.version ?? ''
  return `${groupId}:${artifactId}:${version}`
}

/**
 * 一个模块的固定分组头。
 *
 * devtools-ux-pass 票 02：**不再产出 `count` / `empty`** —— 组头只显示图标 + 名称；
 * 空分组仍保留（与上一批一致），空态由渲染侧按数据源判断。
 */
export interface MavenModuleGroupRow {
  readonly id: MavenModuleGroupId
}

/**
 * 模块的固定分组（**纯函数**：只有顺序与 id，不产出计数）。
 *
 * @returns 三个分组行（Lifecycle → Plugins → Dependencies）。
 */
export function moduleGroups(): MavenModuleGroupRow[] {
  return MAVEN_MODULE_GROUP_IDS.map((id) => ({ id }))
}

/** 一条仓库行（IDEA 的 Repositories 节点：id + url）。 */
export interface MavenRepositoryRow {
  readonly id: string
  readonly url: string
}

/**
 * 一个模块的仓库列表（id 缺省用 url 兜底；没有仓库时为空）。
 * @param repositories - pom 里的 `<repositories>`。
 * @returns 仓库行。
 */
export function repositoryRows(
  repositories: readonly { readonly id?: string; readonly url?: string }[],
): MavenRepositoryRow[] {
  return repositories.map((repository) => ({
    id: repository.id ?? repository.url ?? '',
    url: repository.url ?? '',
  }))
}

/**
 * 「展开全部」后的折叠状态：没有任何模块 / 分组被折叠，依赖行保持原状。
 * @param state - 当前折叠状态。
 * @returns 新状态。
 */
export function expandAllModules(state: MavenCollapseState): MavenCollapseState {
  return { modules: new Set(), groups: new Set(), dependencies: state.dependencies }
}

/**
 * 「收起全部」后的折叠状态：所有模块与分组都折叠。
 * @param modules - 模块列表（取目录作 key）。
 * @returns 新状态。
 */
export function collapseAllModules(modules: readonly MavenModuleInfo[]): MavenCollapseState {
  const dirs = new Set(modules.map((module) => normalizeModuleDir(module.dir) ?? module.dir))
  const groups = new Set<string>()
  for (const dir of dirs) for (const group of MAVEN_MODULE_GROUP_IDS) groups.add(moduleGroupKey(dir, group))
  return { modules: dirs, groups, dependencies: new Map() }
}

/**
 * 版本是否已经解析成可用的值（**纯函数**）。
 *
 * 本地 pom 解析拿到的版本可能是空串（`dependencyManagement` 在远端父 pom 里），
 * 也可能是没展开的 `${revision}` 这类属性占位符 —— 两者都不该原样贴到坐标里
 * （`g:a:${revision}` 比不写版本更让人困惑），也不能拿去下载源码。
 * @param node - 依赖节点。
 * @returns 版本可显示 / 可下载时为 true。
 */
export function dependencyVersionKnown(node: Pick<MavenDependencyNode, 'version'>): boolean {
  return node.version !== '' && !node.version.includes('${')
}

/**
 * 依赖行的显示坐标（**纯函数**；IDEA 口径：`groupId:artifactId[:version]` 一整串，
 * 版本不做成单独的 chip —— 复制、扫读、ellipsis 都按这个串走）。
 *
 * 版本未解析（空串或 `${...}` 占位符）时只显示 `g:a`，等 `dependency:tree`
 * 回来再补全。
 * @param node - 依赖节点（直接依赖或树节点）。
 * @returns 坐标串。
 */
export function dependencyCoordinate(
  node: Pick<MavenDependencyNode, 'groupId' | 'artifactId' | 'version'>,
): string {
  return `${node.groupId}:${node.artifactId}${dependencyVersionKnown(node) ? `:${node.version}` : ''}`
}

/** 一个依赖的稳定 key（下载状态/跳转用）。 */
export function dependencyKey(node: Pick<MavenDependencyNode, 'groupId' | 'artifactId' | 'version'>): string {
  return `${node.groupId}:${node.artifactId}:${node.version}`
}

/** 单个依赖的下载状态。 */
export type DownloadStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'done' }
  | { readonly kind: 'error'; readonly message: string }

/**
 * 下载状态迁移（**纯函数**）。
 * @param state - 旧状态。
 * @param event - loading / done / error。
 * @returns 新状态。
 */
export function downloadStatus(
  state: DownloadStatus,
  event: { readonly type: 'start' } | { readonly type: 'done' } | { readonly type: 'error'; readonly message: string },
): DownloadStatus {
  if (event.type === 'start') return { kind: 'loading' }
  if (event.type === 'done') return { kind: 'done' }
  return { kind: 'error', message: event.message }
}

/** 依赖树的一行可见记录（票 03：按 `depth` 嵌套 + 折叠状态）。 */
export interface MavenDependencyRow {
  /**
   * 稳定的展开 key：祖先 `groupId:artifactId` 路径。
   *
   * **不含版本**：第一段的版本来自本地 pom（可能还没有 / 是 `${revision}`），
   * `dependency:tree` 回来后同一行的版本会变；带版本会让用户刚展开的那一行
   * 在树加载完成后「对不上号」。同一 GA 挂在不同父下靠祖先路径区分。
   */
  readonly key: string
  readonly node: MavenDependencyNode
  /** 规范化后的树深度（顶层 = 0；不含 `dependency:tree` 的模块自身行）。 */
  readonly depth: number
  /** 是否画 chevron（含「直接依赖还没加载传递依赖」的预告态）。 */
  readonly hasChildren: boolean
  /** 该行当前是否折叠（折叠后子孙不可见，行本身仍可见）。 */
  readonly collapsed: boolean
}

/** 依赖行固定行高（虚拟化按它算窗口；必须与 `styles.ts` 的行高一致）。 */
export const DEPENDENCY_ROW_HEIGHT = 22

/** 视口之外额外渲染的缓冲行数（滚动时不露白）。 */
export const DEPENDENCY_OVERSCAN = 6

/**
 * 依赖扁平列表 → 可见树行（**纯函数**，票 03 的折叠语义唯一入口）。
 *
 * 输入是 `mvn dependency:tree` 的顺序输出（`depth` 每级 +1）。规则：
 * 1. 每个节点挂到「前面最近的、depth 更小的节点」下（深度优先的前序序列）；
 * 2. **默认折叠**：只有 `expanded` 里有的行才显示它的子行 —— 用户展开一层
 *    才看到下一层（IDEA 的依赖树不会一次性铺满整棵传递依赖）；
 * 3. `hasChildren` 只看真实子节点；但**树还没加载**（`treeLoaded !== true`）时，
 *    直接依赖行一律画 chevron —— 用户要先能点它才可能触发一次 `dependency:tree`；
 * 4. `key` 用祖先 `groupId:artifactId` 路径拼成（**不含版本**）：同名依赖挂在
 *    不同父下互不串味；第一段（本地 pom）与第二段（`dependency:tree`）的版本
 *    可能不同，不带版本才能让「用户刚展开的那一行」在树回来时对得上。
 *
 * @param nodes - `mavenDependencies` 返回的节点（顺序即输出顺序）。
 * @param expanded - 已展开的行 key（不在集合里 = 折叠）。
 * @param options - `treeLoaded`：该模块的传递依赖是否已经加载（票 03 两段式）。
 * @returns 可见行（含深度、hasChildren、collapsed）。
 */
export function dependencyRows(
  nodes: readonly MavenDependencyNode[],
  expanded: ReadonlySet<string>,
  options: { readonly treeLoaded?: boolean } = {},
): MavenDependencyRow[] {
  interface BuiltNode {
    readonly node: MavenDependencyNode
    readonly key: string
    readonly children: BuiltNode[]
  }
  /** 顶层节点（正常情况下只有模块自身那一行）。 */
  const roots: BuiltNode[] = []
  /** 当前祖先栈：depth 必须严格递增，否则弹栈。 */
  const stack: { readonly depth: number; readonly build: BuiltNode }[] = []
  const usedKeys = new Set<string>()

  for (const node of nodes) {
    while (stack.length > 0 && (stack[stack.length - 1]?.depth ?? -1) >= node.depth) stack.pop()
    const parent = stack.length === 0 ? undefined : stack[stack.length - 1]?.build
    // 展开 key 用 `g:a`（不带版本）：第一段/第二段的版本可能不同，但它们是同一行。
    const base = `${parent === undefined ? '' : `${parent.key}>`}${node.groupId}:${node.artifactId}`
    // 同一父下的重复坐标（同 g:a:v 不同 type）不能共用一个折叠 key。
    let key = base
    let ordinal = 2
    while (usedKeys.has(key)) {
      key = `${base}#${String(ordinal)}`
      ordinal += 1
    }
    usedKeys.add(key)
    const build: BuiltNode = { node, key, children: [] }
    if (parent === undefined) roots.push(build)
    else parent.children.push(build)
    stack.push({ depth: node.depth, build })
  }

  const rows: MavenDependencyRow[] = []
  /**
   * 深度优先收集可见行。
   * @param build - 当前节点。
   * @param depth - 规范化深度。
   */
  const visit = (build: BuiltNode, depth: number): void => {
    const isCollapsed = !expanded.has(build.key)
    // 树还没加载时，直接依赖行先画 chevron：它是第二段加载的唯一入口。
    const pendingTransitive = options.treeLoaded !== true && build.node.direct === true
    rows.push({
      key: build.key,
      node: build.node,
      depth,
      hasChildren: build.children.length > 0 || pendingTransitive,
      collapsed: isCollapsed,
    })
    if (isCollapsed) return
    for (const child of build.children) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  return rows
}

/** 虚拟化的可见行区间（`end` 不含）。 */
export interface DependencyWindow {
  readonly start: number
  readonly end: number
}

/**
 * 依赖行的可见区间（**纯函数**，票 03 虚拟化）。
 *
 * 只渲染视口 ± 缓冲：固定行高意味着窗口完全由 `scrollTop / viewportHeight`
 * 算出，不需要量每一行。折叠/展开不改变这个口径（两者都只是行数变化）。
 * @param input - 总行数 / 滚动位置 / 视口高度（都可以是 0）。
 * @returns `[start, end)`；始终落在 `[0, total]` 内，`start <= end`。
 */
export function visibleDependencyWindow(input: {
  readonly total: number
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly rowHeight?: number
  readonly overscan?: number
}): DependencyWindow {
  const total = Math.max(0, Math.floor(input.total))
  const rowHeight = Math.max(1, input.rowHeight ?? DEPENDENCY_ROW_HEIGHT)
  const overscan = Math.max(0, Math.floor(input.overscan ?? DEPENDENCY_OVERSCAN))
  const clamp = (value: number): number => Math.min(total, Math.max(0, value))
  const scrollTop = Math.max(0, input.scrollTop)
  const viewportHeight = Math.max(0, input.viewportHeight)
  const firstVisible = Math.floor(scrollTop / rowHeight)
  const start = clamp(firstVisible - overscan)
  // `ceil` 让半露的行也渲染（fixed 行高下它一定占着视口）。
  const end = Math.max(start, clamp(Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan))
  return { start, end }
}

/** 依赖两段式的一次决策（**纯函数**）。 */
export type DependencyLoadDecision =
  /** 第一段：只显示本地直接依赖；用户还没展开任何一条。 */
  | { readonly kind: 'direct' }
  /** 用户展开了某条直接依赖 → 现在该给这个模块跑一次 `dependency:tree`。 */
  | { readonly kind: 'needs-tree' }
  /** 这个模块的树已经在内存里（不必再请求）。 */
  | { readonly kind: 'cached' }
  /** 本模块的 `dependency:tree` 正在跑。 */
  | { readonly kind: 'loading' }
  /** 本模块在 FIFO 队列里排队（`position` 从 1 开始 = 第 N 位）。 */
  | { readonly kind: 'queued'; readonly position: number }

/**
 * 某个模块的依赖加载决策（**纯函数**：两段式 + 队列 + 缓存）。
 *
 * 优先级：缓存命中 → 本模块在跑 → 在队列里（带位次）→ 请求了就该跑 → 否则只有
 * 直接依赖。票 03 的「展开 Dependencies 零 Maven、展开直接依赖才跑一次、第二个
 * 模块排队而不是丢弃」全部收敛到这一个函数。
 * @param input - 该模块的缓存 / 在飞 / 队列 / 用户请求状态。
 * @returns 决策。
 */
export function dependencyLoadDecision(input: {
  readonly treeLoaded: boolean
  readonly loading: boolean
  /** 队列里的模块目录（FIFO；不含正在跑的）。 */
  readonly queued: readonly string[]
  readonly dir: string
  /** 用户是否刚展开了某条直接依赖（点 chevron）。 */
  readonly requested: boolean
}): DependencyLoadDecision {
  if (input.treeLoaded) return { kind: 'cached' }
  if (input.loading) return { kind: 'loading' }
  const index = input.queued.indexOf(input.dir)
  if (index >= 0) return { kind: 'queued', position: index + 1 }
  if (input.requested) return { kind: 'needs-tree' }
  return { kind: 'direct' }
}

/**
 * 依赖加载的执行队列（**纯数据**：同一时刻最多一个在跑 + FIFO 等待表）。
 *
 * 为什么是「每模块一个任务 + 单一队列」而不是全局单飞：第二个模块展开时进队列、
 * 显示「排队中（第 N 位）」，前一个结束自动开始 —— 不需要用户再点一次，也不会
 * 同时起两个 Maven JVM（本机内存/CPU 都扛不住）。
 */
export interface DependencyQueue {
  /** 正在跑的模块目录（undefined = 空闲）。 */
  readonly running?: string
  /** 排队等待的模块目录（FIFO；第 1 个是下一个）。 */
  readonly pending: readonly string[]
}

/** 空队列（引用稳定）。 */
export const EMPTY_DEPENDENCY_QUEUE: DependencyQueue = { pending: [] }

/**
 * 把模块加入队列（**纯函数**）。
 *
 * - 空闲 → 现在就跑（`action: 'start'`，调用方去发请求）；
 * - 有任务在跑 → 排到队尾（`action: 'queued'`，位置 = `dependencyQueuePosition`）；
 * - 已经在跑 / 已经在队列里 → 原样返回（`ignore`，重复展开不重复发）。
 * @param queue - 当前队列。
 * @param dir - 模块目录。
 * @returns 新队列 + 调用方该做的动作。
 */
export function dependencyQueueEnqueue(
  queue: DependencyQueue,
  dir: string,
): { readonly queue: DependencyQueue; readonly action: 'start' | 'queued' | 'ignore' } {
  if (queue.running === dir || queue.pending.includes(dir)) return { queue, action: 'ignore' }
  if (queue.running === undefined) return { queue: { running: dir, pending: [] }, action: 'start' }
  return { queue: { running: queue.running, pending: [...queue.pending, dir] }, action: 'queued' }
}

/**
 * 一个任务结束 → 队列前进（**纯函数**：FIFO 出队，不碰状态）。
 * @param queue - 当前队列。
 * @returns 新队列 + 下一个该跑的模块（没有就是 undefined）。
 */
export function dependencyQueueFinish(queue: DependencyQueue): {
  readonly queue: DependencyQueue
  readonly next?: string
} {
  if (queue.running === undefined) return { queue, next: undefined }
  const [next, ...rest] = queue.pending
  if (next === undefined) return { queue: { pending: [] }, next: undefined }
  return { queue: { running: next, pending: rest }, next }
}

/**
 * 模块在队列里的位次（**纯函数**；1 = 下一个跑；不在队列里返回 undefined）。
 * @param queue - 当前队列。
 * @param dir - 模块目录。
 * @returns 1-based 位次或 undefined。
 */
export function dependencyQueuePosition(queue: DependencyQueue, dir: string): number | undefined {
  const index = queue.pending.indexOf(dir)
  return index < 0 ? undefined : index + 1
}

/**
 * Reload 清空队列（**纯函数**；在跑的那个由调用方 abort，这里只丢等待表）。
 * @returns 空队列。
 */
export function dependencyQueueClear(): DependencyQueue {
  return EMPTY_DEPENDENCY_QUEUE
}

/**
 * 直接依赖 + 传递依赖 → 一行行的依赖节点（**纯函数**，票 03 两段式的合并规则）。
 *
 * - 树还没加载：直接依赖就是 `depth: 1` 的根行，标 `direct`；
 * - 树加载后：`dependency:tree` 的 depth 1 行如果对得上本地声明 → 标 `direct`
 *   （版本/scope 以 Maven 的最终答案为准），本地声明了但 Maven 没输出的
 *   （optional / 解析失败的边角）补在末尾，保证「用户看见的是自己声明的」；
 * - 顺序稳定：树行原序，补的行按本地声明序。
 * @param input - 本地直接依赖（两段式第一段）+ 已加载的树（可选）。
 * @returns `dependencyRows` 的输入（树里含模块自身 depth 0 行；两段式第一段没有）。
 */
export function mergeDependencyRows(input: {
  readonly direct: readonly MavenDirectDependency[]
  readonly tree?: readonly MavenDependencyNode[]
}): MavenDependencyNode[] {
  /**
   * 直接依赖的匹配键：Maven 的「同一条依赖」= `groupId:artifactId`（两段式只看
   * 这一层；type/classifier 的边角不参与 UI 标记）。
   * @param node - 直接依赖或树节点。
   * @returns 匹配键。
   */
  const keyOf = (node: { readonly groupId: string; readonly artifactId: string }): string =>
    `${node.groupId}:${node.artifactId}`

  /**
   * 把一个直接依赖变成依赖树里的根行。
   * @param dependency - 直接依赖。
   * @returns 节点。
   */
  const rowOf = (dependency: MavenDirectDependency): MavenDependencyNode => ({
    depth: 1,
    groupId: dependency.groupId,
    artifactId: dependency.artifactId,
    version: dependency.version ?? '',
    ...(dependency.type === undefined ? {} : { type: dependency.type }),
    ...(dependency.scope === undefined ? {} : { scope: dependency.scope }),
    direct: true,
  })

  if (input.tree === undefined) return input.direct.map(rowOf)
  const declared = new Set(input.direct.map((dependency) => keyOf(dependency)))
  const tree = input.tree.map((node) =>
    node.depth === 1 && declared.has(keyOf(node)) ? { ...node, direct: true } : node,
  )
  const present = new Set(tree.filter((node) => node.depth === 1).map((node) => keyOf(node)))
  const missing = input.direct.filter((dependency) => !present.has(keyOf(dependency))).map(rowOf)
  return missing.length === 0 ? tree : [...tree, ...missing]
}

/** Maven 工具窗的折叠状态（票 04：客户端模块级 Map、键 sessionId、不落 localStorage）。 */
export interface MavenCollapseState {
  /** 已折叠的模块目录（票 04：模块行 chevron）。 */
  readonly modules: ReadonlySet<string>
  /** 已折叠的分组 key（`moduleGroupKey(dir, group)`；票 04：分组头）。 */
  readonly groups: ReadonlySet<string>
  /**
   * 每个模块**已展开**的依赖行 key（票 03 使用）。
   *
   * 默认折叠：`dependencyRows` 只对集合里的行展示子行 —— 用户点开一层才看到
   * 下一层，不会一次性铺满整棵传递依赖树。
   */
  readonly dependencies: ReadonlyMap<string, ReadonlySet<string>>
}

/** sessionId → 折叠状态（模块级 Map：关闭页签再打开还在，跨会话不串味）。 */
const collapseStates = new Map<string, MavenCollapseState>()

/**
 * 空折叠状态。
 * @returns 新对象（不同会话不共享引用）。
 */
export function emptyCollapseState(): MavenCollapseState {
  return { modules: new Set(), groups: new Set(), dependencies: new Map() }
}

/**
 * 读会话的折叠状态。
 * @param sessionId - 会话 id。
 * @returns 折叠状态（没有时给空状态）。
 */
export function collapseStateOf(sessionId: string): MavenCollapseState {
  return collapseStates.get(sessionId) ?? emptyCollapseState()
}

/**
 * 这个会话是否已经保存过折叠状态（用于区分「首次打开」与「关掉再打开」）。
 * @param sessionId - 会话 id。
 * @returns 是否已有保存状态。
 */
export function hasCollapseState(sessionId: string): boolean {
  return collapseStates.has(sessionId)
}

/**
 * 保存会话的折叠状态（面板在状态变化时调用）。
 * @param sessionId - 会话 id。
 * @param state - 折叠状态。
 */
export function saveCollapseState(sessionId: string, state: MavenCollapseState): void {
  collapseStates.set(sessionId, state)
}

/**
 * 模块是否展开（折叠状态存的是「已折叠」，不在集合里 = 展开）。
 * @param state - 折叠状态。
 * @param dir - 模块目录。
 * @returns 是否展开。
 */
export function moduleExpanded(state: MavenCollapseState, dir: string): boolean {
  return !state.modules.has(dir)
}

/**
 * 分组是否展开。
 * @param state - 折叠状态。
 * @param key - `moduleGroupKey` 给的 key。
 * @returns 是否展开。
 */
export function groupExpanded(state: MavenCollapseState, key: string): boolean {
  return !state.groups.has(key)
}

/**
 * 切换模块折叠（票 04：模块行 chevron）。
 * @param state - 折叠状态。
 * @param dir - 模块目录。
 * @returns 新状态。
 */
export function toggleModuleCollapse(state: MavenCollapseState, dir: string): MavenCollapseState {
  const modules = new Set(state.modules)
  if (modules.has(dir)) modules.delete(dir)
  else modules.add(dir)
  return { ...state, modules }
}

/**
 * 展开一个模块（单击选中时确保它的分组可见；已展开则原样返回）。
 * @param state - 折叠状态。
 * @param dir - 模块目录。
 * @returns 新状态。
 */
export function expandModule(state: MavenCollapseState, dir: string): MavenCollapseState {
  if (!state.modules.has(dir)) return state
  const modules = new Set(state.modules)
  modules.delete(dir)
  return { ...state, modules }
}

/**
 * 切换分组折叠（票 04：分组头单击 / chevron 同一行为）。
 * @param state - 折叠状态。
 * @param key - `moduleGroupKey` 给的 key。
 * @returns 新状态。
 */
export function toggleGroupCollapse(state: MavenCollapseState, key: string): MavenCollapseState {
  const groups = new Set(state.groups)
  if (groups.has(key)) groups.delete(key)
  else groups.add(key)
  return { ...state, groups }
}

/**
 * 首次打开某个会话时的折叠状态（票 04）：只展开「根 → 选中模块」整条链 +
 * 该模块的 Lifecycle；其它模块/分组保持折叠。没有合适的选中模块时退化为
 * 展开所有顶层节点（不抛错）。
 * @param nodes - 模块树顶层节点。
 * @param selectedDir - 当前选中模块目录。
 * @returns 初始折叠状态（不含依赖折叠）。
 */
export function initialCollapseState(
  nodes: readonly MavenModuleTreeNode[],
  selectedDir: string,
): MavenCollapseState {
  /** 全部模块目录（按树先序遍历；用于把未展开的都标记成折叠）。 */
  const dirs: string[] = []
  /**
   * 收集目录。
   * @param list - 当前层。
   */
  const collect = (list: readonly MavenModuleTreeNode[]): void => {
    for (const node of list) {
      dirs.push(node.dir)
      collect(node.children)
    }
  }
  collect(nodes)

  const chain = moduleChain(nodes, selectedDir)
  const expandedModules = new Set(chain.length > 0 ? chain : nodes.map((node) => node.dir))
  const modules = new Set(dirs.filter((dir) => !expandedModules.has(dir)))

  const expandedGroups = new Set<string>()
  if (chain.length > 0) expandedGroups.add(moduleGroupKey(selectedDir, 'lifecycle'))
  const groups = new Set<string>()
  for (const dir of dirs) {
    for (const group of MAVEN_MODULE_GROUP_IDS) {
      const key = moduleGroupKey(dir, group)
      if (!expandedGroups.has(key)) groups.add(key)
    }
  }
  return { modules, groups, dependencies: new Map() }
}

/**
 * 某模块已展开的依赖行（不在集合里 = 折叠；新加载的树默认全部折叠）。
 * @param state - 折叠状态。
 * @param moduleDir - 模块目录。
 * @returns key 集合。
 */
export function dependencyExpansionOf(
  state: MavenCollapseState,
  moduleDir: string,
): ReadonlySet<string> {
  return state.dependencies.get(moduleDir) ?? new Set()
}

/**
 * 展开一个依赖行（幂等；用户点 chevron 触发 `dependency:tree` 时先把「要展开
 * 的是哪一行」记下来，树回来就只打开这一层）。
 * @param state - 折叠状态。
 * @param moduleDir - 模块目录。
 * @param key - 依赖行 key。
 * @returns 新状态（已经展开时原样返回）。
 */
export function expandDependencyRow(
  state: MavenCollapseState,
  moduleDir: string,
  key: string,
): MavenCollapseState {
  const current = state.dependencies.get(moduleDir) ?? new Set<string>()
  if (current.has(key)) return state
  const dependencies = new Map(state.dependencies)
  dependencies.set(moduleDir, new Set(current).add(key))
  return { ...state, dependencies }
}

/**
 * 切换某个依赖行的展开/折叠。
 * @param state - 折叠状态。
 * @param moduleDir - 模块目录。
 * @param key - 依赖行 key。
 * @returns 新状态。
 */
export function toggleDependencyExpansion(
  state: MavenCollapseState,
  moduleDir: string,
  key: string,
): MavenCollapseState {
  const current = state.dependencies.get(moduleDir) ?? new Set<string>()
  const next = new Set(current)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  const dependencies = new Map(state.dependencies)
  dependencies.set(moduleDir, next)
  return { ...state, dependencies }
}

/**
 * Reload 清空依赖树的展开状态（模块/分组折叠保留，票 03 验收）。
 * @param state - 折叠状态。
 * @returns 新状态。
 */
export function clearDependencyExpansion(state: MavenCollapseState): MavenCollapseState {
  return { ...state, dependencies: new Map() }
}


/**
 * Profiles 列表行（IDEA 式：整行可点 + 复选框 + 弱化状态标记）。
 * @param profiles - `[id, activeByDefault]` 并集（稳定顺序：按 id 排）。
 * @param selected - 显式启用。
 * @param disabled - 显式停用。
 * @returns 行模型。
 */
export interface ProfileRow {
  readonly id: string
  readonly checked: boolean
  /** 是否 activeByDefault（取消勾选时写 `-P!id`）。 */
  readonly defaultActive: boolean
  /** 弱化 chip：默认激活 / 已停用；普通 profile 没有。 */
  readonly chip: 'default' | 'disabled' | undefined
}

export function profileRows(
  profiles: readonly (readonly [string, boolean])[],
  selected: ReadonlySet<string>,
  disabled: ReadonlySet<string>,
): ProfileRow[] {
  return [...profiles]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, defaultActive]) => ({
      id,
      checked: selected.has(id) || (defaultActive && !disabled.has(id)),
      defaultActive,
      chip: disabled.has(id) ? 'disabled' : defaultActive ? 'default' : undefined,
    }))
}

/**
 * Profiles 段是否渲染（devtools-ux-pass 票 02：列表为空时**整段不渲染**）。
 *
 * 不是「显示空态提示」：标题、折叠头、提示一起消失 —— 整个工程都没声明 profile
 * 时不该占垂直空间。
 * @param profileCount - `profileRows(...)` 的行数。
 * @returns 有 profile 时为 `true`。
 */
export function profilesSectionVisible(profileCount: number): boolean {
  return profileCount > 0
}

/** Lifecycle / Plugin 行（紧凑、可选中、行内可执行）。 */
export interface GoalRow {
  readonly id: string
  readonly label: string
  readonly meta?: string
  readonly selected: boolean
  /** 功能仍可用但当前模式会改写它（票 05：Skip Tests 打开时的 `test` 行）。 */
  readonly muted?: boolean
}

/** Lifecycle 行的可选项。 */
export interface PhaseRowOptions {
  /** Skip Tests 打开时 `test` 行弱化（不隐藏；执行语义仍由 `run()` 追加参数）。 */
  readonly skipTests?: boolean
}

/**
 * Lifecycle 行。
 * @param phases - 固定 phase 表。
 * @param selectedGoal - 当前选中 goal。
 * @param options - Skip Tests 弱化标记。
 * @returns 行模型。
 */
export function phaseRows(
  phases: readonly string[],
  selectedGoal: string | undefined,
  options: PhaseRowOptions = {},
): GoalRow[] {
  return phases.map((phase) => ({
    id: phase,
    label: phase,
    selected: selectedGoal === phase,
    ...(phase === 'test' && options.skipTests === true ? { muted: true } : {}),
  }))
}

/**
 * Plugin 行（显示 artifactId，版本/管理信息作为弱化 meta）。
 * @param plugins - 工程插件并集。
 * @param selectedGoal - 当前选中 goal。
 * @returns 行模型。
 */
export function pluginRows(
  plugins: readonly { readonly groupId?: string; readonly artifactId: string; readonly version?: string }[],
  selectedGoal: string | undefined,
): GoalRow[] {
  return plugins.map((plugin) => {
    const id = `${plugin.groupId ?? 'org.apache.maven.plugins'}:${plugin.artifactId}:${plugin.version ?? ''}`.replace(/:$/u, '')
    return {
      id,
      label: plugin.artifactId,
      ...(plugin.version === undefined ? {} : { meta: plugin.version }),
      selected: selectedGoal === id,
    }
  })
}
