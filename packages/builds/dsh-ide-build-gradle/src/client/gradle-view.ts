/**
 * **Gradle 工具窗的纯展示逻辑**。
 *
 * 信息结构与 IDEA 的 Gradle 工具窗一致：**一棵树**，工程节点下面并排两个子节点
 * `Tasks` 与 `Dependencies`（IDEA 图里的样子），任务按 IDEA 分组顺序挂到 `Tasks`
 * 下、四个 classpath configuration 挂到 `Dependencies` 下。这里只做
 * 「输入状态 → 输出行」的投影，面板（`gradle-pane.tsx`）只负责渲染：
 *
 * - 树投影：`treeRows`（工程 → Tasks/Dependencies → 分组/configuration → 任务/依赖/状态行）；
 * - 折叠状态：按 sessionId 存模块级 Map（关页签再打开还在，切会话不串味）；
 * - 依赖行虚拟化：固定行高，超过阈值只渲染视口 ± 缓冲（统一树，含任务行）；
 * - 键盘导航：roving tabindex 的落点、↑/↓/Home/End、→/← 的展开/折叠/进子级；
 * - Copy as CLI：`./gradlew :app:bootRun --offline …`（与宿主 argv 同一顺序）。
 *
 * 为什么不复用 host 的 `build/gradle/model.ts`：那份实现 import 了 `node:path`，
 * 浏览器 bundle 里不能出现 Node 内置模块；分组顺序是 UI 口径，本来就该在客户端
 * 有一份可单测的投影。
 */
import type {
  GradleConfiguration,
  GradleDependency,
  GradleDependencyView,
  GradleModel,
  GradleTask,
} from '../contract.js'

/** IDEA 工具窗的分组顺序；不在表里的分组排在后面按字母。 */
export const IDEA_GROUP_ORDER: readonly string[] = [
  'application',
  'build',
  'Build Setup',
  'documentation',
  'help',
  'other',
  'verification',
]

/**
 * Dependencies 树只展示 IDEA 的四个 classpath configuration（顺序即 IDEA 的顺序）。
 *
 * Gradle 项目动辄几十个 configuration（`implementation` / `archives` …），全铺出来
 * 既不是 IDEA 的信息结构、也没法解析；IDEA 图里就是这四个。
 */
export const IDEA_CONFIGURATION_ORDER: readonly string[] = [
  'compileClasspath',
  'runtimeClasspath',
  'testCompileClasspath',
  'testRuntimeClasspath',
]

/** 树的固定行高（虚拟化按它算窗口；必须与 `styles.ts` 的行高一致）。 */
export const TREE_ROW_HEIGHT = 24

/** 超过这个行数才虚拟化：200 行以内一次渲染完更简单，也不会有测量抖动。 */
export const TREE_VIRTUALIZE_THRESHOLD = 200

/** 视口之外额外渲染的缓冲行数（滚动时不露白）。 */
export const TREE_OVERSCAN = 6

/**
 * 树行 key 的分隔符。
 *
 * ⚠️ 不用 `:`：任务路径（`:app:bootRun`）与依赖坐标（`g:a:v`）都自带冒号；用 NUL
 * 保证分段不会被内容撞开（Maven 的树 key 同一约定）。
 */
const SEPARATOR = '\u0000'

/** 一个项目里按 IDEA 顺序排好的任务分组。 */
export interface GradleTaskGroup {
  /** 分组名（`application` / `Build Setup` …）。 */
  readonly name: string
  /** 组内任务（按任务名排序）。 */
  readonly tasks: readonly GradleTask[]
}

/**
 * 分组在 IDEA 顺序里的位置（未知分组排最后）。
 * @param group - 分组名。
 * @returns 名次。
 */
function groupRank(group: string): number {
  const index = IDEA_GROUP_ORDER.indexOf(group)
  return index === -1 ? IDEA_GROUP_ORDER.length : index
}

/**
 * 比较两个分组：IDEA 顺序，同序（未知分组）按字母。
 * @param left - 左。
 * @param right - 右。
 * @returns 排序用负数 / 0 / 正数。
 */
