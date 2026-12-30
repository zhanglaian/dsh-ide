/**
 * 热更新失败原因的**唯一解析出口**（会话工具栏 / 该实例控制台那一行共用）。
 *
 * ## 为什么单独抽
 *
 * `services-actions.ts`（工具栏的失败原因）与 `dev-feedback.ts`（该实例输出里的
 * 失败行）以前各写一套取原因的规则，而且顺序相反：一边先看 `lastReload.reason`、
 * 另一边先看 `dev.message`。同一次失败因此在工具栏和控制台各说一句不同的话。
 * 现在两边都调这里，只保留**一条**优先级：
 *
 * 1. `lastReload` 是 `failed`：有稳定分类 code → 本地化模板；没有 code → 宿主
 *    给的英文原因（兼容旧宿主 / 没有分类的失败，例如等 "Started" 超时）；
 * 2. `dev.message`（当前阶段说明）；
 * 3. 通用兜底「原因未知」。
 *
 * ## 不解析宿主文案
 *
 * 宿主诊断统一是英文；分类只认稳定 code（`DevReloadState.code` /
 * `DevWarning.code`）。code 不认识就原样展示宿主文案 —— 旧宿主、未来新增分类
 * 都不会露出空字符串。分类带宿主表达不了的细节时（哪个模块错配、JVM 原文、
 * helper 输出），把宿主文案附在本地化原因后面，排查不用去翻宿主日志。
 */
import type { DevState, DevWarning } from '../contract.js'
import { DEV_CAUSE_CODES, DEV_CAUSE_KEYS, devT, type DevCauseCode } from './dev-text.js'

/** 认识的分类 code 集合（宿主 code 是任意字符串，先收窄再查表）。 */
const CAUSE_CODES: ReadonlySet<string> = new Set(DEV_CAUSE_CODES)

/**
 * 把宿主给的稳定 code 收窄成客户端认识的失败分类。
 *
 * 同时接受两种写法：
 * - `DevReloadState.code`：分类原值（`vm-rejected` / `not-hot-swappable`…）；
 * - `DevWarning.code`：`hot-reload-<分类>`（`hot-reload-resource-needs-restart`
 *   去掉前缀后正好是 `resource-needs-restart`）。
 *
 * @param code - 宿主的稳定 code（可能 undefined / 空串 / 未来新增值）。
 * @returns 认识的分类；不认识时为 undefined（调用方退回宿主文案）。
 */
export function devCauseOf(code: string | undefined): DevCauseCode | undefined {
  const raw = code?.trim() ?? ''
  if (raw === '') return undefined
  const direct = raw.startsWith('hot-reload-') ? raw.slice('hot-reload-'.length) : raw
  return CAUSE_CODES.has(direct) ? (direct as DevCauseCode) : undefined
}

/**
 * 哪些分类的宿主文案含本地化模板表达不了的**细节**。
 *
 * - `module-mismatch`：只有宿主写了「编译的是 A、跑的是 B」两个模块名；
 * - `class-not-loaded`：只有宿主写了没加载的类数与类名；
 * - `vm-rejected` / `jdwp-unreachable` / `helper-failed`：只有宿主带 JVM 异常
 *   原文、连接错误、helper 的 stderr 尾巴 —— 排查时要看。
 *
 * `not-hot-swappable` / `resource-needs-restart` / `devtools-missing` 的宿主文案
 * 只是同一件事的英文复述，附上反而重复。
 */
const CAUSES_WITH_HOST_DETAIL: ReadonlySet<DevCauseCode> = new Set([
  'vm-rejected',
  'class-not-loaded',
  'module-mismatch',
  'jdwp-unreachable',
  'helper-failed',
])

/**
 * 一个已知分类的本地化原因。
 *
 * @param cause - 分类（{@link devCauseOf} 收窄后的值）。
 * @param hostDetail - 宿主给的英文诊断（可省略；只在分类带细节时附上）。
 * @returns 当前语言的一句话。
 */
export function devCauseTextOf(cause: DevCauseCode, hostDetail?: string): string {
  const text = devT(DEV_CAUSE_KEYS[cause])
  const detail = hostDetail?.trim() ?? ''
  if (detail === '' || !CAUSES_WITH_HOST_DETAIL.has(cause)) return text
  return `${text} ${devT('services.dev.causeDetail', { p1: detail })}`
}

/**
 * 一条 warning 的显示文案：认识的 code → 本地化分类（必要时附宿主细节），
 * 否则原样用宿主英文文案。
 *
 * @param warning - dev 快照里的 warning。
 * @returns 一句人话。
 */
export function devWarningTextOf(warning: DevWarning): string {
  const cause = devCauseOf(warning.code)
  return cause === undefined ? warning.message : devCauseTextOf(cause, warning.message)
}

/**
 * 一次失败的原因（工具栏 / 控制台**同一个**出口）。
 *
 * 优先级见文件头；`phase` 不一定是 `failed`，任何快照都安全（找不到原因时给兜底）。
 *
 * @param dev - dev 快照。
 * @returns 一句人话（不会空着）。
 */
export function devFailureReasonOf(dev: DevState): string {
  const reload = dev.lastReload
  if (reload !== undefined && reload.kind === 'failed') {
    const cause = devCauseOf(reload.code)
    if (cause !== undefined) return devCauseTextOf(cause, reload.reason)
    const reason = reload.reason?.trim() ?? ''
    if (reason !== '') return reason
  }
  const message = dev.message?.trim() ?? ''
  if (message !== '') return message
  return devT('services.dev.noReason')
}

/**
 * 一次失败在控制台里的**去重分类**。
 *
 * 同一次拒绝既有 `lastReload` 又有 warning：两条文案都本地化之后不再是同一个
 * 字符串，按原始文案相等去重会漏；所以按分类 code 压掉重复那一行。
 *
 * @param dev - dev 快照。
 * @returns 失败分类；没有 code / 没有失败记录时 undefined。
 */
export function devFailureCauseOf(dev: DevState): DevCauseCode | undefined {
  const reload = dev.lastReload
  return reload === undefined || reload.kind !== 'failed' ? undefined : devCauseOf(reload.code)
}
