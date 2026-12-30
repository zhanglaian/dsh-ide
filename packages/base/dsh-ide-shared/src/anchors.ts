/**
 * `package.json` 的 `scripts` 锚点（通用的 npm 脚本判定，与语言无关）。
 *
 * ## 为什么住在 shared
 *
 * 两个消费者共用同一份判据：
 * - `dsh-ide-runs` 宿主：`materializeAnchor` 对 `want: 'npm-script'` 的请求重新读盘，
 *   找出脚本行与名字（宿主不信任客户端）；
 * - `dsh-ide-runs` 客户端：内置的 `npm-script` detector 用它给 gutter 画 ▶。
 *
 * 语言 / 框架特有的锚点（Java 的 `main`、Python 的 `__main__`、Vue 的 dev 脚本…）
 * **不在这个模块里**：由各自插件在自己的包里扫描，经客户端运行锚点 detector
 * 注册面贡献（`ctx.devtoolsRunAnchorDetectors`）。基础包只保留通用的 npm 脚本判定。
 *
 * ## 只回答“哪些行有锚点”，不生成命令
 *
 * 命令由宿主读盘算（`runs/src/launch/materialize.ts`）。这里只给脚本行号 / 名字 /
 * 是否主脚本，不拼 argv。
 */

/** 一个 package.json 脚本锚点（1-based 行号）。 */
export interface PackageScriptAnchor {
  /** 1-based 行号（`"scripts"` 块里脚本 key 所在行；找不到时退回 1）。 */
  readonly line: number
  /** 脚本名。 */
  readonly script: string
  /** 图标 hover 的说明。 */
  readonly label: string
  /**
   * 这是不是“主要的”可运行项。
   *
   * `build` / `test` / `release` 也是脚本，但它们是**构建任务**不是“要常驻的服务”
   * （v2 的教训：把每个 script 都铺出来就是噪音）。只有主脚本才在 gutter 上出图标，
   * 其余的仍可经运行窗 / API 运行。
   */
  readonly primary: boolean
}

/** 默认认为“值得常驻”的 npm 脚本名。 */
const PRIMARY_SCRIPTS: ReadonlySet<string> = new Set(['dev', 'start', 'serve', 'watch', 'preview'])

/**
 * 这个 npm 脚本算不算“主要”。
 * @param name - 脚本名。
 * @returns 主要脚本为 true（`dev:*` / `serve:*` 这类前缀也算）。
 */
export function isPrimaryScript(name: string): boolean {
  if (PRIMARY_SCRIPTS.has(name)) return true
  const head = name.split(':')[0]
  return head !== undefined && PRIMARY_SCRIPTS.has(head) && name.includes(':')
}

/**
 * 第 N 个字符所在的 1-based 行号（通用的文本工具，插件扫描器也可以复用）。
 * @param text - 全文。
 * @param index - 字符下标。
 * @returns 行号。
 */
export function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

/**
 * `package.json` 里的脚本锚点。
 *
 * 行号靠**文本里找 key** 得出：JSON.parse 拿不到位置。找不到那一段行号时退回 1
 * （图标画在文件顶部），不影响“能不能跑”，只影响图标位置。
 * @param file - 文件名。
 * @param text - 文件内容。
 * @returns 每个 `scripts` 条目一个锚点。
 */
export function packageScriptAnchors(file: string, text: string): PackageScriptAnchor[] {
  if (file.replace(/^.*[/\\]/, '').toLowerCase() !== 'package.json') return []

  let scripts: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return []
    const raw = (parsed as { scripts?: unknown }).scripts
    if (typeof raw !== 'object' || raw === null) return []
    scripts = raw as Record<string, unknown>
  } catch {
    // 正在编辑、JSON 还没闭合：不报错，静默没有锚点（下一个按键就会重新算）
    return []
  }

  const block = scriptsBlockRange(text)
  const anchors: PackageScriptAnchor[] = []
  for (const name of Object.keys(scripts)) {
    if (typeof scripts[name] !== 'string') continue
    const index = block === undefined ? -1 : findKey(text, name, block[0], block[1])
    anchors.push({
      line: index < 0 ? 1 : lineAt(text, index),
      script: name,
      label: `Run '${name}'`,
      primary: isPrimaryScript(name),
    })
  }
  return anchors
}

/**
 * `"scripts": { … }` 这段的字符区间（含花括号内部）。
 * @param text - 文件内容。
 * @returns `[开, 闭]` 下标；找不到时 undefined。
 */
function scriptsBlockRange(text: string): [number, number] | undefined {
  const key = /"scripts"\s*:\s*\{/.exec(text)
  if (key === null) return undefined
  const start = key.index + key[0].length
  let depth = 1
  for (let cursor = start; cursor < text.length; cursor += 1) {
    const char = text[cursor]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return [start, cursor]
    }
  }
  return [start, text.length]
}

/**
 * 在区间里找 `"name":` 的字符下标。
 * @param text - 文件内容。
 * @param name - 脚本名。
 * @param from - 起点。
 * @param to - 终点。
 * @returns 下标；没找到是 -1。
 */
function findKey(text: string, name: string, from: number, to: number): number {
  const needle = `"${name}"`
  const index = text.indexOf(needle, from)
  if (index < 0 || index > to) return -1
  return index
}
