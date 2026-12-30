/**
 * `dsh-ide-ports` 组件的配置。
 *
 * 纯宿主包（没有客户端半），所以配置只有"开关"与"日志级别"这两类部署决策；
 * 端口策略本身由契约固定，不做成配置项（避免每个 profile 一套行为）。
 *
 * 写法与其它组件包一致：手写 interface + `z<T>`（schemastery 没有 `z.infer`）。
 */
import z from '@deepseek-ai/schemastery'

/** 生效配置。 */
export interface PortsConfig {
  /** 本组件是否加载。关掉 = 路由与终端侦测都不挂（客户端表现为"注册表不可用"）。 */
  readonly enabled: boolean
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
}

/** 配置 schema。 */
export const Config: z<PortsConfig> = z.object({
  enabled: z.boolean().default(true),
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
})
