/**
 * 槽位工具条（票 06 从 `services-pane.tsx` 抽出的「运行工具条」；pass3 票 02 加
 * 调试窗变体；票 03 加热更新开关）。
 *
 * IDEA 的每个底部工具窗顶部都有一条针对**当前槽位**的工具条。票 06 把它抽成
 * 纯展示组件，供运行 / 调试 / 构建 / 服务四个窗口共用 —— 四处的按钮、禁用原因、
 * aria、顺序只有一份实现。
 *
 * ## 三种变体
 *
 * - `variant: 'slot'`（缺省）= **运行窗 / 构建窗**的启动生命周期工具条：
 *   启动 **或** 重启（两者交替，同时只画一颗）/ 调试 / 停止 / **热更新**（仅实例启动后
 *   显示）。**不画任何调试控制**（继续 / 暂停 / 步进 / 静音）—— 那些只属于正在调试
 *   的会话，运行窗的「运行」页签里出现它们只会让人以为点的是启动；
 * - `variant: 'services'` = **服务窗**工具条：在 `slot` 的生命周期动作之后追加调试
 *   控制与服务窗的断点两颗。服务成员的调试会话按路由落在服务窗（不走调试窗），
 *   所以这里必须有继续 / 单步，否则服务成员一暂停就没有可用动作；
 * - `variant: 'debug'` = **调试窗**的八颗：启动或重启（互斥交替）/ 停止 / 继续 /
 *   暂停 / 步过 / 步入 / 步出 / 静音断点。无活实例时是「启动调试」，有活实例时
 *   只画「重启」。可用性由纯函数
 *   `debugToolbarActionsOf()` 算好（`toolbar-model.ts`），这里只负责画；禁用态把
 *   「为什么不能点」拼进 `title` / `aria-label`（`ToolButton` 一处生效）。
 *
 * 动作**执行**仍然只有一套：运行 / 调试 / 重启（重跑）/ 停止 / 热更新（运行态）走
 * `servicesActionsOf()` + `useSlotControls()`，调试控制直接调 `debug-store` 的函数
 * —— 本文件不新增任何启动/停止实现。
 */
