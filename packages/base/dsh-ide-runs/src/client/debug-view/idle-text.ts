/**
 * 「线程与变量」在**没有暂停**时那句说明怎么取（pass3 票 02 的调试窗 / 服务窗共用）。
 *
 * 以前一律显示「未暂停」。但 `exited`（程序已经跑完）/ `detached`（调试器没连上）
 * 也都会落到这里：用户看到「未暂停」会以为程序还在跑、按钮只是坏了，实际是
 * 调试会话已经没有对象可操作。这里按阶段给不同的话，按钮为什么灰得能对上。
 *
 * ## 为什么要带上「在飞的命令」
 *
 * `跳过` 只把 StepRequest 装进 JVM 就回来了（几毫秒），程序什么时候停下来取决于
 * **它自己**执行那一行要多久（跳过一个 `SpringApplication.run(...)` 就是整个启动）。
 * 那段时间状态是 `running`，只显示「未暂停」的话用户看到的就是"点了下一步没反应"
 * —— 得说清楚"命令发出去了，在等程序停"。
 */
import type { DebugPhase } from '../../contract.js'
import type { DebugPendingCommand } from '../debug-store.js'
import { devT } from '../dev-text.js'

/**
 * 非暂停态的一句话。
 *
 * @param phase - 调试阶段。
 * @param pending - 已经发出、还没停回来的命令（`undefined` = 没在等）。
 * @returns 当前语言下的说明。
 */
export function debugIdleTextOf(phase: DebugPhase, pending?: DebugPendingCommand): string {
  if (phase === 'running' && pending !== undefined) {
    if (pending === 'step') return devT('services.stepping')
    if (pending === 'continue') return devT('services.running')
    return devT('services.pausing')
  }
  switch (phase) {
    case 'exited':
      return devT('services.exited')
    case 'detached':
      return devT('services.detached')
    case 'attaching':
      return devT('services.attaching')
    default:
      return devT('services.notPaused')
  }
}
