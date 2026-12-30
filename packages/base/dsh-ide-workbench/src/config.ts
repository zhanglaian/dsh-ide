/**
 * `dsh-ide-workbench` 的宿主侧配置。
 *
 * 手写 interface 描述运行时形态；schema 本身不写 `z<WorkbenchConfig>` ——
 * 当前 schemastery 只有一个输出类型参数，表达不了 volatile 字段“输入是数字、
 * 输出是 `{ get() }` 引用”的双重形态。
 *
 * 工作台是**纯客户端**界面：面板几何、终端生命周期全在浏览器里。宿主侧唯一
 * 的职责是把 `chunk-terminal.js` 发出去（见 `routes.ts`），以及提供几个
 * "面板能开多高"的约束值 —— 那些约束得和 CSS 里的挤压逻辑对上，所以放在
 * 配置里而不是散落在客户端常量中。
 */
import z from '@deepseek-ai/schemastery'
import type { ConfigRef } from './config-ref.js'

/** 工作台配置。 */
export interface WorkbenchConfig {
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  /** 面板高度的初值（像素）；volatile，浏览器半通过 `get()` 读取。 */
  readonly defaultHeight: ConfigRef<number>
  /** 面板高度的下限（像素）；volatile，浏览器半通过 `get()` 读取。 */
  readonly minHeight: ConfigRef<number>
  /** 会话列的最小高度（像素）；volatile，浏览器半通过 `get()` 读取。 */
  readonly conversationMinHeight: ConfigRef<number>
  /** 同时保留多少个终端的上限（宿主默认 `maxTerminals: 8`，别越过它）。 */
  readonly maxTerminals: number
}

export const Config = z.object({
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
  enabled: z.boolean().default(true),
  /*
   * 260px 是"能看十几行输出、又不至于把会话挤瘦"的折中。
   * 120px 是下限：再矮连一行 xterm（13px 字号 + 内边距）都放不下。
   * 280px 是会话列的保命线 —— 拖到极限时面板让位，而不是把对话挤成一条缝。
   */
  /*
   * 这三个值浏览器半也要用：DSH 0.3 的 Client Config 是 SyncedConfig，
   * 只有 Host 侧声明 .volatile() 的字段才会同步过去，且浏览器读到的是
   * `{ get() }` 引用而不是数字。漏了 volatile 或当成数字用，几何值会变成
   * NaN，面板高度退化为 auto —— 长日志能把整个中心列撑满。
   */
  defaultHeight: z.number().default(260).volatile(),
  minHeight: z.number().default(120).volatile(),
  conversationMinHeight: z.number().default(280).volatile(),
  maxTerminals: z.number().default(8),
  // 这里断言的是“解析结果的运行时形态”：volatile 字段实际会返回 `{ get() }`
  // 引用。当前 schemastery 只有一个类型参数，无法分别声明输入（数字）与输出
  // （引用），因此只能在 schema 边界上收口一次；上面的 interface 仍是唯一
  // 被 Host / Client 共同消费的运行时类型。
}) as unknown as z<WorkbenchConfig>
