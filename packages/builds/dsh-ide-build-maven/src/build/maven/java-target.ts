/**
 * 项目**目标 Java 版本**（jdtls 选版本要用，ADR-0027 第 9 条的配套事实）。
 *
 * ## 为什么在构建工具包里
 *
 * `pom.xml` 是构建工具的知识；语言插件不该自己解析它（那会让 Core/语言插件都
 * 认识构建工具）。这里只提炼一个**最小事实**：项目要求的 Java 主版本，连同它
 * 是从哪个键读出来的，交给 `lspSettings` 一起回给核心，再由核心转给语言服务。
 *
 * ## 判据顺序（先精确后粗略）
 *
 * 1. `maven.compiler.release` —— 编译期 API 级别的唯一真源；
 * 2. `java.version` —— Spring Boot / 常见父 pom 的写法；
 * 3. `maven.compiler.source` / `target` —— 老工程写法；
 * 4. 认不出来 → 不给事实（语言服务用自己的运行 JDK 兜底，不瞎猜）。
 *
 * 读法：先读根 pom；再按 `<modules>` 把每个模块的 pom 也读一遍，取**最大**目标版本
 * （一个 reactor 里只要有一个模块要 Java 21，服务器就必须懂 21）。父 pom 在仓库外
 * （已 install 到本地仓库）时读不到，属于已知限制：宁可给「未知」，不瞎猜。
 */

import { readMavenModules } from '@zhangzhian/dsh-ide-shared/maven'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'

/** 目标版本事实。 */
export interface JavaTargetFact {
  /** 目标 Java 主版本（`1.8` → 8）。 */
  readonly major: number
  /** 读出这个值的配置键（诊断/日志用）。 */
  readonly evidence: string
}

/** 版本写法归一：`1.8` → 8，`17`/`17.0.8` → 17。 */
export function javaMajorOfValue(value: string): number | undefined {
  const match = /^(\d+)(?:\.(\d+))?/u.exec(value.trim())
  if (match === null) return undefined
  const first = Number(match[1])
  if (!Number.isFinite(first)) return undefined
  if (first === 1) {
    const second = match[2] === undefined ? undefined : Number(match[2])
    return second !== undefined && Number.isFinite(second) ? second : undefined
  }
  return first
}

/** 一个 `<tag>value</tag>` 的取值（不处理命名空间前缀，pom 里用不到）。 */
function tagValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`, 'u').exec(xml)
  return match?.[1]?.trim()
}

/**
 * 从根 `pom.xml` 文本推断目标 Java 主版本。
 *
 * @param pom - pom.xml 文本。
 * @returns 事实；认不出来时 undefined。
 */
export function javaTargetOfPom(pom: string): JavaTargetFact | undefined {
  const candidates: readonly (readonly [string, string | undefined])[] = [
    ['maven.compiler.release', tagValue(pom, 'maven.compiler.release')],
    ['java.version', tagValue(pom, 'java.version')],
    ['maven.compiler.source', tagValue(pom, 'maven.compiler.source')],
    ['maven.compiler.target', tagValue(pom, 'maven.compiler.target')],
  ]
  for (const [evidence, value] of candidates) {
    if (value === undefined || value === '') continue
    const major = javaMajorOfValue(value)
    if (major !== undefined) return { major, evidence }
  }
  return undefined
}

/**
 * 读一个工作区（根 + 所有 `<modules>`）的目标 Java 版本。
 *
 * @param fs - 插件文件系统。
 * @param root - 工作区根。
 * @param signal - 取消信号。
 * @returns 最大目标版本 + 出处；一个都读不到时 undefined。
 */
export async function readProjectJavaTarget(
  fs: FsLike<unknown>,
  root: string,
  signal: AbortSignal,
): Promise<JavaTargetFact | undefined> {
  const normalized = root.replace(/[/\\]+$/u, '')
  const dirs: string[] = ['']
  try {
    for (const module of await readMavenModules(fs, normalized, '', signal)) {
      if (module.dir !== '' && !dirs.includes(module.dir)) dirs.push(module.dir)
    }
  } catch {
    // 模块清单读不出来就只读根 pom（保守，不影响主流程）。
  }
  let best: JavaTargetFact | undefined
  for (const dir of dirs) {
    const path = dir === '' ? `${normalized}/pom.xml` : `${normalized}/${dir}/pom.xml`
    try {
      const fact = javaTargetOfPom(await fs.readText(await fs.resolve(path, { cwd: normalized, signal }), signal))
      if (fact !== undefined && (best === undefined || fact.major > best.major)) best = fact
    } catch {
      // 单个模块的 pom 坏/不存在：跳过（构建工具自己的导入会更严格地报）。
    }
  }
  return best
}
