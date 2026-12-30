/**
 * Java 源文件的**运行锚点**扫描（gutter ▶ 与宿主 materialize 共用的唯一判据）。
 *
 * ## 为什么住在 lang-java
 *
 * 哪个文件是 Java、入口在 `main` 还是 `@SpringBootApplication` 的类声明行、主类
 * 全名是什么 —— 这些是 **Java 语言知识**，属于 Java 插件。基础编辑器只消费
 * `RunAnchorMark`（`line` + `want` + 文案），不再内置 Java 扫描器。
 *
 * 客户端半（`client/index.tsx`）把 `javaAnchorMarks` 注册成 detector；宿主侧
 * `materialize.ts` 用同一份 `javaRunAnchors` 校验磁盘文本并决定 `anchor.line`。
 * 两边共用本文件，行号不会分叉。
 *
 * ## 只用正则、不引 Lezer
 *
 * 宿主没有 CodeMirror；`public static void main(...)` 与 `@SpringBootApplication`
 * 在源码里是稳定字面量。代价是注释/字符串里的字面量可能误报（见共享层旧注释），
 * 所以宿主侧仍会拿真实文件再核一次。这个取舍属于 Java 插件自己。
 */
import { lineAt } from '@zhangzhian/dsh-ide-shared/anchors'
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'

/** Java 文件的一条运行锚点（gutter 画 ▶ + 宿主材质化共用的事实）。 */
export interface JavaRunAnchor {
  /** 1-based 行号。 */
  readonly line: number
  /** 主类全名（含包名）。 */
  readonly mainClass: string
  /** 类上有 `@SpringBootApplication`。 */
  readonly springBoot: boolean
  /** hover 文案。 */
  readonly label: string
  /** 是否在 gutter 上画 ▶。 */
  readonly primary: boolean
}

/**
 * Java 文件的锚点。
 *
 * 一个文件最多一个锚点：有 `@SpringBootApplication` 就落在类声明行（IDEA 也是
 * 把 ▶ 放在类上），否则落在 `main` 方法那行。同一文件两个 ▶ 只会让用户犹豫。
 * @param file - 文件名（只用来判扩展名与推类名）。
 * @param text - 文件内容。
 * @returns 锚点（0 或 1 个）。
 */
export function javaRunAnchors(file: string, text: string): JavaRunAnchor[] {
  if (!file.toLowerCase().endsWith('.java')) return []

  const className = classNames(file, text)[0]
  if (className === undefined) return []

  const mainMatch = /\bpublic\s+static\s+void\s+main\s*\(/.exec(text)
  const bootMatch = /@SpringBootApplication\b/.exec(text)
  // 两个标记都没有 = 这个文件跑不了（普通工具类）
  if (mainMatch === null && bootMatch === null) return []

  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1]
  const mainClass = pkg === undefined ? className : `${pkg}.${className}`
  const springBoot = bootMatch !== null
  const classDecl = new RegExp(`\\b(class|record|enum|interface)\\s+${className}\\b`).exec(text)
  // 有 boot 注解但找不到类声明（分片文件 / 语法错）：退回注解那一行
  const anchorIndex = springBoot ? (classDecl?.index ?? bootMatch.index) : (mainMatch?.index ?? 0)

  return [
    {
      line: lineAt(text, anchorIndex),
      mainClass,
      springBoot,
      label: `Run '${className}'`,
      primary: true,
    },
  ]
}

/**
 * 文件里声明的顶层类型名（按可信度排序）。
 *
 * 顺序是有讲究的：**先认文件里 `public` 的那个类型，再退回文件名**。
 *
 * Java 的硬约定是「public 类与文件同名」，但这条约定在磁盘上经常不成立：
 * 单文件示例（`demo.java` 里是 `public class Demo2`）、从别处复制过来没改名的、
 * Windows 上被改成小写的。文件名优先会把主类算成 `demo`，启动时就是
 * `ClassNotFoundException: demo` —— 而 `public class` 后面那个名字才是编译器和
 * JVM 都认的。`main` 所在的那个类**就是** run 的入口类，所以这个顺序比
 * "扫声明会先撞上别的类"更重要：包级私有的类不会带 `public`。
 * @param file - 文件路径。
 * @param text - 文件内容。
 * @returns 候选类名（首个最可信）。
 */
function classNames(file: string, text: string): string[] {
  const base = file.replace(/^.*[/\\]/, '').replace(/\.java$/i, '')
  const out: string[] = []
  // ① 文件里显式 public 的顶层类型（`public final class` / `public record` …）。
  const declared = /\bpublic\s+(?:final\s+|abstract\s+|sealed\s+|non-sealed\s+)?(?:class|record|enum|interface)\s+([A-Za-z_$][\w$]*)/u.exec(
    text,
  )?.[1]
  if (declared !== undefined) out.push(declared)
  // ② 文件名（Java 的硬约定；① 缺失时它就是答案）。
  if (/^[A-Za-z_$][\w$]*$/.test(base) && !out.includes(base)) out.push(base)
  // ③ 兜底：按出现顺序扫声明（分片文件 / 语法错 / 没有 public 类型）。
  for (const match of text.matchAll(/\b(?:class|record|enum|interface)\s+([A-Za-z_$][\w$]*)/g)) {
    const name = match[1]
    if (name !== undefined && !out.includes(name)) out.push(name)
  }
  return out
}

/**
 * 转成编辑器 gutter 的通用锚点（客户端 detector 用）。
 * @param file - 工作区相对文件路径。
 * @param text - 编辑器缓冲区文本。
 * @returns 通用锚点列表。
 */
export function javaAnchorMarks(file: string, text: string): RunAnchorMark[] {
  return javaRunAnchors(file, text).map((anchor) => ({
    line: anchor.line,
    kind: 'java',
    mainClass: anchor.mainClass,
    label: anchor.label,
    primary: anchor.primary,
  }))
}
