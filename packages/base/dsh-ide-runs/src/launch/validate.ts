/**
 * 运行配置的保存前校验（**宿主侧**，纯函数）。
 *
 * ## 为什么校验不在 UI
 *
 * 运行配置会**落盘、跨会话存在**，也是 AI（`run_config_*` 工具）能写的对象。
 * 只在前端挡，等于"手改 / AI 写 / 旧版本存的"全都能带着坏值进来。所以真正的
 * 拒收点在这里；客户端那层只是提前给个更快的反馈。
 *
 * ## 为什么这些值必须拒
 *
 * - **空 key 的环境变量**：`env: { "": "x" }` 进了 spawn 会被静默忽略（Node 丢掉
 *   非法键），用户以为配上了 —— 这正是"不静默丢弃"要挡的那类。
 * - **越界端口**：`expectedPort` 只用于"端口和预计不一致"的告警，-1 / 70000
 *   在日志里比对永远不相等，等于每启动一次报一次假警。
 * - **带换行的参数**：dev 模式把 JVM / 程序参数写进 `@argfile`（一行一个参数），
 *   参数里一个 `\n` 会**多出几个参数**（甚至一个 `-agentlib`），这是注入面。
 * - **坏 cwd**：绝对路径 / `..` 越界在 spawn 前就拒绝（`unsafeCwdReason`）。
 * - **空工具链 id**：`toolchain.jdk: ""` 既不是"继承"也不是"某个 JDK"，解析时
 *   会被当成"没填"跳过 —— 用户以为选了东西。提示他留空或给 id。
 */
import type { LaunchConfig } from './contract.js'
import { unsafeCwdReason } from './build.js'
import type { RunDomainHost } from '../domain/run-host.js'
import { capabilityOfConfig, unavailableReason } from './capability.js'

/** 参数里不允许出现的字符（argfile 一行一个参数，换行会把一个参数拆成两个）。 */
const FORBIDDEN_ARG_CHAR = /[\r\n\u0000]/u

/** 环境变量名的合法形状。 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * 校验一条配置；返回**第一条**可读错误。
 *
 * 一次只报一条是刻意的：弹窗里一次改一个字段，报一条用户就能改一条；
 * 攒一屏错误反而不知道先动哪。
 * @param config - 待保存的配置。
 * @param languages - 能力查找面（语言 + 运行贡献）。宿主保存前必须传（校验 kind/via 是否被已装插件
 *   注册）；客户端表单模型**不传** —— 浏览器里没有宿主注册表，它只做字段级校验，
 *   真正的 registered-kind 校验在宿主 `launchSave` 再做一次。
 * @returns 错误消息（给人看，含字段名与期望值）；合法时 undefined。
 */
