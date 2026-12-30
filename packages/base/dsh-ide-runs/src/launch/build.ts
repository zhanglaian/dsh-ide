/**
 * 运行配置 → 一条可执行的启动请求（**纯函数**）。
 *
 * ## 为什么不新写一层 spawn
 *
 * v2 已经有完整的 `RunRegistry`（排队、并发上限、端口探测、日志窗口、落盘、
 * `SIGTERM→SIGKILL`）。运行配置只是"把配置翻译成一个 `StartRunRequest`"，
 * 翻译完就交给现成那套 —— 文档 §4.4 把 `java -cp` 列为"后置"，而实际上
 * dev mode（`dev/classpath.ts`）早就能算 classpath 了，复用它比新写便宜。
 *
 * ## 两个出口
 *
 * - `mode: 'spawn'`：普通 run（`mvn spring-boot:run` / `node` / `docker compose`）
 * - `mode: 'dev'`：`via: 'java'` 的配置走**开发模式**（`java -cp`，能热更）
 *
 * 剩下的差异全在这里处理掉，服务层只有"分发"两个字。
 */
import type { LaunchConfig } from './contract.js'
import type { DevStartRequest, StartRunRequest } from '../contract.js'
import type { LaunchKind } from '../detect/types.js'
import type { RunFailure } from '@zhangzhian/dsh-ide-shared/run-failure'
import { defaultRunDomainHost } from '../domain/default-host.js'
import type { RunDomainHost } from '../domain/run-host.js'

/** 翻译时需要的环境。 */
export interface BuildOptions {
  /** 基础环境变量（宿主 env + 工具链注入已合并好）。 */
  readonly baseEnv: Readonly<Record<string, string>>
  /**
   * 能力查找面（语言能力 + 运行贡献）。
   *
   * ★ 票 11 / 票 07：kind / via 的解析与「走 spawn 还是 dev 分支」都在这里查
   *   注册面，不再写死枚举。运行类型 / via 来自运行贡献面（票 07 起独立），
   *   dev loop 来自语言能力面；宿主服务传这两份活注册表的 `LanguageHost`，
   *   纯函数测试可以省略（缺省用内建注册，行为和今天一致）。
   */
  readonly languages?: RunDomainHost
}

/** 结果：要么能跑，要么说清为什么不能。 */
export type BuildResult =
  | {
      readonly ok: true
      readonly mode: 'spawn'
      readonly request: StartRunRequest
      /** 非致命提示（"vmArgs 对 command 无效"这类），宿主记日志、面板提示。 */
      readonly warnings: readonly string[]
    }
  | {
      readonly ok: true
      readonly mode: 'dev'
      readonly request: DevStartRequest
      readonly warnings: readonly string[]
    }
  | {
      readonly ok: false
      readonly reason: string
      /**
       * 结构化失败事实（run-failure-and-diagnostics 票 02；加法式字段）。
       *
       * 配置校验失败通常没有可说的阶段/命令，核心按 **configuration** 接缝归一
       * （`normalizeRunFailure`）；需要更细事实（例如某个插件校验器的诊断）时
       * 才由这里给出 —— 钩子不在本票范围（T3 填充）。
       */
      readonly failure?: RunFailure
    }

/**
 * 工作区相对路径是否安全。
 *
 * ★ 和服务层 `invalidRepoPaths` 同一套语义，但这里**先拒一次**：配置是用户能
 * 手改的，然后会落盘、跨会话存在。等到 `start()` 里才拒，用户看到的错误
 * 出现在"点了运行"之后，而问题在配置里。
 * @param cwd - 候选路径。
 * @returns 不安全时返回原因。
 */
