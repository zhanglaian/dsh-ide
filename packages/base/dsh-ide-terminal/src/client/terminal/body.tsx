/**
 * 右侧栏终端正文：接管平台内置的 `terminal` 页签。
 *
 * ## 为什么是"接管"而不是"新写一个页签类型"
 *
 * 平台的终端正文只做「PTY → xterm」，没有 link provider —— 输出里的 URL 只是
 * 普通文字。平台把那份实现做成**私有**懒加载块，第三方插件既拿不到 xterm 实例，
 * 也换不掉它的 UI。`sidebar-right` 的页签类型注册表允许 `priority: 'extension'`
 * 顶替同 kind 的内置类型（`dsh-ide-files` 已用同一手法接管 `files`），
 * 所以这里注册同一个 key、自己渲染正文，PTY 仍然用平台的 `ctx.webTerminals`。
 *
 * ## 和平台正文的对应关系
 *
 * 状态栏、只读 / 接管输入、重试、缺失终端、帧泵（snapshot 重置、output 追加、
 * 写完 `acknowledge`）、fit 夹宿主上限、隐藏页签不 fit、主题变化换色、卸载
 * dispose —— 全部照平台 `TerminalBody` / `TerminalScreen` 的行为搬过来。
 *
 * ## 两条不能破的规矩
 *
 * 1. **帧必须 ack**：宿主是背压发送的，不 ack 就再也不发下一帧（终端看起来
 *    永久冻住）。ack 只能写在 `xterm.write` 的回调里 —— 那才是"真的解析完"。
 * 2. **终端服务可能不在**（用户关掉了那一行）：`injection` 的 `view` 会抛。
 *    正文必须自己接住并显示成空态，不能让一个页签把渲染打挂 —— 而且**不能**
 *    用「服务不在就少调一个 hook」的写法：hook 数量随服务在不在变化，React 会
 *    在下一次渲染时直接报 hook 顺序错误。所以状态统一从 `model.state` 读。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
// 纯类型导入：拉进 sidebar-right 的 SlotMap / Context 模块增强（`useTabInfo`、
// `TerminalBodyProps` 里的槽位类型都靠它）。运行时会被擦掉，不会进 bundle。
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {
  TerminalBodyProps,
  TerminalStateSnapshot,
  TerminalStateSource,
  TerminalThemeSnapshot,
  TerminalViewLike,
} from '../injection.js'
import { t, zh, type TerminalLocaleKey } from '../locale/index.js'
import {
  createCommandLineTracker,
  createPortReporter,
  type CommandLineTracker,
  type PortReporter,
  type PortScanTarget,
} from '../port-scan.js'
import { useChunk, type TerminalChunkFactory, type TerminalChunkHandle } from './chunk-loader.js'
import { cls } from './styles.js'

/** 平台终端也用的等宽字体栈；用户的主题字体栈接在它前面。 */
const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/** 宿主的帧（`state.render` 的非空形状）。 */
type RenderState = NonNullable<TerminalStateSnapshot['render']>

/** 服务缺席时的空快照（同一引用，不会触发重渲染）。 */
const EMPTY_STATE: TerminalStateSnapshot = {}

/**
 * 服务缺席时给 uSES 的空源。
 *
 * 为什么不直接用注入的 `useTerminal`：它在服务缺席时**直接抛**，而 hook 不能
 * 因为服务在不在而少调/多调（React 会报 hook 顺序变化）。这里把「状态源」当成
 * 普通值：服务不在就拿这份空源，hook 数量永远一致，服务恢复后也能正常接上。
 */
const ABSENT_STATE: TerminalStateSource = {
  getSnapshot: () => EMPTY_STATE,
  subscribe: () => () => undefined,
}

/**
 * 终端页签正文。
 *
 * @param props - 槽运行时 props + 注入面（见 `injection.ts`）。
 * @returns 渲染结果。
 */
