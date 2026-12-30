/**
 * 页面的**界面状态**：当前域、当前节、分层导航展开态与搜索。
 *
 * 为什么放在模块级的 store 里，而不是组件 `useState`：
 *
 * 1. 左侧目录和内容区读同一份状态，状态跨组件与跨渲染保留；
 * 2. 仓库里的 SSR 渲染测试没有 DOM 事件，驱动交互只能通过导出的小 store
 *    （先例：`dsh-devtools-settings` 导出 `openTab`）。
 *
 * 快照只在变化时换引用，`useSyncExternalStore` 才不会每帧重渲染。
 */
import { useSyncExternalStore } from 'react'
import type { IdeConfigDomainGroup } from '@zhangzhian/dsh-ide-shared/ide-config'

/** 一次搜索结果跳转后要标亮的行（没有 rowKey = 只跳到节）。 */
export interface IdeConfigUiHighlight {
  readonly domainId: string
  readonly sectionId: string
  readonly rowKey?: string
}

/**
 * 一次性的滚动请求。
 *
 * 与 `highlight` 分开：重复点同一个节也要重新定位，所以靠递增的 `seq`
 * 让页面知道「这是新的一次请求」。
 */
export interface IdeConfigUiScrollRequest {
  readonly seq: number
  readonly domainId: string
  readonly sectionId: string
  readonly rowKey?: string
}

/** 页面界面状态。 */
export interface IdeConfigUiState {
  /** 左侧树当前选中的域；`undefined` = 还没选，页面退回第一个可配置域。 */
  readonly activeDomainId: string | undefined
  /** 当前域里选中的节；`undefined` = 还在域头（或默认落在第一节）。 */
  readonly activeSectionId: string | undefined
  /** 左侧树里已展开的域 id；点域的箭头或选中域时加入。 */
  readonly expandedDomainIds: ReadonlySet<string>
  /** 左侧树里被收起的目录分组（基础 / 扩展）；空集 = 都展开。 */
  readonly collapsedNavGroups: ReadonlySet<IdeConfigDomainGroup>
  /** 跨域搜索框里的原始文本（空串 = 不显示结果页）。 */
  readonly query: string
  /** 搜索结果跳转后要标亮的行。 */
  readonly highlight: IdeConfigUiHighlight | undefined
  /** 页面最近一次收到的定位请求。 */
  readonly scrollRequest: IdeConfigUiScrollRequest | undefined
}

/** 初始状态（冻结，避免任何路径改到它）。 */
const INITIAL: IdeConfigUiState = Object.freeze({
  activeDomainId: undefined,
  activeSectionId: undefined,
  expandedDomainIds: new Set<string>(),
  collapsedNavGroups: new Set<IdeConfigDomainGroup>(),
  query: '',
  highlight: undefined,
  scrollRequest: undefined,
})

/** 当前快照。 */
let current: IdeConfigUiState = INITIAL

/** 递增的定位请求序号。 */
let sequence = 0

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 返回一个把 `domainId` 加进展开集合的新集合（已存在时复用原集合）。 */
function expandedWith(ids: ReadonlySet<string>, domainId: string): ReadonlySet<string> {
  if (ids.has(domainId)) return ids
  const next = new Set(ids)
  next.add(domainId)
  return next
}

/** 返回一个把某个分组从收起集合拿掉的新集合（已展开时复用原集合）。 */
function groupExpanded(
  groups: ReadonlySet<IdeConfigDomainGroup>,
  group: IdeConfigDomainGroup | undefined,
): ReadonlySet<IdeConfigDomainGroup> {
  if (group === undefined || !groups.has(group)) return groups
  const next = new Set(groups)
  next.delete(group)
  return next
}

/**
 * 换一份快照并通知订阅者。
 *
 * @param next - 新状态。
 */
function publish(next: IdeConfigUiState): void {
  current = next
  for (const listener of [...listeners]) listener()
}

/** `useSyncExternalStore` 的订阅函数。 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** `useSyncExternalStore` 的快照函数（服务端渲染也用它）。 */
function getSnapshot(): IdeConfigUiState {
  return current
}

/**
 * 取当前界面状态（React 版）。
 *
 * @returns 稳定快照。
 */
export function useIdeConfigUi(): IdeConfigUiState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 切到某一域（左侧域入口点击）。
 *
 * 同时清空搜索与选中的节，并展开这个域（以及它所在的分组）。域切换本身
 * 不产生滚动请求 —— 页面会把内容滚回顶部。
 *
 * @param activeDomainId - 域 id。
 * @param group - 域所在的一级分组（省略 = 不改分组展开态）。
 */
