/**
 * 一个打开文件的状态机：**载入 → 编辑 → 保存**。
 *
 * ## 载入时怎么决定"用哪种方式显示"
 *
 * 判定顺序（先判的赢）：
 *
 * 1. **媒体**（图片 / 音频 / 视频 / PDF）→ 走 URL 渲染，不读文本
 * 2. **HTML** → 沙箱 iframe（`caps.htmlPreview` 关掉时退回编辑器）
 * 3. **超过 `maxEditableBytes`** → 分页预览（不读进内存）
 * 4. **读得出来** → 编辑器
 * 5. **读不出来且是 `not-text`** → 二进制提示
 * 6. **其它错误** → 错误提示
 *
 * 第 4 步**必须真的读一次**才敢说"这是文本"：扩展名判断会错（一个叫
 * `foo.txt` 的 PNG 是存在的），而宿主 `read` 对非 UTF-8 会报
 * `workspace-file/not-text` —— 那是权威判定。所以这里用**读的结果**分类。
 *
 * ## 分页读
 *
 * 宿主的 `read` 是**按行分页**的（默认上限 5000 行 / 2 MiB）。这里循环读直到
 * `eof` 或累计超过 `maxEditableBytes` —— 后者保证"5 MiB 以上的文件不会把
 * 编辑器拖死"。循环次数有硬上限（40），防止后端 `eof` 标志异常时无限转。
 *
 * ## 保存 = 直接写盘（VSCode 语义）
 *
 * **保存不做版本守卫**。用户按下 `Ctrl+S` 的那一刻，编辑器里的内容就是要落盘的
 * 内容；host 用 `FORCE_WRITE` 哨兵无条件原子写入（文件不存在就重建）。
 *
 * 曾经这里有一版"载入时记下 `version` → 保存时比对 → 不一致弹
 * 「仍然覆盖 / 重新载入磁盘版本」"的冲突协议。它有三个在真机上被证明更糟的后果：
 *
 * 1. **一次 `Ctrl+S` 变两次写盘**（编辑器 keymap 与查看器各自的快捷键各发一次），
 *    第二次必然撞上第一次刚写出来的版本 → 每次保存都弹冲突条，界面上看着像
 *    "保存失败"，其实文件已经存好了。
 * 2. 冲突之后 `version` 停在旧值，之后的每一次保存都继续冲突 —— 保存这个动作
 *    永远不会恢复成"正常状态"。
 * 3. 用户在编辑时磁盘被改（AI 会话、git 操作、构建）是**常态**，每次都拦一下只会
 *    训练用户闭眼点掉对话框。
 *
 * VSCode 的行为就是直接写（它会给一条不拦路的提示，但是保存本身照做）。这里
 * 连提示也不要：保存成功只更新底部的"已保存"，失败才在正文上方给一条错误条
 * （那才需要用户处理）。磁盘上的旧改动去哪了 —— 那是版本控制的事，不是编辑器
 * 的事。
 *
 * 想主动丢弃本地改动重新读盘：工具栏的「从磁盘重新载入」（{@link DocActions.reload}），
 * 那是用户自己的动作，不是保存的副作用。
 *
 * ## 未保存草稿跨视图保留（票据 11）
 *
 * 文档的文本 / 保存态原本是组件局部 state：切到「对话」等其它内容视图时
 * `FileTabView` 卸载，未保存内容就丢了。现在每一份未保存快照按页签身份
 * （`sessionId + path + seq`）存在 `view/drafts.ts` 的进程内仓库里：
 *
 * - 切视图（卸载）**不**清草稿；同 seq 重挂时同步恢复文本 / 基线与 dirty，
 *   不再从磁盘读（磁盘新版本不会盖掉草稿）；`isPathDirty` 卸载后仍为 true，
 *   页签圆点 / 关闭确认 / Follow 的 dirty 保护照常成立；
 * - 同一页签的多个视图（分栏两栏、右栏内嵌 + 内容区页签）共享同一份草稿并
 *   实时同步；不同 seq（重新打开）或不同会话各自隔离；
 * - 保存成干净、显式 `reload`、关闭页签、重新打开换 seq、会话被淘汰或插件
 *   卸载时会清掉对应草稿；干净文件没有草稿，重挂仍从磁盘读。
 *
 * 局限：CodeMirror 的撤销栈属于挂载中的编辑器实例，跨卸载不保留（文本与
 * dirty 保留）；草稿只在内存里，刷新页面即丢失（有未保存改动时 `beforeunload`
 * 会拦截确认）。
 *
 * ## 状态字段全部显式带 `| undefined`
 *
 * `exactOptionalPropertyTypes: true` 下 `notice?: string` **不能**赋
 * `notice: undefined`，而这里到处都在"清掉一个字段"。所以可选字段一律写成
 * `T | undefined` 且**必填** —— 省掉一堆条件展开，也不会漏字段。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FORCE_WRITE,
  baseName,
  isHtml,
  isInlineMedia,
  looksTextual,
  normalizeEol,
  previewKindOf,
  type FilesCaps,
} from '../../contract.js'
import { FilesApiError, isMissing, isNotText, readTextPage, statFile, writeFile } from '../api.js'
import type { FileTarget } from '../tabs/store.js'
import { registerSaver } from './save-registry.js'
import { formatTextBeforeSave, shouldApplyFormattedSaveText } from '../editor/format-on-save.js'
import { syncV2DiagnosticsForFile } from '../editor/v2-diagnostics.js'
import {
  clearDraft,
  dirtyCount,
  getDraft,
  putDraft,
  subscribeDraftChanges,
  type DraftSnapshot,
} from './drafts.js'

export { dirtyCount, isPathDirty, subscribeDirty } from './drafts.js'

/** 一次读多少行（宿主默认上限就是 5000）。 */
const CHUNK_LINES = 5000

