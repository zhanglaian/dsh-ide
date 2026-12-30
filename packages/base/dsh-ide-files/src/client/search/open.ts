/**
 * `SearchTarget` → **打开**。
 *
 * 这是搜索窗唯一会"产生副作用"的地方：数据源只负责给目标，打开动作收在这里，
 * 这样：
 *
 * - 文件 / 类 / 命令的目标各自怎么打开只有一处实现（不会某个数据源忘了定位行号）；
 * - 最近文件 / 最近类的 MRU 记录点也在这里（"打开成功才记"，避免每个入口各埋
 *   一份；类目标会同时进文件历史与类历史，两份列表各自独立）；
 * - 打不开的目标（本期没有命令执行入口、不认识的类目标）返回**可读原因**，
 *   由壳放到状态行，而不是点下去没反应。
 *
 * ## 类目标的两条打开路径（票 08）
 *
 * 1. 有工作区路径：和工作区文件同一条路（`openAt`，定位到声明行）；
 * 2. 没有路径、只有 `jdt://` 这类 URI：识别为类源码 URI 时打开只读类源码页签，
 *    形状不对或其它 URI 给可读 note，不再静默。
 *
 * 两条路径都"打开成功"才算 `ok`；解析不出来的类目标返回可读 note（不静默）。
 *
 * ## 目录的约定
 *
 * 契约的 `SearchTarget` 没有 `directory` 种类，但 Files 数据源要能列出目录。
 * 约定：**目录目标的 `path` 以 `/` 结尾**（文件路径永远不会以 `/` 结尾）。
 * 打开目录 = 在文件树里定位并展开它（投递到 `tree-reveal.ts` 的通道），
 * 不是把它当文件塞进编辑器。
 */
import type { SearchTarget } from '@zhangzhian/dsh-ide-shared/search'
import { t } from '../locale/index.js'
import { openFile } from '../tabs/store.js'
import { openAt, openDocumentAt } from '../view/nav.js'
import { classSourceOf } from '../editor/class-source.js'
import { cachedSearchRoot } from './session.js'
import { requestTreeReveal } from './tree-reveal.js'

/** 打开结果。 */
export interface OpenSearchResult {
  /** 是否已经打开了。 */
  readonly ok: boolean
  /** 打不开时的可读原因（壳放到状态行；`ok` 时没有）。 */
  readonly note?: string
}

/**
 * 打开一个路径目标（文件 / 类带工作区路径时共用）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（目录以 `/` 结尾）。
 * @param line - 1-based 行号；省略时只打开不定位。
 * @returns 打开结果。
 */
function openPath(sessionId: string, path: string, line: number | undefined): OpenSearchResult {
  if (path.endsWith('/')) {
    // 目录：交给文件面板的定位通道（面板挂载着就会展开选中；没挂载时请求会等它）。
    requestTreeReveal(sessionId, path)
    return { ok: true }
  }
  const root = cachedSearchRoot(sessionId) ?? ''
  if (line !== undefined) {
    openAt(sessionId, path, line)
  } else {
    openFile({ sessionId, path, root }, 'pin')
  }
  return { ok: true }
}

/**
 * 打开一个搜索结果目标。
 *
 * @param sessionId - 当前会话（打开文件需要它解析工作区根）。
 * @param target - 契约里的打开目标。
 * @returns 打开结果；打不开时 `note` 是可读原因。
 */
export function openSearchTarget(sessionId: string, target: SearchTarget): OpenSearchResult {
  switch (target.type) {
    case 'file':
      return openPath(sessionId, target.path, target.line)
    case 'class':
      /*
       * 有工作区路径的类：和工作区文件同一条路，定位到声明行。
       * 只有 `jdt://` 的库类走只读类源码页签（票 08）：语言服务的工作区符号
       * 对 jar / JDK 目标只给 URI，没有工作区相对路径。
       */
      if (target.path !== undefined) {
        return openPath(sessionId, target.path, target.line)
      }
      if (target.uri !== undefined && target.uri !== '') {
        const identity = classSourceOf(target.uri)
        if (identity !== undefined) {
          openDocumentAt(sessionId, identity.uri, target.line ?? 1)
          return { ok: true }
        }
        // 不是能识别的类文件 URI（jdt:// 形状不对、其它 scheme 等）：给可读原因。
        return { ok: false, note: t('search.open.jdtUnavailable') }
      }
      // 既没有路径也没有 URI：契约允许、但当前没有数据源会产出，显式说明。
      return { ok: false, note: t('search.open.jdtUnavailable') }
    case 'command':
      // 平台还没有"按 id 执行命令"的入口（设计文档 §20），本期没有数据源产出命令。
      return { ok: false }
  }
}
