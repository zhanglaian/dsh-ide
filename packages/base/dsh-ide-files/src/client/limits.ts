/**
 * 跨模块共享的**上限常量**。
 *
 * 单独一个文件是为了避免循环 import：`persist.ts` 需要会话上限，而
 * `store.ts` / `git-status.ts` 也需要。让它们都从这里取，就不会出现
 * `persist → store → persist` 这种环。
 */

/** 按会话缓存的模块级 Map 一律用这个上限（页签集、git 标记、面板状态…）。 */
export const SESSIONS_MAX = 8

/** `localStorage` 里记的面板状态用大一点的上限（每条很小）。 */
export const PERSIST_SESSIONS_MAX = 32