/** 分页读的循环次数硬上限。 */
const MAX_CHUNKS = 40

/** 怎么渲染这个文件。 */
export type DocRender =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'media' }
  | { readonly kind: 'html' }
  | { readonly kind: 'binary'; readonly bytes: number | undefined }
  | { readonly kind: 'text'; readonly paged: boolean }

/** 文档状态。 */
export interface DocState {
  readonly render: DocRender
  /** 当前文本（**一律 LF** —— host 落盘时还原行尾）。 */
  readonly text: string
  /** 最后一次已知的磁盘内容（LF）。 */
  readonly saved: string
  readonly bytes: number | undefined
  readonly dirty: boolean
  readonly saving: boolean
  /** 一次性提示（保存失败等）。 */
  readonly notice: string | undefined
  /** 最近一次保存成功的时刻（用于"已保存"闪一下）。 */
  readonly savedAt: number | undefined
  /** 磁盘上的行尾（只用于状态栏显示）。 */
  readonly eol: 'lf' | 'crlf' | undefined
}

/** 文档操作。 */
export interface DocActions {
  readonly setText: (next: string) => void
  /**
   * 保存（**无条件写盘**，见文件头）。
   *
   * 返回 `true` = 真的写成功了（或本来就没有改动要写）；`false` = 没写
   * （没载入完 / 宿主报错）。
   * 关页签的"保存并关闭"靠这个返回值决定关不关 —— 失败还照样关就是把改动丢了。
   */
  readonly save: () => Promise<boolean>
  /** 重新载入磁盘版本（丢弃本地改动）。 */
  readonly reload: () => void
  readonly dismissNotice: () => void
}

/** 初始状态。 */
const INITIAL: DocState = {
  render: { kind: 'loading' },
  text: '',
  saved: '',
  bytes: undefined,
  dirty: false,
  saving: false,
  notice: undefined,
  savedAt: undefined,
  eol: undefined,
}

