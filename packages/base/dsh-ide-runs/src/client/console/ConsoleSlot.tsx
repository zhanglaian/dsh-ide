/**
 * **控制台槽位**（票 06）：正文 + 右键菜单。
 *
 * ## 它是什么
 *
 * 一个槽位（运行配置）的日志正文，纯输出：没有过滤条、没有输入框、没有按钮条。
 * 五个消费者共用（运行 / 调试 / 构建 / 服务四个底部窗口 + 右栏「运行」页），
 * 文本来自 `console/buffer.ts` 的模块级槽位缓冲，所以：
 *
 * - 同一槽位在哪都能看到同一份日志；
 * - 「清除日志」清的是**共享缓冲**，所有窗口一起清；
 * - 同一槽位再启动时缓冲由 `applyConsoleFrame()` 按 owner 变化重置，不需要
 *   每个组件各写一遍。
 *
 * 展示层在 `console/view.tsx`（可被 Node SSR 直接渲染）；本文件只做交互：
 * 挂/拆共享日志流、右键坐标、清除 / 复制 / 全选。
 *
 * ## 右键菜单（spec §F）
 *
 * 清除日志 / 复制 / 全选，用平台 `Menu`（`pane-menu.tsx` 的 `PaneContextMenu`，
 * 已被运行配置行与窗口槽位行共用）：`anchorPoint` 锚到**鼠标坐标**
 * （宿主 0.2.2 起旧的「量矩形」API 已删除），`autoFocus` 让菜单可键盘走位，
 * Esc / 点外部关闭由平台菜单负责。
 *
 * 键盘入口：日志正文本身可聚焦（`LogTail` 的正文有 `tabIndex=0`），
 * `Shift+F10` / 菜单键在**正文位置**打开同一个菜单 —— 不是只有鼠标能用。
 *
 * ## 清除日志的语义
 *
 * 只清本地缓冲与 lossy / spill **展示态**：不调宿主端点、不 kill 进程、
 * 不删 spill 文件（见 `buffer.ts` 的 `clearBuffer()`）。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useSyncExternalStore } from 'react'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { stripAnsi } from '../logs.js'
import { PaneContextMenu } from '../pane-menu.js'
import {
  clearConsoleSlot,
  consoleBufferOf,
  EMPTY_CONSOLE_BUFFER,
  subscribeConsoleBuffer,
} from './buffer.js'
import { consoleMenuItems } from './menu-items.js'
import { trackConsoleSlot } from './stream.js'
import { ConsoleBodyView } from './view.js'

/** 右键菜单里的动作 id（选中回调收到它）。 */
export type ConsoleMenuAction = 'clear' | 'copy' | 'selectAll'

/** 控制台槽位的 props。 */
export interface ConsoleSlotProps {
  /** 会话 id（日志流与槽位缓冲的作用域）。 */
  readonly sessionId: string
  /**
   * 槽位键（`routing.ts` 的 `slotKeyOf()`）。
   *
   * `undefined` = 这个窗口还没有当前槽位：显示一行空态，不挂日志流。
   */
  readonly slotKey?: string | undefined
  /** 没有槽位时的空态文案（窗口壳传自己的措辞；省略用通用文案）。 */
  readonly emptyText?: string | undefined
}

/**
 * 控制台槽位（正文 + 右键菜单）。
 *
 * @param props - 见 {@link ConsoleSlotProps}。
 * @returns 正文节点。
 */
export function ConsoleSlot({ sessionId, slotKey, emptyText }: ConsoleSlotProps): ReactNode {
  /** 日志正文滚动容器（「全选」要拿它）。 */
  const boxRef = useRef<HTMLDivElement | null>(null)
  /** 右键菜单的视口坐标。 */
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number } | undefined>(undefined)

  const hasSlot = slotKey !== undefined && slotKey !== ''

  // 挂上槽位：共享流按会话只开一条；这个槽位没被跟踪过时会重新挂流回填历史。
  useEffect(() => {
    if (!hasSlot || slotKey === undefined) return undefined
    return trackConsoleSlot(sessionId, slotKey)
  }, [hasSlot, sessionId, slotKey])

  const subscribe = useCallback(
    (listener: () => void) =>
      hasSlot && slotKey !== undefined
        ? subscribeConsoleBuffer(sessionId, slotKey, listener)
        : () => undefined,
    [hasSlot, sessionId, slotKey],
  )
  const snapshot = useCallback(
    () => (hasSlot && slotKey !== undefined ? consoleBufferOf(sessionId, slotKey) : EMPTY_CONSOLE_BUFFER),
    [hasSlot, sessionId, slotKey],
  )
  // 第三参 = 服务端快照：SSR 直接渲染正文（`view.tsx`）时也用同一份。
  const buffer = useSyncExternalStore(subscribe, snapshot, snapshot)

  /**
   * 打开右键菜单（鼠标坐标）。
   * @param event - 鼠标事件。
   */
  const openAtPointer = (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setMenu({ x: event.clientX, y: event.clientY })
  }

  /**
   * 打开右键菜单（键盘：锚到正文左上角）。
   * @param event - 键盘事件。
   */
  const openAtKeyboard = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const isMenuKey = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)
    if (!isMenuKey) return
    event.preventDefault()
    const box = boxRef.current?.getBoundingClientRect()
    setMenu({ x: (box?.left ?? 0) + 8, y: (box?.top ?? 0) + 8 })
  }

  /**
   * 执行一个菜单动作。
   * @param action - 动作 id。
   */
  const runAction = (action: ConsoleMenuAction): void => {
    if (slotKey === undefined) return
    if (action === 'clear') {
      // 只清本地缓冲：进程、spill 文件都不动。
      clearConsoleSlot(sessionId, slotKey)
      return
    }
    if (action === 'copy') {
      // 复制的是**当前可见文本**（ANSI 已经剥掉，粘出去是干净的一行行日志）。
      void writeClipboard(stripAnsi(buffer.text))
      return
    }
    // 全选走浏览器选区：正文里的文本节点交给 Selection。
    const box = boxRef.current
    if (box === null) return
    const selection = window.getSelection()
    if (selection === null) return
    selection.removeAllRanges()
    selection.selectAllChildren(box)
  }

  return (
    <>
      <ConsoleBodyView
        sessionId={sessionId}
        buffer={buffer}
        {...(slotKey === undefined ? {} : { slotKey })}
        {...(emptyText === undefined ? {} : { emptyText })}
        bodyRef={boxRef}
        onContextMenu={openAtPointer}
        onKeyDown={openAtKeyboard}
      />
      {menu === undefined ? null : (
        <PaneContextMenu
          open
          x={menu.x}
          y={menu.y}
          items={consoleMenuItems(buffer.text !== '')}
          onSelect={(id) => {
            // 菜单在 `onSelect` 之前已经关掉（见 `PaneContextMenu`），这里只做动作。
            runAction(id as ConsoleMenuAction)
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
    </>
  )
}
