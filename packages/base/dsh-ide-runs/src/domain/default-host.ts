/** 纯函数入口 / 单测用的默认运行领域视图（只含 core 模板与策略）。 */
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { RunDomainRegistry } from './run-domain.js'
import { RunDomainHost } from './run-host.js'

let fallbackDomain: RunDomainRegistry | undefined
let fallbackAnchors: RunAnchorRegistry | undefined
let fallbackHost: RunDomainHost | undefined

/** @returns 默认领域注册表（core 播种）。 */
export function defaultRunDomain(): RunDomainRegistry {
  fallbackDomain ??= new RunDomainRegistry()
  return fallbackDomain
}

/** @returns 默认锚点注册表（空）。 */
export function defaultRunAnchors(): RunAnchorRegistry {
  fallbackAnchors ??= new RunAnchorRegistry()
  return fallbackAnchors
}

/** @returns 只含 core 的查找面。 */
export function defaultRunDomainHost(): RunDomainHost {
  fallbackHost ??= new RunDomainHost({ domain: defaultRunDomain(), anchors: defaultRunAnchors() })
  return fallbackHost
}
