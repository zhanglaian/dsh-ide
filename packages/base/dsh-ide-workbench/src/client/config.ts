/**
 * 工作台面板几何的浏览器侧配置读取。
 *
 * ## 为什么不能直接读 `config.height`
 *
 * DSH 0.2.2-rc.3 起，浏览器插件 `apply(ctx, config)` 拿到的是 **SyncedConfig**
 * 代理：每个字段都是 `{ get() }` 引用，而不是裸值；Host 侧只有声明
 * `.volatile()` 的字段才会同步过来。把引用直接交给 `Math.round()` 会得到
 * `NaN`，最终把 `NaNpx` 写进面板高度。非法高度让 `height` 退化为 `auto`，
 * 日志一长就把面板撑到视口之外，连页签条 / 关闭按钮都看不见。
 *
 * 这里同时接受引用和裸数字，空对象 / 缺字段 / 非法值一律回退到安全默认值。
 */
import type { ConfigRef } from '../config-ref.js'

/** 面板几何的运行时默认值。 */
export interface WorkbenchRuntimeDefaults {
  /** 面板高度（像素）。 */
  readonly height: number
  /** 面板高度下限（像素）。 */
  readonly minHeight: number
  /** 会话列至少保留的高度（像素）。 */
  readonly conversationMinHeight: number
}

/** 默认值；与 `styles.ts` 的 CSS 兜底保持一致。 */
export const WORKBENCH_DEFAULTS: WorkbenchRuntimeDefaults = {
  height: 260,
  minHeight: 120,
  conversationMinHeight: 280,
}

/**
 * 判断一个值是不是 DSH 的配置引用。
 *
 * @param value - 任意值。
 * @returns 带 `get()` 的引用时为 `true`。
 */
function isConfigRef(value: unknown): value is ConfigRef<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  )
}

/**
 * 从引用 / 裸值里取有限数字；其余情况返回 undefined。
 *
 * @param value - 配置字段。
 * @returns 有限数字，或 undefined。
 */
function finiteNumberOf(value: unknown): number | undefined {
  const raw = isConfigRef(value) ? value.get() : value
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

/**
 * 读取 Host 同步下来的面板几何配置。
 *
 * @param config - 浏览器半 `apply()` 收到的 SyncedConfig（或其他形状）。
 * @returns 三个保证有限的运行时值。
 */
export function readWorkbenchDefaults(config?: unknown): WorkbenchRuntimeDefaults {
  const source =
    typeof config === 'object' && config !== null
      ? (config as Record<string, unknown>)
      : {}
  return {
    // `height` 是早期客户端测试 / 旧裸对象用的别名；生产配置键是 defaultHeight。
    height:
      finiteNumberOf(source['defaultHeight']) ??
      finiteNumberOf(source['height']) ??
      WORKBENCH_DEFAULTS.height,
    minHeight: finiteNumberOf(source['minHeight']) ?? WORKBENCH_DEFAULTS.minHeight,
    conversationMinHeight:
      finiteNumberOf(source['conversationMinHeight']) ??
      WORKBENCH_DEFAULTS.conversationMinHeight,
  }
}
