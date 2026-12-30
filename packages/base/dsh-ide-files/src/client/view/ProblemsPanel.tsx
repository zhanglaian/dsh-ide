/**
 * 底部工作台的「Problems」页（票 19 / D-B5-4）：诊断列表，点击跳到对应行。
 *
 * ## 边界（票 04 起语言无关）
 *
 * - 诊断只来自两路：语言服务通过 `textDocument/publishDiagnostics` 推送的实时
 *   诊断（只覆盖编辑器打开并同步过的文档，关文档即清），以及最近一次运行/构建
 *   启动失败携带的诊断（宿主 overlay）。两路在宿主端合并去重后由 runs 的
 *   `languageServiceDiagnostics` 出口给出；runs 没装 / 没有语言服务时安静降级为
 *   空态，**不报错**；
 * - 面板只**读**诊断，读的是会话级诊断 store（`editor/diagnostics-store.ts`）：
 *   编辑器内联标注与这里共用同一份快照、同一个 3s 轮询。面板不提供触发检查或
 *   手动刷新的入口；
 * - 点击一行 = 打开文件并定位（走 files 自己的 `openAt`，与断点/调用栈同一套）。
 *   Java 的 `path/line/character` 映射与 0.6 逐字段相同。
 *
 * ## 为什么挂在底部工作台
 *
 * 用户要求（对齐 IDEA 的 Problems 工具窗）：诊断是**跨文件的全局视图**，和终端 /
 * 输出 / Services 一样属于"一直开着"的控制台，而不是右栏开发面板里的一页。面板
 * 本身不搬家，只换挂载点 —— 同一份会话级诊断 store（见 `index.tsx` 的 ⑤a-3）。
 */
import { useState, type ReactNode } from 'react'
import { t } from '../locale/index.js'
import { openAt } from './nav.js'
import {
  diagnosticSourceIsActive,
  diagnosticSourceOf,
  filterDiagnosticsBySources,
  pruneDiagnosticSourceSelection,
  summarizeDiagnosticSources,
  toggleDiagnosticSource,
  UNATTRIBUTED_DIAGNOSTIC_SOURCE,
  type DiagnosticSourceSelection,
} from '../editor/diagnostic-sources.js'
import {
  hasAnyDiagnosticsProvider,
  useEditorLanguageRevision,
  type EditorLanguageDiagnostic,
} from '../editor/editor-language.js'
import {
  countDiagnosticSeverities,
  useDiagnosticsSummary,
  useSessionDiagnostics,
} from '../editor/diagnostics-store.js'

/** 面板 props（底部工作台按会话注入）。 */
export interface ProblemsPanelProps {
  readonly sessionId: string
}

/** 严重级 → 显示名与样式的后缀。 */
const SEVERITY_LABEL: Record<EditorLanguageDiagnostic['severity'], string> = {
  error: 'E',
  warning: 'W',
  info: 'I',
  hint: 'H',
}

/**
 * 按文件分组（文件内按行号升序；文件按路径排序）—— 同一文件的诊断聚在一起才好"逐个修"。
 *
 * @param diagnostics - 诊断（任意顺序）。
 * @returns `[path, diagnostics][]`。
 */
export function groupDiagnostics(
  diagnostics: readonly EditorLanguageDiagnostic[],
): readonly (readonly [string, readonly EditorLanguageDiagnostic[]])[] {
  const groups = new Map<string, EditorLanguageDiagnostic[]>()
  for (const item of diagnostics) {
    const list = groups.get(item.path)
    if (list === undefined) groups.set(item.path, [item])
    else list.push(item)
  }
  return [...groups.entries()]
    .map(([path, items]) => [path, [...items].sort((left, right) => left.line - right.line)] as const)
    .sort((left, right) => left[0].localeCompare(right[0]))
}

/**
 * 头部计数（只数 error / warning；info/hint 不噪音）。
 *
 * 聚合走 store 的 {@link countDiagnosticSeverities}（唯一实现），这里只挑头部
 * 需要的两个字段 —— 别在展示层再写一遍 `filter(...)`。
 * @param diagnostics - 诊断。
 * @returns 计数。
 */
export function countBySeverity(diagnostics: readonly EditorLanguageDiagnostic[]): { readonly error: number; readonly warning: number } {
  const counts = countDiagnosticSeverities(diagnostics)
  return { error: counts.error, warning: counts.warning }
}

/**
 * Problems 面板。
 * @param props - 见 {@link ProblemsPanelProps}。
 * @returns 列表 / 空态。
 */
