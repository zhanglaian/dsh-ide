/**
 * 工作区相对 URI ↔ LSP `file://` URI 的边界转换。
 *
 * shared DTO（请求、诊断、WorkspaceEdit）里的 uri 约定为工作区相对 POSIX 路径，
 * WorkspaceEditGateway 的校验也要求 URI 不含 scheme；但 LSP 服务端要求绝对 `file://`
 * URI。因此引擎在发请求 / 收结果的边界统一做一次往返：
 *
 * - `toLspUri(root, uri)`：已有 scheme 的 URI（`file:`、`untitled:`、`jdt:`…）原样保留；
 *   工作区相对路径拼到 `root` 下转成 `file://`；绝对文件路径也转成 `file://`。
 * - `fromLspUri(root, uri)`：`file://` 且位于 root 之下 → 相对 POSIX 路径
 *   （WorkspaceEdit 因此能通过 shared 校验）；root 之外或非 file scheme 原样保留
 *   （交给调用方/网关按工作区外处理）。
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u

/** root → `file://` URI（root 已是 URI 时原样返回）。 */
export function rootUriOf(root: string): string {
  if (SCHEME.test(root)) return root
  return pathToFileURL(path.resolve(root)).href
}

/** 工作区相对 URI / 绝对路径 → LSP URI。 */
export function toLspUri(root: string, uri: string): string {
  if (SCHEME.test(uri)) return uri
  if (uri.startsWith('/') || uri.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(uri)) return pathToFileURL(path.resolve(uri)).href
  return pathToFileURL(path.resolve(root, uri)).href
}

/** LSP URI → 工作区相对 URI（root 外或非 file URI 原样返回）。 */
export function fromLspUri(root: string, uri: string): string {
  if (!uri.startsWith('file:')) return uri
  try {
    const absolute = path.resolve(fileURLToPath(uri))
    const base = path.resolve(root)
    const relative = path.relative(base, absolute)
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return uri
    return relative.split(path.sep).join('/')
  } catch {
    return uri
  }
}

/** 文件的绝对路径（root 为 file URI 时解成路径；否则原样）。 */
export function rootPathOf(root: string): string {
  if (!root.startsWith('file:')) return root
  try {
    return fileURLToPath(root)
  } catch {
    return root
  }
}
