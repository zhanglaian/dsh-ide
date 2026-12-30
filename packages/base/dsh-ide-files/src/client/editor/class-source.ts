/**
 * **jar / JDK 类文件目标**的客户端身份（票 13）。
 *
 * ## 为什么客户端也要解析 `jdt://`
 *
 * 新宿主会在 `javaDefinition` 等位置的返回值里带上 `targetKind/className/origin`，
 * 客户端本不需要自己解析。但**旧宿主**（没升级的 devtools-runs）只会给一个裸
 * `uri`，而用户点 jar 里的类时体验必须一致：至少能打开一个只读页签、标题显示类名，
 * 而不是回退到"工作区外"的旧提示。所以这里保留一份与宿主
 * `src/lsp/class-file.ts` **同规则**的纯解析（跨包不能 import，规则靠两边的单测
 * 夹具对齐）；宿主给了字段就用宿主的，没给才自己算。
 *
 * ## URI 形状（与宿主注释同一份事实）
 *
 * ```
 * jdt://contents/java.base/java.lang/String.class
 * jdt://contents/commons-lang3-3.12.0.jar/org/apache/commons/lang3/StringUtils.class
 * ```
 *
 * 第一段是 classpath 容器（JDK 模块名 / jar 文件名）。**不猜 Maven 坐标**：jar 文件名
 * 里只有 artifactId-version，groupId 拿不到，硬猜的坐标是错的。
 */

/** 一个类文件目标的身份（UI 标题 / 来源显示用）。 */
export interface ClassSourceIdentity {
  /** 原始 `jdt://` URI（也是页签的稳定 key）。 */
  readonly uri: string
  /** 简单类名（`String` / `Entry`）。 */
  readonly className: string
  /** 全限定名（`java.lang.String`）。 */
  readonly qualifiedName: string
  /** 来源说明（`JDK · java.base` / jar 文件名）。 */
  readonly origin: string
  /** 来源分类。 */
  readonly originKind: 'jdk' | 'dependency' | 'unknown'
}

/** JDK 模块名（`java.base` / `jdk.compiler` / `javafx.graphics`）。 */
const JDK_MODULE = /^(?:java|jdk|javafx)(?:\.[a-z][a-z0-9_]*)+$/u

/**
 * classpath 容器 → 人类可读来源（与宿主 `originOf` 同规则）。
 * @param container - 模块名 / jar 文件名。
 * @returns 一句话来源。
 */
export function classOriginOf(container: string): string {
  if (container === '') return 'classpath'
  if (JDK_MODULE.test(container)) return `JDK · ${container}`
  const jar = container.replace(/\.jar$/iu, '')
  if (jar !== container) return jar
  return container
}

/**
 * classpath 容器 → 来源分类。
 * @param container - 模块名 / jar 文件名。
 * @returns 分类。
 */
export function classOriginKindOf(container: string): ClassSourceIdentity['originKind'] {
  if (JDK_MODULE.test(container)) return 'jdk'
  if (/\.jar$/iu.test(container)) return 'dependency'
  return 'unknown'
}

/**
 * 这个 URI 是不是类源码目标（**形状可以解析失败**）。
 *
 * 搜索/打开这类地方要保留 `jdt://` 形状不对的目标、打开时再给可读提示，所以不能
 * 只看 {@link classSourceOf} 是否成功。scheme 判定只留在本模块（ADR-0028 收口守卫）。
 *
 * @param uri - LSP 返回的 URI。
 * @returns 是 `jdt://` 目标时为 true。
 */
export function isClassSourceUri(uri: string | undefined): uri is string {
  return typeof uri === 'string' && uri.startsWith('jdt://')
}

/**
 * 解析一个 `jdt://` URI。
 *
 * @param uri - LSP 返回的 URI。
 * @returns 身份；不是类文件 URI 时 undefined（走普通文件跳转）。
 */
