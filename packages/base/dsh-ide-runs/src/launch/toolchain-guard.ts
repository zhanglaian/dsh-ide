/**
 * **运行期工具链判定**（票 01）：这次运行需要什么、按显式三层解析出了什么、
 * 不够用时拒绝的理由码与修复入口。
 *
 * 产品里**只有这一处**判断"环境够不够用"：运行前的拒绝与设置页保存时的校验
 * 都走同一份结论。解析链只剩显式三层（运行配置 > 项目配置 > 全局设置）——
 * 不读 `JAVA_HOME` / `PATH`，不扫盘（票 01 决策 2）。
 *
 * ## 纯函数
 *
 * 不读 fs、不读进程环境：调用方把"需不需要 / 解析结果 / wrapper / 项目要求 /
 * 路径可用性谓词"传进来，单测直接覆盖。
 */
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import { join } from 'node:path'
import { jdkHomeOf, type ResolvedToolchain } from './toolchain.js'

/** 工具链设置页的页签 id（与工作台注册的 `devtools.settings.tab` 一致）。 */
export const ENVIRONMENT_SETTINGS_TAB = 'devtools.environment'

/** 触发这次启动的执行策略（`run.via`）。 */
export type LaunchExecutableKind = 'maven' | 'gradle' | 'java' | 'other'

/**
 * 一个 argv 头是不是 Maven（`mvn` / `mvn.cmd` / `./mvnw` / `mvnw.cmd` / 绝对路径）。
 * @param argv0 - argv[0]。
 * @param platform - 平台。
 * @returns 是 Maven 则 true。
 */
export function isMavenArgv0(argv0: string | undefined, platform: string): boolean {
  if (argv0 === undefined) return false
  const command = platform === 'win32' ? argv0.replaceAll('\\', '/') : argv0
  return /(?:^|\/)mvn(?:\.cmd|\.bat|\.exe)?$/iu.test(command) || /(?:^|\/)mvnw(?:\.cmd)?$/iu.test(command)
}

/**
 * 这次启动需不需要 Maven。
 *
 * - `via: 'maven'`：直接跑 `mvn`，必然需要；
 * - `via: 'java'`（dev / plain java）：classpath 由插件跑 mvn 算，**不在这里拦**
 *   —— 缓存命中时可以没有 mvn 也起得来，误拦会破坏现有行为；
 * - 其它：argv 头是 mvn 才算（spawn 出去就是裸 `mvn`）。
 * @param input - 执行策略与最终 argv。
 * @returns 需要 Maven 则 true。
 */
export function launchNeedsMaven(input: {
  readonly via: string
  readonly mode: 'spawn' | 'dev'
  readonly argv: readonly string[]
  readonly platform: string
}): boolean {
  if (input.via === 'maven') return true
  if (input.mode === 'dev') return false
  return isMavenArgv0(input.argv[0], input.platform)
}

/**
 * 一次 argv 头是不是 Gradle（`gradle` / `gradle.bat` / `./gradlew` / `gradlew.bat` / 绝对路径）。
 * @param argv0 - argv[0]。
 * @param platform - 平台。
 * @returns 是 Gradle 则 true。
 */
export function isGradleArgv0(argv0: string | undefined, platform: string): boolean {
  if (argv0 === undefined) return false
  const command = platform === 'win32' ? argv0.replaceAll('\\', '/') : argv0
  return /(?:^|\/)gradlew?(?:\.(?:bat|cmd|exe))?$/iu.test(command)
}

/**
 * 这次启动需不需要 Gradle。
 *
 * - `via: 'gradle'`：直接跑 Gradle，必然需要；
 * - dev 模式：Gradle 工程的热更新由构建插件自己算 classpath，**不在这里拦**
 *   —— 缓存命中时可以没有 gradle 也起得来，误拦会破坏现有行为；
 * - 其它：argv 头是 gradle / gradlew 才算。
 * @param input - 执行策略与最终 argv。
 * @returns 需要 Gradle 则 true。
 */
export function launchNeedsGradle(input: {
  readonly via: string
  readonly mode: 'spawn' | 'dev'
  readonly argv: readonly string[]
  readonly platform: string
}): boolean {
  if (input.via === 'gradle') return true
  if (input.mode === 'dev') return false
  return isGradleArgv0(input.argv[0], input.platform)
}

/**
 * 这次启动需不需要 JDK。
 *
 * `java` / `source` / `maven` / `gradle` 四种执行策略与 dev 模式都要 JDK（dev 用 JDI
 * 起 `java`，两个构建工具本身也要 `java` 才能跑）。缺 JDK 时先报 JDK —— 它是前置。
 * @param input - 执行策略与模式。
 * @returns 需要 JDK 则 true。
 */
export function launchNeedsJdk(input: { readonly via: string; readonly mode: 'spawn' | 'dev' }): boolean {
  if (input.mode === 'dev') return true
  return input.via === 'java' || input.via === 'source' || input.via === 'maven' || input.via === 'gradle'
}

