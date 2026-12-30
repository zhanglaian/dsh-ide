/**
 * **编辑器组的会话级持久化** —— 刷新页面 / 重新打开对话之后，页签还在。
 *
 * ## 为什么需要它
 *
 * 编辑器组是内容区里的**一个**平台页签（`store.ts` 的 `FILES_VIEW_ID`），组里开哪些
 * 文件一直是模块级内存状态。刷新之后：
 *
 * - 组里的文件全没了 → 「编辑器」页签不注册 → 平台把内容区落回「对话」；
 * - 平台的 `conversation.view` 偏好其实还记着 `devtools-files-view`（见
 *   `dsh-client-ui-conversation` 的 `readConversationViewPreference`），可那个视图
 *   **不存在**了，于是用户看到的就是"重新打开对话，编辑器回不到原来的状态"。
 *
 * 所以这里按会话存一份**页签布局**：预览槽、固定页签（顺序）、当前激活的页签、
 * 分栏与焦点。`store.ts` 在第一次切到某个会话时把这份布局灌回去，组页签随之重新
 * 注册，平台自己就会恢复查看器选择。
 *
 * ## 存的是**身份**，不是内容
 *
 * 只记 `{ path, root, document }`。文件内容永远从磁盘/宿主重新读（编辑器本来就不
 * 缓存内容），所以这份快照很小，也不会把"上次没保存的改动"当成内容恢复 —— 未保存
 * 内容由 `view/document.ts` 自己的那套脏状态管，跨刷新不承诺保留。
 *
 * ## 旧形状（v1 的 `virtual`）读入映射
 *
 * 票 13 的类源码页签在目标上挂 `virtual: { uri, className, qualifiedName, origin,
 * originKind }`。ADR-0028 起文档身份只剩 URI，那些显示字段都可以从 URI 重新解析，
 * 所以读入时把 `virtual.uri` 映射成 `document: { uri, provider }`
 * （{@link legacyDocumentOf}）—— 老页签刷新之后照样回来，不必升键版本。
 *
 * 键前缀里的 `v1` 因此是**耦合的**：这里同时接受两种目标形状，写出去的是新形状。
 *
 * ## `localStorage` 不能当必然可用
 *
 * 隐私模式、配额满、SSR 都会让 `localStorage` 抛异常（同 `persist.ts` 的先例）。
 * 所有入口都 try/catch，读失败一律当"没存过"：记住页签是锦上添花，绝不能让编辑器
 * 打不开。
 */
import { documentRefOf, type DocumentRef } from '../documents/registry.js'
import { PERSIST_SESSIONS_MAX } from '../limits.js'

/** 持久化键前缀（按会话）。 */
const PREFIX = 'dsh-devtools:files:tabs:v1:'

/** 固定页签最多记多少个（超出的丢掉最早的 —— 保底能打开，不至于把配额吃光）。 */
const PINNED_MAX = 50

/** 单条路径字符串上限（防止异常数据把 localStorage 撑爆）。 */
const PATH_MAX = 1024

/** 一个持久化的文件目标（**不含** `seq`：它是本次会话的重挂计数，不是身份）。 */
export interface StoredTarget {
  /** 工作区相对路径；文档页签里是文档 URI。 */
  readonly path: string
  /** 工作区根（面包屑 / 在终端打开用）；文档页签为空串。 */
  readonly root: string
  /** 提供者认领的文档（ADR-0028）；普通工作区文件没有。 */
  readonly document?: DocumentRef | undefined
}

/** 一份会话页签布局。 */
export interface StoredTabs {
  /** 预览槽（最多一个）。 */
  readonly preview?: StoredTarget | undefined
  /** 固定页签（按页签条顺序）。 */
  readonly pinned: readonly StoredTarget[]
  /** 当前激活的内部页签 id（`preview` / `pin:…`）。 */
  readonly activeId?: string | undefined
  /** 右栏显示的页签 id（没有分栏时省略）。 */
  readonly secondaryId?: string | undefined
  /** 焦点栏：`0` 左、`1` 右。 */
  readonly focus: 0 | 1
}

/** 本页面生命周期里最后一次写入的时刻（淘汰"我们自己的"键用）。 */
const touched = new Map<string, number>()

/**
 * 读一个会话的页签布局。
 *
 * @param sessionId - 会话 id。
 * @returns 布局；没存过 / 数据不合法 / 读不到时为 `undefined`。
 */
export function loadTabs(sessionId: string): StoredTabs | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const raw = localStorage.getItem(PREFIX + sessionId)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const preview = targetOf(record['preview'])
    const pinned = targetsOf(record['pinned'])
    if (preview === undefined && pinned.length === 0) return undefined
    const activeId = typeof record['activeId'] === 'string' && record['activeId'] !== '' ? record['activeId'] : undefined
    const secondaryId =
      typeof record['secondaryId'] === 'string' && record['secondaryId'] !== '' ? record['secondaryId'] : undefined
    return {
      ...(preview === undefined ? {} : { preview }),
      pinned,
      ...(activeId === undefined ? {} : { activeId }),
      ...(secondaryId === undefined ? {} : { secondaryId }),
      focus: record['focus'] === 1 ? 1 : 0,
    }
  } catch {
    return undefined
  }
}

