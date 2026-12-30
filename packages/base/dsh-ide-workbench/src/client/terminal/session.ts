/**
 * 一个终端页签的**全部非 React 逻辑**：xterm 实例、帧泵、尺寸同步、生命周期。
 *
 * ## 为什么把帧泵放在 React 之外
 *
 * 终端每来一帧数据就是一次 `state` 变更。走 React 的话，一次输出就是一个
 * setState → 重渲染整棵工作台。所以：
 *
 * - **帧**走 `state.subscribe` 回调，直接 `xterm.write(...)`；
 * - **React 只订阅一个投影**（{@link TerminalStatus}：阶段 / 可写 / 错误），
 *   帧变化不会让它重渲染（投影没变就不通知）。
 *
 * ## 三条不能省的生命周期调用
 *
 * 1. **`mount()`** —— 它返回一个 detach 函数，并且**是输出流的开关**。
 *    不调的话进程建起来了，但一帧数据都不会来。
 * 2. **`acknowledge(revision)`** —— 宿主是**背压**发送的：它在等你 ack 这一帧
 *    才会发下一帧。漏一次，终端就**永久冻住**（不是变慢，是彻底不动）。
 *    所以 ack 必须写在 `xterm.write` 的回调里（那才是"真的画完了"）。
 * 3. **`retainTabs`**（见 `service.ts` 的 `holdTerminal`）—— 不声明持有的话，
 *    宿主的 `reconcileHolds()` 会释放 hold，空闲 2 小时后回收进程。
 *
 * ## 不能调的方法
 *
 * `view.dispose()`：它会永久中止这个视图（之后的 `refresh`/`connect` 都变成空操作），
 * 但**不关进程**、也**不从宿主的视图表里摘掉** —— 留下一个够不着的僵尸终端。
 * 关终端只有一条路：`ctx.webTerminals.close(...)`（见 `service.ts`）。
 */
import type { TerminalHandle } from '../chunk-loader.js'
import { useChunk } from '../chunk-loader.js'
import { log } from '../log.js'
import { messageOf, type RenderState, type TerminalStatus, type TerminalViewLike } from './service.js'

/** 状态投影相等判断（决定要不要叫醒 React）。 */
function sameStatus(a: TerminalStatus, b: TerminalStatus): boolean {
  return (
    a.phase === b.phase &&
    a.writable === b.writable &&
    a.error === b.error &&
    a.issue === b.issue &&
    a.title === b.title &&
    a.maxCols === b.maxCols &&
    a.maxRows === b.maxRows
  )
}

/**
 * 连续改尺寸后，等多久没再变才让 xterm 重新 fit（毫秒）。
 *
 * 拖动分隔条时容器每帧都在变；每帧 `fit()` 会让 xterm 把整屏 DOM 的样式重算一遍
 * （真机 trace：一次 fit ≈ 10ms RecalcStyle，占拖动时 RecalcStyle 的全部）。
 * 所以这里做 trailing 防抖：拖动过程中一次都不 fit，停手后 120ms 再补一次 ——
 * 鼠标那段是纯 CSS `height` / `margin-bottom` 的写，不再掉帧。
 */
const FIT_SETTLE_MS = 120

/** 一个终端页签的会话。 */
export class TerminalSession {
  /** 宿主视图。 */
  private readonly view: TerminalViewLike
  /** xterm 句柄。 */
  private readonly terminal: TerminalHandle
  /** `mount()` 返回的 detach（可重新赋值：隐藏后再显示会重新 mount）。 */
  private detachView: () => void
  /** 帧订阅退订。 */
  private readonly unsubscribe: () => void
  /** 尺寸观察者。 */
  private readonly observer: ResizeObserver
  /** 状态订阅者。 */
  private readonly listeners = new Set<() => void>()
  /** 最近一帧的 revision（用来丢弃重复帧）。 */
  private lastRevision = 0
  /** 当前状态投影。 */
  private status: TerminalStatus
  /** 已经销毁了吗。 */
  private dead = false
  /** 只 detach 了（隐藏），进程还活着。 */
  private detached = false
  /** 防抖中的 trailing fit（`setTimeout` 句柄）。 */
  private fitTimer: ReturnType<typeof setTimeout> | undefined

