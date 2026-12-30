/**
 * 一次性的"叫醒"闩：文件 watch 回调、注册表通知、轮询超时都往它上面打。
 *
 * 从 `git/service.ts` 里提出来的 —— 阶段 4 的 `runs/watch` 流要用同一套
 * 语义（"被叫醒或被超时叫醒都返回 true，只有取消才返回 false"）。
 */

/** 一次性的"叫醒"闩。 */
export interface Wake {
  /** 触发一次唤醒（可重入，多次触发合并成一次）。 */
  notify: () => void
  /**
   * 等到下一次唤醒或超时。
   * @param signal - 取消。
   * @param timeoutMs - 超时毫秒；`0` 表示不超时（纯等唤醒）。
   * @returns `true` 表示被唤醒（或超时），`false` 表示已取消。
   */
  wait: (signal: AbortSignal, timeoutMs: number) => Promise<boolean>
}


/** 造一个 {@link Wake}。 */
export function createWake(): Wake {
  let resolve: (() => void) | undefined
  let pending = false
  return {
    notify: () => {
      pending = true
      resolve?.()
    },
    wait: (signal, timeoutMs) =>
      new Promise<boolean>((settle) => {
        if (signal.aborted) {
          settle(false)
          return
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (value: boolean): void => {
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          resolve = undefined
          settle(value)
        }
        const onAbort = (): void => done(false)
        if (pending) {
          pending = false
          done(true)
          return
        }
        resolve = () => {
          pending = false
          done(true)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        if (timeoutMs > 0) timer = setTimeout(() => done(true), timeoutMs)
      }),
  }
}
