/**
 * Git 节（提交信息）的面板正文：AI 提交信息编辑器（票 06）。
 *
 * ## 只读 loader 配置不在这块面板里
 *
 * Domain-first 之后 Git 域有两节（spec.md:179）：提交信息（order 10）与只读配置
 * （order 90），各自一块 `ide.config.panel`（id = 节 id）。只读网格是
 * `GitLoaderConfigPanel`，由 `index.tsx` 注册到 `git.config` 节下面 —— 这里只留
 * 提交信息编辑器，避免一节里塞两件事、也避免同一块面板承担两个节的内容。
 *
 * ## SSR / 测试
 *
 * 编辑器数据可预载（`initial`），SSR 里 effect 不跑也能渲染出完整正文；生产环境
 * 不传，异步读。
 */
import type { ReactNode } from 'react'
import { CommitMessageSettingsPanel, type CommitMessageSettingsPanelProps } from './commit-message-settings.js'

/** Git 提交信息节面板的 props（全部可选：生产环境由槽框架无参渲染）。 */
export interface GitGroupPanelProps {
  /** AI 编辑器的预载数据（SSR / 测试）。 */
  readonly initial?: CommitMessageSettingsPanelProps['initial']
}

/**
 * Git 提交信息节的面板。
 *
 * @param props - 编辑器的预载数据（只有测试 / SSR 传）。
 * @returns 提交信息编辑器。
 */
export function GitGroupPanel({ initial }: GitGroupPanelProps = {}): ReactNode {
  return <CommitMessageSettingsPanel initial={initial} />
}
