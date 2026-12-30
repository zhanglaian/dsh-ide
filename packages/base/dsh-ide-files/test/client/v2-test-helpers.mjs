// v2 客户端测试的小工具（不是测试文件：`test/client/*.test.mjs` 才会被 Node 当测试跑）。

/** 内存存储（PreferenceStorage 形状）。 */
export function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
    removeItem(key) {
      data.delete(key)
    },
  }
}

/** 一个可从外部 resolve / reject 的 Promise。 */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 等若干轮微任务（async 假桥 / 控制器在微任务里落地）。 */
export async function flushMicrotasks(rounds = 24) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

/** 等真实定时器（用于小 debounce / 超时测试）。 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 记录请求的假 v2 Feature 桥。
 *
 * @param handler - 收到请求参数，返回 FeatureResult | undefined（可以是 Promise）。
 * @returns `{ bridge, calls }`。
 */
export function fakeBridge(handler) {
  const calls = []
  const bridge = {
    async requestFeature(params) {
      calls.push(params)
      return await handler(params, calls.length)
    },
  }
  return { bridge, calls }
}

/** 直线上报的文本替换 range 构造器。 */
export function range(sl, sc, el, ec) {
  return { start: { line: sl, character: sc }, end: { line: el, character: ec } }
}
