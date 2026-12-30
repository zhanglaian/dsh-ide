/**
 * **javac 诊断解析**（run-failure-and-diagnostics 票 03；spec §4.3 / T3）。
 *
 * ## 为什么在语言插件里
 *
 * `文件:行: 错误: …` + `符号/位置` 明细是**编译器专属的输出格式**，还会跟着 JDK
 * 的 locale 变（中文 JDK 打「错误 / 警告 / 注意」「符号 / 位置 / 需要 / 找到」）。
 * 把它放进 shared / 核心会让「核心不认识语言」的边界破掉（中立守卫会拦）；
 * 所以解析只做一件事：把构建输出里的 javac 诊断翻译成核心认识的
 * `EditorDiagnostic[]`（与 LSP / 外部检查同一个 DTO），由语言插件填进
 * `RunFailure.diagnostics`。
 *
 * ## 解析失败 = 空诊断，不抛
 *
 * 构建输出可能是被截断的尾巴、可能夹着构建工具自己的行（`> Task :x FAILED`）、
 * 也可能是别的编译器格式（`[ERROR] 文件:[行,列]`）。**不认识的就不解析**：
 * 控制台里的原文（`RunFailure.logTail` / `reason`）仍然是兜底，解析器绝不因为
 * 一行格式不同就抛异常把启动流程打断。
 *
 * ## 位置口径
 *
 * - `line` / `character` 一律 **0-based**（与 LSP / Problems / 编辑器一致）：
 *   javac 的行号是 1-based，caret 列是 0-based；
 * - 有源码回显 + caret 行时，用 caret 位置当 `character`、caret 长度当区间终点
 *   （编辑器能画出精确下划线）；含 tab 的源码行 caret 列经过展开、与字符列不等，
 *   这时**不猜**，退化为行首；
 * - 路径归一成工作区相对（javac 常打绝对路径；工作区外保留绝对路径，和 tsc
 *   外部诊断同一口径）。
 *
 * ## 有界
 *
 * 输出可能上万行：最多保留 {@link JAVAC_DIAGNOSTICS_LIMIT} 条（与失败诊断 /
 * 外部诊断同一上限口径），其余丢弃 —— 编译错误的头几条通常已经足够定位。
 */
import {
  normalizeDiagnosticPath,
  type EditorDiagnostic,
} from '../contracts.js'

/**
 * 一次解析最多保留的诊断数。
 *
 * 与 `RUN_FAILURE_DIAGNOSTICS_LIMIT`（失败诊断）和外部检查的 2000 条同一口径：
 * 再多也不会是「用户会逐条看」的量，保留前 N 条足够定位。
 */
export const JAVAC_DIAGNOSTICS_LIMIT = 2_000

/**
 * 诊断头：`<路径>:<行>: <错误|error|警告|warning|注意|note>[:：] <消息>`。
 *
 * 路径用非贪婪匹配是为了兼容 Windows 盘符（`C:\work\A.java:13:` 里的 `C:` 后面
 * 不是数字，会自然跳过）；中英 locale 双兼容，冒号同时认 ASCII 与全角。
 */
const DIAGNOSTIC_HEADER = /^(.+?):(\d+)[:：]\s*(错误|error|警告|warning|注意|note)\s*[:：]\s*(.*)$/iu

/** caret 行：只有空白与若干 `^`（javac 用它标出出错 token 的列与长度）。 */
const CARET_LINE = /^\s*\^+\s*$/u

/**
 * javac 的明细行标签（中英）。
 *
 * 只认这些标签：源码回显行（如 `        int a = x;`）同样有缩进，如果照单全收就会
 * 把它当成消息的一部分。标签集合来自 javac 自己的 `compiler.properties`
 * （symbol/location/required/found/reason/method… 的本地化形态）。
 */
const DETAIL_LABELS: ReadonlySet<string> = new Set([
  'symbol',
  'location',
  'required',
  'found',
  'reason',
  'method',
  'class',
  'package',
  'variable',
  '符号',
  '位置',
  '需要',
  '找到',
  '原因',
  '方法',
  '类',
  '程序包',
  '变量',
])

/** 明细行：`<标签>[:：] <值>`，标签在 {@link DETAIL_LABELS} 里才算。 */
const DETAIL_LINE = /^\s*([^\s:：]+)\s*[:：]\s*(.*)$/u

/** 一条正在收集的诊断（头 + 后续明细）。 */
interface PendingDiagnostic {
  readonly path: string
  readonly line: number
  readonly character: number
  readonly endCharacter?: number
  readonly severity: EditorDiagnostic['severity']
  readonly header: string
  readonly details: string[]
}

/** 全角冒号也当成分隔符时用的归一化（只替换标签后那一个）。 */
function detailTextOf(label: string, value: string): string {
  return `${label}: ${value.trim().replace(/\s+/gu, ' ')}`
}