export function TerminalBody(props: TerminalBodyProps): ReactNode {
  const { useTabInfo, useTheme, view: resolveView, openUrl, openFile } = props
  const { tab } = useTabInfo()
  const theme = useTheme((value) => value)

  // 服务缺席时 `view` 会抛（见 injection.ts 顶部说明）：接住，退化成空态。
  let model: TerminalViewLike | undefined
  let unavailable: string | undefined
  try {
    model = resolveView(tab.id)
  } catch (error) {
    unavailable = messageOf(error)
  }

  // 状态源：正常接 view.state；缺席接空源。方法型 observable 必须重新绑 this，
  // 所以包一层箭头函数（同一个源只绑一次，避免每次渲染都退订/重订）。
  const source = model?.state ?? ABSENT_STATE
  const subscribe = useCallback((listener: () => void) => source.subscribe(listener), [source])
  const getSnapshot = useCallback(() => source.getSnapshot(), [source])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // `mount()` 是输出流的开关：不调它，PTY 建起来了也一帧数据都不会来。
  // 返回值是 detach，页面/页签卸载时摘掉（**不**调 view.dispose()：那会永久
  // 中止视图，但进程还活着，留下一个够不着的僵尸终端）。
  useEffect(() => {
    if (model === undefined) return
    return model.mount()
  }, [model])

  if (unavailable !== undefined || model === undefined) {
    const reason = unavailable
    return (
      <section className={cls.root} data-devtools-terminal>
        <div className={cls.empty} role="status">
          <p className={cls.emptyMessage}>{t('unavailable')}</p>
          {reason === undefined ? null : <p className={cls.emptyDetail}>{reason}</p>}
        </div>
      </section>
    )
  }

  // 收窄成常量：下面的回调/JSX 闭包里 TS 不再信任 `let` 的收窄结果。
  const view: TerminalViewLike = model

  /** "新建终端"动作（缺失终端 / 已退出时都要给）。 */
  const newTerminal = (
    <button
      type="button"
      className={cls.button}
      onClick={() => {
        tab.actions.openTab('terminal', { replaceTab: true })
      }}
    >
      {t('new')}
    </button>
  )

  // 终端已经不存在（宿主侧被回收/被别的标签页关掉）：引导用户新建一个，
  // 而不是让他对着一个永远 loading 的空白屏。
  if (state.issue === 'missingTerminal') {
    return (
      <section className={cls.root} data-devtools-terminal>
        <div className={cls.empty}>
          <p className={cls.emptyMessage} role="alert">
            {t('missingTerminal')}
          </p>
          {newTerminal}
        </div>
      </section>
    )
  }

  const error =
    state.phase === 'disconnected'
      ? undefined
      : state.issue === undefined
        ? (state.error ?? state.info?.error)
        : issueText(state.issue)
  let status: string | undefined
  if (state.phase === 'idle' || state.phase === 'loading') status = t('loading')
  else if (state.phase === 'creating' || state.phase === 'connecting' || state.phase === 'disconnected') status = t(state.phase)
  else if (state.info?.state === 'exited') status = t('exited', { code: String(state.info.exitCode ?? '—') })
  else if (state.info?.state === 'failed') status = t('unavailable')
  else if (state.phase === 'closed') status = t('closed')

  const ended = state.info?.state === 'exited' || state.phase === 'closed'
  const retry = !ended && (state.phase === 'failed' || state.phase === 'disconnected')
  const readOnly = state.phase === 'connected' && state.info?.state === 'running' && state.writable !== true

  return (
    <section className={cls.root} data-devtools-terminal>
      {status !== undefined || retry || readOnly ? (
        <div className={cls.status} role="status">
          {status === undefined ? null : <span>{status}</span>}
          {readOnly ? (
            <>
              <span>{t('readonly')}</span>
              <button
                type="button"
                className={cls.button}
                onClick={() => {
                  view.connect()
                }}
              >
                {t('control')}
              </button>
            </>
          ) : null}
          {retry ? (
            state.info === undefined ? (
              <button
                type="button"
                className={cls.button}
                onClick={() => {
                  void view.refresh()
                }}
              >
                {t(state.phase === 'disconnected' ? 'reconnect' : 'retry')}
              </button>
            ) : (
              <button
                type="button"
                className={cls.button}
                onClick={() => {
                  view.connect()
                }}
              >
                {t('reconnect')}
              </button>
            )
          ) : null}
          {ended ? newTerminal : null}
        </div>
      ) : null}
      {/* 只有拿到宿主 info（终端的行列/状态）才建屏幕；在那之前状态行就够了。 */}
      {state.info === undefined ? null : (
        <TerminalScreen
          state={state}
          model={view}
          visible={tab.visible}
          label={t('title')}
          theme={theme}
          openUrl={openUrl}
          openFile={openFile}
        />
      )}
      {error === undefined ? null : (
        <p className={cls.error} role="alert">
          {t('failed', { message: error })}
        </p>
      )}
    </section>
  )
}

