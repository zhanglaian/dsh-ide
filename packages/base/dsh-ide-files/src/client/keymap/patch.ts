/**
 * 用户 patch 的编解码与本地存储。
 *
 * ## 只存改过的行
 *
 * 存储内容长这样：
 *
 * ```json
 * { "schemaVersion": 1, "template": "idea",
 *   "bindings": { "editor.duplicateLine": { "code": "KeyJ", "modifiers": ["primary"] },
 *                 "editor.deleteLine": null } }
 * ```
 *
 * 没改过的行**不出现**，所以以后发布新的 IDEA 默认值时，用户的自定义不会被
 * 覆盖（三级回退：用户 patch → 模板默认 → 未绑定）。
 *
 * ## 读坏了一律当「没有 patch」
 *
 * `localStorage` 在隐私模式、配额满、被禁用时会**抛异常**；JSON 可能被别的
 * 插件/旧版本写坏；结构可能对不上。任何一处没兜住，设置页或编辑器就会白屏 ——
 * 为「记住几个键」不值得。所以读取链路上每一步都容错，坏值直接丢弃（不猜含义）。
 *
 * ## 未知 id 原样保留
 *
 * 用户可能装过旧版本、或临时卸过插件：patch 里可能有当前命令表里不存在的 id。
 * 这些行**原样写回**，不因为「这次不认识」就丢配置。已知 id 的非法值则忽略
 * （用模板默认值），因为非法值无法执行，留着只会让设置页显示一个按不出来的键。
 */
import { decodeBinding } from './binding.js'
import { IDEA_TEMPLATE_ID } from './template.js'
import type { KeyBinding, KeymapPatch } from './types.js'

/** 本地存储键（带版本号：结构变更是新键，旧键留着不伤）。 */
export const KEYMAP_STORAGE_KEY = 'dsh-devtools:keymap:v1'

/** 空 patch（没有本地存储 / 读不出来时用它，而不是 undefined）。 */
export const EMPTY_KEYMAP_PATCH: KeymapPatch = {
  schemaVersion: 1,
  template: IDEA_TEMPLATE_ID,
  bindings: {},
}

/**
 * 存储面：只要求 localStorage 的三个方法。
 *
 * 抽成接口是为了让「存储抛异常」「没有存储」这两条路径可以在纯 Node 测试里
 * 直接构造，不用真的动浏览器。
 */
export interface KeymapStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * 取默认存储。
 *
 * `localStorage` 在部分环境里连**读取**都会抛（隐私模式 / 被策略禁用），所以连
 * typeof 判断也包起来。
 *
 * @returns 存储面；不可用时 undefined。
 */
function defaultStorage(): KeymapStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/**
 * 把 unknown 解码成 patch；任何结构不符都降级成空 patch。
 *
 * @param raw - `JSON.parse` 的结果（或 API 传进来的对象）。
 * @returns 合法 patch。
 */
export function decodeKeymapPatch(raw: unknown): KeymapPatch {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return EMPTY_KEYMAP_PATCH
  const record = raw as { schemaVersion?: unknown; template?: unknown; bindings?: unknown }
  // 版本不认识就当没有 patch：宁可回到默认键，也不按猜测的结构执行。
  if (record.schemaVersion !== 1) return EMPTY_KEYMAP_PATCH
  if (typeof record.template !== 'string' || record.template.length === 0) return EMPTY_KEYMAP_PATCH
  const rawBindings = record.bindings
  if (typeof rawBindings !== 'object' || rawBindings === null || Array.isArray(rawBindings)) return EMPTY_KEYMAP_PATCH
  const bindings: Record<string, KeyBinding | null> = {}
  for (const [id, value] of Object.entries(rawBindings)) {
    if (id.length === 0) continue
    if (value === null) {
      bindings[id] = null
      continue
    }
    const binding = decodeBinding(value)
    // 非法值丢弃（和「已知命令的非法值忽略」同一处理）；未知 id 的合法值保留。
    if (binding !== undefined) bindings[id] = binding
  }
  return { schemaVersion: 1, template: record.template, bindings }
}

/**
 * 从本地存储读 patch。
 *
 * @param storage - 存储面；省略时用 `localStorage`。
 * @returns patch；没存过 / 读不出来 / 存储不可用时是空 patch。
 */
export function loadKeymapPatch(storage: KeymapStorage | undefined = defaultStorage()): KeymapPatch {
  if (storage === undefined) return EMPTY_KEYMAP_PATCH
  try {
    const raw = storage.getItem(KEYMAP_STORAGE_KEY)
    if (raw === null) return EMPTY_KEYMAP_PATCH
    return decodeKeymapPatch(JSON.parse(raw) as unknown)
  } catch {
    return EMPTY_KEYMAP_PATCH
  }
}

/**
 * 写 patch 到本地存储。
 *
 * 写之前再解码一遍：调用方（设置页）传进来的对象如果结构不对，宁可写失败也不
 * 把坏结构落到存储里（写坏之后每次启动都要走降级路径）。
 *
 * @param patch - 要写的 patch。
 * @param storage - 存储面；省略时用 `localStorage`。
 * @returns 真的写成功时为 true。
 */
export function saveKeymapPatch(
  patch: KeymapPatch,
  storage: KeymapStorage | undefined = defaultStorage(),
): boolean {
  if (storage === undefined) return false
  const sanitized = decodeKeymapPatch(patch)
  const bindings: Record<string, KeyBinding | null> = {}
  // 键排序：存储内容稳定，方便用户导入/导出和肉眼 diff。
  for (const id of Object.keys(sanitized.bindings).sort()) {
    const binding = sanitized.bindings[id]
    if (binding !== undefined) bindings[id] = binding
  }
  try {
    storage.setItem(
      KEYMAP_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, template: sanitized.template, bindings }),
    )
    return true
  } catch {
    return false
  }
}

/**
 * 清空本地存储的 patch（「全部恢复默认」用）。
 *
 * @param storage - 存储面；省略时用 `localStorage`。
 * @returns 真的清掉时为 true。
 */
export function clearKeymapPatch(storage: KeymapStorage | undefined = defaultStorage()): boolean {
  if (storage === undefined) return false
  try {
    storage.removeItem(KEYMAP_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

/**
 * 读某条命令存的行。
 *
 * 必须用 `hasOwnProperty` 区分「没存过」和「存了 null（屏蔽）」：这两种语义完全
 * 不同，用 `patch.bindings[id]` 直接取会把屏蔽行误判成默认行。
 *
 * @param patch - patch。
 * @param id - 命令 id。
 * @returns 存的键；null（屏蔽）；没存过时 undefined。
 */
export function storedBindingOf(patch: KeymapPatch, id: string): KeyBinding | null | undefined {
  if (!Object.hasOwn(patch.bindings, id)) return undefined
  return patch.bindings[id]
}

/**
 * 改一行的 patch（返回新对象，不原地改）。
 *
 * @param patch - 当前 patch。
 * @param id - 命令 id。
 * @param binding - 覆盖键；null = 屏蔽；undefined = 恢复默认（删掉这一行）。
 * @returns 新 patch；binding 非法时原样返回。
 */
export function withKeymapBinding(
  patch: KeymapPatch,
  id: string,
  binding: KeyBinding | null | undefined,
): KeymapPatch {
  const bindings: Record<string, KeyBinding | null> = { ...patch.bindings }
  if (binding === undefined) {
    delete bindings[id]
  } else if (binding === null) {
    bindings[id] = null
  } else {
    const decoded = decodeBinding(binding)
    if (decoded === undefined) return patch
    bindings[id] = decoded
  }
  return { schemaVersion: 1, template: patch.template, bindings }
}