export function ProblemsPanel({ sessionId }: ProblemsPanelProps): ReactNode {
  // 订阅语言表 / provider 目录修订号：能力就绪后重算「不可用」空态。
  useEditorLanguageRevision()
  const diagnosticsAvailable = hasAnyDiagnosticsProvider()
  /*
   * 票 04：诊断读会话级 store（与编辑器内联标注同一份快照、同一个 3s 轮询）。
   * 这里只是订阅者之一 —— 打开 Problems 不开第二张表，关掉面板也不会停掉编辑器
   * 那一份（store 按订阅者数起停）。store 已合并 v1/runs 与 v2 聚合诊断。
   */
  const diagnostics = useSessionDiagnostics(sessionId)
  const summary = useDiagnosticsSummary(sessionId)
  /** 来源筛选：'all' = 全部；否则是选中的 providerId / 无来源 id 列表。 */
  const [selection, setSelection] = useState<DiagnosticSourceSelection>('all')
  const sources = summarizeDiagnosticSources(diagnostics)
  /*
   * 来源集合可能随桥 / 语言 / 文件变化；之前选中的来源若全部消失，退回全部，
   * 避免用户卡在一个空列表上（旧选择留在 state 里，等该来源回来仍生效）。
   */
  const activeSelection = pruneDiagnosticSourceSelection(
    selection,
    sources.map((source) => source.id),
  )
  const visible = filterDiagnosticsBySources(diagnostics, activeSelection)
  const files = groupDiagnostics(visible)
  const counts = countBySeverity(visible)
  const loaded = summary.loaded
  const countText = t('problems.count', { errors: String(counts.error), warnings: String(counts.warning) })

  return (
    <div className="dsh-files-problems" data-problems="">
      <div className="dsh-files-problems-head">
        <div className="dsh-files-problems-summary">
          <span className="dsh-files-problems-title">{t('tab.problems')}</span>
          <span className="dsh-files-problems-count" data-problems-count title={countText}>
            {countText}
          </span>
        </div>
      </div>
      {sources.length > 0 ? (
        <div
          className="dsh-files-problems-filters"
          role="group"
          aria-label={t('problems.sources.filter')}
          data-problems-source-filters=""
        >
          <button
            type="button"
            className={`dsh-files-problems-filter${activeSelection === 'all' ? ' is-active' : ''}`}
            aria-pressed={activeSelection === 'all'}
            data-problems-source-filter="all"
            onClick={() => {
              setSelection('all')
            }}
          >
            {t('problems.sources.all')}
          </button>
          {sources.map((source) => {
            const label = source.unattributed ? t('problems.sources.unattributed') : source.id
            const active = diagnosticSourceIsActive(activeSelection, source.id)
            return (
              <button
                key={source.id}
                type="button"
                className={`dsh-files-problems-filter${active ? ' is-active' : ''}`}
                aria-pressed={active}
                data-problems-source-filter={source.unattributed ? 'unattributed' : source.id}
                title={source.unattributed ? undefined : source.id}
                onClick={() => {
                  setSelection(toggleDiagnosticSource(activeSelection, source.id))
                }}
              >
                <span className="dsh-files-problems-filter-label">{label}</span>
                <span className="dsh-files-problems-filter-count">{source.count}</span>
              </button>
            )
          })}
        </div>
      ) : null}
      {!diagnosticsAvailable && diagnostics.length === 0 && !loaded ? (
        <p className="dsh-files-problems-empty">{t('problems.noService')}</p>
      ) : diagnostics.length === 0 ? (
        <p className="dsh-files-problems-empty">{loaded ? t('problems.empty') : t('problems.loading')}</p>
      ) : visible.length === 0 ? (
        <p className="dsh-files-problems-empty">{t('problems.sources.empty')}</p>
      ) : (
        <div className="dsh-files-problems-list" role="list">
          {files.map(([path, items]) => (
            <div className="dsh-files-problems-file" key={path}>
              <div className="dsh-files-problems-file-name" title={path}>
                {path}
              </div>
              {items.map((item, index) => {
                const providerId = diagnosticSourceOf(item)
                const sourceLabel = item.source ?? (providerId === UNATTRIBUTED_DIAGNOSTIC_SOURCE ? undefined : providerId)
                return (
                  <button
                    key={`${item.line}:${String(item.character)}:${String(index)}`}
                    type="button"
                    role="listitem"
                    className={`dsh-files-problems-item is-${item.severity}`}
                    data-problems-source={providerId === UNATTRIBUTED_DIAGNOSTIC_SOURCE ? 'unattributed' : providerId}
                    title={`${item.message}${sourceLabel === undefined ? '' : ` (${sourceLabel})`}`}
                    onClick={() => openAt(sessionId, item.path, item.line + 1)}
                  >
                    <span className="dsh-files-problems-severity" aria-hidden="true">
                      {SEVERITY_LABEL[item.severity]}
                    </span>
                    <span className="dsh-files-problems-message">{item.message}</span>
                    {item.providerId === undefined ? null : (
                      <span className="dsh-files-problems-source" title={item.providerId}>
                        {item.providerId}
                      </span>
                    )}
                    <span className="dsh-files-problems-line">
                      {item.line + 1}:{item.character + 1}
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