export function openIdeConfigDomain(
  activeDomainId: string,
  group?: IdeConfigDomainGroup,
): void {
  if (
    activeDomainId === current.activeDomainId &&
    current.activeSectionId === undefined &&
    current.query === '' &&
    current.highlight === undefined &&
    current.scrollRequest === undefined &&
    current.expandedDomainIds.has(activeDomainId) &&
    groupExpanded(current.collapsedNavGroups, group) === current.collapsedNavGroups
  ) {
    return
  }
  publish({
    ...current,
    activeDomainId,
    activeSectionId: undefined,
    expandedDomainIds: expandedWith(current.expandedDomainIds, activeDomainId),
    collapsedNavGroups: groupExpanded(current.collapsedNavGroups, group),
    query: '',
    highlight: undefined,
    scrollRequest: undefined,
  })
}

/**
 * 打开当前域里的某一节（左侧节条目或搜索结果调用）。
 *
 * @param domainId - 节所属的域 id。
 * @param sectionId - 节 id。
 * @param group - 域所在的一级分组（省略 = 不改分组展开态）。
 */
export function openIdeConfigSection(
  domainId: string,
  sectionId: string,
  group?: IdeConfigDomainGroup,
): void {
  sequence += 1
  publish({
    ...current,
    activeDomainId: domainId,
    activeSectionId: sectionId,
    expandedDomainIds: expandedWith(current.expandedDomainIds, domainId),
    collapsedNavGroups: groupExpanded(current.collapsedNavGroups, group),
    query: '',
    highlight: undefined,
    scrollRequest: { seq: sequence, domainId, sectionId },
  })
}

/**
 * 展开某个导航分组（搜索结果跳转时用）。
 *
 * @param group - 分组。
 */
export function expandIdeConfigGroup(group: IdeConfigDomainGroup): void {
  const collapsedNavGroups = groupExpanded(current.collapsedNavGroups, group)
  if (collapsedNavGroups === current.collapsedNavGroups) return
  publish({ ...current, collapsedNavGroups })
}

/**
 * 收起 / 展开一个导航分组（「基础」/「扩展」目录的箭头）。
 *
 * @param group - 分组。
 */
export function toggleIdeConfigGroup(group: IdeConfigDomainGroup): void {
  const next = new Set(current.collapsedNavGroups)
  if (next.has(group)) next.delete(group)
  else next.add(group)
  publish({ ...current, collapsedNavGroups: next })
}

/**
 * 折叠 / 展开某个域在左侧树里的节列表（箭头按钮点击）。
 *
 * 只改导航展开态，不改当前选中的域；与 VS Code 的分类树一致，折叠当前域不会
 * 把右侧内容藏掉。
 *
 * @param domainId - 域 id。
 */
export function toggleIdeConfigDomain(domainId: string): void {
  const next = new Set(current.expandedDomainIds)
  if (next.has(domainId)) next.delete(domainId)
  else next.add(domainId)
  publish({ ...current, expandedDomainIds: next })
}

/**
 * 内容区滚动时同步左侧当前节（scroll spy）。
 *
 * 不产生滚动请求、不改搜索框、不展开 / 收起目录：只让树知道现在读到哪一节。
 * `sectionId === undefined` 表示回到了域头。
 *
 * @param domainId - 正在读的域 id。
 * @param sectionId - 当前节 id；回到顶部时 undefined。
 */
export function syncIdeConfigActiveSection(
  domainId: string,
  sectionId: string | undefined,
): void {
  if (current.activeDomainId === domainId && current.activeSectionId === sectionId) return
  publish({
    ...current,
    activeDomainId: domainId,
    activeSectionId: sectionId,
    highlight: undefined,
  })
}

/**
 * 改搜索查询（搜索框 onChange / 清空按钮）。
 *
 * @param query - 原始输入文本；清空传空串。
 */
export function setIdeConfigQuery(query: string): void {
  if (query === current.query) return
  publish({ ...current, query, highlight: undefined })
}

/**
 * 从搜索结果跳到某个节或某一行。
 *
 * 清空搜索、切到目标域并选中目标节；如果是行级结果，再把这一行标亮。
 * 跳转时自动展开所在分组与域，保证目标项在树里可见。
 *
 * @param domainId - 域 id。
 * @param sectionId - 节 id。
 * @param rowKey - 行 key；省略 = 只跳到节顶部。
 * @param domainGroup - 目标域所在的一级分组（可选）。
 */
export function jumpToIdeConfigRow(
  domainId: string,
  sectionId: string,
  rowKey?: string,
  domainGroup?: IdeConfigDomainGroup,
): void {
  sequence += 1
  publish({
    ...current,
    activeDomainId: domainId,
    activeSectionId: sectionId,
    expandedDomainIds: expandedWith(current.expandedDomainIds, domainId),
    collapsedNavGroups: groupExpanded(current.collapsedNavGroups, domainGroup),
    query: '',
    highlight: { domainId, sectionId, ...(rowKey === undefined ? {} : { rowKey }) },
    scrollRequest: { seq: sequence, domainId, sectionId, ...(rowKey === undefined ? {} : { rowKey }) },
  })
}
