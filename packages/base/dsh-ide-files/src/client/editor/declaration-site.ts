/**
 * 「光标是不是停在**声明名**上」的判定（票 06 的 Ctrl+B 双向行为）。
 *
 * ## 为什么用语法树，而不是再问语言服务
 *
 * IDEA 的行为是：在使用处按 Ctrl+B 跳声明，在声明处按 Ctrl+B **列用法**。要区分
 * 两者只需要知道光标下这个标识符在语法上是「声明」还是「使用」——Lezer 的 Java
 * 语法已经把这件事标好了：声明名是 `Definition` 节点，使用是普通 `Identifier` /
 * `MethodName`。本地判定零延迟、不用再发一次 LSP 请求，也不会因为 jdtls 索引没
 * 热好而误判。
 *
 * ## 为什么只认 `Definition` 节点
 *
 * `void m(int p) { m(p); }` 里方法名 `m` 是 `Definition`，调用处 `m` 是
 * `MethodName`；字段、参数、局部变量、类型名同理。只要光标落在 `Definition`
 * 的区间里就是声明处 —— 反例（package / import / 方法调用）都不是。
 */
import type { Tree } from '@lezer/common'

/** 光标下命中的声明名。 */
export interface DeclarationNameHit {
  /** 名字文本。 */
  readonly name: string
  /** 名字在全文里的起始偏移（含）。 */
  readonly from: number
  /** 名字的结束偏移（不含）。 */
  readonly to: number
}

/**
 * 取光标下的声明名。
 *
 * @param tree - 当前文档的 Lezer 语法树。
 * @param text - 全文。
 * @param position - 绝对偏移（光标）。
 * @returns 声明名；光标不在声明名上时 undefined。
 */
export function declarationNameAt(tree: Tree, text: string, position: number): DeclarationNameHit | undefined {
  const node = tree.resolveInner(position, 1)
  for (let current: typeof node | null = node; current !== null; current = current.parent) {
    if (current.type.name !== 'Definition') continue
    if (position < current.from || position >= current.to) continue
    return { name: text.slice(current.from, current.to), from: current.from, to: current.to }
  }
  return undefined
}