export function unsafeCwdReason(cwd: string): string | undefined {
  if (cwd === '') return undefined
  const normalized = cwd.replaceAll('\\', '/')
  if (normalized.startsWith('/')) return 'the working directory must be workspace-relative, not absolute'
  if (/^[a-zA-Z]:\//.test(normalized)) return 'the working directory must be workspace-relative, not absolute'
  if (normalized.split('/').includes('..')) return 'the working directory must not climb out of the workspace with ".."'
  return undefined
}

/**
 * 启动配置种类 → 运行记录的 `LaunchKind`（**走注册表**）。
 *
 * `RunRecord.kind` 只影响图标与日志分类，不影响执行；分类由语言插件/构建工具
 * 适配器在 `RunTypeRegistration.recordKind` 里声明。
 *
 * ★ 票 13：开放映射 —— 注册表给了**非空** `recordKind` 就原样返回（未知标识也
 * 不改写：分类是开放集合，客户端自带兜底），没声明/没注册才是 `'custom'`。
 * @param config - 配置。
 * @param languages - 能力查找面（缺省用内建注册）。
 * @returns 运行记录的种类。
 */
export function launchKindOf(
  config: LaunchConfig,
  languages: RunDomainHost = defaultRunDomainHost(),
): LaunchKind {
  const recordKind = languages.recordKind(config.kind).trim()
  return recordKind === '' ? 'custom' : recordKind
}

/**
 * 把程序参数 / JVM 参数并进命令。
 *
 * ★ 票 12：**模板专属拼法由语言插件注册**（`RunTypeRegistration.augmentArguments`），
 *   核心不再知道 `spring-boot` 这种名字。没有插件钩子时用通用规则：
 * - `command`：程序参数直接追加到 argv 末尾；VM 参数无处可去（忽略并提示）；
 * - dev 类 via：参数进 dev 请求，这里忽略；
 * - 其余：两者都忽略并提示（具体模板应该自己提供拼法）。
 * @param config - 配置。
 * @param argv - 基础 argv（会被复制）。
 * @param warnings - 收集非致命提示。
 * @param languages - 能力查找面（缺省时只用通用规则）。
 * @returns 合并后的 argv。
 */
export function withArguments(
  config: LaunchConfig,
  argv: readonly string[],
  warnings: string[],
  languages?: RunDomainHost,
): string[] {
  const out = [...argv]
  const program = config.programArgs.filter((part) => part.trim() !== '')
  const vm = config.vmArgs.filter((part) => part.trim() !== '')

  const augment = languages?.augmentArguments(config.kind)
  if (augment !== undefined) {
    const merged = augment({ argv: out, programArgs: program, vmArgs: vm })
    for (const warning of merged.warnings) warnings.push(warning)
    return [...merged.argv]
  }
  if (config.run.via === 'command') {
    out.push(...program)
    if (vm.length > 0) warnings.push('JVM arguments are ignored for command configurations; put them in the command itself')
    return out
  }
  if (program.length > 0 || vm.length > 0) {
    warnings.push(
      `this ${config.run.via} configuration ignores program/JVM arguments for now; use the toolchain settings instead`,
    )
  }
  return out
}

/**
 * 一条配置 → 启动请求。
 * @param config - 配置。
 * @param options - 环境。
 * @returns 结果（不能跑时带原因）。
 */
export function buildLaunch(config: LaunchConfig, options: BuildOptions): BuildResult {
  const badCwd = unsafeCwdReason(config.cwd)
  if (badCwd !== undefined) return { ok: false, reason: badCwd }

  const languages = options.languages ?? defaultRunDomainHost()
  // ★ 票 11：kind / via 的解析（以及"这条配置到底属于哪个语言插件"）走注册表。
  const resolved = languages.resolveRunType({ kind: config.kind, via: config.run.via })
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  const mode = languages.viaMode(config.run.via)
  if (mode === undefined) {
    return { ok: false, reason: `launch strategy "${config.run.via}" is not registered by any installed language plugin` }
  }

  const warnings: string[] = []
  const env: Record<string, string> = { ...options.baseEnv, ...config.env }
  const expectedPort = config.port?.mode === 'auto' ? config.port.expected : undefined
  const module = config.run.module ?? ''
  const mainClass = config.anchor?.mainClass

  if (mode === 'dev') {
    if (mainClass === undefined || mainClass === '') {
      return { ok: false, reason: 'a direct-java configuration needs a main class (its anchor has none)' }
    }
    /*
     * ★ 票 01 / D8：`via: 'java'` 走 dev 模式，但**配置里的字段一个都不能丢**。
     *
     * 以前这里只带 label/module/entryPoint/端口，VM 参数、程序参数、env 全部
     * 被静默丢掉 —— 用户在对话框里填了 `-Xmx1g`，dev 启动的 argfile 里却没有。
     * 现在原样串给 `DevStartRequest`：devStart 把它们交给 `writeArgfile`
     * （VM 参数在主类前、程序参数在主类后）并把 env 合并进子进程。
     */
    const program = config.programArgs.filter((part) => part.trim() !== '')
    const vm = config.vmArgs.filter((part) => part.trim() !== '')
    return {
      ok: true,
      mode: 'dev',
      request: {
        label: config.name,
        // ★ 票 13：kind 是**运行记录分类**（走注册表），不再写死 'maven'。
        //   构建工具标识由服务层解析后填进 request.buildTool。
        kind: launchKindOf(config, languages),
        module,
        entryPoint: mainClass,
        cwd: config.cwd,
        ...(expectedPort === undefined ? {} : { expectedPort }),
        ...(vm.length === 0 ? {} : { jvmArgs: vm }),
        ...(program.length === 0 ? {} : { programArgs: program }),
        ...(Object.keys(env).length === 0 ? {} : { env }),
      },
      warnings,
    }
  }

  const argv = withArguments(config, config.run.argv, warnings, languages)
  if (argv.length === 0) return { ok: false, reason: 'the command is empty' }

  return {
    ok: true,
    mode: 'spawn',
    request: {
      key: config.id,
      label: config.name,
      kind: launchKindOf(config, languages),
      module,
      ...(mainClass === undefined ? {} : { entryPoint: mainClass }),
      argv,
      cwd: config.cwd,
      ...(expectedPort === undefined ? {} : { expectedPort }),
      ...(Object.keys(env).length === 0 ? {} : { env }),
      configId: config.id,
    },
    warnings,
  }
}