/**
 * 草稿快照 → 文档状态。
 *
 * 只用于挂载时恢复**同一次打开**（session+path+seq）的未保存内容：文本、基线、
 * 行尾/字节数与 dirty 一起回来，因此不需要再从磁盘读一次（磁盘上的新版本不会
 * 覆盖草稿；想拿磁盘版本走显式「从磁盘重新载入」，那会先清草稿）。
 *
 * @param draft - 草稿快照。
 * @returns 文档状态。
 */
function stateOfDraft(draft: DraftSnapshot): DocState {
  return {
    render: draft.kind === 'html' ? { kind: 'html' } : { kind: 'text', paged: false },
    text: draft.text,
    saved: draft.saved,
    bytes: draft.bytes,
    dirty: draft.text !== draft.saved,
    saving: false,
    notice: undefined,
    savedAt: draft.savedAt,
    eol: draft.eol,
  }
}

/**
 * 文档状态 → 草稿快照；干净或不可编辑（分页/媒体/二进制）时没有草稿。
 *
 * @param state - 文档状态。
 * @returns 草稿快照或 `undefined`。
 */
function draftOfState(state: DocState): DraftSnapshot | undefined {
  if (!state.dirty) return undefined
  const kind =
    state.render.kind === 'html'
      ? 'html'
      : state.render.kind === 'text' && !state.render.paged
        ? 'text'
        : undefined
  if (kind === undefined) return undefined
  return {
    text: state.text,
    saved: state.saved,
    bytes: state.bytes,
    eol: state.eol,
    savedAt: state.savedAt,
    kind,
  }
}

/**
 * 当前渲染形态和草稿记录的形态一致吗。
 *
 * @param render - 文档状态里的渲染形态。
 * @param kind - 草稿种类。
 * @returns 一致时为 `true`。
 */
function sameDraftRender(render: DocRender, kind: 'text' | 'html'): boolean {
  if (kind === 'html') return render.kind === 'html'
  return render.kind === 'text' && !render.paged
}

/**
 * 挂载时的初始状态：有同页签草稿就直接恢复（**同步**，不闪磁盘版本）。
 *
 * @param target - 目标；`undefined` 时是空状态。
 * @returns 初始文档状态。
 */
function initialStateFor(target: FileTarget | undefined): DocState {
  if (target === undefined) return INITIAL
  const draft = getDraft(target.sessionId, target.path, target.seq)
  return draft === undefined ? INITIAL : stateOfDraft(draft)
}

/**
 * 打开一个文件的完整状态机。
 *
 * @param target - 目标；`undefined` 时状态是空的（不加载）。
 * @param caps - 生效配置（体积上限）。
 * @returns 状态与操作。
 */