  private constructor(view: TerminalViewLike, terminal: TerminalHandle, mount: () => () => void, host: HTMLElement) {
    this.view = view
    this.terminal = terminal
    this.status = project(view)

    // ① 帧泵：直接写 xterm，不进 React。
    this.unsubscribe = view.state.subscribe(() => {
      this.paint()
      this.refreshStatus()
    })
    this.paint()

    // ② 尺寸同步：`fit()` 之后还要夹住宿主给的上限，否则 PTY 会收到超范围的行列。
    //    拖动分隔条时这个回调每帧都会响 —— 做 trailing 防抖，别每帧都让 xterm 重排整屏。
    this.observer = new ResizeObserver(() => {
      this.scheduleFit(host)
    })
    this.observer.observe(host)

    // ③ ★ `mount()` 必须在订阅**之后**调：它会立刻 connect，第一帧可能紧接着就到。
    //    返回值是 detach 函数，也是输出流的开关 —— 不调它，一帧数据都不会来。
    this.detachView = mount()
    this.fit(host)
  }

  /**
   * 起一个终端。
   *
   * @param host - 挂载元素。
   * @param view - 宿主视图。
   * @param options - 输入回调等。
   * @returns 会话。
   */
  static async start(
    host: HTMLElement,
    view: TerminalViewLike,
    options: { readonly readOnly: boolean; readonly fontSize: number },
  ): Promise<TerminalSession> {
    // xterm 走懒加载块（几百 KB，绝大多数会话用不到）。
    const create = await useChunk('terminal')
    const terminal = create(host, {
      readOnly: options.readOnly,
      fontSize: options.fontSize,
      onData: (data) => {
        // 宿主在不可写时会自己吞掉；这里不做判断，免得两边状态不同步。
        view.write(data)
      },
    })
    return new TerminalSession(view, terminal, () => view.mount(), host)
  }

  /**
   * 读状态投影。
   *
   * @returns 状态。
   */
  readStatus(): TerminalStatus {
    return this.status
  }