/**
 * 这次启动需要哪几样工具链。
 * @param input - 执行策略、模式与最终 argv。
 * @returns 每种工具链需不需要。
 */
export function launchToolchainNeeds(input: {
  readonly via: string
  readonly mode: 'spawn' | 'dev'
  readonly argv: readonly string[]
  readonly platform: string
}): { readonly jdk: boolean; readonly maven: boolean; readonly gradle: boolean } {
  return {
    jdk: launchNeedsJdk(input),
    maven: launchNeedsMaven(input),
    gradle: launchNeedsGradle(input),
  }
}

/** 判定输入。 */
export interface ToolchainIssueFacts {
  readonly needs: { readonly jdk: boolean; readonly maven: boolean; readonly gradle: boolean }
  /** 显式三层解析出来的结果（缺 = 那一层都没有值）。 */
  readonly resolved: Pick<ResolvedToolchain, 'jdk' | 'maven' | 'gradle'>
  /** 工作区里的 wrapper（项目自己的答案，不算探测）。 */
  readonly mvnw: string | undefined
  /** 工作区里的 Gradle wrapper（`gradlew` / `gradlew.bat`）。 */
  readonly gradlew: string | undefined
  /** 项目要求的 Java 大版本（`pom.json` 之类读不出来时为 undefined）。 */
  readonly expectedJava: string | undefined
  /**
   * 解析出来的那个路径能不能用（宿主用 {@link toolchainExecutablePaths} 问过 fs 之后
   * 给结论；纯函数不碰 fs）。省略 = 视为可用。
   */
  readonly usable?: (kind: 'jdk' | 'maven' | 'gradle') => boolean
}

/**
 * 读一个 JDK 版本串的大版本号（`17.0.9` → 17，`1.8.0_302` → 8）。
 * @param version - 版本串。
 * @returns 大版本；读不出来 undefined。
 */
export function javaMajorOf(version: string | undefined): number | undefined {
  if (version === undefined) return undefined
  const match = /^(\d+)(?:\.(\d+))?/u.exec(version.trim())
  if (match === null) return undefined
  const first = Number(match[1])
  if (first === 1 && match[2] !== undefined) return Number(match[2])
  return first
}

/**
 * 缺口的修复入口：设置里的那一行。
 * @param kind - 工具链 kind。
 * @returns 修复入口。
 */
function fixFor(kind: 'jdk' | 'maven' | 'gradle'): ToolchainIssue['fix'] {
  return { kind: 'open-settings', section: ENVIRONMENT_SETTINGS_TAB, target: kind }
}

/**
 * 判定这次启动该不该拒绝。
 *
 * 顺序是固定的：先 JDK 后 Maven（JDK 能用才能跑单文件，"先装能跑的那个"）。
 * 每种工具链内部先判"有没有"，再判"路径能不能用"，最后判版本。
 * @param facts - 见 {@link ToolchainIssueFacts}。
 * @returns 缺口；都不缺时 undefined（运行照常）。
 */
export function toolchainIssueForLaunch(facts: ToolchainIssueFacts): ToolchainIssue | undefined {
  const { jdk, maven, gradle } = facts.resolved
  const usable = facts.usable ?? (() => true)

  if (facts.needs.jdk) {
    if (jdk === undefined) {
      return { kind: 'jdk', code: 'toolchain.missing', fix: fixFor('jdk') }
    }
    if (!usable('jdk')) {
      return { kind: 'jdk', code: 'toolchain.pathInvalid', found: jdk.path, fix: fixFor('jdk') }
    }
    const expected = javaMajorOf(facts.expectedJava)
    const actual = javaMajorOf(jdk.version)
    if (expected !== undefined && actual !== undefined && actual < expected) {
      const issue: ToolchainIssue = {
        kind: 'jdk',
        code: 'toolchain.versionMismatch',
        ...(facts.expectedJava === undefined ? {} : { expected: facts.expectedJava }),
        ...(jdk.version === undefined ? {} : { found: jdk.version }),
        fix: fixFor('jdk'),
      }
      return issue
    }
  }

  if (facts.needs.maven) {
    if (maven === undefined) {
      // 工作区自带 wrapper：项目已经给了答案，不算缺。
      if (facts.mvnw !== undefined) return undefined
      return { kind: 'maven', code: 'toolchain.missing', fix: fixFor('maven') }
    }
    if (!usable('maven')) {
      return { kind: 'maven', code: 'toolchain.pathInvalid', found: maven.path, fix: fixFor('maven') }
    }
  }

  if (facts.needs.gradle) {
    if (gradle === undefined) {
      // 工作区自带 gradlew：项目已经给了答案，不算缺。
      if (facts.gradlew !== undefined) return undefined
      return { kind: 'gradle', code: 'toolchain.missing', fix: fixFor('gradle') }
    }
    if (!usable('gradle')) {
      return { kind: 'gradle', code: 'toolchain.pathInvalid', found: gradle.path, fix: fixFor('gradle') }
    }
  }

  return undefined
}

