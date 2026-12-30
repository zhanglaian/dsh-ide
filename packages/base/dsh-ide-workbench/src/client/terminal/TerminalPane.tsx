/**
 * 终端页签。
 *
 * ## 为什么状态渲染得很"啰嗦"
 *
 * 终端的失败方式是**静默**的：进程建起来了但流没接上、连上了但不可写、创建
 * 超时……如果不把阶段摊在标题栏上，用户看到的就是一块黑屏，只能猜。所以每个
 * 阶段都有文案，`failed` 还会把宿主给的错误原文显示出来，并且给「重试」。
 *
 * ## 只读状态
 *
 * 宿主的 `writable` 会因为重连、宿主动作等原因变成 `false`。这时输入是**被吞掉**的
 * （不报错），用户会以为键盘坏了。所以显式提示 + 「重连」按钮。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { log } from '../log.js'
import { t } from '../locale/index.js'
import { TerminalSession } from './session.js'
import { holdTerminal, messageOf, subscribeTerminals, terminals, terminalsAvailable, type TerminalStatus } from './service.js'

/** 字号（和平台终端一致）。 */
const FONT_SIZE = 13

/** `TerminalPane` 的 props。 */
export interface TerminalPaneProps {
  /** 会话 id。 */
  readonly sessionId: string
  /** 页签 id（也是 `view()` 的 `key`）。 */
  readonly tabId: string
  /** 内容身份（稳定字符串，崩溃恢复靠它）。 */
  readonly contentId: string
  /** 这个页签是当前显示的那个吗（非当前只隐藏、不销毁）。 */
  readonly active: boolean
  /**
   * 宿主说「这个终端不存在了」时调用（`missingTerminal`）。
   *
   * 上层用**新的内容身份**重建（见 `Workbench.tsx` 的 `rebuildTerminal`）。
   *
   * @returns 是否接受重建；`false` 表示自动重建次数用完了，正文改画手动按钮。
   */
  readonly onMissing?: (() => boolean) | undefined
  /** 用户点「新建终端」：强制重建（重置自动上限）。 */
  readonly onRestart?: (() => void) | undefined
  /** 连上了（上层把自动重建计数清零）。 */
  readonly onReady?: (() => void) | undefined
}

/**
 * 渲染一个终端。
 *
 * @param props - 见 {@link TerminalPaneProps}。
 * @returns 渲染结果。
 */