export function validateLaunchConfig(
  config: LaunchConfig,
  languages?: RunDomainHost,
): string | undefined {
  if (config.name.trim() === '') return 'a run configuration needs a name'

  // ★ 票 11：kind / via 不再写死 —— 由语言插件注册，核心只查注册表。
  //   查不到时给"装语言插件"的说明，而不是一句 unknown enum。
  //   客户端（没有宿主注册表）跳过这一步：它只做字段级早期反馈。
  if (languages !== undefined) {
    const resolved = languages.resolveRunType({ kind: config.kind, via: config.run.via })
    if (!resolved.ok) return resolved.reason
    // 兜底模式由 runType 声明：勾了但没有兜底能力 → 可读拒绝（不静默生成空 argv）。
    const fallback = languages.runTypeFallback(config.kind)
    if (config.fallback === true && fallback === undefined) {
      return `run configuration type "${config.kind}" has no fallback mode (build-tool run target)`
    }
    if (config.fallback === true && config.run.via !== fallback?.via) {
      return `fallback mode for "${config.kind}" must run via "${fallback?.via ?? '?'}"; save it again so the host can regenerate the command`
    }
    if (config.autoHotReload === true) {
      const capability = capabilityOfConfig(config, languages)
      if (!capability.dev.ok) {
        return `autoHotReload needs a configuration with hot reload support: ${unavailableReason(capability.dev, 'Hot reload')}`
      }
    }
  }

  const badCwd = unsafeCwdReason(config.cwd)
  if (badCwd !== undefined) return badCwd

  // 票 12：dev 类 via 的 argv 是"启动时才算"；哪些 via 是 dev 由语言插件注册
  // （不再写死 'java'）。其余策略必须有命令，否则 spawn 一条空壳命令。
  // 空命令：宿主侧按注册表的 via mode 判（dev 类允许空 argv，启动时才算）；
  // 客户端没有注册表，退化成"core 两种 spawn 策略必须有命令"的保守判据 ——
  // 只影响早期反馈，真正的裁决在宿主 `launchSave`。
  //
  // ★ ADR-0012：还有第二种"argv 启动时才算"—— 策略自己声明 `argvAtLaunch`
  //   （`source`：直接跑源码文件，可执行文件路径来自工作区工具链）。它不需要
  //   dev loop，但同样允许空 argv，由运行配置模板的 `resolveArgv` 在启动时补齐。
  //   票 15：通用 `command` 策略上的模板（`vue-dev`）也可以自己声明，语义相同。
  const spawnViaWithoutRegistry = config.run.via === 'command' || config.run.via === 'compose'
  const argvAtLaunch =
    languages?.via(config.run.via)?.argvAtLaunch === true ||
    languages?.runType(config.kind)?.argvAtLaunch === true
  const requiresArgv =
    config.fallback === true
      ? false // 宿主保存时会用 fallback.arguments 生成 argv
      : languages === undefined
        ? spawnViaWithoutRegistry
        : languages.viaMode(config.run.via) !== 'dev' && !argvAtLaunch
  if (requiresArgv && config.run.argv.length === 0) {
    return 'the command is empty: add at least one argument'
  }
  for (const [label, values] of [
    ['program arguments', config.programArgs],
    ['JVM arguments', config.vmArgs],
  ] as const) {
    for (const value of values) {
      if (FORBIDDEN_ARG_CHAR.test(value)) {
        return `${label} must not contain line breaks or control characters: ${JSON.stringify(value)}`
      }
    }
  }

  for (const [key, value] of Object.entries(config.env)) {
    if (!ENV_NAME.test(key)) {
      return `environment variable name "${key}" is not valid (letters, digits and "_" only, and it must not start with a digit)`
    }
    if (typeof value !== 'string') {
      return `environment variable "${key}" must have a string value`
    }
    if (FORBIDDEN_ARG_CHAR.test(value)) {
      return `environment variable "${key}" must not contain line breaks or control characters`
    }
  }

  const port = config.port
  if (port !== undefined) {
    if (port.mode !== 'auto' && port.mode !== 'off') {
      return `port policy mode must be "auto" or "off" (got ${JSON.stringify(String(port.mode))})`
    }
    if (port.expected !== undefined) {
      if (!Number.isInteger(port.expected) || port.expected < 1 || port.expected > 65_535) {
        return `the expected port must be an integer between 1 and 65535 (got ${String(port.expected)})`
      }
    }
  }

  const toolchain = config.toolchain
  if (toolchain !== undefined) {
    for (const key of ['jdk', 'maven', 'node'] as const) {
      const value = toolchain[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.trim() === '') {
        return `toolchain.${key} must be a non-empty id, or leave it empty to inherit the workspace toolchain`
      }
    }
    const packageManager = toolchain.packageManager
    if (packageManager !== undefined && packageManager !== 'npm' && packageManager !== 'pnpm' && packageManager !== 'yarn') {
      return `toolchain.packageManager must be "npm", "pnpm" or "yarn" (got ${JSON.stringify(String(packageManager))})`
    }
  }

  return undefined
}
