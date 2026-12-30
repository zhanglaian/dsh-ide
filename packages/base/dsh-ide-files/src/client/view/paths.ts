/**
 * 把文档里写的**相对路径**解析成工作区相对路径。
 *
 * ## 为什么不复用 `contract.ts` 的 `splitRelativePath`
 *
 * 那个函数是**契约层**的：它把 `..` 一律当逃逸尝试拒掉。这是对的 —— 页签目标、
 * 写盘路径、删除路径都不该含 `..`。
 *
 * 但文档里的链接是**另一种东西**：`../images/a.png` 在 Markdown 里是完全正常的
 * 写法，它的含义是"从本文档所在目录往上一层"。所以这里先**规范化**（真的把
 * `..` 弹栈），再交给契约层校验。
 *
 * 弹到工作区根之外 → 返回 `undefined`（不解析、不渲染、链接保持惰性）。
 * 这样"文档里写 `../../../../etc/passwd`"既不会报错也不会打开任何东西。
 *
 * ## 不处理的东西
 *
 * - `http(s):` / `data:` / `mailto:` 等带协议的：返回 `undefined`，
 *   交给平台自己的外链处理（`MarkdownText` 对绝对 HTTP(S) 图片本来就会直接渲染）
 * - 查询串与锚点：先剥掉（`?raw=1`、`#L24` 不该进文件名）
 */
import { lineFromFragment } from '@zhangzhian/dsh-ide-shared/path-link'
import { splitRelativePath } from '../../contract.js'

/** 带协议的 URL。 */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/

/**
 * 解析一个文档内引用的路径。
 *
 * @param baseDir - 引用所在文档的目录（工作区相对，`''` = 根）。
 * @param value - 文档里写的原样值（可能带 `%20`、`?query`、`#frag`）。
 * @returns 工作区相对路径；不该解析时 `undefined`。
 */
export function resolveDocPath(baseDir: string, value: string): string | undefined {
  const raw = value.trim()
  if (raw === '') return undefined
  // 协议（http/https/data/mailto/…）：不是本地文件。
  if (SCHEME.test(raw)) return undefined
  // 协议相对 `//host/path`：也不是本地文件。
  if (raw.startsWith('//')) return undefined

  // 剥掉查询串与锚点。
  let body = raw
  const hash = body.indexOf('#')
  if (hash !== -1) body = body.slice(0, hash)
  const query = body.indexOf('?')
  if (query !== -1) body = body.slice(0, query)
  if (body === '') return undefined

  // 百分号解码；坏了就用原串（不因为一个畸形转义丢掉整条链接）。
  let decoded = body
  try {
    decoded = decodeURIComponent(body)
  } catch {
    decoded = body
  }

  // 绝对路径 = 相对工作区根。
  const baseParts = decoded.startsWith('/') ? [] : splitOrEmpty(baseDir)
  if (baseParts === undefined) return undefined

  const stack = [...baseParts]
  for (const segment of decoded.replace(/^[/\\]+/, '').split(/[/\\]/)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      // 弹栈；已经到根了就是逃逸。
      if (stack.length === 0) return undefined
      stack.pop()
      continue
    }
    if (segment.includes('\0')) return undefined
    stack.push(segment)
  }
  const joined = stack.join('/')
  if (joined === '') return undefined
  // 最后再让契约层校验一遍（拒绝盘符、NUL 等）。
  return splitRelativePath(joined) === null ? undefined : joined
}

/**
 * 取一个文档的目录（工作区相对）。
 *
 * @param path - 文档路径。
 * @returns 目录；根文档返回 `''`。
 */
export function docDir(path: string): string {
  const parts = splitRelativePath(path)
  if (parts === null || parts.length <= 1) return ''
  return parts.slice(0, -1).join('/')
}

/**
 * 拆目录，坏路径返回 `undefined`。
 * @param dir - 目录。
 * @returns 分段。
 */
function splitOrEmpty(dir: string): string[] | undefined {
  if (dir === '') return []
  return splitRelativePath(dir) ?? undefined
}


/**
 * Markdown 链接里的行号（票 18）：`../Foo.java#L24` / `#L24-L30`。
 *
 * 优先级：平台显式给的 `explicitLine` > 链接 fragment 里的 `#L24`；都没有就
 * `undefined`（**不猜 1** —— 点了跳到第一行是假定位，比不定位更让人困惑）。
 *
 * @param value - 链接原文（可能带 `#L24`）。
 * @param explicitLine - 平台 delegate 给的 `options.line`。
 * @returns 行号；没有时 undefined。
 */
export function lineFromLinkValue(value: string, explicitLine?: number): number | undefined {
  if (explicitLine !== undefined && Number.isInteger(explicitLine) && explicitLine >= 1) return explicitLine
  const hash = value.lastIndexOf('#')
  if (hash === -1) return undefined
  return lineFromFragment(value.slice(hash + 1))
}