export function TerminalPane({ sessionId, tabId, contentId, active, onMissing, onRestart, onReady }: TerminalPaneProps): ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  const sessionRef = useRef<TerminalSession | undefined>(undefined)
  /** 这个组件实例已经报告过 `missingTerminal` 了吗（一次挂载只报一次）。 */
  const reportedMissing = useRef(false)
  /** 自动重建被拒绝（次数用完）：改画手动「新建终端」。 */
  const [stalled, setStalled] = useState(false)
  /**
   * 会话**同时**放 ref 和 state。
   *
   * ref 给 effect 当"建过了吗"的闸门（放 state 会让建会话的 effect 因为自己的
   * 产物重跑）；state 给渲染用 —— 会话是**异步**建出来的，只有 ref 的话它到了
   * 之后没有任何东西触发重渲染，`useTerminalStatus` 会一直读着 `undefined`，
   * 界面就永远停在「正在准备终端…」。
   */
  const [session, setSession] = useState<TerminalSession | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  // ★ **订阅**可用性，不是渲染时读一次：`ctx.get('webTerminals')` 是一次性读，
  //   平台插件比我们晚到是常态。读一次 + 没有订阅 = 永远停在"没有终端"那一帧
  //   （实测就是状态卡在「正在准备终端…」，连创建用的 effect 都不进）。
  const available = useSyncExternalStore(subscribeTerminals, terminalsAvailable, terminalsAvailable)

  // 建会话：只在**第一次激活**时建（xterm 懒加载 + 宿主 view 都要等这里）。
  useEffect(() => {
    if (!available || !active) return
    if (sessionRef.current !== undefined) return
    const element = host.current
    if (element === null) return
    const service = terminals()
    if (service === undefined) return

    let alive = true
    // ① 先声明持有：宿主靠这个决定要不要回收空闲终端。
    holdTerminal(sessionId, tabId, contentId)
    const view = service.view(sessionId, tabId, contentId)
    log('terminal', `创建终端 ${tabId}（contentId=${contentId}）`)
    void (async () => {
      try {
        const session = await TerminalSession.start(element, view, { readOnly: false, fontSize: FONT_SIZE })
        if (!alive) {
          session.destroy()
          return
        }
        sessionRef.current = session
        setSession(session)
        setError(undefined)
      } catch (caught) {
        if (!alive) return
        const text = messageOf(caught)
        log('terminal', `终端初始化失败：${text}`, 'error')
        setError(text)
      }
    })()
    return () => {
      // ⚠️ 这里**不**销毁会话：组件会因为"页签被关掉"而卸载，也会因为
      //    "整个面板被收起"而卸载。关进程只有 `killTerminal()` 一条路；本地
      //    xterm 的销毁交给下面那个**只在卸载时跑**的 effect —— 换会话/收起面板
      //    时重建一棵 xterm 重新接回同一个 PTY，进程不受影响。
      alive = false
    }
  }, [available, active, sessionId, tabId, contentId])

  // 显示/隐藏：隐藏只是 detach，进程留着。
  // 依赖里带 `session`：会话是异步建出来的，只依赖 `active` 的话"建好时本来就
  // 是当前页签"这条路径不会跑这个 effect，终端就永远没被 attach 上。
  useEffect(() => {
    const element = host.current
    if (session === undefined || element === null) return
    if (active) session.show(element)
    else session.hide()
  }, [active, session])

  /*
   * 卸载 → 销毁**本地**资源（xterm、帧订阅、ResizeObserver）。
   *
   * ★ 以前没有这一条：面板一收起，`TerminalPane` 被卸载而 `TerminalSession`
   *   还活着 —— xterm 挂着一个已经不在文档里的 DOM，帧泵继续 write，重新打开
   *   面板又建第二个。切换会话同理。进程仍然留着（那是 `holdTerminal` 的事），
   *   下次挂载时用同一个 `view` 重新连、重新拿快照。
   *
   * 依赖是空数组：只在真正卸载时跑，不跟着 `contentId` 变化重建。
   */
  useEffect(() => {
    return () => {
      const current = sessionRef.current
      sessionRef.current = undefined
      current?.destroy()
    }
  }, [])

  const status = useTerminalStatus(session, active)

  /*
   * ★ `missingTerminal` 自愈：平台按**持久化的内容身份绑定**去恢复宿主终端，
   *   `createWhenMissing = false` —— 宿主重启/回收之后那个终端已经没了，于是每次
   *   都失败，点「重试」还是同一条绑定（用户看到的就是"终端老是起不来"）。
   *
   *   所以这里把决定权交给上层：换一条新的内容身份重建（`Workbench.tsx` 的
   *   `rebuildTerminal`），组件随后被重新挂载。自动重建有次数上限，用完了就
   *   画手动「新建终端」。
   */
  useEffect(() => {
    if (status.issue !== 'missingTerminal' || reportedMissing.current) return
    reportedMissing.current = true
    log('terminal', `终端 ${tabId} 已不存在（missingTerminal），请求重建`, 'warn')
    const accepted = onMissing?.() ?? false
    if (!accepted) setStalled(true)
  }, [status.issue, onMissing, tabId])

  // 连上了 → 上层清零自动重建计数（同一次页面会话里宿主再重启还能继续自愈）。
  useEffect(() => {
    if (status.phase === 'connected') onReady?.()
  }, [status.phase, onReady])

  if (!available) {
    return (
      <div className="dsh-wb-empty">
        <p className="dsh-wb-strong">{t('terminal.missing')}</p>
        <p className="dsh-wb-muted">{t('terminal.missing.hint')}</p>
      </div>
    )
  }

  /*
   * 终端已经不存在（宿主重启 / 被回收 / 被别的窗口关掉）。
   *
   * 正常路径下上层会**立刻**换内容身份重建，所以这里通常只闪一帧
   * 「正在创建终端进程…」。只有自动重建次数用完（宿主确实建不出来）才停下来，
   * 给一颗「新建终端」按钮 —— 不是死路。
   */
  if (status.issue === 'missingTerminal') {
    return (
      <div className="dsh-wb-terminal" data-wb-terminal={tabId}>
        <div className="dsh-wb-terminal-status" role="status" data-phase={stalled ? 'failed' : 'creating'}>
          <span className="dsh-wb-status" data-phase={stalled ? 'failed' : 'creating'}>
            {stalled ? t('terminal.failed') : t('terminal.creating')}
          </span>
          {stalled ? <span className="dsh-wb-muted">missingTerminal</span> : null}
          <span className="dsh-wb-spacer" />
          {stalled ? (
            <button
              type="button"
              className="dsh-wb-btn"
              onClick={() => {
                setStalled(false)
                reportedMissing.current = false
                onRestart?.()
              }}
            >
              {t('tab.terminal.new')}
            </button>
          ) : null}
        </div>
        <div className="dsh-wb-terminal-body" ref={host} />
      </div>
    )
  }

  // 参考实现（DSH-better-sidebar 的 `TerminalView`）只有三种东西：屏幕、一行
  // **临时**状态、以及"终端没了"的说明块。连上以后**没有任何常驻工具条** ——
  // 面板一共就 260px，一行工具条就是 8% 的屏幕。
  //
  // 所以这里只在"还没连上 / 连上但不可写"时才画那一行。关闭终端、选 shell
  // 这些动作搬到了页签条上（见 `Workbench.tsx`），和「收起」放一起。
  const needsAttention = status.phase !== 'connected' || !status.writable

  return (
    <div className="dsh-wb-terminal" data-wb-terminal={tabId}>
      {needsAttention ? (
        <div className="dsh-wb-terminal-status" role="status" data-phase={status.phase}>
          <span className="dsh-wb-status" data-phase={status.phase}>
            {phaseLabel(status)}
          </span>
          {status.writable ? null : <span className="dsh-wb-muted">{t('terminal.readonly')}</span>}
          <span className="dsh-wb-spacer" />
          {status.phase === 'failed' || status.phase === 'disconnected' || status.phase === 'closed' ? (
            <button
              type="button"
              className="dsh-wb-btn"
              onClick={() => {
                sessionRef.current?.retry()
              }}
            >
              {t('terminal.retry')}
            </button>
          ) : null}
          {status.writable ? null : (
            <button
              type="button"
              className="dsh-wb-btn"
              onClick={() => {
                sessionRef.current?.reconnect()
              }}
            >
              {t('terminal.reconnect')}
            </button>
          )}
        </div>
      ) : null}
      {error === undefined ? null : <p className="dsh-wb-banner is-error">{error}</p>}
      {/* 容器必须有真实盒子：xterm 靠它量尺寸。 */}
      <div className="dsh-wb-terminal-body" ref={host} />
    </div>
  )
}

