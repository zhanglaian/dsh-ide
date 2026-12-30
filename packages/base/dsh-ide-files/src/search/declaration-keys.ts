/**
 * 声明索引的**路径键归一** —— 写入口（`service.ts`）与上传路由（`routes.ts`）
 * 共用同一份规则。
 *
 * ## 为什么需要归一
 *
 * 索引的键是遍历器用目录项名字拼出来的（`a/b/c`），而线上路径允许 `a//b`、
 * `./a` 这类写法（{@link splitRelativePath} 容忍它们）。不归一的话同一个文件会
 * 有两个键：写路径更新一份，校验更新另一份，用户看到的就是"改完有时搜得到
 * 有时搜不到"。
 *
 * ## 为什么单独成模块
 *
 * 这条规则原先在服务写面与上传路由里各写了一遍。两处最容易在有人修 `splitRelativePath`
 * 的容忍度时分叉，而分叉的表现正好是上面那种"时灵时不灵" —— 收成唯一实现，
 * 两边调同一个函数就不会。
 */
import { joinRelativePath, splitRelativePath } from '../contract.js'

/**
 * 把线上路径规整成索引用的相对键。
 *
 * 合法路径按分段重拼（空段 / `.` 段消失）；非法路径（含 `..`、绝对路径、盘符）
 * **原样返回**，不试图"修好"它 —— 后续围栏会拒掉，而把非法路径悄悄改成合法
 * 键只会让围栏失去意义。
 *
 * @param path - 线上给的相对路径。
 * @returns 归一的相对路径。
 */
export function declarationKeyOf(path: string): string {
  const parts = splitRelativePath(path)
  return parts === null ? path : joinRelativePath(parts)
}
