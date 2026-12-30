/**
 * `dsh-ide-picker` 组件的配置。
 *
 * 纯宿主包（没有客户端半），配置只有"开关"与"日志级别"两类部署决策：
 * 挂哪个后端、什么时候等、等多久都由契约固定，不做成配置项
 * （避免每个 profile 一套行为，出问题时没人能复现）。
 *
 * 写法与其它组件包一致：手写 interface + `z<T>`（schemastery 没有 `z.infer`）。
 */
import z from '@deepseek-ai/schemastery'

/** 生效配置。 */
export interface PickerConfig {
  /** 本组件是否加载。关掉 = 不挂 browse 后端，目录选择交给平台自己的实现。 */
  readonly enabled: boolean
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
}

/** 配置 schema。 */
export const Config: z<PickerConfig> = z.object({
  enabled: z.boolean().default(true),
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
})