/**
 * 订阅状态投影。
 *
 * ⚠️ **不能**直接订阅 `view.state`：它每一帧都会变，一次输出就是一个 setState。
 * `TerminalSession` 把它投影成"阶段 / 可写 / 错误"，投影没变就不通知。
 *
 * @param session - 会话（可能还没有）。
 * @param active - 用来触发重订阅（会话是异步建出来的）。
 * @returns 状态投影。
 */
function useTerminalStatus(session: TerminalSession | undefined, active: boolean): TerminalStatus {
  const idle: TerminalStatus = { phase: 'loading', writable: false, error: undefined, issue: undefined, title: undefined, maxCols: undefined, maxRows: undefined, scrollback: undefined }
  const subscribe = (listener: () => void): (() => void) => session?.subscribeStatus(listener) ?? (() => undefined)
  const read = (): TerminalStatus => session?.readStatus() ?? idle
  void active
  return useSyncExternalStore(subscribe, read, read)
}

/**
 * 阶段 → 文案。
 *
 * @param status - 状态。
 * @returns 文案。
 */
function phaseLabel(status: TerminalStatus): string {
  switch (status.phase) {
    case 'idle':
    case 'loading':
      return t('terminal.loading')
    case 'creating':
      return t('terminal.creating')
    case 'connecting':
      return t('terminal.connecting')
    case 'connected':
      return status.title === undefined ? t('terminal.connected') : status.title
    case 'disconnected':
      return t('terminal.disconnected')
    case 'closing':
      return t('terminal.closing')
    case 'closed':
      return t('terminal.closed')
    case 'failed':
      return status.error === undefined ? t('terminal.failed') : `${t('terminal.failed')}：${status.error}`
    default:
      return status.phase
  }
}