export function classSourceOf(uri: string | undefined): ClassSourceIdentity | undefined {
  if (!isClassSourceUri(uri)) return undefined
  const withoutFragment = uri.split('#')[0] ?? uri
  const withoutQuery = withoutFragment.split('?')[0] ?? withoutFragment
  let decoded: string
  try {
    decoded = decodeURIComponent(withoutQuery.slice('jdt://'.length))
  } catch {
    decoded = withoutQuery.slice('jdt://'.length)
  }
  const parts = decoded.split('/').filter((part) => part !== '')
  // jdtls 不同版本会多一个标记段（`contents` / `jarentry`）。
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
  return {
    uri,
    className: simpleRaw === '' ? rawName : simpleRaw,
    qualifiedName: [...packageParts, nested.join('.')].join('.'),
    origin: classOriginOf(container),
    originKind: classOriginKindOf(container),
  }
}

/**
 * 从宿主给的位置字段 / 裸 URI 得到类目标身份（**宿主字段优先**）。
 *
 * @param location - 位置结果（新宿主带 `targetKind/className/origin`）。
 * @returns 身份；不是类目标时 undefined。
 */
export function classSourceFromLocation(location: {
  readonly uri: string
  readonly targetKind?: 'file' | 'class' | undefined
  readonly className?: string | undefined
  readonly origin?: string | undefined
}): ClassSourceIdentity | undefined {
  const parsed = classSourceOf(location.uri)
  if (parsed === undefined) return undefined
  // 旧宿主没有 targetKind，但 uri 是 jdt:// —— 同样当类目标（内容端点缺失时由
  // 虚拟页签给"旧宿主"可读说明，不再提示"工作区外"）。
  if (location.targetKind === 'file') return undefined
  return {
    uri: parsed.uri,
    className: location.className ?? parsed.className,
    qualifiedName: parsed.qualifiedName,
    origin: location.origin ?? parsed.origin,
    originKind: parsed.originKind,
  }
}

/**
 * 一份位置结果里类目标需要的字段（结构化纯数据，供搜索/位置结果共用）。
 */
export interface ClassLocationLike {
  readonly uri: string
  /** 0-based 行。 */
  readonly line: number
  readonly targetKind?: 'file' | 'class' | undefined
  readonly className?: string | undefined
  readonly origin?: string | undefined
}

/** 一个类目标 + 要定位的行。 */
export interface ClassJumpTarget {
  /** 目标文档的 URI（同时是页签的稳定 key；ADR-0028 起文档身份就是它）。 */
  readonly uri: string
  /** 1-based 行（LSP 给的是 0-based）。 */
  readonly line: number
}

/**
 * 位置结果里挑出**类目标**，并换算好要定位的行号。
 *
 * 为什么单独一个函数：Ctrl+点击（`symbol-nav`）与 `Ctrl+B` / `Shift+F12` / 实现跳转
 * （`java-navigate`）都会拿到一串位置，以前两处各自 `classSourceFromLocation` +
 * 打开页签，**都没带行号** —— 用户看到"文件对了、但停在类开头，没跳到方法"。
 * 把"挑目标 + 换算行"收成一处，两处不可能再分叉。
 *
 * @param locations - 位置类请求的返回（`path` 为空的是工作区外 / 类目标）。
 * @returns 类目标；这串位置里没有类目标时 `undefined`。
 */
export function classJumpOf(locations: readonly ClassLocationLike[]): ClassJumpTarget | undefined {
  for (const location of locations) {
    const identity = classSourceFromLocation(location)
    if (identity === undefined) continue
    return { uri: identity.uri, line: Math.max(1, Math.trunc(location.line) + 1) }
  }
  return undefined
}

/**
 * 页签标题：类名 + 来源（票 13 要求"标题显示类名与来源"）。
 *
 * 用 `·` 分隔而不是括号：JDK 的来源已经是 `JDK · java.base`，再套括号会变成
 * 「String（JDK · java.base）」这种双标点。
 *
 * @param identity - 类目标身份。
 * @returns 标题。
 */
export function classSourceLabel(identity: Pick<ClassSourceIdentity, 'className' | 'origin'>): string {
  return identity.origin === '' ? identity.className : `${identity.className} · ${identity.origin}`
}