/**
 * 这个路径上应该能跑的可执行文件（宿主拿它去问 fs / 起进程，判定本身保持纯同步）。
 *
 * 规则与"用户可能填的写法"一一对应，**同一个列表同时用于可用性判定与 execFile**：
 *
 * - JDK：`home` 目录 → `<home>/bin/java`；用户直接指到 `bin` 或 `bin/java` 也认。
 * - Maven 的目录 → `<home>/bin/mvn`（**先判这个**，绝不把目录交给 execFile ——
 *   `execFile` 跑目录会 EACCES，而运行期本来就会拼 `bin/mvn`）。
 * - Gradle 同理 → `<home>/bin/gradle`（Windows：`gradle.bat`）。
 * - 裸命令名（`mvn` / `gradle`）：不在本地验证，返回空数组表示"按用户声明算可用"
 *   （不要再 `join(root, 'mvn')` —— 那一定带分隔符，分支永远不可达）。
 * - 相对路径：按工作区根展开。
 * @param kind - 工具链 kind。
 * @param raw - 解析出来的路径（可能是相对路径、命令名、home 目录或可执行文件）。
 * @param platform - 平台。
 * @param root - 工作区根（相对路径按它展开）。
 * @returns 要检查的绝对路径（空 = 无法在本地验证）。
 */
export function toolchainExecutablePaths(
  kind: 'jdk' | 'maven' | 'gradle',
  raw: string,
  platform: string,
  root: string,
): readonly string[] {
  const value = raw.trim()
  if (value === '') return []
  const win = platform === 'win32'
  /*
   * ★ 裸命令名（没有目录部分、也不是绝对路径）无法在本地验证：直接返回空。
   *   这一步必须在 `join(root, ...)` **之前** —— 否则 "mvn" 变成 "<root>/mvn"，
   *   永远当作一条要检查的路径，老配置 `devMavenCommand=mvn` 升级即坏。
   */
  const absoluteLike = /^(?:[A-Za-z]:[\\/]|\\|\/)/u.test(value)
  if (!absoluteLike && !/[/\\]/u.test(value)) return []
  const absolute = absoluteLike ? value : join(root, value)
  if (kind === 'jdk') {
    const home = jdkHomeOf(absolute, platform)
    return [join(home, 'bin', win ? 'java.exe' : 'java')]
  }
  if (kind === 'gradle') {
    if (isGradleWrapperPath(absolute)) return [absolute]
    const dirExecutable = join(absolute, 'bin', win ? 'gradle.bat' : 'gradle')
    return win ? [dirExecutable, absolute, `${absolute}.bat`] : [dirExecutable, absolute]
  }
  if (isMavenWrapperPath(absolute)) return [absolute]
  // 安装目录优先（运行期拼的就是 `<home>/bin/mvn`），再认直接指向可执行文件的写法。
  const dirExecutable = join(absolute, 'bin', win ? 'mvn.cmd' : 'mvn')
  return win ? [dirExecutable, absolute, `${absolute}.cmd`] : [dirExecutable, absolute]
}

/**
 * 这个路径是不是项目自带的 Gradle wrapper（`gradlew` / `gradlew.bat`）。
 * @param raw - 路径。
 * @returns 是 wrapper 则 true。
 */
export function isGradleWrapperPath(raw: string): boolean {
  return /[/\\]gradlew(?:\.(?:bat|cmd))?$/iu.test(raw.trim().replace(/[/\\]+$/u, ''))
}

/**
 * 这个路径是不是项目自带的 Maven wrapper（`mvnw` / `mvnw.cmd`）。
 *
 * wrapper 是**工作区事实**（存在即视为该项目已配置 Maven），不是探测。
 * @param raw - 路径。
 * @returns 是 wrapper 则 true。
 */
export function isMavenWrapperPath(raw: string): boolean {
  return /[/\\]mvnw(?:\.cmd)?$/iu.test(raw.trim().replace(/[/\\]+$/u, ''))
}

/**
 * 给日志 / AI / 测试读的一句英文原因（界面用的是客户端按 code 拼的本地化文案）。
 * @param issue - 缺口。
 * @returns 可读原因。
 */
export function describeToolchainIssue(issue: ToolchainIssue): string {
  const where = `the ${issue.kind} toolchain`
  if (issue.code === 'toolchain.missing') {
    return `This launch needs ${where}, but none is configured (project, then global settings).`
  }
  if (issue.code === 'toolchain.pathInvalid') {
    return `${where} points at ${issue.found ?? 'a path'} that does not contain an executable.`
  }
  return `${where} is ${issue.found ?? 'unknown'}, but the project requires ${issue.expected ?? 'another version'}.`
}
