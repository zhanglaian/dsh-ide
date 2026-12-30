/**
 * 「查找启动项」→ **在当前会话里真的发起一轮 AI**。
 *
 * ## 这是整个改造里唯一"没有现成代码可抄"的一步
 *
 * 链路（本机安装的 `@deepseek-ai/dsh-api-session-controller` 类型定义里核实过）：
 *
 * ```
 * .../lib/types/client/contract/sessions.d.ts
 *   interface ISessions { using<T>(target, options, operation: (reference: SessionReference) => T | Promise<T>): Promise<T> }
 *   interface SessionReference { readonly binding: SessionBinding; ... }
 * .../lib/types/client/contract/session.d.ts
 *   interface SessionBinding { readonly session: SessionFace }
 *   interface ISession {
 *     beginSubmission(input: BeginSubmissionInput): SubmissionHandle
 *     prompt(content: PromptContentPart[], mode: 'queue' | 'steer', signal?, requestId?): Promise<RemoteResult<{accepted:true}>>
 *   }
 * ```
 *
 * ## 三条必须注意的（都是踩出来的）
 *
 * 1. **服务要"用的时候现取"**，不能进 `apply()` 的静态 inject。同
 *    `webTerminals` 那个坑（`terminal-launch.ts` 文件头讲的就是它）：静态
 *    inject 等不齐 = 整个回调不执行 = 连页签都注册不上。做法和
 *    `terminalServices` 一样 —— 在 `index.tsx` 里捕获 `() => ctx.get('sessions')`
 *    往下传，面板点击那一刻才调用。
 * 2. **用 `mode: 'queue'` 而不是 `'steer'`**。`steer` 会打断用户正在跑的那一轮，
 *    那是"抢方向盘"。排队的话要告诉用户"已排队，这一轮结束后 AI 开始分析"。
 * 3. **不要用 `session.command()`**。已核实 `dsh-commands` 的语义是"命令直接
 *    针对 agent 执行、**不产生模型消息**"—— 命令里没有模型，AI 不会跑。
 *
 * ## 为什么这里的类型是**手写**的
 *
 * 和 `terminal-launch.ts` 同一个理由：客户端 bundle 只认平台种子表里的模块，
 * 而这个包**不在**种子表里 —— 所以只能 `import type`（会被擦除），或者干脆手写
 * 我们用到的那一小块。这里选手写 + **逐字段运行时校验**：平台改字段名时不会
 * 静默出错，而是返回一条能看懂的原因，面板据此走降级路径。
 */

/**
 * 登记这个"消费者身份"，让平台的引用计数里能看出是谁在持有会话。
 *
 * 不写这段声明，`source: 'devtoolsRunsPrompt'` 就不是一个已知的
 * `SessionReferenceSource`（类型上）。运行时它只是个字符串标签，写错不会炸 ——
 * 所以这属于"文档价值 > 类型价值"的一段。
 */
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** 启动管理面板发起的一次「查找启动项」。 */
    devtoolsRunsPrompt: unknown
  }
}

/** `session.prompt()` 的返回（`RemoteResult<{accepted:true}>` 的结构形状）。 */
export type PromptRemoteResult =
  | { readonly ok: true; readonly value: { readonly accepted: true } }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** `beginSubmission()` 的返回值（本地回显句柄）。 */
export interface SubmissionHandleLike {
  readonly requestId: string
  /** prompt 送不出去时把回显标记成失败（否则聊天区会留一条永远"发送中"的消息）。 */
  abandon(): void
}

