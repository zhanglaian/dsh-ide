/**
 * **jar / JDK 类文件源码**（0.6 票 13 的逻辑；0.7 票 03 整份从 core
 * `runs/src/lsp/class-file.ts` 搬进 Java 语言插件）。
 *
 * ## 为什么这一层全是纯函数
 *
 * jdtls 对"某个 class 的源码"存在三种完全不同的应答形态：
 *
 * 1. `java/classFileContents`（jdtls 私有扩展）返回**源码字符串** —— 需要客户端在
 *    `initialize` 的 `initializationOptions.extendedClientCapabilities.classFileContentsSupport`
 *    里先声明支持，否则部分版本会直接回 `MethodNotFound`；
 * 2. LSP 3.18 的 `workspace/textDocumentContent`（标准提案）返回 `{ text }` —— 只有
 *    服务端在 `serverCapabilities.workspace.textDocumentContent` 里声明了才发；
 * 3. 源码没附着（jar 里没有 `-sources.jar`）—— 两种请求都可能回空/null/错误。
 *
 * 这三条路径都发生在"用户 Ctrl+点击了一个 jar 里的类"这一瞬间，失败时的症状全是
 * 「点了没反应」。所以：
 *
 * - **能力判据**（该发哪个方法、要不要降级）是纯函数 {@link classFileContentsMethodsOf}；
 * - **URI 解析**（类名 / 来源）是纯函数 {@link classFileSourceOf}；
 * - **应答收窄**（字符串 / `{text}` / 空）是纯函数 {@link textOfClassFileResult}。
 *
 * 兼容服务（`compat.ts`）只负责把请求发出去、把结果拼成客户端能画的形状。
 *
 * ## `jdt://` URI 长什么样
 *
 * jdtls 的类文件 URI 形如：
 *
 * ```
 * jdt://contents/java.base/java.lang/String.class
 * jdt://contents/commons-lang3-3.12.0.jar/org/apache/commons/lang3/StringUtils.class
 * ```
 *
 * 第一段是 classpath 容器（JDK 模块名或 jar 文件名），后面是包路径 + 类名。不同版本
 * 偶尔会多一个 `contents` / `jarentry` 前缀段，解析时跳过。**不猜构建坐标**：
 * jar 文件名里通常只有 artifactId-version，groupId 拿不到，硬猜出来的坐标是错的，
 * 不如显示文件名（用户能对上 `~/.m2` 里的 jar）。
 */

/** jdtls 私有的类文件内容请求（需要 `extendedClientCapabilities.classFileContentsSupport`）。 */
export const JAVA_CLASS_FILE_CONTENTS_METHOD = 'java/classFileContents'

/** LSP 3.18 的标准内容请求（服务端声明 `workspace.textDocumentContent` 时才可用）。 */
export const LSP_TEXT_DOCUMENT_CONTENT_METHOD = 'workspace/textDocumentContent'

/**
 * jdtls 的扩展客户端能力（票 13）。
 *
 * ★ 这个必须放在 `initialize` 的 `initializationOptions.extendedClientCapabilities`
 *   里（不是 `capabilities`）：jdtls 从 initializationOptions 读它，然后才注册
 *   `java/classFileContents` 处理器。漏了它 = 点 jar 得到 `MethodNotFound`。
 */
export const JDT_EXTENDED_CLIENT_CAPABILITIES = {
  classFileContentsSupport: true,
} as const

/** 一个 `jdt://` 类文件目标的身份（标题 / 来源显示用）。 */
export interface ClassFileSource {
  /** 原始 URI（再请求内容时原样发回）。 */
  readonly uri: string
  /** 简单类名（`String` / `Entry`）。 */
  readonly className: string
  /** 全限定名（`java.lang.String` / `java.util.Map.Entry`）。 */
  readonly qualifiedName: string
  /** 来源的一句话说明（`JDK · java.base` / `commons-lang3-3.12.0.jar`）。 */
  readonly origin: string
  /** 来源分类（客户端据此选图标/文案，不强依赖）。 */
  readonly originKind: 'jdk' | 'dependency' | 'unknown'
}

/** 旧 `JavaLocation` 里与类目标有关的三个字段（避免 import core 契约）。 */
export interface ClassTargetFields {
  readonly targetKind?: 'file' | 'class'
  readonly className?: string
  readonly origin?: string
}

/**
 * 服务端能力 → 依次尝试的 LSP 方法。
 *
 * 顺序固定：**先 jdtls 私有方法，再 LSP 3.18 标准方法**。理由：私有方法返回的是
 * 完整源码字符串，语义最明确；3.18 的 `textDocumentContent` 只是内容提供者，
 * 不同实现返回的可能是摘要而不是完整源码。只有服务端**明确声明**了
 * `workspace.textDocumentContent` 才把它排进降级链（否则发过去只会多一次
 * `MethodNotFound`，日志变吵、用户等更久）。
 *
 * @param capabilities - `initialize` 结果里的 `serverCapabilities`（可能没有）。
 * @returns 请求方法名（至少一个）。
 */
export function classFileContentsMethodsOf(capabilities: unknown): readonly string[] {
  const methods: string[] = [JAVA_CLASS_FILE_CONTENTS_METHOD]
  const server = capabilities as
    | {
        readonly experimental?: { readonly classFileContents?: unknown }
        readonly workspace?: { readonly textDocumentContent?: unknown }
      }
    | null
    | undefined
  const textDocumentContent = server?.workspace?.textDocumentContent
  if (textDocumentContent === undefined || textDocumentContent === false) return methods
  const schemes =
    typeof textDocumentContent === 'object' && textDocumentContent !== null
      ? (textDocumentContent as { readonly schemes?: unknown }).schemes
      : undefined
  // 没有 `schemes` = 支持所有 scheme；有就只在含 `jdt`（或不含其它）时降级。
  if (Array.isArray(schemes) && !schemes.includes('jdt')) return methods
  methods.push(LSP_TEXT_DOCUMENT_CONTENT_METHOD)
  return methods
}

