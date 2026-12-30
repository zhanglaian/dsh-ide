/**
 * **启动失败事实的秘密脱敏**（run-failure-and-diagnostics 票 08；spec §4.2）。
 *
 * ## 为什么在宿主失败出口做
 *
 * `RunFailure.logTail` 是构建 / 安装 / 启动前任务的**原始输出尾部**。这些工具在
 * 失败时经常把收到的环境变量、代理 URL、registry token 原样打出来；而这份事实会
 * 直达失败控制台、Problems、AI 工具与未来的远程客户端 —— 不脱敏就是把秘密抄进
 * 用户能截图的地方（ADR-0023 第 9 条「日志不泄密」）。
 *
 * 脱敏规则**复用共享实现**（`diagnostics/redact.ts`：env 里像秘密的
 * 值、URL userinfo、Bearer），不在这里另写一套「猜所有秘密」的正则：一处规则、
 * 一处测试，避免两份实现漂移。
 *
 * ## 为什么连 `message` / 旧 `reason` 一起脱敏
 *
 * 旧插件（以及构建工具包装层）会把编译输出塞进 `reason` / `message` 里当兜底原文；
 * 它们和 `logTail` 是同一批文本的不同出口。只脱敏一个出口等于没脱敏。
 *
 * ## 纯函数边界
 *
 * `createFailureRedactor()` / `redactRunFailure()` 都是纯函数：宿主、测试与未来的
 * 远程失败出口共用。没有 env（旧宿主 / 早期配置失败）时**不做任何事** —— 脱敏
 * 是减害，不是失败路径的硬依赖。
 */
import type { RunFailure } from '@zhangzhian/dsh-ide-shared/run-failure'
import { createSecretRedactor, type SecretRedactor } from './redact.js'

/** 子进程生效环境（与 spawn 时合并的那一份同形）。 */
export type SecretEnv = Readonly<Record<string, string | undefined>>

/**
 * 造一个失败事实脱敏函数（没有环境时返回 undefined = 不脱敏）。
 *
 * @param env - 与随后 spawn 的子进程同一份的生效环境（可省略）。
 * @returns 脱敏函数；`env` 缺席时 undefined。
 */
export function createFailureRedactor(env: SecretEnv | undefined): SecretRedactor | undefined {
  return env === undefined ? undefined : createSecretRedactor(env)
}

/**
 * 脱敏一条失败事实的文本字段（`message` + `logTail`）。
 *
 * 内容没变化时返回**原引用**（避免无谓的对象分配；调用方据此保持快照稳定）。
 *
 * @param failure - 原始失败事实。
 * @param redact - 脱敏函数（见 {@link createFailureRedactor}）。
 * @returns 脱敏后的失败事实。
 */
export function redactRunFailure(failure: RunFailure, redact: SecretRedactor): RunFailure {
  const message = redact(failure.message)
  const rawTail = failure.logTail
  const logTail = rawTail === undefined ? undefined : rawTail.map((line) => redact(line))
  const messageChanged = message !== failure.message
  const tailChanged =
    logTail !== undefined &&
    rawTail !== undefined &&
    logTail.some((line, index) => line !== rawTail[index])
  if (!messageChanged && !tailChanged) return failure
  return {
    ...failure,
    message,
    ...(logTail === undefined ? {} : { logTail }),
  }
}