/** `SessionReference.binding.session` 上我们用到的那一小块。 */
export interface SessionFaceLike {
  beginSubmission(input: {
    readonly mode: 'queue' | 'steer'
    readonly text: string
    readonly attachments: readonly unknown[]
  }): SubmissionHandleLike
  prompt(
    content: readonly { readonly type: 'text'; readonly text: string }[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<PromptRemoteResult>
}

/** `ctx.sessions.using(...)` 的回调参数。 */
export interface SessionReferenceLike {
  readonly binding: { readonly session: SessionFaceLike }
}

/** `ctx.sessions` 上我们用到的那一小块。 */
export interface SessionsLike {
  using<T>(
    target: string,
    options: { readonly source: 'devtoolsRunsPrompt' },
    operation: (reference: SessionReferenceLike) => T | Promise<T>,
  ): Promise<T>
}

/**
 * `index.tsx` 捕获后透传下来的能力。
 *
 * ⚠️ `sessions` 是**函数**而不是值：`sessions` 比我们的 `apply` 起得晚，
 * 只能"点按钮那一刻"现取（见文件头第 1 条）。
 */
export interface SessionPromptServices {
  readonly sessions: () => unknown
}

/** 发起结果。 */
export type PromptResult = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** 从 `unknown` 里读一个函数字段；不是函数就返回 undefined。 */
function fnOf(value: unknown, key: string): ((...args: never[]) => unknown) | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = (value as Record<string, unknown>)[key]
  return typeof candidate === 'function' ? (candidate as (...args: never[]) => unknown) : undefined
}

/**
 * 往当前会话发一条提示词，从而真的跑起一轮 Agent。
 *
 * @param services - 捕获下来的会话服务读取函数（可空 —— 拿不到就走降级）。
 * @param sessionId - 目标会话。
 * @param text - 提示词全文。
 * @returns 成功 / 失败原因（失败原因会显示在面板的 `notice` 里）。
 */
export async function askSession(
  services: SessionPromptServices | undefined,
  sessionId: string,
  text: string,
): Promise<PromptResult> {
  const sessions = services?.sessions()
  if (sessions === undefined || sessions === null) {
    return { ok: false, reason: t('prompt.sessionServiceReady') }
  }
  const using = fnOf(sessions, 'using')
  if (using === undefined) {
    return { ok: false, reason: t('prompt.sessionServiceUnavailable') }
  }

  try {
    // `SessionsLike['using']` 是泛型的，而这里只关心"回显 + 发提示词"这一种用法 ——
    // 收窄成一个具体签名，免得泛型参数在 `.call()` 之后退化成 unknown。
    const call = using as (
      target: string,
      options: { readonly source: 'devtoolsRunsPrompt' },
      operation: (reference: SessionReferenceLike) => Promise<PromptResult>,
    ) => Promise<PromptResult>
    return await call.call(
      sessions,
      sessionId,
      { source: 'devtoolsRunsPrompt' },
      async (reference: SessionReferenceLike): Promise<PromptResult> => {
        const session = reference?.binding?.session
        const prompt = fnOf(session, 'prompt')
        if (session === undefined || prompt === undefined) {
          return { ok: false, reason: t('prompt.sessionReadyPrompt') }
        }

        // 先登记本地回显：聊天区当帧就出现这条消息，否则用户以为按钮没反应。
        // `beginSubmission` 是平台较新才有的；没有它也能发，只是聊天区要等
        // 服务端回显 —— 所以这里**降级而不是失败**。
        let handle: SubmissionHandleLike | undefined
        const begin = fnOf(session, 'beginSubmission')
        if (begin !== undefined) {
          try {
            handle = (begin as SessionFaceLike['beginSubmission']).call(session, {
              mode: 'queue',
              text,
              attachments: [],
            })
          } catch {
            handle = undefined
          }
        }

        const result = await (prompt as SessionFaceLike['prompt']).call(
          session,
          [{ type: 'text', text }],
          'queue',
          undefined,
          handle?.requestId,
        )
        if (result.ok) return { ok: true }
        // 送不出去就把回显撤掉 —— 否则聊天区留一条永远"发送中"的消息
        handle?.abandon()
        return { ok: false, reason: `${result.error.code}: ${result.error.message}` }
      },
    )
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
import { t } from './locale/index.js'