/**
 * javac 打出的路径 → 工作区相对路径。
 *
 * 绝对路径（POSIX / Windows 盘符）在工作区内就折成相对（Windows 大小写不敏感，
 * 用 lower-case 比较前缀）；工作区外保留绝对路径（Problems 点击时由外壳决定能否
 * 打开，与 tsc 外部诊断一致）。相对路径只做分隔符 / `./` 归一，不按 cwd 解析
 * （构建工具的 cwd 各语言适配器自己知道，这里不冒充）。
 * @param file - javac 打出的路径。
 * @param root - 工作区根（绝对）。
 * @returns 归一后的路径。
 */
function normalizeJavacPath(file: string, root: string): string {
  // 路径归一的唯一实现在 shared（与 LSP / 外部诊断 / 失败诊断同一口径）。
  const normalized = normalizeDiagnosticPath(file.trim())
  const normalizedRoot = normalizeDiagnosticPath(root.trim()).replace(/\/+$/u, '')
  const absolute = normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)
  if (!absolute) return normalized
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
  if (normalized.length > prefix.length && normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normalized.slice(prefix.length)
  }
  return normalized
}

/** 严重级：javac 的 kind 是中英 locale 下不同的词。 */
function severityOf(kind: string): EditorDiagnostic['severity'] {
  const lower = kind.toLowerCase()
  if (lower === 'error' || kind === '错误') return 'error'
  if (lower === 'warning' || kind === '警告') return 'warning'
  return 'info'
}

/**
 * 把构建输出里的 javac 诊断解析成编辑器 / Problems 用的 {@link EditorDiagnostic}。
 *
 * @param text - 构建输出（stdout + stderr 合并；可以是完整输出，也可以是被截断的尾部）。
 * @param root - 工作区根（绝对；用于把绝对路径折成工作区相对）。
 * @returns 0-based 的诊断列表；没有可识别内容时是空数组（**不抛**）。
 */
export function parseJavacDiagnostics(text: string, root: string): EditorDiagnostic[] {
  const diagnostics: EditorDiagnostic[] = []
  if (text.trim() === '') return diagnostics
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  let pending: PendingDiagnostic | undefined

  /** 落定上一条诊断。 */
  const flush = (): void => {
    if (pending === undefined) return
    const message = [pending.header, ...pending.details].filter((part) => part !== '').join('\n')
    if (diagnostics.length < JAVAC_DIAGNOSTICS_LIMIT) {
      diagnostics.push({
        path: pending.path,
        line: pending.line,
        character: pending.character,
        ...(pending.endCharacter === undefined || pending.endCharacter <= pending.character
          ? {}
          : { endLine: pending.line, endCharacter: pending.endCharacter }),
        severity: pending.severity,
        message,
        source: 'javac',
      })
    }
    pending = undefined
  }

  for (let index = 0; index < lines.length; index += 1) {
    if (diagnostics.length >= JAVAC_DIAGNOSTICS_LIMIT) break
    const rawLine = lines[index] ?? ''
    const header = DIAGNOSTIC_HEADER.exec(rawLine)
    if (header !== null) {
      flush()
      /*
       * caret 定位：javac 在「头 → 源码回显 → caret」这三行里给出列。用 lookahead
       * 一次吃掉回显与 caret 行，后面的明细扫描就不会把回显当消息。
       * 含 tab 的源码行不采信 caret 列（javac 按展开后的屏幕列打印 caret，和文件里的
       * 字符列不是同一坐标系），退化为行首。
       */
      let character = 0
      let endCharacter: number | undefined
      let next = index + 1
      const sourceEcho = lines[next]
      const caretLine = lines[next + 1]
      if (
        sourceEcho !== undefined &&
        caretLine !== undefined &&
        CARET_LINE.test(caretLine) &&
        !sourceEcho.includes('\t')
      ) {
        const caretStart = caretLine.indexOf('^')
        const caretCount = caretLine.trim().length
        if (caretStart >= 0) {
          character = caretStart
          endCharacter = caretStart + caretCount
        }
        next += 2
      }
      pending = {
        path: normalizeJavacPath(header[1] ?? '', root),
        line: Math.max(0, Number.parseInt(header[2] ?? '1', 10) - 1),
        character,
        ...(endCharacter === undefined ? {} : { endCharacter }),
        severity: severityOf(header[3] ?? ''),
        header: (header[4] ?? '').trim().replace(/\s+/gu, ' '),
        details: [],
      }
      // 从回显 / caret 之后继续扫明细（外层循环还会 +1）。
      index = next - 1
      continue
    }
    if (pending === undefined) continue
    const detail = DETAIL_LINE.exec(rawLine)
    if (detail !== null) {
      const label = detail[1] ?? ''
      if (DETAIL_LABELS.has(label.toLowerCase())) {
        pending.details.push(detailTextOf(label, detail[2] ?? ''))
      }
      continue
    }
    /*
     * 空行 / 不缩进的行（构建工具自己的 `> Task … FAILED`、`2 errors` 汇总、
     * 下一条诊断的其它前缀）都意味着这块结束了：落定，不把后文串进来。
     */
    if (rawLine.trim() === '' || !/^\s/u.test(rawLine)) {
      flush()
      continue
    }
    // 其它缩进行（源码回显、caret 行）忽略，继续等明细。
  }
  flush()
  return diagnostics
}