/** {@link TerminalScreen} 的 props。 */
interface TerminalScreenProps {
  /** 当前状态快照。 */
  readonly state: TerminalStateSnapshot
  /** 宿主视图。 */
  readonly model: TerminalViewLike
  /** 页签是当前显示的那个吗（隐藏时不要 fit，也不要抢焦点）。 */
  readonly visible: boolean
  /** 无障碍标签。 */
  readonly label: string
  /** 主题（字体族/字号来自它，颜色走 CSS 令牌）。 */
  readonly theme: TerminalThemeSnapshot
  /**
   * 打开输出里的链接（Ctrl/Cmd+点击）。由正文注入面给，块里不直接开窗。
   */
  readonly openUrl: (url: string) => void
  /**
   * 打开输出里的文件链接（票 18：`Foo.java:42`）。由正文注入面给。
   *
   * @param path - 文本里原样的路径。
   * @param line - 行号。
   * @param column - 列号。
   * @param base - 相对路径基准（终端 cwd）。
   */
  readonly openFile: (path: string, line?: number, column?: number, base?: string) => void
}

/**
 * 终端屏幕：xterm 实例 + 帧泵 + 尺寸同步。
 *
 * xterm 几百 KB，走懒加载块（`chunk-loader.ts`）。所以创建是**异步**的；在块
 * 到位之前帧照常会来，创建完成后用"最新一帧"把屏幕补上（`lastRevision` 是
 * 跨渲染的 ref，重复帧不会画第二遍，也不会重复 ack）。
 *
 * @param props - 见 {@link TerminalScreenProps}。
 * @returns 屏幕容器。
 */
