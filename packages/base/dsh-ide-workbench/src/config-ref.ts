/**
 * DSH 配置引用的最小结构契约。
 *
 * DSH 0.2.2-rc.3 起，Host 与浏览器半的 volatile Config 字段都是带 `get()` 的
 * 稳定引用，而不是裸值。这里不直接 import Cordis 的 `Volatile` 类型：本包
 * 类型检查用的 Cordis 4.0.2 尚未从入口导出它；结构对齐即可。
 */
export interface ConfigRef<T> {
  /** @returns 当前生效值；字段缺省时为 undefined。 */
  get(): T | undefined
}
