/**
 * 运行配置的工具链显示（纯函数）：只展示当前模板显式声明的 kind。
 * 编辑器和顶部运行条共用同一份结果，不再把整个工作区的工具链摘要混进来。
 */
import type {
  LaunchConfig,
  RunConfigEditorView,
  WorkspaceToolchainEntry,
  WorkspaceToolchainsView,
} from '../launch/contract.js'
import { localized } from './locale/index.js'

/** 工具链显示结果。 */
export interface RunToolchainDisplay {
  /** 编辑弹窗里的完整提示。 */
  readonly text: string
  /** 运行条用的紧凑摘要。 */
  readonly compact: string
  readonly warning: boolean
}

/**
 * 从配置读出当前模板 kind 的覆盖 id。
 * @param config - 运行配置。
 * @param view - 编辑视图（工具链信息来自模板声明）。
 * @returns 工具链 id；空串 = 继承 / 没有覆盖。
 */
export function runToolchainSelectionOf(config: LaunchConfig, view: RunConfigEditorView | undefined): string {
  const kind = view?.toolchain?.kind
  if (kind === undefined) return ''
  return (config.toolchain as Readonly<Record<string, string | undefined>> | undefined)?.[kind] ?? ''
}

/**
 * 当前配置实际使用的工具链（或缺失 / 无效原因）。
 * @param view - 编辑器视图；没有 toolchain 信息时返回 undefined。
 * @param toolchains - 工作区工具链视图；未加载时返回 undefined。
 * @param selectedId - 本条配置单独指定的工具链 id；空串 = 继承。
 * @returns 显示结果。
 */
export function runToolchainDisplayOf(
  view: RunConfigEditorView | undefined,
  toolchains: WorkspaceToolchainsView | undefined,
  selectedId: string,
): RunToolchainDisplay | undefined {
  const info = view?.toolchain
  if (info === undefined || toolchains === undefined) return undefined
  const entries = toolchains.entries.filter((entry) => entry.kind === info.kind)
  const versionOf = (entry: WorkspaceToolchainEntry): string =>
    `${info.label}${entry.version === undefined || entry.version === '' ? '' : ` ${entry.version}`}`

  if (selectedId !== '') {
    const selected = entries.find((entry) => entry.id === selectedId)
    if (selected === undefined) {
      const summary = `${info.label} ${localized({ zh: '工具链不可用', en: 'toolchain unavailable' })}`
      return {
        text: localized({
          zh: `所选 ${info.label} 工具链已不可用：${selectedId}`,
          en: `The selected ${info.label} toolchain is unavailable: ${selectedId}`,
        }),
        compact: summary,
        warning: true,
      }
    }
    const summary = versionOf(selected)
    const scope = localized({ zh: '已单独指定', en: 'set for this configuration' })
    return {
      text: localized({ zh: `实际使用：${summary} · ${scope}`, en: `Using ${summary} · ${scope}` }),
      compact: `${summary} · ${scope}`,
      warning: false,
    }
  }

  const resolvedId = (toolchains.resolved as Readonly<Record<string, string | undefined>>)[info.kind]
  const effective = resolvedId === undefined ? undefined : entries.find((entry) => entry.id === resolvedId)
  if (effective === undefined) {
    return {
      text: localized({
        zh: `尚未配置 ${info.label}；可在项目配置或全局设置中选择。`,
        en: `No ${info.label} configured. Choose one in project or global settings.`,
      }),
      compact: `${info.label} ${localized({ zh: '未配置', en: 'not configured' })}`,
      warning: false,
    }
  }
  const summary = versionOf(effective)
  const scope = localized({ zh: '继承项目/全局', en: 'inherited from project/global' })
  return {
    text: localized({ zh: `实际使用：${summary} · ${scope}`, en: `Using ${summary} · ${scope}` }),
    compact: `${summary} · ${scope}`,
    warning: false,
  }
}