function TerminalScreen({ state, model, visible, label, theme, openUrl, openFile }: TerminalScreenProps): ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  /** 懒加载块到位后建出来的句柄。 */
  const handle = useRef<TerminalChunkHandle | undefined>(undefined)
  /** 已经画到第几版（用来丢重复帧 / 补帧）。 */
  const lastRevision = useRef(0)
  const [factory, setFactory] = useState<TerminalChunkFactory | undefined>(undefined)
  /** 懒加载或建 xterm 失败时的原文。 */
  const [failure, setFailure] = useState<string | undefined>(undefined)
  /** 创建代数：下游 effect 靠它知道"句柄刚建好，该补一次"。 */
  const [ready, setReady] = useState(0)
  /** 用户点重试时 +1（作为 effect 依赖重新触发）。 */
  const [attempt, setAttempt] = useState(0)
  /**
   * 端口上报器（整个终端实例共用一个：内部会对 1s 窗口做去重/限速）。
   *
   * 懒创建：创建 xterm 的那次 `paintFrame` 也可能喂历史 buffer，那时还没有
   * 单独的 effect 生命周期。
   */
  const reporter = useRef<PortReporter | undefined>(undefined)
  /** 没有宿主 id 时按组件实例生成稳定 id（只生成一次）。 */
  const fallbackId = useRef<string | undefined>(undefined)

  /**
   * 取上报器（懒创建）。
   * @returns 上报器。
   */
  const ensureReporter = (): PortReporter => {
    reporter.current ??= createPortReporter()
    return reporter.current
  }

  /**
   * 一次输出的上报目标。
   *
   * terminalId 优先用宿主视图 id（同一个终端跨重连稳定），没有才退到实例 uuid；
   * cwd 是宿主 `info` 的可选字段，没有就省略（host 侧用 terminalId 当标签）。
   * @param snapshot - 当前状态快照。
   * @returns 上报目标。
   */
  const reportTarget = (snapshot: TerminalStateSnapshot): PortScanTarget => {
    const terminalId = model.id !== '' ? model.id : (fallbackId.current ??= fallbackTerminalId())
    const cwd = snapshot.info?.cwd
    return cwd === undefined || cwd === '' ? { terminalId } : { terminalId, cwd }
  }

  // 终端卸载时停掉防抖计时器（上报失败本来就不影响渲染，但计时器要收干净）。
  useEffect(() => {
    return () => {
      reporter.current?.dispose()
      reporter.current = undefined
    }
  }, [])

  const fontFamily = terminalFontFamily(theme.fontFamilies.terminal)
  const fontSize = theme.fontSizes.terminal
  const size = infoSize(state.info)

  /**
   * 最新一份"渲染时数据"。
   *
   * 懒加载、ResizeObserver 的回调都发生在两次渲染之间；闭包里的 props 会过期，
   * 所以统一从这里读最新值（平台正文同样的做法）。
   */
  const current = useRef({ state, visible, fontFamily, fontSize, label, openUrl, openFile })
  current.current = { state, visible, fontFamily, fontSize, label, openUrl, openFile }

  /**
   * 用户敲下的一行（Enter 时才提交）。
   *
   * 不能每来一个字符就解析上报：`--port 8080` 输入过程中会经过 `--port 8`
   * 这类半截值。跟踪器只攒字符，Enter 时回调这里；上报复用终端实例的同一个
   * 上报器（防抖 + 每秒限额 + 卸载清理）。
   */
  const submitCommandLine = useRef<(line: string) => void>(() => undefined)
  submitCommandLine.current = (line) => {
    try {
      ensureReporter().feedCommandLine(line, reportTarget(current.current.state))
    } catch {
      // 命令解析/上报失败绝不能影响终端输入。
    }
  }
  const commandLine = useRef<CommandLineTracker | undefined>(undefined)
  commandLine.current ??= createCommandLineTracker((line) => {
    submitCommandLine.current(line)
  })

  // ① 懒加载 xterm 块（失败可重试：chunk-loader 会把失败缓存删掉）。
  useEffect(() => {
    if (factory !== undefined) return
    let alive = true
    void useChunk('terminal')
      .then((create) => {
        if (alive) setFactory(() => create)
      })
      .catch((error: unknown) => {
        if (alive) setFailure(messageOf(error))
      })
    return () => {
      alive = false
    }
  }, [factory, attempt])

  // ② 建 / 销毁 xterm。头像（host）始终在 DOM 里，即使先失败，重试时也有地方挂。
  useLayoutEffect(() => {
    if (factory === undefined) return
    const element = host.current
    if (element === null) return
    const snapshot = current.current
    let created: TerminalChunkHandle
    try {
      created = factory(element, {
        fontFamily: snapshot.fontFamily,
        fontSize: snapshot.fontSize,
        // 宿主的回滚配额；没有就不留回滚（平台行为，回滚由宿主管）。
        scrollback: snapshot.state.environment?.scrollback ?? 0,
        readOnly: snapshot.state.writable !== true,
        label: snapshot.label,
        openUrl: (url) => {
          // 走 ref 读**最新**注入的动作：xterm 只在建的时候拿一次选项，而注入面
          // 可能随会话/重渲染换新（落点规则本身每次点击再解析，见 link-target.ts）。
          current.current.openUrl(url)
        },
        openFile: (path, line, column, base) => {
          current.current.openFile(path, line, column, base)
        },
        fileBase: () => current.current.state.info?.cwd,
        onData: (data) => {
          model.write(data)
          try {
            commandLine.current?.push(data)
          } catch {
            // 输入行跟踪是锦上添花，坏了也不能影响终端。
          }
        },
      })
    } catch (error) {
      setFailure(messageOf(error))
      return
    }
    handle.current = created
    lastRevision.current = 0
    // 建 xterm 之前可能已经来过帧（懒加载那几百毫秒里输出照常在来）：
    // 补上最新一帧，否则屏幕会停在空白，一直等到下一帧才亮。
    const render = snapshot.state.render
    if (render !== undefined) {
      lastRevision.current = render.revision
      paintFrame(created, render, model, ensureReporter(), reportTarget(snapshot.state))
    }
    created.setReadOnly(snapshot.state.writable !== true)
    if (snapshot.visible && snapshot.state.writable === true) fitScreen(element, created, snapshot.state, model)
    else if (snapshot.state.writable !== true) resizeToHost(created, snapshot.state)
    setFailure(undefined)
    setReady((value) => value + 1)
    return () => {
      commandLine.current?.reset()
      created.dispose()
      if (handle.current === created) handle.current = undefined
    }
  }, [factory, model, attempt])

  // ③ 帧泵：每来一帧写一次 xterm，写完 ack（背压）。
  useLayoutEffect(() => {
    const instance = handle.current
    if (instance === undefined) return
    const render = state.render
    if (render === undefined || render.revision <= lastRevision.current) return
    lastRevision.current = render.revision
    paintFrame(instance, render, model, ensureReporter(), reportTarget(state))
  }, [state.render, model, ready])

  // ④ 主题变化：只换颜色，不重建终端（程序自己发过的 OSC 覆盖会被保留）。
  useLayoutEffect(() => {
    handle.current?.applyTheme()
  }, [theme, model, ready])

  // ⑤ 字体变化：xterm 需要重新测字宽，所以改完还要 fit 一次。
  useLayoutEffect(() => {
    const instance = handle.current
    if (instance === undefined) return
    if (!instance.setFont(fontFamily, fontSize)) return
    const element = host.current
    if (element === null) return
    const snapshot = current.current
    if (!snapshot.visible || snapshot.state.writable !== true) return
    fitScreen(element, instance, snapshot.state, model)
  }, [fontFamily, fontSize, model, ready])

  // ⑥ 只读切换与尺寸同步。
  //    隐藏页签**不 fit**：容器可能没有盒子尺寸，而且宿主那边并不需要我们改行列。
  //    只读（别的客户端在控制）时反过来跟随宿主给的行列，否则输出会错位。
  useLayoutEffect(() => {
    const instance = handle.current
    if (instance === undefined) return
    instance.setReadOnly(state.writable !== true)
    const element = host.current
    if (element === null) return
    if (visible && state.writable === true) fitScreen(element, instance, state, model)
    else if (state.writable !== true) resizeToHost(instance, state)
  }, [visible, state.writable, size?.cols, size?.rows, model, ready])

  // ⑦ 标签、焦点。
  useEffect(() => {
    handle.current?.setLabel(label)
  }, [label, ready])

  useEffect(() => {
    if (!visible || state.writable !== true) return
    handle.current?.focus()
  }, [visible, state.writable, ready])

  // ⑧ 容器尺寸变化：只有"可见且可写"才量，否则会把隐藏页签量成 0×0。
  useLayoutEffect(() => {
    const element = host.current
    if (element === null) return
    const observer = new ResizeObserver(() => {
      const instance = handle.current
      if (instance === undefined) return
      const snapshot = current.current
      if (!snapshot.visible || snapshot.state.writable !== true) return
      if (element.clientWidth === 0 || element.clientHeight === 0) return
      fitScreen(element, instance, snapshot.state, model)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [model, ready])

  return (
    <div className={cls.screen}>
      <div className={cls.host} ref={host} />
      {failure === undefined ? null : (
        <div className={cls.failure} role="alert">
          <p className={cls.emptyMessage}>{t('failed', { message: failure })}</p>
          <button
            type="button"
            className={cls.button}
            onClick={() => {
              // 先清错误，让头像（host）回到可挂载状态，再触发一次创建。
              setFailure(undefined)
              setAttempt((value) => value + 1)
            }}
          >
            {t('retry')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * 画一帧，并顺手扫一遍输出里的端口。
 *
 * snapshot 是"全量"：先 reset 再按宿主给的行列开屏，然后写整屏文本；
 * output 是增量，直接追加。**两种情况都必须写完后 ack**，否则宿主不发下一帧。
 *
 * 端口扫描（`port-scan.ts`）写在 write 之后：`handle.write` 是异步解析的，
 * 先喂文本；扫描本身是同步纯字符串操作，不影响帧序。
 *
 * @param handle - xterm 句柄。
 * @param render - 宿主帧。
 * @param model - 宿主视图（ack 用）。
 * @param reporter - 端口上报器（可空：懒加载失败/测试路径）。
 * @param target - 上报目标（terminalId / cwd）。
 */
function paintFrame(
  handle: TerminalChunkHandle,
  render: RenderState,
  model: TerminalViewLike,
  reporter: PortReporter | undefined,
  target: PortScanTarget,
): void {
  const frame = render.frame
  if (frame.type === 'snapshot') {
    // 契约里 info 是可选的（只有 snapshot 帧才一定带）；缺了就只写内容不重置尺寸。
    if (frame.info !== undefined) handle.reset(frame.info.cols, frame.info.rows)
    const text = frame.screen ?? ''
    handle.write(text, () => {
      model.acknowledge(render.revision)
    })
    feedPorts(reporter, text, target)
    return
  }
  const text = frame.data ?? ''
  handle.write(text, () => {
    model.acknowledge(render.revision)
  })
  feedPorts(reporter, text, target)
}

/**
 * 把这一帧的文本交给端口上报器（异常一律吞掉：上报是锦上添花）。
 *
 * @param reporter - 上报器。
 * @param text - 输出文本。
 * @param target - 上报目标。
 */
function feedPorts(reporter: PortReporter | undefined, text: string, target: PortScanTarget): void {
  if (reporter === undefined || text === '') return
  try {
    reporter.feed(text, target)
  } catch {
    // 扫描/上报绝不能影响终端渲染。
  }
}

/**
 * 组件实例的兜底 terminalId（宿主视图没有 id 时用）。
 *
 * @returns 稳定的 uuid 字符串。
 */
function fallbackTerminalId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    // 走下面的兜底。
  }
  return `pty-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 按容器尺寸同步行列，并用宿主环境上限夹住。
 *
 * 不夹的话 PTY 会收到超范围的行列（宿主的 PTY 侧有上限，越界会直接拒）。
 *
 * @param host - 容器（有真实盒子尺寸才量）。
 * @param handle - xterm 句柄。
 * @param state - 当前状态（读 `environment.maxCols/maxRows`）。
 * @param model - 宿主视图（同步行列）。
 */
function fitScreen(
  host: HTMLElement,
  handle: TerminalChunkHandle,
  state: TerminalStateSnapshot,
  model: TerminalViewLike,
): void {
  if (host.clientWidth === 0 || host.clientHeight === 0) return
  const proposed = handle.fit()
  if (proposed === undefined) return
  const environment = state.environment
  const cols = environment?.maxCols === undefined ? proposed.cols : Math.min(proposed.cols, environment.maxCols)
  const rows = environment?.maxRows === undefined ? proposed.rows : Math.min(proposed.rows, environment.maxRows)
  // 太小的尺寸宿主会拒绝（PTY 侧也有下限）。
  if (cols < 2 || rows < 1) return
  // `fit()` 已经把 xterm 调到 proposed；被夹过才需要再调一次。
  if (cols !== proposed.cols || rows !== proposed.rows) handle.resize(cols, rows)
  model.resize(cols, rows)
}

/**
 * 只读时跟随宿主给的行列（不量容器，也不反向 notify 宿主）。
 *
 * @param handle - xterm 句柄。
 * @param state - 当前状态。
 */
function resizeToHost(handle: TerminalChunkHandle, state: TerminalStateSnapshot): void {
  const size = infoSize(state.info)
  if (size !== undefined) handle.resize(size.cols, size.rows)
}

/**
 * 从宿主 info 里读行列。
 *
 * 契约类型（`injection.ts`）只列了正文**直接**读的字段，宿主的 `TerminalInfo`
 * 实际还带 `cols/rows`（平台正文用它做只读尺寸对齐）。这里按能力探测取，
 * 拿不到就跳过 —— 不影响可写路径。
 *
 * @param info - 状态里的 info。
 * @returns 行列，或 undefined。
 */
function infoSize(info: TerminalStateSnapshot['info']): { readonly cols: number; readonly rows: number } | undefined {
  if (info === undefined) return undefined
  const probe = info as { readonly cols?: unknown; readonly rows?: unknown }
  if (typeof probe.cols !== 'number' || typeof probe.rows !== 'number') return undefined
  return { cols: probe.cols, rows: probe.rows }
}

/**
 * 拼字体族：用户的终端字体栈 + 平台兜底栈。
 *
 * @param list - 主题给的字体族（可能为空）。
 * @returns xterm 的 `fontFamily`。
 */
function terminalFontFamily(list: string): string {
  return list === '' ? TERMINAL_FONT_STACK : `${list}, ${TERMINAL_FONT_STACK}`
}

/**
 * 宿主 issue → 文案。
 *
 * @param issue - 宿主给的 issue（契约里是 string，实际是文案键的并集）。
 * @returns 认得的键取当前语言文案，不认得就原样显示（好过空白）。
 */
function issueText(issue: string): string {
  return Object.hasOwn(zh, issue) ? t(issue as TerminalLocaleKey) : issue
}

/**
 * 取错误原文。
 *
 * @param error - 任意抛出物。
 * @returns 可显示的文字。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