/**
 * 写一份会话页签布局（空布局 = 删键）。
 *
 * @param sessionId - 会话 id。
 * @param tabs - 布局。
 */
export function saveTabs(sessionId: string, tabs: StoredTabs): void {
  if (typeof localStorage === 'undefined') return
  const key = PREFIX + sessionId
  try {
    if (tabs.preview === undefined && tabs.pinned.length === 0) {
      localStorage.removeItem(key)
      touched.delete(sessionId)
      return
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        ...(tabs.preview === undefined ? {} : { preview: tabs.preview }),
        pinned: tabs.pinned.slice(0, PINNED_MAX),
        ...(tabs.activeId === undefined ? {} : { activeId: tabs.activeId }),
        ...(tabs.secondaryId === undefined ? {} : { secondaryId: tabs.secondaryId }),
        focus: tabs.focus,
      }),
    )
    touched.set(sessionId, Date.now())
    evict()
  } catch {
    // 配额满 / 隐私模式：忽略。功能降级为"不记住"。
  }
}

/**
 * 删掉一个会话的布局（组里一个页签都不剩 / 会话删除时）。
 *
 * @param sessionId - 会话 id。
 */
export function dropTabs(sessionId: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(PREFIX + sessionId)
  } catch {
    // 忽略。
  }
  touched.delete(sessionId)
}

/**
 * 把任意值收成一个文件目标。
 *
 * @param value - 任意值。
 * @returns 目标；不合法时为 `undefined`。
 */
function targetOf(value: unknown): StoredTarget | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const path = record['path']
  const root = record['root']
  if (typeof path !== 'string' || path === '' || path.length > PATH_MAX) return undefined
  if (typeof root !== 'string' || root.length > PATH_MAX) return undefined
  // 新形状优先；读不到再看票 13 的 `virtual`（旧标签页刷新后仍能恢复）。
  const document = documentOf(record['document']) ?? legacyDocumentOf(record['virtual'])
  return { path, root, ...(document === undefined ? {} : { document }) }
}

/**
 * 把任意值收成文件目标数组（丢坏项、保守截断）。
 *
 * @param value - 任意值。
 * @returns 目标数组。
 */
function targetsOf(value: unknown): StoredTarget[] {
  if (!Array.isArray(value)) return []
  const out: StoredTarget[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (out.length >= PINNED_MAX) break
    const target = targetOf(item)
    // 同一条路径只留一个：坏数据里出现重复会让页签出现两个同 id 的 key。
    if (target === undefined || seen.has(target.path)) continue
    seen.add(target.path)
    out.push(target)
  }
  return out
}

/**
 * 把任意值收成文档身份（新形状 `{ uri, provider }`）。
 *
 * 两道校验都必须过：**注册表认领这个 URI**，且认领者就是存的 `provider`
 * —— 否则说明这是坏数据（提供者换了 scheme / 字段被改过），降级成普通文件目标。
 *
 * @param value - 任意值。
 * @returns 身份；不合法时为 `undefined`。
 */
function documentOf(value: unknown): DocumentRef | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const uri = uriOf(record['uri'])
  const provider = record['provider']
  if (uri === undefined || typeof provider !== 'string' || provider === '') return undefined
  const ref = documentRefOf(uri)
  return ref !== undefined && ref.provider === provider ? ref : undefined
}

/**
 * 票 13 的 `virtual` 形状 → 文档身份（只取 URI，其余字段从 URI 重新解析）。
 *
 * @param value - 任意值。
 * @returns 身份；不合法 / 没有提供者认领时为 `undefined`。
 */
function legacyDocumentOf(value: unknown): DocumentRef | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return documentRefOf(uriOf((value as Record<string, unknown>)['uri']))
}

/**
 * 收一个 URI 字符串（长度设上限，防止异常数据把 localStorage 撑爆）。
 *
 * @param value - 任意值。
 * @returns URI；不合法时为 `undefined`。
 */
function uriOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > PATH_MAX) return undefined
  return value
}

/**
 * 淘汰超出上限的会话布局。
 *
 * 只删**我们自己的键**（前缀匹配）：删别的插件的键是越界行为，也会让对方以为
 * "用户清空了配置"。本页面没碰过的键（很久以前的页面留下的）排在最前面，
 * 让最近用过的会话活下来。
 */
function evict(): void {
  if (typeof localStorage === 'undefined') return
  const keys: string[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (key !== null && key.startsWith(PREFIX)) keys.push(key)
  }
  if (keys.length <= PERSIST_SESSIONS_MAX) return
  keys.sort((left, right) => {
    const leftAt = touched.get(left.slice(PREFIX.length)) ?? 0
    const rightAt = touched.get(right.slice(PREFIX.length)) ?? 0
    return leftAt - rightAt
  })
  for (const key of keys.slice(0, Math.max(0, keys.length - PERSIST_SESSIONS_MAX))) {
    try {
      localStorage.removeItem(key)
    } catch {
      // 忽略。
    }
    touched.delete(key.slice(PREFIX.length))
  }
}
