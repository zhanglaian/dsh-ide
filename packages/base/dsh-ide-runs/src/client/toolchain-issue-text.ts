/**
 * **工具链缺口的界面文案**（票 01）：把宿主的 `ToolchainIssue` 拼成一行本地化
 * 原因 + 一个入口按钮的文案。
 *
 * 宿主只给 code 与参数（`expected` / `found`），人话归客户端 —— 这样同一份缺口
 * 在 8 种语言下都对，宿主日志与 AI 读的是英文 `reason`。
 */
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import type { RunsLocaleKey } from './locale/index.js'

/** 这个 `t` 的最小形状（只用到无参/带参两种）。 */
type Translate = (key: RunsLocaleKey, params?: Record<string, unknown>) => string

/**
 * 工具链种类 → 展示名（`jdk` → `JDK`，`maven` → `Maven`，其它按首字母大写）。
 * @param kind - 规格声明的 kind。
 * @returns 展示名。
 */
export function toolchainDisplayName(kind: string): string {
  if (kind === 'jdk') return 'JDK'
  if (kind === 'node') return 'Node'
  if (kind.length === 0) return kind
  return kind[0].toUpperCase() + kind.slice(1)
}

/**
 * 一行可读原因。
 * @param issue - 宿主给的缺口。
 * @param t - 本包翻译函数。
 * @returns 本地化的一句话。
 */
export function toolchainIssueTextOf(issue: ToolchainIssue, t: Translate): string {
  const name = toolchainDisplayName(issue.kind)
  if (issue.code === 'toolchain.missing') {
    return issue.expected === undefined
      ? t('live.issueMissing', { p1: name })
      : t('live.issueMissingRequired', { p1: name, p2: issue.expected })
  }
  if (issue.code === 'toolchain.pathInvalid') {
    return t('live.issuePathInvalid', { p1: name, p2: issue.found ?? '' })
  }
  return t('live.issueVersionTooLow', { p1: name, p2: issue.expected ?? '', p3: issue.found ?? '' })
}

/**
 * 入口按钮的文案。
 * @param t - 本包翻译函数。
 * @returns 按钮文本。
 */
export function openSettingsLabel(t: Translate): string {
  return t('live.openEnvironmentSettings')
}

/**
 * 跨 bundle 打开设置里对应的那一页（与工作台/设置外壳约定的事件名一致）。
 * @param issue - 缺口（带 `fix`）。
 */
export function openToolchainSettings(issue: ToolchainIssue): void {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(
      new CustomEvent('dsh-devtools:open-settings-tab', {
        detail: {
          tabId: issue.fix.section,
          ...(issue.fix.target === undefined ? {} : { targetId: issue.fix.target }),
        },
      }),
    )
  } catch {
    // 事件面不可用（SSR / 测试桩）不能把「点一下」变成异常。
  }
}