function compareGroups(left: string, right: string): number {
  const diff = groupRank(left) - groupRank(right)
  if (diff !== 0) return diff
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 任务 → 分组投影（去重、IDEA 顺序、组内按名字）。
 *
 * 空分组归 `other`：host 已经归一过，这里兜底（手写模型 / 老会话缓存里可能为空）。
 * @param tasks - 一个项目的任务。
 * @returns 分组列表。
 */
export function taskGroupsOf(tasks: readonly GradleTask[]): GradleTaskGroup[] {
  const byGroup = new Map<string, GradleTask[]>()
  for (const task of tasks) {
    const group = task.group === '' ? 'other' : task.group
    const list = byGroup.get(group) ?? []
    list.push(task)
    byGroup.set(group, list)
  }
  return [...byGroup.entries()]
    .sort(([left], [right]) => compareGroups(left, right))
    .map(([name, list]) => ({
      name,
      tasks: [...list].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
    }))
}

/**
 * 树行种类（`data-gradle-key` 靠它决定 Right/Left 该调哪个展开动作）。
 *
 * `tasks` / `dependencies` 是两个固定的二级节点（IDEA 的树里就是这两行）；
 * `note` 是嵌在 configuration 下面的状态行（加载中 / 失败 / 空 / 截断）。
 */
export type GradleRowKind =
  | 'project'
  | 'tasks'
  | 'group'
  | 'task'
  | 'dependencies'
  | 'configuration'
  | 'dependency'
  | 'note'

/**
 * configuration 下的状态行种类。
 *
 * 文案不在这里拼：面板按语言取字典（`gradle.deps.*`），宿主给的原文（error /
 * warning 的 message）原样带出去。
 */
export type GradleNoteKind = 'loading' | 'error' | 'warning' | 'empty' | 'truncated' | 'notResolvable'

/** configuration 下的状态行。 */
export interface GradleRowNote {
  readonly kind: GradleNoteKind
  /** 宿主给的原文（error / warning）；其余种类为 undefined。 */
  readonly message?: string
  /** 失败行带「重试」（面板在行尾渲染一个链接按钮）。 */
  readonly retry: boolean
}

/** 树里的一行（工程 / Tasks / 分组 / 任务 / Dependencies / configuration / 依赖 / 状态）。 */
export interface GradleRow {
  /** 稳定 key（`data-gradle-key`，也是折叠状态的键）。 */
  readonly key: string
  readonly kind: GradleRowKind
  /** 1-based 层级（`aria-level`）。 */
  readonly level: number
  /** 显示文本。 */
  readonly label: string
  /** 悬停提示（任务描述 / 项目路径 / 依赖坐标）。 */
  readonly title?: string
  /** 这一行会不会展开出子行（不是「当前是否展开」）。 */
  readonly hasChildren: boolean
  /** 当前是否展开（叶子恒为 false）。 */
  readonly expanded: boolean
  /** 所属项目路径（每一行都有；根项目 = 空串）。 */
  readonly projectPath?: string
  /** 分组行的分组名。 */
  readonly group?: string
  /** 任务行的任务。 */
  readonly task?: GradleTask
  /** configuration 行的 configuration。 */
  readonly configuration?: GradleConfiguration
  /** 依赖行的依赖。 */
  readonly dependency?: GradleDependency
  /** 状态行（只在 configuration 展开后出现）。 */
  readonly note?: GradleRowNote
}

/**
 * 工程行 key。
 * @param projectPath - 项目路径（根 = 空串）。
 * @returns key。
 */
export function projectRowKey(projectPath: string): string {
  return `project${SEPARATOR}${projectPath}`
}

/**
 * `Tasks` 节点行 key。
 * @param projectPath - 项目路径。
 * @returns key。
 */
export function tasksNodeRowKey(projectPath: string): string {
  return `tasks${SEPARATOR}${projectPath}`
}

/**
 * `Dependencies` 节点行 key。
 * @param projectPath - 项目路径。
 * @returns key。
 */
export function dependenciesNodeRowKey(projectPath: string): string {
  return `dependencies${SEPARATOR}${projectPath}`
}

/**
 * 分组行 key。
 * @param projectPath - 项目路径。
 * @param group - 分组名。
 * @returns key。
 */
export function groupRowKey(projectPath: string, group: string): string {
  return `group${SEPARATOR}${projectPath}${SEPARATOR}${group}`
}

/**
 * 任务行 key（任务路径全局唯一，不必再带项目）。
 * @param task - 任务。
 * @returns key。
 */
export function taskRowKey(task: Pick<GradleTask, 'path'>): string {
  return `task${SEPARATOR}${task.path}`
}

/**
 * configuration 行 key（同一个 configuration 名在每个项目下各有一行）。
 * @param projectPath - 项目路径。
 * @param name - configuration 名。
 * @returns key。
 */
export function configurationRowKey(projectPath: string, name: string): string {
  return `configuration${SEPARATOR}${projectPath}${SEPARATOR}${name}`
}

/**
 * 依赖行 key（依赖树里的**一条路径**：同一个模块挂在不同父节点下是两行）。
 * @param projectPath - 项目路径。
 * @param configuration - configuration 名。
 * @param path - 从 configuration 根到该节点的坐标链。
 * @returns key。
 */
export function dependencyRowKey(projectPath: string, configuration: string, path: string): string {
  return `dependency${SEPARATOR}${projectPath}${SEPARATOR}${configuration}${SEPARATOR}${path}`
}

/**
 * 状态行 key。
 * @param projectPath - 项目路径。
 * @param configuration - configuration 名。
 * @param slug - 状态种类（同一个 configuration 可能有多条告警）。
 * @returns key。
 */
export function noteRowKey(projectPath: string, configuration: string, slug: string): string {
  return `note${SEPARATOR}${projectPath}${SEPARATOR}${configuration}${SEPARATOR}${slug}`
}

/**
 * 依赖加载状态的键（面板的 state 表用它；一个项目的 configuration 只解析一次）。
 * @param projectPath - 项目路径。
 * @param configuration - configuration 名。
 * @returns 状态键。
 */
export function dependencyStateKey(projectPath: string, configuration: string): string {
  return `${projectPath}${SEPARATOR}${configuration}`
}

/**
 * 依赖坐标（IDEA 口径：`groupId:name[:version]` 一整串）。
 * @param dependency - 依赖。
 * @returns 坐标串。
 */
export function dependencyLabel(dependency: Pick<GradleDependency, 'group' | 'name' | 'version'>): string {
  const base = dependency.group === '' ? dependency.name : `${dependency.group}:${dependency.name}`
  return dependency.version === undefined || dependency.version === ''
    ? base
    : `${base}:${dependency.version}`
}

/**
 * 展开状态。
 *
 * 两类行分开记：工程 / Tasks / Dependencies / 分组 / configuration **默认展开**
 * （记"已折叠"），依赖树节点**默认收起**（记"已展开"）。依赖树按 IDEA 的习惯
 * 逐层展开 —— 默认把整棵传递依赖铺开会一次展开几百行。
 * @param state - 折叠状态。
 * @param key - 行 key。
 * @param defaultExpanded - 没有记录时的默认值（依赖节点传 false）。
 * @returns 是否展开。
 */
export function isRowExpanded(state: GradleCollapseState, key: string, defaultExpanded = true): boolean {
  if (state.collapsed.has(key)) return false
  if (state.expanded.has(key)) return true
  return defaultExpanded
}

/**
 * Dependencies 树要展示的 configuration（只留 IDEA 的四个，按固定顺序）。
 * @param model - 模型。
 * @returns configuration 列表；模型缺失时为 []。
 */
export function dependencyConfigurationsOf(model: GradleModel | undefined): GradleConfiguration[] {
  if (model === undefined) return []
  const byName = new Map(model.configurations.map((configuration) => [configuration.name, configuration]))
  return IDEA_CONFIGURATION_ORDER.map((name) => byName.get(name)).filter(
    (configuration): configuration is GradleConfiguration => configuration !== undefined,
  )
}

/** 一个 configuration 的依赖加载状态（面板的 state；这里只用于投影）。 */
export type GradleDependencyState =
  /** 还没展开过 / 展开但还没开始请求。 */
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  /** `stale` = 刷新后代次变了、正在后台重取；界面继续显示旧结果，结果回来再替换。 */
  | { readonly kind: 'ready'; readonly view: GradleDependencyView; readonly stale?: boolean }
  | { readonly kind: 'error'; readonly message: string }

/** 树投影的输入。 */
export interface GradleTreeInput {
  /** 模型；未加载时 undefined。 */
  readonly model: GradleModel | undefined
  /** 折叠状态（默认展开的行记 collapsed，依赖节点记 expanded）。 */
  readonly collapse: GradleCollapseState
  /** 各项目各 configuration 的加载状态（键见 {@link dependencyStateKey}）。 */
  readonly dependencyStates: Readonly<Record<string, GradleDependencyState>>
}

/**
 * 状态行（IDEA 在 configuration 下面直接给一行说明，而不是弹窗）。
 * @param projectPath - 项目路径。
 * @param configuration - configuration 名。
 * @param order - 本 configuration 里的第几条（同种状态可能有多条告警）。
 * @param note - 行内容。
 * @returns 行。
 */
function noteRow(
  projectPath: string,
  configuration: GradleConfiguration,
  order: number,
  note: GradleRowNote,
): GradleRow {
  return {
    key: noteRowKey(projectPath, configuration.name, `${note.kind}${String(order)}`),
    kind: 'note',
    level: 4,
    label: note.message ?? configuration.name,
    hasChildren: false,
    expanded: false,
    projectPath,
    configuration,
    note,
  }
}

/**
 * 依赖树节点 → 行（逐层；`(*)` 节点没有子行）。
 * @param input - 树投影输入。
 * @param projectPath - 项目路径。
 * @param configuration - configuration。
 * @param nodes - 当前层的依赖节点。
 * @param parentPath - 父节点的坐标链（第一层是空串）。
 * @param depth - 当前深度（0 = configuration 的直接依赖）。
 * @param rows - 收集数组。
 */
function dependencyNodeRows(
  input: GradleTreeInput,
  projectPath: string,
  configuration: GradleConfiguration,
  nodes: readonly GradleDependency[],
  parentPath: string,
  depth: number,
  rows: GradleRow[],
): void {
  nodes.forEach((node, index) => {
    const label = `${dependencyLabel(node)}${node.duplicate === true ? ' (*)' : ''}`
    const path = `${parentPath}${parentPath === '' ? '' : '/'}${label}#${String(index)}`
    const key = dependencyRowKey(projectPath, configuration.name, path)
    const hasChildren = node.children.length > 0
    const expanded = hasChildren && isRowExpanded(input.collapse, key, false)
    rows.push({
      key,
      kind: 'dependency',
      level: 4 + depth,
      label,
      title: label,
      hasChildren,
      expanded,
      projectPath,
      configuration,
      dependency: node,
    })
    if (!expanded) return
    dependencyNodeRows(input, projectPath, configuration, node.children, path, depth + 1, rows)
  })
}

/**
 * 一个 configuration 展开后的行（状态行 + 依赖行）。
 * @param input - 树投影输入。
 * @param projectPath - 项目路径。
 * @param configuration - configuration。
 * @returns 行列表。
 */
function configurationChildren(
  input: GradleTreeInput,
  projectPath: string,
  configuration: GradleConfiguration,
): GradleRow[] {
  const rows: GradleRow[] = []
  const name = configuration.name
  if (!configuration.resolvable) {
    rows.push(
      noteRow(projectPath, configuration, 0, { kind: 'notResolvable', retry: false }),
    )
    return rows
  }
  const state = input.dependencyStates[dependencyStateKey(projectPath, name)]
  if (state === undefined || state.kind === 'idle' || state.kind === 'loading') {
    rows.push(noteRow(projectPath, configuration, 0, { kind: 'loading', retry: false }))
    return rows
  }
  if (state.kind === 'error') {
    rows.push(noteRow(projectPath, configuration, 0, { kind: 'error', message: state.message, retry: true }))
    return rows
  }
  const view: GradleDependencyView = state.view
  let order = 0
  for (const warning of view.warnings) {
    rows.push(noteRow(projectPath, configuration, order, { kind: 'warning', message: warning.message, retry: false }))
    order += 1
  }
  if (view.dependencies.length === 0 && view.warnings.length === 0) {
    rows.push(noteRow(projectPath, configuration, order, { kind: 'empty', retry: false }))
    order += 1
  }
  if (view.truncated === true) {
    rows.push(noteRow(projectPath, configuration, order, { kind: 'truncated', retry: false }))
    order += 1
  }
  dependencyNodeRows(input, projectPath, configuration, view.dependencies, '', 0, rows)
  return rows
}

/**
 * 一个工程节点下的行（`Tasks` 与 `Dependencies` 两个子节点）。
 * @param input - 树投影输入。
 * @param project - 项目。
 * @param rows - 收集数组。
 */
function projectChildren(
  input: GradleTreeInput,
  project: GradleModel['projects'][number],
  rows: GradleRow[],
): void {
  const projectPath = project.path

  const tasksKey = tasksNodeRowKey(projectPath)
  const tasksExpanded = isRowExpanded(input.collapse, tasksKey)
  rows.push({
    key: tasksKey,
    kind: 'tasks',
    level: 2,
    label: 'Tasks',
    hasChildren: project.tasks.length > 0,
    expanded: project.tasks.length > 0 && tasksExpanded,
    projectPath,
  })
  if (tasksExpanded) {
    for (const group of taskGroupsOf(project.tasks)) {
      const groupKey = groupRowKey(projectPath, group.name)
      const groupExpanded = isRowExpanded(input.collapse, groupKey)
      rows.push({
        key: groupKey,
        kind: 'group',
        level: 3,
        label: group.name,
        title: group.name,
        hasChildren: true,
        expanded: groupExpanded,
        projectPath,
        group: group.name,
      })
      if (!groupExpanded) continue
      for (const task of group.tasks) {
        rows.push({
          key: taskRowKey(task),
          kind: 'task',
          level: 4,
          label: task.name,
          title: task.description === undefined ? task.path : task.description,
          hasChildren: false,
          expanded: false,
          projectPath,
          group: group.name,
          task,
        })
      }
    }
  }

  const configurations = dependencyConfigurationsOf(input.model)
  const dependenciesKey = dependenciesNodeRowKey(projectPath)
  const dependenciesExpanded = isRowExpanded(input.collapse, dependenciesKey)
  rows.push({
    key: dependenciesKey,
    kind: 'dependencies',
    level: 2,
    label: 'Dependencies',
    hasChildren: configurations.length > 0,
    expanded: configurations.length > 0 && dependenciesExpanded,
    projectPath,
  })
  if (!dependenciesExpanded) return
  for (const configuration of configurations) {
    const key = configurationRowKey(projectPath, configuration.name)
    const expanded = isRowExpanded(input.collapse, key)
    rows.push({
      key,
      kind: 'configuration',
      level: 3,
      label: configuration.name,
      ...(configuration.description === undefined ? {} : { title: configuration.description }),
      hasChildren: true,
      expanded,
      projectPath,
      configuration,
    })
    if (!expanded) continue
    rows.push(...configurationChildren(input, projectPath, configuration))
  }
}

/**
 * 整棵树（工程 → Tasks / Dependencies；按当前折叠状态裁掉不可见行）。
 *
 * 每个工程节点下都有 `Tasks` 与 `Dependencies` 两个子节点（IDEA 的树就是这两行），
 * 依赖按**该工程**的 configuration 解析 —— 多模块下 `:app` 的 classpath 不会串到
 * 根工程上。
 * @param input - 见 {@link GradleTreeInput}。
 * @returns 视觉顺序的树行。
 */
export function treeRows(input: GradleTreeInput): GradleRow[] {
  const model = input.model
  if (model === undefined) return []
  const rows: GradleRow[] = []
  for (const project of model.projects) {
    const projectKey = projectRowKey(project.path)
    const expanded = isRowExpanded(input.collapse, projectKey)
    rows.push({
      key: projectKey,
      kind: 'project',
      level: 1,
      label: project.name === '' ? (project.path === '' ? '(root)' : project.path) : project.name,
      title: project.path === '' ? '.' : project.path,
      hasChildren: true,
      expanded,
      projectPath: project.path,
    })
    if (expanded) projectChildren(input, project, rows)
  }
  return rows
}

/**
 * 收集所有依赖节点的 key（含子孙；路径算法与 {@link dependencyNodeRows} 一致）。
 * @param nodes - 当前层节点。
 * @param projectPath - 项目路径。
 * @param configuration - configuration。
 * @param parentPath - 父路径。
 * @param keys - 收集集合。
 */
function collectDependencyKeys(
  nodes: readonly GradleDependency[],
  projectPath: string,
  configuration: string,
  parentPath: string,
  keys: Set<string>,
): void {
  nodes.forEach((node, index) => {
    const label = `${dependencyLabel(node)}${node.duplicate === true ? ' (*)' : ''}`
    const path = `${parentPath}${parentPath === '' ? '' : '/'}${label}#${String(index)}`
    keys.add(dependencyRowKey(projectPath, configuration, path))
    if (node.children.length > 0) collectDependencyKeys(node.children, projectPath, configuration, path, keys)
  })
}

/**
 * 依赖树里所有节点的 key（「展开全部」用；只统计**已经加载**的 configuration）。
 * @param input - 树投影输入。
 * @returns 节点 key。
 */
export function dependencyNodeKeys(input: GradleTreeInput): Set<string> {
  const keys = new Set<string>()
  if (input.model === undefined) return keys
  for (const project of input.model.projects) {
    for (const configuration of dependencyConfigurationsOf(input.model)) {
      const state = input.dependencyStates[dependencyStateKey(project.path, configuration.name)]
      if (state === undefined || state.kind !== 'ready') continue
      collectDependencyKeys(state.view.dependencies, project.path, configuration.name, '', keys)
    }
  }
  return keys
}

/**
 * 「展开全部」：所有默认展开的行保持展开，依赖节点全部展开。
 * @param input - 树投影输入。
 * @returns 新折叠状态。
 */
export function expandAllState(input: GradleTreeInput): GradleCollapseState {
  return { collapsed: new Set(), expanded: dependencyNodeKeys(input) }
}

/**
 * 「收起全部」：工程 / Tasks / Dependencies / 分组 / configuration 全部收起，
 * 依赖节点回到默认的收起状态。
 * @param model - 模型。
 * @returns 新折叠状态。
 */
export function collapseAllState(model: GradleModel | undefined): GradleCollapseState {
  const collapsed = new Set<string>()
  if (model !== undefined) {
    for (const project of model.projects) {
      collapsed.add(projectRowKey(project.path))
      collapsed.add(tasksNodeRowKey(project.path))
      collapsed.add(dependenciesNodeRowKey(project.path))
      for (const group of taskGroupsOf(project.tasks)) collapsed.add(groupRowKey(project.path, group.name))
      for (const configuration of dependencyConfigurationsOf(model)) {
        collapsed.add(configurationRowKey(project.path, configuration.name))
      }
    }
  }
  return { collapsed, expanded: new Set() }
}

/** 虚拟化的可见行区间（`end` 不含）。 */
export interface RowWindow {
  readonly start: number
  readonly end: number
}

/**
 * 可见行窗口（**固定行高**，不需要量每一行）。
 *
 * 行数不超过阈值时返回整段：小列表全渲染，滚动位置无关（也不会因为测量晚一拍
 * 先露白）。
 * @param input - 总行数 / 滚动位置 / 视口高度。
 * @returns `[start, end)`；始终落在 `[0, total]` 内，`start <= end`。
 */
export function visibleRowWindow(input: {
  readonly total: number
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly rowHeight?: number
  readonly overscan?: number
  readonly threshold?: number
}): RowWindow {
  const total = Math.max(0, Math.floor(input.total))
  const threshold = Math.max(0, Math.floor(input.threshold ?? TREE_VIRTUALIZE_THRESHOLD))
  if (total <= threshold) return { start: 0, end: total }
  const rowHeight = Math.max(1, input.rowHeight ?? TREE_ROW_HEIGHT)
  const overscan = Math.max(0, Math.floor(input.overscan ?? TREE_OVERSCAN))
  const clamp = (value: number): number => Math.min(total, Math.max(0, value))
  const scrollTop = Math.max(0, input.scrollTop)
  const viewportHeight = Math.max(0, input.viewportHeight)
  const firstVisible = Math.floor(scrollTop / rowHeight)
  const start = clamp(firstVisible - overscan)
  // `ceil` 让半露的行也渲染（fixed 行高下它一定占着视口）。
  const end = Math.max(start, clamp(Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan))
  return { start, end }
}

/** 折叠状态（客户端模块级 Map，键 sessionId；不落 localStorage）。 */
export interface GradleCollapseState {
  /** 已折叠的行 key（默认展开的那几类行记这里）。 */
  readonly collapsed: ReadonlySet<string>
  /** 已展开的依赖节点 key（依赖节点默认收起，记这里）。 */
  readonly expanded: ReadonlySet<string>
}

/** sessionId → 折叠状态（关页签再打开还在，跨会话不串味）。 */
const collapseStates = new Map<string, GradleCollapseState>()

/**
 * 空折叠状态。
 * @returns 新对象（不同会话不共享引用）。
 */
export function emptyCollapseState(): GradleCollapseState {
  return { collapsed: new Set(), expanded: new Set() }
}

/**
 * 读会话的折叠状态。
 * @param sessionId - 会话 id。
 * @returns 折叠状态（没有时给空状态）。
 */
export function collapseStateOf(sessionId: string): GradleCollapseState {
  return collapseStates.get(sessionId) ?? emptyCollapseState()
}

/**
 * 这个会话是否已经保存过折叠状态（区分「首次打开」与「关掉再打开」）。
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
export function saveCollapseState(sessionId: string, state: GradleCollapseState): void {
  collapseStates.set(sessionId, state)
}

/**
 * 切换一行的展开/折叠。
 * @param state - 折叠状态。
 * @param key - 行 key。
 * @returns 新状态。
 */
export function toggleCollapse(
  state: GradleCollapseState,
  key: string,
  defaultExpanded = true,
): GradleCollapseState {
  const collapsed = new Set(state.collapsed)
  const expanded = new Set(state.expanded)
  if (isRowExpanded(state, key, defaultExpanded)) {
    collapsed.add(key)
    expanded.delete(key)
  } else {
    expanded.add(key)
    collapsed.delete(key)
  }
  return { collapsed, expanded }
}

/**
 * 首次打开某个会话时的折叠状态（IDEA 的形状）：
 *
 * - 工程 / `Tasks` / `Dependencies` 三个节点展开；
 * - 任务分组与四个依赖 configuration 收起（展开 configuration 才跑一次 Gradle）。
 * @param model - 模型；undefined 时只有空状态。
 * @returns 初始折叠状态。
 */
export function initialCollapseState(model: GradleModel | undefined): GradleCollapseState {
  const collapsed = new Set<string>()
  const expanded = new Set<string>()
  if (model === undefined) return { collapsed, expanded }
  for (const project of model.projects) {
    for (const group of taskGroupsOf(project.tasks)) {
      collapsed.add(groupRowKey(project.path, group.name))
    }
    for (const configuration of dependencyConfigurationsOf(model)) {
      collapsed.add(configurationRowKey(project.path, configuration.name))
    }
  }
  return { collapsed, expanded }
}

/**
 * 展开/折叠后的焦点落点（APG tree pattern）。
 *
 * - Right：折叠的父行 → `expand`；已展开的父行 → 焦点进第一个子行；叶子 → undefined；
 * - Left：已展开的父行 → `collapse`；折叠/叶子 → 焦点回前面最近的父行；没有 → undefined。
 */
export type BranchTarget =
  | { readonly action: 'expand' }
  | { readonly action: 'collapse' }
  | { readonly action: 'focus'; readonly key: string }

/**
 * 找当前行的下标。
 * @param rows - 行列表。
 * @param key - 行 key。
 * @returns 下标；不在列表里时 -1。
 */
function indexOf(rows: readonly GradleRow[], key: string): number {
  return rows.findIndex((row) => row.key === key)
}

/**
 * 整棵树同一时刻应该带 `tabIndex=0` 的行（roving tabindex）。
 *
 * 焦点行还在列表里就保持它；被折叠藏掉 / 第一次渲染时归位到第一行。
 * @param rows - 行列表（视觉顺序）。
 * @param activeKey - 当前 roving 行（可能指向已经不可见的行）。
 * @returns 唯一 tabIndex=0 的行 key；空树时 undefined。
 */
export function rovingRowKey(rows: readonly GradleRow[], activeKey: string | undefined): string | undefined {
  if (activeKey !== undefined && indexOf(rows, activeKey) !== -1) return activeKey
  return rows[0]?.key
}

/** ↑/↓/Home/End 的方向。 */
export type RowStep = 'up' | 'down' | 'home' | 'end'

/**
 * `ArrowUp/Down/Home/End` 的目标行。
 *
 * 越界时返回 undefined（焦点留在原地，不循环 —— APG 的树不做循环）。
 * @param rows - 行列表（视觉顺序）。
 * @param currentKey - 当前行 key。
 * @param step - 方向。
 * @returns 目标行 key；没有可去的地方时 undefined。
 */
export function stepRowKey(
  rows: readonly GradleRow[],
  currentKey: string,
  step: RowStep,
): string | undefined {
  const index = indexOf(rows, currentKey)
  if (index === -1) return undefined
  if (step === 'home') return rows[0]?.key
  if (step === 'end') return rows[rows.length - 1]?.key
  return (step === 'up' ? rows[index - 1] : rows[index + 1])?.key
}

/**
 * `ArrowRight` / `ArrowLeft` 的结论。
 * @param rows - 行列表（视觉顺序）。
 * @param currentKey - 当前行 key。
 * @param direction - right / left。
 * @returns 结论；当前行不动时 undefined。
 */
export function branchTarget(
  rows: readonly GradleRow[],
  currentKey: string,
  direction: 'right' | 'left',
): BranchTarget | undefined {
  const index = indexOf(rows, currentKey)
  if (index === -1) return undefined
  const current = rows[index]
  if (current === undefined) return undefined

  if (direction === 'right') {
    if (!current.hasChildren) return undefined
    if (!current.expanded) return { action: 'expand' }
    const child = rows.slice(index + 1).find((row) => row.level > current.level)
    return child === undefined ? undefined : { action: 'focus', key: child.key }
  }

  if (current.hasChildren && current.expanded) return { action: 'collapse' }
  // 折叠/叶子：前面最近的更浅一行就是父行（深度优先前序）。
  const parent = rows
    .slice(0, index)
    .reverse()
    .find((row) => row.level < current.level)
  return parent === undefined ? undefined : { action: 'focus', key: parent.key }
}

/**
 * 一段 argv 参数的安全 shell 引用。
 *
 * 只对「需要引号」的参数加双引号（属性值带空格是常态）：`-Pmessage=hello world`
 * 必须整体引起来，复制出去才能直接执行；同时转义 `\` `"` `$` 与反引号，避免
 * 复制到终端后发生命令替换。
 * @param value - 原始参数。
 * @returns 可直接粘进 POSIX shell 的字符串。
 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)) return value
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`
}

/**
 * `Copy as CLI` 的字符串（`./gradlew :app:bootRun --offline …`）。
 *
 * 任务路径放在选项前面（与规格示例一致；Gradle 对两者顺序不敏感）。
 * @param input - 命令标签 / 完整任务路径 / Options。
 * @returns 可执行的命令行。
 */
export function copyAsCli(input: {
  readonly command: string
  readonly tasks: readonly string[]
}): string {
  return [input.command, ...input.tasks].map(shellQuote).join(' ')
}

/**
 * 一个项目的实际构建文件（工作区相对；`build.gradle.kts` 或 `build.gradle`）。
 *
 * 路径来自宿主模型（init script 的 `project.buildFile`），客户端不猜 DSL：
 * undefined = 项目里两种构建文件都没有，菜单项要禁用。
 * @param model - 模型；未加载时 undefined。
 * @param projectPath - 项目路径（根 = 空串）。
 * @returns 构建文件路径；模型里没有时 undefined。
 */
export function buildFileOf(model: GradleModel | undefined, projectPath: string): string | undefined {
  return model?.projects.find((project) => project.path === projectPath)?.buildFile
}
