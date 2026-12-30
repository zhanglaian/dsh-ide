/**
 * 控制台槽位的**纯展示层**（票 06）。
 *
 * 为什么从 `ConsoleSlot.tsx` 里拆出来：右键菜单要用平台 `Menu`
 * （`dsh-client-ui-primitives`），那个包只能在浏览器运行时按种子模块加载 ——
 * Node 里的 SSR 断言（「控制台无 input / 无过滤条」）需要能**直接渲染正文**。
 * 所以：
 *
 * - 本文件只依赖 `LogTail` / 文案 / 缓冲数据结构，能在 Node 的 `renderToStaticMarkup`
 *   里渲染；
 * - `ConsoleSlot.tsx` 是本文件的**交互外壳**（右键坐标、清除/复制/全选、菜单）。
 *
 * 正文永远是"一片输出"：没有过滤条、没有输入框（spec §F），也不显示
 * lossy / spill 的提示条 —— 底部控制台只保留日志本身。
 */
import type { KeyboardEvent, MutableRefObject, MouseEvent, ReactNode } from 'react'
import type { ConsoleBuffer } from './buffer.js'
import { LogTail } from '../logs.js'
import { openSourceLink } from '../nav-action.js'
import { t } from '../locale/index.js'

/** 控制台正文的展示 props。 */
export interface ConsoleBodyViewProps {
  /** 会话 id（日志里的文件链接跳转用）。 */
  readonly sessionId: string
  /** 槽位缓冲（文本 / lossy / spill 展示态）。 */
  readonly buffer: ConsoleBuffer
  /** 槽位键；`undefined` = 没有当前槽位（空态）。 */
  readonly slotKey?: string | undefined
  /** 空态文案。 */
  readonly emptyText?: string | undefined
  /** 日志正文滚动容器（「全选」用）。 */
  readonly bodyRef?: MutableRefObject<HTMLDivElement | null> | undefined
  /** 右键（鼠标坐标由外壳处理）。 */
  readonly onContextMenu?: ((event: MouseEvent<HTMLDivElement>) => void) | undefined
  /** 键盘打开右键菜单（Shift+F10 / 菜单键）。 */
  readonly onKeyDown?: ((event: KeyboardEvent<HTMLDivElement>) => void) | undefined
}

/**
 * 控制台槽位的正文（纯展示，不含右键动作）。
 *
 * @param props - 见 {@link ConsoleBodyViewProps}。
 * @returns 正文节点。
 */
export function ConsoleBodyView({
  sessionId,
  buffer,
  slotKey,
  emptyText,
  bodyRef,
  onContextMenu,
  onKeyDown,
}: ConsoleBodyViewProps): ReactNode {
  const hasSlot = slotKey !== undefined && slotKey !== ''
  return (
    <div
      style={S.root}
      {...(slotKey === undefined ? {} : { 'data-console-slot': slotKey })}
      {...(onContextMenu === undefined ? {} : { onContextMenu })}
      {...(onKeyDown === undefined ? {} : { onKeyDown })}
    >
      {hasSlot ? (
        <>
          <LogTail
            text={buffer.text}
            bytes={buffer.bytes}
            lossy={buffer.lossy}
            minimal
            highlightErrors
            {...(bodyRef === undefined ? {} : { bodyRef })}
            // 票 18：`Foo.java:42` 单击跳编辑器（拖选复制时不抢点击；非工作区给可读提示）。
            onOpenLink={(path, line, column) =>
              openSourceLink(sessionId, path, {
                ...(line === undefined ? {} : { line }),
                ...(column === undefined ? {} : { column }),
              })
            }
          />
        </>
      ) : (
        <div style={S.empty} role="status" data-console-empty>
          {emptyText ?? t('console.noSlot')}
        </div>
      )}
    </div>
  )
}

/** 样式（只走 `--dsw-*` 令牌）。 */
const S = {
  root: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, minWidth: 0 },
  empty: {
    flex: '1 1 auto',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '12px',
    fontSize: '11px',
    color: 'var(--dsw-alias-label-tertiary)',
    textAlign: 'center',
  },
} as const
