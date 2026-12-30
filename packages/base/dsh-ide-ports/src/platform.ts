/**
 * 采集器的平台选择（纯决策，可按平台单测）。
 *
 * POSIX 用票 02 的 lsof/ps 采集器；Windows 没有 lsof，用 netstat + CIM 采集器
 * （D3/D11）。两个实现暴露同一个 `{ ok, ports }` 契约，调用方不感知平台。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createPosixPortCollector, type PortCollector, type PortCollectorOptions } from './collector.js'
import { createWindowsPortCollector } from './windows.js'

/**
 * 按平台挑采集器。
 * @param ctx - 宿主上下文（需要 `subprocess`，缺席时 collect 返回 `ok: false`）。
 * @param options - 超时与日志。
 * @param platform - 平台（缺省当前宿主；测试可显式传）。
 * @returns 对应平台的采集器。
 */
export function createPortCollector(
  ctx: Context,
  options: PortCollectorOptions = {},
  platform: NodeJS.Platform = process.platform,
): PortCollector {
  return platform === 'win32' ? createWindowsPortCollector(ctx, options) : createPosixPortCollector(ctx, options)
}