  /**
   * 订阅状态投影（React）。
   *
   * @param listener - 回调。
   * @returns 退订函数。
   */
  subscribeStatus(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 重试（`failed` / `disconnected` 时）。 */
  retry(): void {
    if (this.dead) return
    log('terminal', '手动重试')
    void this.view.refresh().catch((error: unknown) => {
      log('terminal', `refresh 失败：${messageOf(error)}`, 'error')
    })
  }

  /** 重连（拿回输入）。 */
  reconnect(): void {
    if (this.dead) return
    log('terminal', '手动重连')
    this.view.connect()
  }

  /**
   * 隐藏（进程留着）。
   *
   * 只是把输出流摘掉 + 停止量尺寸；**不**释放 hold、**不**关进程。
   */
  hide(): void {
    if (this.dead || this.detached) return
    this.detached = true
    this.cancelFit()
    this.observer.disconnect()
    this.detachView()
  }

  /**
   * 重新显示。
   *
   * @param host - 挂载元素。
   */
  show(host: HTMLElement): void {
    if (this.dead || !this.detached) return
    this.detached = false
    // `mount()` 可以再调：它就是 `mounted = true` + 必要时 connect。
    this.detachView = this.view.mount()
    this.observer.observe(host)
    this.fit(host)
  }

  /**
   * 销毁（**只清本地资源**；关进程是 `service.closeTerminal` 的事）。
   */
  destroy(): void {
    if (this.dead) return
    this.dead = true
    this.cancelFit()
    this.observer.disconnect()
    this.unsubscribe()
    this.terminal.dispose()
    this.detachView()
    this.listeners.clear()
  }

  /**
   * 按容器尺寸同步行列（trailing 防抖）。
   *
   * 拖分隔条时容器尺寸连续变化，`ResizeObserver` 每帧都会响。每次 `fit()` 会让
   * xterm 把整屏 DOM 的样式重算一遍（真机 trace：~10ms/次）。所以拖动期间不 fit，
   * 每次回调只把 `FIT_SETTLE_MS` 的定时器往后推；连续变化停下后再补一次 ——
   * 松手后最后那次一定会落下去，终端不会停在旧的列数上。
   *
   * @param host - 容器。
   */
  private scheduleFit(host: HTMLElement): void {
    if (this.dead || this.detached) return
    this.cancelFit()
    this.fitTimer = setTimeout(() => {
      this.fitTimer = undefined
      if (this.dead || this.detached) return
      this.fit(host)
    }, FIT_SETTLE_MS)
  }

  /** 取消排着的 trailing fit（隐藏 / 销毁时）。 */
  private cancelFit(): void {
    if (this.fitTimer === undefined) return
    clearTimeout(this.fitTimer)
    this.fitTimer = undefined
  }

  /**
   * 按容器尺寸同步行列。
   *
   * @param host - 容器。
   */
  private fit(host: HTMLElement): void {
    if (this.dead) return
    // 隐藏的容器（`display:none`）没有尺寸 —— `fit()` 会返回 undefined。
    if (host.clientWidth === 0 || host.clientHeight === 0) return
    const proposed = this.terminal.fit()
    if (proposed === undefined) return
    const maxCols = this.status.maxCols
    const maxRows = this.status.maxRows
    const cols = maxCols === undefined ? proposed.cols : Math.min(proposed.cols, maxCols)
    const rows = maxRows === undefined ? proposed.rows : Math.min(proposed.rows, maxRows)
    // 太小的尺寸会让宿主拒绝（PTY 侧也有下限）。
    if (cols < 2 || rows < 1) return
    // `fit()` 已经把 xterm 调成 proposed；被夹过才需要再调一次。
    if (cols !== proposed.cols || rows !== proposed.rows) this.terminal.resize(cols, rows)
    this.view.resize(cols, rows)
  }

  /** 画一帧（背压：画完必须 ack）。 */
  private paint(): void {
    if (this.dead) return
    const snapshot = this.view.state.getSnapshot()
    this.terminal.setReadOnly(snapshot.writable !== true)
    const render: RenderState | undefined = snapshot.render
    if (render === undefined || render.revision <= this.lastRevision) return
    this.lastRevision = render.revision
    if (render.frame.type === 'snapshot') {
      // 全量快照：先重置屏幕并按宿主给的行列开屏。
      this.terminal.reset(render.frame.info.cols, render.frame.info.rows)
      this.terminal.write(render.frame.screen, () => {
        this.view.acknowledge(render.revision)
      })
      return
    }
    this.terminal.write(render.frame.data, () => {
      this.view.acknowledge(render.revision)
    })
  }

  /** 重算状态投影，变了才通知。 */
  private refreshStatus(): void {
    if (this.dead) return
    const next = project(this.view)
    if (sameStatus(next, this.status)) return
    const previousPhase = this.status.phase
    this.status = next
    if (next.phase !== previousPhase) {
      log('terminal', `阶段：${previousPhase} → ${next.phase}${next.error === undefined ? '' : `（${next.error}）`}`, next.phase === 'failed' ? 'error' : 'info')
    }
    for (const listener of this.listeners) listener()
  }
}

/**
 * 从宿主视图算出状态投影。
 *
 * @param view - 宿主视图。
 * @returns 投影。
 */
function project(view: TerminalViewLike): TerminalStatus {
  const snapshot = view.state.getSnapshot()
  const environment = snapshot.environment
  return {
    phase: snapshot.phase ?? 'idle',
    writable: snapshot.writable === true,
    error: snapshot.error,
    issue: snapshot.issue,
    title: snapshot.title,
    maxCols: environment?.maxCols,
    maxRows: environment?.maxRows,
    scrollback: environment?.scrollback,
  }
}
