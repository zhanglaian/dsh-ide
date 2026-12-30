/**
 * 「一次位置请求的结果 → 打开」的**唯一分派**：空 / 单 / 多。
 *
 * 三个入口（工作区文件的 `navigate`、提供者文档的 `documentLocate`、类源码的
 * `class-navigate`）过去各写一份：
 *
 * ```
 * 0 条 → 各入口自己的降级（空态文案 / 老宿主目标 / jdt 类目标）
 * 1 条 → 压历史栈 + 打开；打不开给可读提示
 * N 条 → 位置选择列表，选中后同一条打开路径
 * ```
 *
 * 单/多两条完全同形，重复三次后只要有一处忘了 `pushEditorPosition` 或忘了
 * `unsupported` 提示，行为就会在"从点击进来"和"从列表进来"之间分叉。这里只抽
 * **同形的部分**；空态仍归各入口（它们的降级理由真的不同）。
 *
 * 打开本身仍走 `open-location` 的唯一解析：位置是工作区路径、提供者文档还是
 * "没人认领"，由 `planLocationOpen` 决定，本模块不认 scheme。
 */
import type { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import type { LocatePlan, LocationChoice } from './location-choice.js'
import { locationChooserOpenerOf } from './location-chooser-opener.js'
import { showEditorNotice } from './notice.js'
import { openableLocationOf, performLocationOpen, planLocationOpen } from './open-location.js'

/** 分派输入。 */
export interface LocateDispatchInput {
  /** 编辑器（打开前压历史、提示都挂它）。 */
  readonly view: EditorView
  /** 当前会话。 */
  readonly sessionId: string
  /** `planLocateResponse` 的计划（已是 1-based 行）。 */
  readonly plan: LocatePlan
  /** 打开前（各入口唯一的差异：压历史栈）。 */
  readonly beforeOpen: () => void
  /** 列表为空时怎么办（空态文案 / 老宿主目标 / jdt 类目标，各入口不同）。 */
  readonly onEmpty: () => void
  /** 单结果直接打开之后（目前只有「声明降级成定义」的提示）。 */
  readonly afterOpen?: () => void
}

/**
 * 按结果条数分派：空 → `onEmpty`；单 → 直接打开；多 → 选择列表。
 *
 * @param input - 见 {@link LocateDispatchInput}。
 */
export function dispatchLocatePlan(input: LocateDispatchInput): void {
  const { view, sessionId, plan } = input
  if (plan.choices.length === 0) {
    input.onEmpty()
    return
  }
  const first = plan.choices[0]
  if (first === undefined) return
  const open = (choice: LocationChoice): void => {
    // 先解析再压历史栈：打不开的目标不该在 `Alt+←` 里留下一格。
    const plan = planLocationOpen(openableLocationOf(choice))
    if (plan.kind === 'unsupported') {
      showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: choice.uri }))
      return
    }
    input.beforeOpen()
    performLocationOpen(sessionId, plan)
  }
  if (plan.choices.length === 1) {
    open(first)
    input.afterOpen?.()
    return
  }
  locationChooserOpenerOf()({
    view,
    title: t(plan.titleKey),
    hint: t('symbol.locationsHint'),
    choices: plan.choices,
    onSelect: open,
  })
}