/**
 * 服务端有没有**声明**类文件内容能力（用于把"不支持"和"没源码"分开说）。
 *
 * ⚠️ 返回 `false` **不表示调用一定会失败**：jdtls 1.54 不回报这个能力，但我们在
 * `initialize` 里声明了 `classFileContentsSupport`，请求是能成功的。所以兼容服务在
 * 真正请求失败之后才用这个判据决定给不给"服务端不支持"的说明。
 *
 * @param capabilities - `initialize` 结果里的 `serverCapabilities`。
 * @returns 明确声明过能力时为 true。
 */
export function declaresClassFileContentsSupport(capabilities: unknown): boolean {
  const server = capabilities as { readonly experimental?: { readonly classFileContents?: unknown } } | null | undefined
  if (server?.experimental?.classFileContents === true) return true
  return classFileContentsMethodsOf(capabilities).length > 1
}

/**
 * 请求结果 → 源码文本。
 *
 * 三种形状都接住：
 * - `java/classFileContents` → 字符串（jdtls 的实现）；
 * - `workspace/textDocumentContent` → `{ text }`；
 * - 老/异实现可能直接回 `{ text }` 或空数组。
 *
 * @param result - LSP 的 result。
 * @returns 源码；拿不到时为 undefined（空串也算拿不到：UI 不能画白板）。
 */
export function textOfClassFileResult(result: unknown): string | undefined {
  if (typeof result === 'string') return result === '' ? undefined : result
  if (Array.isArray(result)) {
    const first = result[0]
    return typeof first === 'string' ? textOfClassFileResult(first) : undefined
  }
  if (typeof result === 'object' && result !== null) {
    const text = (result as { readonly text?: unknown }).text
    if (typeof text === 'string') return text === '' ? undefined : text
  }
  return undefined
}

/** JDK 模块名（`java.base` / `jdk.compiler` / `javafx.graphics`）。 */
const JDK_MODULE = /^(?:java|jdk|javafx)(?:\.[a-z][a-z0-9_]*)+$/u

/**
 * 解析一个 `jdt://` URI。
 *
 * 对**非** `jdt://`（例如工作区里的 `file://`）返回 undefined —— 调用方据此走原有
 * 的文件跳转，不要把它当成类文件。
 *
 * @param uri - LSP 返回的 URI。
 * @returns 类文件身份；不是 `jdt://` 时 undefined。
 */
export function classFileSourceOf(uri: string | undefined): ClassFileSource | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('jdt://')) return undefined
  // `#` 是 jdt 的定位片段（例如 `#L42`），不参与身份；`?` 理论上没有。
  const withoutFragment = uri.split('#')[0] ?? uri
  const withoutQuery = withoutFragment.split('?')[0] ?? withoutFragment
  const rest = withoutQuery.slice('jdt://'.length)
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    decoded = rest
  }
  const parts = decoded.split('/').filter((part) => part !== '')
  // 跳过 jdtls 的路径标记段（不同版本有 `contents` / `jarentry`）。
  while (parts.length > 0) {
    const head = parts[0] ?? ''
    if (head === 'contents' || head === 'jarentry') {
      parts.shift()
      continue
    }
    break
  }
  if (parts.length < 2) return undefined
  const container = parts[0] ?? ''
  const segments = parts.slice(1)
  const last = segments.at(-1) ?? ''
  if (!last.toLowerCase().endsWith('.class')) return undefined
  const rawName = last.slice(0, -'.class'.length)
  if (rawName === '') return undefined
  const packageParts = segments.slice(0, -1)
  const nested = rawName.split('$')
  const simpleRaw = nested.at(-1) ?? rawName
  const simpleName = simpleRaw === '' ? rawName : simpleRaw
  const qualifiedName = [...packageParts, nested.join('.')].join('.')
  const origin = originOf(container)
  return {
    uri,
    className: simpleName,
    qualifiedName,
    origin,
    originKind: originKindOf(container),
  }
}

/**
 * classpath 容器 → 人类可读来源。
 * @param container - 容器名（模块名 / jar 文件名）。
 * @returns 一句话来源。
 */
export function originOf(container: string): string {
  if (container === '') return 'classpath'
  if (JDK_MODULE.test(container)) return `JDK · ${container}`
  const jar = container.replace(/\.jar$/iu, '')
  if (jar !== container) return jar
  return container
}

/**
 * classpath 容器 → 来源分类。
 * @param container - 容器名。
 * @returns `jdk` / `dependency` / `unknown`。
 */
export function originKindOf(container: string): ClassFileSource['originKind'] {
  if (JDK_MODULE.test(container)) return 'jdk'
  if (/\.jar$/iu.test(container)) return 'dependency'
  return 'unknown'
}

/**
 * 位置结果里的 `jdt://` 目标 → 客户端画页签需要的身份字段（票 13 第 2 条）。
 *
 * @param uri - LSP 返回的原始 URI。
 * @returns 要并进旧 `JavaLocation` 的字段；不是类目标时 `{ targetKind: 'file' }`。
 */
export function classTargetFieldsOf(uri: string): ClassTargetFields {
  const source = classFileSourceOf(uri)
  if (source !== undefined) {
    return { targetKind: 'class', className: source.className, origin: source.origin }
  }
  return { targetKind: 'file' }
}