import type { ReactNode } from 'react'
import { useEffect } from 'react'
import type { ServicesActions } from '../services-actions.js'
import { useDebugState, continueDebug, pauseDebug, stepDebug, muteDebugBreakpoints } from '../debug-store.js'
import {
  IconDebug,
  IconHotReload,
  IconMuteBreakpoints,
  IconResume,
  IconStepInto,
  IconStepOut,
  IconStepOver,
  IconViewBreakpoints,
} from '../services-icons.js'
import {
  IconPauseOutlineMedium,
  IconPlayOutlineMedium,
  IconRefreshOutlineMedium,
  IconStopFillMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { installServicesStyles } from '../services-styles.js'
import { devT, type DevLocaleKey } from '../dev-text.js'
import { t } from '../locale/index.js'
import { ToolButton, ToolSeparator } from './tool-button.js'
import {
  debugToolbarActionsOf,
  type DebugToolbarAction,
  type DebugToolbarActionId,
  type DebugToolbarReason,
} from './toolbar-model.js'

/** 断点功能（只有服务窗有地方放断点面板；省略 = 不画断点两颗按钮）。 */
export interface ToolbarBreakpoints {
  /** 断点列表浮层开着吗。 */
  readonly open: boolean
  /** 开 / 关断点列表浮层。 */
  readonly onToggle: () => void
}

/** 工具条变体：运行/构建窗（slot）、服务窗（services，含调试控制）与调试窗（debug）。 */
export type SlotToolbarVariant = 'slot' | 'services' | 'debug'

/** 槽位工具条的 props。 */
export interface SlotToolbarProps {
  /** 会话 id（调试控制 / 断点静音都用它）。 */
  readonly sessionId: string
  /** 动作可用性矩阵（调用方用 `servicesActionsOf` 算）。 */
  readonly actions: ServicesActions
  /** 有动作在飞（防连点）。 */
  readonly busy: boolean
  /** 按配置运行。 */
  readonly onRun: () => void
  /** 按配置调试。 */
  readonly onDebug: () => void
  /** 开 / 关当前实例的热更新（不新起进程）。 */
  readonly onToggleDev: () => void
  /** 重跑（先停再起 / Maven 工具动作）。 */
  readonly onRerun: () => void
  /** 停止当前实例。 */
  readonly onStop: () => void
  /** 断点功能；省略时不画两颗断点按钮。 */
  readonly breakpoints?: ToolbarBreakpoints | undefined
  /**
   * 工具条变体：缺省 = 运行/构建窗的槽位工具条；`services` = 服务窗（追加调试
   * 控制与断点按钮）；`debug` = 调试窗的 IDEA 八颗（继续/暂停/停止/步过/步入/
   * 步出/静音断点/重跑）。
   */
  readonly variant?: SlotToolbarVariant | undefined
}

/** 禁用原因种类 → 开发文案键（zh/en；不是 8 语字典，见 `dev-text.ts` 文件头）。 */
const REASON_KEYS: Readonly<Record<DebugToolbarReason, DevLocaleKey>> = {
  busy: 'services.why.busy',
  notAttached: 'services.why.notAttached',
  notPaused: 'services.why.notPaused',
  alreadyPaused: 'services.why.paused',
  noBreakpoints: 'services.why.noBreakpoints',
  notRunning: 'services.why.notRunning',
  noStart: 'services.why.noStart',
  noRerun: 'services.why.noRerun',
}

/**
 * 热更新开关的**可访问名称**（action label / `title` / `aria-label` 共用）。
 *
 * 三态各有不同的说法，而且都点名**这条实例**（不是工作区级开关）：
 * - 关：说明点下去是开启；
 * - 开：说明点下去是关闭；
 * - 失败：把原因拼进名称 —— 失败态**不能只靠颜色**，读屏 / 色弱用户也要能知道。
 *
 * @param actions - 动作矩阵（`canToggleDev` + `devState` + 原因）。
 * @returns 当前语言下的一句动作名。
 */
function devToggleLabelOf(actions: ServicesActions): string {
  if (!actions.canToggleDev) {
    const base = devT('services.act.dev')
    return actions.devReason === undefined ? base : `${base} · ${actions.devReason}`
  }
  switch (actions.devState) {
    case 'off':
      return devT('services.dev.off')
    case 'on':
      return devT('services.dev.on')
    case 'failed':
      return devT('services.dev.failed', {
        p1: actions.devFailureReason ?? devT('services.dev.noReason'),
      })
  }
}

/**
 * 热更新开关按钮（运行 / 调试 / 服务窗共用同一份）。
 *
 * 仅在 `actions.devVisible`（实例已启动）时渲染；`aria-pressed` 表达热更新会话
 * 是否挂着（开 / 失败都为 true），失败态用名称里的「失败 + 原因」和一个 `!`
 * 标记表达 —— 不只靠颜色。动作仍只有 `useSlotControls().toggleDev` 一条链路。
 *
 * @param props - 动作矩阵 / busy / 开关回调。
 * @returns 按钮节点；不可见时为 null。
 */
function DevToggleButton({
  actions,
  busy,
  onToggleDev,
}: {
  readonly actions: ServicesActions
  readonly busy: boolean
  readonly onToggleDev: () => void
}): ReactNode {
  if (!actions.devVisible) return null
  return (
    <ToolButton
      name="dev"
      label={devToggleLabelOf(actions)}
      active={actions.devState !== 'off'}
      danger={actions.devState === 'failed'}
      disabled={busy || !actions.canToggleDev}
      onClick={onToggleDev}
    >
      <IconHotReload size={13} />
      {actions.devState === 'failed' ? (
        <span style={S.devFailureMark} aria-hidden="true">
          !
        </span>
      ) : null}
    </ToolButton>
  )
}

/**
 * 一个槽位的工具条。
 *
 * @param props - 见 {@link SlotToolbarProps}。
 * @returns 工具条节点。
 */
export function SlotToolbar({
  sessionId,
  actions,
  busy,
  onRun,
  onDebug,
  onToggleDev,
  onRerun,
  onStop,
  breakpoints,
  variant = 'slot',
}: SlotToolbarProps): ReactNode {
  const debug = useDebugState(sessionId)
  const paused = debug.phase === 'paused'
  const attached = debug.phase === 'running' || paused || debug.phase === 'attaching'
  const muted = debug.muted === true
  // 工具条可能比服务窗口先挂载（运行 / 调试 / 构建窗）：样式必须自己保证在。
  useEffect(() => installServicesStyles(), [])

  if (variant === 'debug') {
    return (
      <DebugToolbar
        sessionId={sessionId}
        actions={actions}
        busy={busy}
        muted={muted}
        onStart={onDebug}
        onToggleDev={onToggleDev}
        onRerun={onRerun}
        onStop={onStop}
      />
    )
  }

  return (
    <div style={S.toolbar} data-runs-slot-toolbar>
      {/*
        启动 / 重启**交替**（同一时刻只画一颗）：
        - 有活实例（排队 / 启动中 / 运行中 / 停止中）→ 只画「重启」；
        - 没有活实例（含已停止 / 启动失败）→ 只画「启动」。
        以前两颗同时渲染，运行中还能再点启动，语义重叠且容易误点。
      */}
      {actions.canStop ? (
        <ToolButton
          name="rerun"
          label={actions.canRerun ? t('svc.act.rerun') : (actions.rerunReason ?? t('svc.act.rerun'))}
          disabled={busy || !actions.canRerun}
          onClick={onRerun}
        >
          <IconRefreshOutlineMedium size={13} />
        </ToolButton>
      ) : (
        <ToolButton
          name="run"
          label={actions.canRun ? t('svc.act.run') : (actions.runReason ?? t('svc.act.run'))}
          disabled={busy || !actions.canRun}
          onClick={onRun}
        >
          <IconPlayOutlineMedium size={13} />
        </ToolButton>
      )}
      <ToolButton
        name="debug"
        label={actions.canDebug ? t('svc.act.debug') : (actions.debugReason ?? t('svc.act.debug'))}
        disabled={busy || !actions.canDebug}
        onClick={onDebug}
      >
        <IconDebug size={13} />
      </ToolButton>
      <ToolButton name="stop" label={devT('services.act.stop')} danger disabled={busy || !actions.canStop} onClick={onStop}>
        <IconStopFillMedium size={13} />
      </ToolButton>
      {/*
        票 03 / spec D6：热更新开关放在生命周期动作之后（运行 / 调试 / 重跑 / 停止 / 热更新）。
        它是**当前实例的运行态动作**：实例未启动（无实例 / 排队 / 已停止）时不渲染；
        启动后才出现。`aria-pressed` 表达"热更新会话是否挂着"（开 / 失败都为 true），
        失败态另外用名称里的「失败 + 原因」和一个 ! 标记表达 —— 不只靠颜色。
      */}
      <DevToggleButton actions={actions} busy={busy} onToggleDev={onToggleDev} />
      {/*
        只有服务窗才有调试控制：服务成员（serviceMember: true）的调试会话按路由
        落在服务窗，而不是调试窗。运行 / 构建窗只有生命周期动作，不出现这些按钮。
      */}
      {variant === 'services' ? (
        <>
          <ToolSeparator />
          <ToolButton
            name="resume"
            label={devT('services.act.resume')}
            disabled={!paused}
            onClick={() => void continueDebug(sessionId)}
          >
            {/* 继续（放行）用圆环播放 IconResume，绝不复用启动的播放三角。 */}
            <IconResume size={15} />
          </ToolButton>
          <ToolButton
            name="pause"
            label={devT('services.act.pause')}
            disabled={!attached || paused}
            onClick={() => void pauseDebug(sessionId)}
          >
            <IconPauseOutlineMedium size={13} />
          </ToolButton>
          <ToolButton
            name="over"
            label={devT('services.act.over')}
            disabled={!paused}
            onClick={() => void stepDebug(sessionId, 'over')}
          >
            <IconStepOver size={15} />
          </ToolButton>
          <ToolButton
            name="into"
            label={devT('services.act.into')}
            disabled={!paused}
            onClick={() => void stepDebug(sessionId, 'into')}
          >
            <IconStepInto size={15} />
          </ToolButton>
          <ToolButton
            name="out"
            label={devT('services.act.out')}
            disabled={!paused}
            onClick={() => void stepDebug(sessionId, 'out')}
          >
            <IconStepOut size={15} />
          </ToolButton>
          {breakpoints === undefined ? null : (
            <>
              <ToolSeparator />
              <ToolButton
                label={devT('services.act.viewBreakpoints')}
                active={breakpoints.open}
                disabled={debug.breakpoints.length === 0}
                onClick={breakpoints.onToggle}
              >
                <IconViewBreakpoints size={15} />
              </ToolButton>
              <ToolButton
                label={muted ? devT('services.act.unmuteBreakpoints') : devT('services.act.muteBreakpoints')}
                active={muted}
                disabled={debug.breakpoints.length === 0}
                onClick={() => void muteDebugBreakpoints(sessionId, !muted)}
              >
                <IconMuteBreakpoints size={15} />
              </ToolButton>
            </>
          )}
        </>
      ) : null}
    </div>
  )
}

/**
 * 工具条尾部的**一行失败/结果提示**（放不下就省略，完整文本在 `title`）。
 *
 * 运行 / 调试 / 构建 / 服务四个窗口都把这颗提示放在同一条 22px 工具条行里（不是
 * 另起一行，spec pass3 §E 的密度要求）；票 03 从 `window-panes.tsx` 抽到这里，
 * 服务窗复用同一份，不再各写一个 span。
 *
 * @param props - 提示文本（省略 = 不画）。
 * @returns 提示节点；没有文本时为 null。
 */
export function ToolbarNotice({ text }: { readonly text: string | undefined }): ReactNode {
  if (text === undefined) return null
  return (
    <span style={S.notice} title={text}>
      {text}
    </span>
  )
}

/**
 * 调试窗工具条：启动或重启 | 停止 | 热更新（实例启动后显示）| 继续 / 暂停 |
 * 步过 / 步入 / 步出 | 静音断点。
 *
 * 每颗按钮的可用性与禁用原因都来自纯函数 {@link debugToolbarActionsOf}；禁用时
 * 把原因拼进 `title` / `aria-label`（读一次就知道"为什么是灰的"）。
 *
 * @param props - 会话 / 动作矩阵 / busy / 静音态 / 重跑与停止回调。
 * @returns 工具条节点。
 */
function DebugToolbar({
  sessionId,
  actions,
  busy,
  muted,
  onStart,
  onToggleDev,
  onRerun,
  onStop,
}: {
  readonly sessionId: string
  readonly actions: ServicesActions
  readonly busy: boolean
  readonly muted: boolean
  readonly onStart: () => void
  readonly onToggleDev: () => void
  readonly onRerun: () => void
  readonly onStop: () => void
}): ReactNode {
  const debug = useDebugState(sessionId)
  const matrix = debugToolbarActionsOf({
    phase: debug.phase,
    breakpointCount: debug.breakpoints.length,
    muted,
    busy,
    actions,
  })

  /**
   * 一颗按钮的基础文字（启用态）。
   * @param id - 动作 id。
   * @returns 当前语言下的动作名。
   */
  const baseLabel = (id: DebugToolbarActionId): string => {
    switch (id) {
      case 'start':
        return devT('services.act.startDebug')
      case 'resume':
        return devT('services.act.resume')
      case 'pause':
        return devT('services.act.pause')
      case 'stop':
        return devT('services.act.stop')
      case 'over':
        return devT('services.act.over')
      case 'into':
        return devT('services.act.into')
      case 'out':
        return devT('services.act.out')
      case 'mute':
        return muted ? devT('services.act.unmuteBreakpoints') : devT('services.act.muteBreakpoints')
      case 'rerun':
        return t('svc.act.rerun')
    }
  }

  /**
   * 禁用原因的人话：重跑优先用 `servicesActionsOf()` 给的更具体的原因。
   * @param action - 矩阵项。
   * @returns 原因文字；启用时为 undefined。
   */
  const reasonOf = (action: DebugToolbarAction): string | undefined => {
    if (action.enabled || action.reason === undefined) return undefined
    if (action.reason === 'noStart' && actions.debugReason !== undefined) return actions.debugReason
    if (action.reason === 'noRerun' && actions.rerunReason !== undefined) return actions.rerunReason
    return devT(REASON_KEYS[action.reason])
  }

  /**
   * 点击动作（执行仍然只有一套：debug-store / useSlotControls 的回调）。
   * @param id - 动作 id。
   */
  const runAction = (id: DebugToolbarActionId): void => {
    switch (id) {
      case 'start':
        onStart()
        return
      case 'resume':
        void continueDebug(sessionId)
        return
      case 'pause':
        void pauseDebug(sessionId)
        return
      case 'stop':
        onStop()
        return
      case 'over':
        void stepDebug(sessionId, 'over')
        return
      case 'into':
        void stepDebug(sessionId, 'into')
        return
      case 'out':
        void stepDebug(sessionId, 'out')
        return
      case 'mute':
        void muteDebugBreakpoints(sessionId, !muted)
        return
      case 'rerun':
        onRerun()
        return
    }
  }

  /**
   * 一颗按钮的图标。
   * @param id - 动作 id。
   * @returns 图标节点。
   */
  const iconOf = (id: DebugToolbarActionId): ReactNode => {
    switch (id) {
      case 'start':
        // 调试窗的启动是「调试启动」：用调试（小虫子）图标，不是普通运行的播放三角。
        return <IconDebug size={13} />
      case 'resume':
        // 继续（放行）不是「启动」：用圆环播放，避免和运行 / 调试启动的播放三角混淆。
        return <IconResume size={15} />
      case 'pause':
        return <IconPauseOutlineMedium size={13} />
      case 'stop':
        return <IconStopFillMedium size={13} />
      case 'over':
        return <IconStepOver size={15} />
      case 'into':
        return <IconStepInto size={15} />
      case 'out':
        return <IconStepOut size={15} />
      case 'mute':
        return <IconMuteBreakpoints size={15} />
      case 'rerun':
        return <IconRefreshOutlineMedium size={13} />
    }
  }

  /** 分组边界（启动或重启/停止 | 继续/暂停/步进 | 静音断点）。 */
  const SEPARATOR_AFTER: ReadonlySet<DebugToolbarActionId> = new Set(['stop', 'out'])

  return (
    <div style={S.toolbar} data-runs-slot-toolbar data-runs-debug-toolbar="">
      {matrix.map((action) => {
        const reason = reasonOf(action)
        // 禁用态：把原因拼进 title / aria-label（ToolButton 两处都写），不能只有灰。
        const label = reason === undefined ? baseLabel(action.id) : `${baseLabel(action.id)} · ${reason}`
        return (
          <span key={action.id} style={S.group}>
            <ToolButton
              name={action.id}
              label={label}
              danger={action.id === 'stop'}
              active={action.active === true}
              disabled={!action.enabled}
              onClick={() => {
                runAction(action.id)
              }}
            >
              {iconOf(action.id)}
            </ToolButton>
            {action.id === 'stop' ? (
              <DevToggleButton actions={actions} busy={busy} onToggleDev={onToggleDev} />
            ) : null}
            {SEPARATOR_AFTER.has(action.id) ? <ToolSeparator /> : null}
          </span>
        )
      })}
    </div>
  )
}

/** 工具条横向容器（服务窗与四个窗口一致：可滚动、不换行）。 */
const S = {
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: '0px',
    padding: '0px 2px',
    flex: '0 1 auto',
    minWidth: 0,
    height: '100%',
    // 栏被拖窄时按钮还能横向滚（不换行、不裁掉最后一个），滚轮/触控板都能滚
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
  },
  /** 分组包裹（分隔条跟在组尾，不额外占位）。 */
  group: { display: 'inline-flex', alignItems: 'center' },
  /**
   * 失败态的 `!` 标记（热更新按钮内）。
   *
   * 失败不能只靠红色表达：图标旁常驻一个 ! ，名称里再带「失败 + 原因」。
   */
  devFailureMark: {
    marginLeft: '-1px',
    fontSize: '9px',
    fontWeight: 700,
    lineHeight: 1,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  /** 工具条尾部的失败提示（一行省略，完整文本在 title 里）。 */
  notice: {
    flex: '0 1 auto',
    minWidth: 0,
    fontSize: '10px',
    color: 'var(--dsw-alias-state-error-primary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
} as const