export function useFileDoc(
  target: FileTarget | undefined,
  caps: FilesCaps,
): { readonly state: DocState; readonly actions: DocActions } {
  /*
   * 初始状态：同一个页签（session + path + seq）有未保存草稿时**同步**恢复它，
   * 这样切换内容视图（组件卸载重挂）回来既不会闪磁盘版本，也不会被磁盘版本覆盖。
   * 干净文件没有草稿 → 照旧从磁盘载入。
   */
  const [state, setState] = useState<DocState>(() => initialStateFor(target))
  /** 重新载入的触发器。 */
  const [generation, setGeneration] = useState(0)

  const targetSession = target?.sessionId
  const targetPath = target?.path
  const targetSeq = target?.seq

  // `save` 里要读"最新的"文本，但它不该因为文本变化就换身份（换身份会让
  // 下游的 useCallback 全部失效）。所以用 ref 取最新快照。
  // ⚠️ 必须在 `save` **之前**声明：闭包捕获的是绑定，`const` 在 TDZ 里
  //    被引用是编译错误（即使实际调用发生在初始化之后）。
  const stateRef = useRef(state)
  stateRef.current = state
  /**
   * **同步**的最新文本。
   *
   * `stateRef.current` 只在渲染时更新；`setText` 之后、React 渲染之前的那一小段
   * 窗口里它仍是旧文本。保存时格式化的竞态判定（用户在等待期间有没有继续输入）
   * 必须读这个 ref，否则可能把新输入当成「没变」而用迟到的格式化结果覆盖掉。
   */
  const latestText = useRef(state.text)
  latestText.current = state.text

  /**
   * 同步提交一份新状态：refs 立刻生效，React 随后重渲染。
   *
   * 所有状态迁移都走这里（而不是裸 `setState`）：`stateRef` 与 React state 在
   * 异步保存 / 输入交错时也要一致，否则 `setText` 用旧快照会覆盖 `saving` /
   * `notice` 这类瞬态字段。
   */
  const commit = useCallback((next: DocState) => {
    stateRef.current = next
    latestText.current = next.text
    setState(next)
  }, [])

  /**
   * 当前载入对应的 key。
   *
   * 换文件、换会话、重新载入（generation 变）都会换 key —— 一个字符串就把
   * "什么时候该重新载入"说清楚了，不需要五个依赖项。
   */
  const key =
    target === undefined
      ? ''
      : `${target.sessionId}\u0000${target.path}\u0000${String(target.seq)}\u0000${String(generation)}`

  /** 让异步载入能判断"这次还作数吗"。 */
  const activeKey = useRef(key)
  activeKey.current = key

  useEffect(() => {
    if (target === undefined) {
      commit(INITIAL)
      return
    }
    const sessionId = target.sessionId
    const path = target.path
    const seq = target.seq
    const draft = getDraft(sessionId, path, seq)
    if (draft !== undefined) {
      commit(stateOfDraft(draft))
      return
    }
    const controller = new AbortController()
    commit(INITIAL)
    /**
     * 载入过程中如果**同页签的另一个视图**刚写出了草稿，草稿优先于磁盘结果：
     * 不能把别人的未保存内容覆盖成刚读到的磁盘版本。
     */
    const applyLoaded = (updater: (previous: DocState) => DocState): void => {
      const shared = getDraft(sessionId, path, seq)
      const next = shared === undefined ? updater(stateRef.current) : stateOfDraft(shared)
      commit(next)
    }
    void load(target, caps, controller.signal, () => activeKey.current === key, applyLoaded)
    return () => {
      controller.abort()
    }
    // `key` 已经把 sessionId / path / seq / generation 都编进去了。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, caps.maxEditableBytes, caps.htmlPreview])

  /**
   * 把文档状态里的未保存改动同步进草稿仓库（或干净时清掉）。
   *
   * 只在「本视图主动改变文本 / 保存态」时调用；载入过程的 INITIAL 不能调用，
   * 否则会把同页签另一个视图刚写好的草稿误清掉。
   */
  const syncDraft = useCallback(
    (next: DocState) => {
      if (targetSession === undefined || targetPath === undefined || targetSeq === undefined) return
      const draft = draftOfState(next)
      if (draft !== undefined) {
        putDraft({ sessionId: targetSession, path: targetPath, seq: targetSeq }, draft)
        return
      }
      // 只有可编辑文档「变干净」才清草稿；非编辑态（loading/error/...）不动它。
      if (sameDraftRender(next.render, 'text') || next.render.kind === 'html') {
        clearDraft(targetSession, targetPath, targetSeq)
      }
    },
    [targetSession, targetPath, targetSeq],
  )

  /*
   * 同一页签的多个视图（分栏两栏 / 右栏内嵌 + 内容区页签）共享一份草稿：
   * 任何一个视图写入草稿，其它视图同步文本与基线，不会各存一份互相覆盖。
   *
   * 草稿被**别的视图**清掉（显式重载 / 保存成干净 / 撤销回磁盘版）时：
   * 如果本视图还认为自己 dirty，就跟着从磁盘重载一次，保持多视图一致。
   */
  useEffect(() => {
    if (targetSession === undefined || targetPath === undefined || targetSeq === undefined) return undefined
    const sessionId = targetSession
    const path = targetPath
    const seq = targetSeq
    return subscribeDraftChanges(() => {
      const draft = getDraft(sessionId, path, seq)
      if (draft === undefined) {
        if (stateRef.current.dirty) setGeneration((value) => value + 1)
        return
      }
      const current = stateRef.current
      if (
        current.dirty &&
        current.text === draft.text &&
        current.saved === draft.saved &&
        current.bytes === draft.bytes &&
        current.eol === draft.eol &&
        current.savedAt === draft.savedAt &&
        sameDraftRender(current.render, draft.kind)
      ) {
        return
      }
      const next: DocState = {
        ...current,
        render: draft.kind === 'html' ? { kind: 'html' } : { kind: 'text', paged: false },
        text: draft.text,
        saved: draft.saved,
        bytes: draft.bytes,
        eol: draft.eol,
        savedAt: draft.savedAt,
        dirty: draft.text !== draft.saved,
      }
      commit(next)
    })
  }, [targetSession, targetPath, targetSeq, commit])

  const setText = useCallback(
    (next: string) => {
      const previous = stateRef.current
      latestText.current = next
      if (previous.text === next) return
      const updated: DocState = { ...previous, text: next, dirty: next !== previous.saved }
      commit(updated)
      // 同步写草稿：在 setState 之前更新 stateRef/latestText，保证：
      // ① 本视图的草稿订阅回调看到的是同一份文本，不会自我触发；
      // ② 其它视图立刻收到更新。
      syncDraft(updated)
    },
    [syncDraft, commit],
  )

  /**
   * 正在进行的保存（`Promise` 身份，不是 boolean）—— 见 {@link save}。
   */
  const saving = useRef<Promise<boolean> | null>(null)
  /** 写盘期间又被按了一次保存：写完再补一次**最新版**。 */
  const queued = useRef(false)
  /**
   * 最后一次真的写进磁盘的文本。
   *
   * 用它（而不是 `state.dirty`）判断"还要不要再写一次"：写盘成功的 `setState`
   * 要等下一次渲染才反映到 `stateRef`，在 `await` 之后立刻读它是旧值 —— 那会让
   * 连按两次 `Ctrl+S` 变成两次一模一样的写盘。
   */
  const written = useRef('')

  // 换文件 / 重新载入：上一份的在途保存不再属于这个文档。
  useEffect(() => {
    saving.current = null
    queued.current = false
    written.current = ''
    return () => {
      saving.current = null
      queued.current = false
      written.current = ''
    }
  }, [key])

  /**
   * 把**当前**快照写一次盘。
   *
   * @returns 真的写成功（或本来就没有改动）时为 `true`。
   */
  const writeSnapshot = useCallback(async (): Promise<boolean> => {
    if (target === undefined) return false
    let snapshot = stateRef.current
    // 没有改动就是**不写盘**（VSCode 里 `Ctrl+S` 对干净文件是空操作）。
    // 也顺手让"打开即按 Ctrl+S"不再平白制造一次写：那会刷一次 Git 状态、
    // 触发下游 watcher，用户看到的是"我什么都没改，怎么一直在转"。
    if (!snapshot.dirty) return true
    commit({ ...stateRef.current, saving: true, notice: undefined })
    try {
      /*
       * Language Platform v2 保存时格式化：开关默认关闭（localStorage 键，设置页
       * 后续驱动）。打开后先请求 `formatting`；成功且用户在等待期间**没有继续
       * 输入**时，把格式化结果写回文档状态（编辑器随 props.value 同步）并作为
       * 即将落盘的文本。失败 / 超时 / 无 provider / 无桥 / 语言未知都保留原文，
       * 继续走原保存 —— 格式化永远不能把保存变成失败或阻塞。
       *
         * 竞态：请求返回时若 `latestText.current !== snapshot.text`（同步最新
         * 文本，不受 React 渲染时机影响），说明用户在等待期间又敲了字；丢弃
         * 这次格式化结果，按原快照写盘并让 dirty 保持为真（现有保存语义：写
         * 进去的是发起保存时那一刻的文本）。
       */
      try {
        const formatted = await formatTextBeforeSave(
          target.sessionId,
          target.path,
          snapshot.text,
        )
        if (shouldApplyFormattedSaveText(snapshot.text, formatted, latestText.current)) {
          snapshot = { ...snapshot, text: formatted.text }
          latestText.current = formatted.text
          const formattedState: DocState = {
            ...stateRef.current,
            text: formatted.text,
            dirty: formatted.text !== stateRef.current.saved,
          }
          commit(formattedState)
          syncDraft(formattedState)
        }
      } catch {
        // 格式化异常不能影响原保存。
      }
      // `FORCE_WRITE` = 无条件原子写（文件被删了就重建）。理由见文件头。
      const result = await writeFile(target.sessionId, target.path, snapshot.text, FORCE_WRITE)
      written.current = snapshot.text
      const previous = stateRef.current
      const savedState: DocState = {
        ...previous,
        // 写进去的是**发起这次保存时**的那份文本；如果用户在这期间又敲了字，
        // 磁盘上是旧一版，`dirty` 必须继续亮着，别骗用户"已保存"。
        saved: snapshot.text,
        bytes: result.bytes,
        dirty: previous.text !== snapshot.text,
        saving: false,
        eol: result.eol,
        savedAt: Date.now(),
      }
      commit(savedState)
      // 保存成干净 → 清草稿；保存期间又有输入 → 草稿保留并把基线推进到刚写入的版本。
      syncDraft(savedState)
      // 保存成功后刷新该文件的 v2 诊断（打开 / 变更节流另由编辑器控制器负责）。
      void syncV2DiagnosticsForFile(target.sessionId, target.path).catch(() => undefined)
      return true
    } catch (error) {
      commit({ ...stateRef.current, saving: false, notice: describe(error) })
      return false
    }
  }, [target, syncDraft, commit])

  /**
   * 保存（**无条件写盘**，见文件头）。
   *
   * 同一个动作可能被两处同时触发（工具栏按钮、全局 `Ctrl+S`、关页签对话框），
   * 所以这里把在途的写盘**合并**成一次：
   *
   * - 已经有一次写盘在跑 → 记一个"还想再存一次"，并把那次的结果返回；
   * - 写完之后如果内容又变了（用户在写盘期间继续敲字），**立刻再写一次最新版**
   *   —— 用户按了两次保存，就该把第二次按下去那一刻的文本存下来，而不是静默丢掉。
   */
  const save = useCallback(async (): Promise<boolean> => {
    if (target === undefined) return false
    const inflight = saving.current
    if (inflight !== null) {
      queued.current = true
      return inflight
    }
    const run = (async (): Promise<boolean> => {
      let ok = await writeSnapshot()
      while (queued.current) {
        queued.current = false
        // 内容没变（连按两次保存）就不再写一遍。
        if (stateRef.current.text === written.current) break
        ok = (await writeSnapshot()) && ok
      }
      saving.current = null
      return ok
    })()
    saving.current = run
    return run
  }, [target, writeSnapshot])

  /*
   * 把保存入口登记给"关页签"那条路（`view/save-registry.ts`），以及全局
   * `Ctrl+S`（`view/save-shortcut.ts`）。
   *
   * 关页签的确认对话框在 `FileTabView` 里，读不到这里的 state，所以要能把
   * `save` 取出来 —— 否则对话框只能给"丢弃"，用户得先取消、自己按保存、再关一次。
   */
  useEffect(() => {
    if (targetSession === undefined || targetPath === undefined) return undefined
    return registerSaver(targetSession, targetPath, save)
  }, [targetSession, targetPath, save])

  const reload = useCallback(() => {
    if (targetSession !== undefined && targetPath !== undefined && targetSeq !== undefined) {
      /*
       * 先标成不 dirty 再清草稿：本视图的草稿订阅器就不会把这次清除误判成
       * 「别的视图清了草稿」而再排一次重载。其它视图仍会正常跟随重载。
       */
      stateRef.current = { ...stateRef.current, dirty: false }
      clearDraft(targetSession, targetPath, targetSeq)
    }
    setGeneration((value) => value + 1)
  }, [targetSession, targetPath, targetSeq])

  const dismissNotice = useCallback(() => {
    if (stateRef.current.notice === undefined) return
    commit({ ...stateRef.current, notice: undefined })
  }, [commit])

  const actions = useMemo<DocActions>(
    () => ({ setText, save, reload, dismissNotice }),
    [setText, save, reload, dismissNotice],
  )

  return { state, actions }
}

/**
 * 载入一个文件。
 *
 * @param target - 目标。
 * @param caps - 配置。
 * @param signal - 取消（页签 parked / 换文件）。
 * @param current - 这次载入还作数吗（闭包比对 key）。
 * @param setState - 状态写入。
 */
async function load(
  target: FileTarget,
  caps: FilesCaps,
  signal: AbortSignal,
  current: () => boolean,
  setState: (updater: (previous: DocState) => DocState) => void,
): Promise<void> {
  const name = baseName(target.path)
  try {
    const info = await statFile(target.sessionId, target.path, signal)
    if (!current()) return
    const bytes = info?.bytes

    // ① 媒体：直接走 URL，一个字节都不读。
    if (isInlineMedia(name) && !isHtml(name)) {
      setState((previous) => ({ ...previous, render: { kind: 'media' }, bytes }))
      return
    }

    // ② HTML：沙箱 iframe（配置关掉时退回文本路径）。
    if (isHtml(name) && caps.htmlPreview) {
      setState((previous) => ({ ...previous, render: { kind: 'html' }, bytes }))
      return
    }

    // ③ 太大：分页预览，不读进内存。
    if (bytes !== undefined && bytes > caps.maxEditableBytes) {
      setState((previous) => ({ ...previous, render: { kind: 'text', paged: true }, bytes }))
      return
    }

    // ④ 真的读一次 —— 权威判定"这是不是文本"。
    //
    // ★ `offset` 是**行号，从 1 开始**（`WorkspaceFileRange.offset` 的默认值也是 1）。
    //   从 0 开始会被宿主回 `gateway/bad-request: offset must be a safe integer of at
    //   least 1` —— 界面上就是"文件打不开，只有一个重试按钮"。
    let offset = 1
    let text = ''
    let eof = false
    for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
      const page = await readTextPage(target.sessionId, target.path, offset, CHUNK_LINES, signal)
      if (!current()) return
      /*
       * ★ 行尾在**这里**归一成 LF（`DocState.text` 的不变量）。
       *
       *   宿主的 `read` 按 `\n` 切行、`\r` 原样留在行尾 —— Windows 上检出
       *   （`core.autocrlf=true`）的文件因此全是 CRLF。而编辑器的文档模型只有
       *   LF（CodeMirror 的 `Text` 会把 `\r` 吃掉），不归一的话：
       *
       *     · `CodeEditor` 的"外部文本变更"同步以为内容变了 → 全文 dispatch；
       *     · 那次 dispatch 在 CodeMirror 眼里就是 `docChanged` → 被当成用户改动
       *       → **预览页签立刻被固定**（下一次单击就再也替换不掉它）；
       *     · 同时 `dirty = LF !== saved(CRLF)` → 刚打开就显示"未保存"。
       *
       *   落盘不需要在这里操心：`service.ts` 的 `detectEol` + `applyEol` 会按
       *   磁盘原来的风格还原，改动一个字符不会把整个文件的行尾翻掉。
       */
      text += normalizeEol(page.text)
      offset += page.lines
      eof = page.eof
      if (eof) break
      if (text.length > caps.maxEditableBytes) break
    }

    // 读完了还没到末尾、而且超过上限：转分页预览，别把整份文本塞进编辑器。
    const tooBig = !eof && text.length > caps.maxEditableBytes
    setState((previous) => ({
      ...previous,
      render: { kind: 'text', paged: tooBig },
      text: tooBig ? '' : text,
      saved: tooBig ? '' : text,
      bytes,
    }))
  } catch (error) {
    if (!current()) return
    // ⑤ 非 UTF-8：二进制。
    if (isNotText(error)) {
      const info = await statFile(target.sessionId, target.path, signal).catch(() => undefined)
      if (!current()) return
      setState((previous) => ({
        ...previous,
        render: { kind: 'binary', bytes: info?.bytes },
      }))
      return
    }
    // ⑥ 其它错误。
    setState((previous) => ({ ...previous, render: { kind: 'error', message: describe(error) } }))
  }
}

/**
 * 把异常压成一句人读的话。
 *
 * 已知码给人读的中文，其余**原样带上来** —— 藏掉底层消息会让"为什么保存失败"
 * 变成玄学。
 *
 * @param error - 抛出物。
 * @returns 一句消息。
 */
// ─────────────────────── 脏草稿守卫（beforeunload / 关页签确认） ───────────────────────

/*
 * 脏状态现在由 `view/drafts.ts` 的草稿仓库统一维护（`isPathDirty` /
 * `dirtyCount` / `subscribeDirty` 从那里 re-export）：
 *   · 草稿存在 = 文件 dirty，**组件卸载后仍然成立**（切到对话页签再回来、
 *     页签圆点与 Follow 的 dirty 保护都还认这个文件有未保存改动）；
 *   · 保存成干净 / 显式重新载入 / 关闭页签 / 换 seq 重开 / 会话淘汰 / 插件
 *     卸载时会清掉对应草稿。
 */

/**
 * 装 `beforeunload` 守卫。
 *
 * 只在真的有脏文档时才拦 —— 无条件 `preventDefault` 会让**每次**关页面都弹
 * 浏览器那个"确定要离开吗"，用户很快就会学会无脑点确定，守卫等于没有。
 *
 * @returns 卸载函数。
 */
export function installDirtyGuard(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = (event: BeforeUnloadEvent): void => {
    if (dirtyCount() === 0) return
    event.preventDefault()
    // 老浏览器只认 `returnValue`（现代浏览器会忽略具体文案，显示自己的）。
    event.returnValue = ''
  }
  window.addEventListener('beforeunload', handler)
  return () => {
    window.removeEventListener('beforeunload', handler)
  }
}

export function describe(error: unknown): string {
  if (error instanceof FilesApiError) {
    if (isMissing(error)) return '文件不存在（可能已被删除或重命名）'
    return `${error.code}: ${error.message}`
  }
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 这个文件**默认**该用编辑器还是预览打开。
 *
 * 只影响初始视图；用户随时能在标题栏切。
 *
 * @param path - 相对路径。
 * @param caps - 配置。
 * @returns 初始视图模式。
 */
export function initialViewMode(path: string, caps: FilesCaps): 'source' | 'preview' {
  const name = baseName(path)
  if (caps.previewMode === 'editor') return 'source'
  if (caps.previewMode === 'preview') return 'preview'
  // auto：Markdown / HTML 默认给预览 —— 这是文件浏览器，用户点一个 .md
  // 想看的显然是渲染结果（VSCode 里那是手动开的，但它也没有"文件树 + 单击"）。
  // ★ 判定只有一处：`contract.ts` 的 `previewKindOf`（类型表 + 取舍说明在那里）。
  //   以前这里和 `FileViewer` 各写一份正则，两边迟早分叉。
  //   Mermaid 源码和 JSONL 日志也默认给预览 —— 文件本身就"是"那个视图，
  //   而源码视图随时能切（`.mmd` 的预览里也带了折叠的源码）。
  const kind = previewKindOf(name)
  if (kind !== 'text') return 'preview'
  if (looksTextual(name)) return 'source'
  return 'preview'
}
