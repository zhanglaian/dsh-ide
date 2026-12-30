/**
 * 右侧栏引导页上的「终端」卡片。
 *
 * ## 为什么不能只给一张"能点就行"的卡片
 *
 * 引导页的卡片是**两层**组成的：终端页签类型声明一条 `guide` 条目（标题 / 描述 /
 * 图标），渲染时平台按 `providerId` 去 `sidebar.right.tab.guide.entry` 槽里找同
 * id 的组件；找不到才退回平台自带的 `EntryBox`。
 *
 * 我们接管了 `terminal` kind（`priority: 'extension'`），于是**生效的类型是我们**，
 * 平台那条「新建终端 + Shell 下拉菜单」卡片（它注册在平台自己的类型 id 上）不再
 * 参与渲染。所以这一版必须把平台卡片的两个既有行为都复刻出来：
 *
 * 1. **图标用平台自己的插画**（`PluginArtworkTerminal`，26px）—— 「文件」「Git」
 *    那几张卡用的都是平台插画；自己画一个灰色 `>_` 会又小又灰，夹在同一列里
 *    一眼就不是一套（用户 2026-10-24 的反馈就是这一条）。
 * 2. **标题右边的 Shell 下拉菜单** —— 点卡片用「上次选的 shell」直接开终端；点
 *    chevron 列出宿主发现的 shell（`webTerminals.launchShells`），选一个就记成
 *    下次默认（`selectShell`）并带着 `shellPath` 打开。
 *
 * 尺寸也照平台卡片来（14px 标题 / 11px 描述 / 14px 20px 内边距 / 56px 最小高度 /
 * `--dsw-radius-xl`），不然同一列里只有这一张"瘦"一点。
 *
 * ## 为什么是手写而不是直接 import 平台组件
 *
 * 平台的 `TerminalGuide` 没有从 `@deepseek-ai/dsh-client-ui-sidebar-terminal/client`
 * 导出，而客户端 bundle 在浏览器里只能 require 9 个**种子模块** —— 直接 import
 * 平台组件就是运行时找不到模块。所以这里用同为种子模块的
 * `@deepseek-ai/dsh-client-ui-primitives` 里的 `Menu` / `Button` /
 * `PluginArtworkTerminal` 拼一张等价卡片。
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  PluginArtworkTerminal,
  ShortcutKeys,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TerminalGuideInjected, TerminalShellsLike } from './injection.js'
import { t } from './locale/index.js'
import { injectStyle } from './styles.js'

/**
 * 终端页签的导航参数。
 *
 * 平台自己的声明在 `dsh-client-ui-sidebar-terminal/lib/types/client/face.d.ts`，而
 * 那个文件**没有**从包的 `./client` 入口导出（`dsh-tunnel-core` 的 `terminal.ts`
 * 也补过同一份）。运行时的契约在正文的 `injection.ts`：它按 `shellPath` 建终端视图。
 * 没有这份声明，`openTab('terminal', { params: { shellPath } })` 过不了类型检查。
 */
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** 终端页签：恢复一个已有终端（`terminalId`），或新开一个（`shellPath`）。 */
    terminal: { terminalId: string } | { shellPath: string }
  }
}

/** 卡片样式。 */
injectStyle(
  'dsh-ide-terminal/guide',
  '.dsh-devtools-terminal-guide{box-sizing:border-box;position:relative;display:flex;align-items:center;gap:14px;' +
    'width:100%;min-height:56px;padding:14px 20px;border:0.5px solid var(--dsw-alias-border-l3);' +
    'border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);' +
    'text-align:left;overflow:hidden}' +
    '.dsh-devtools-terminal-guide:hover{background:var(--dsw-alias-interactive-bg-hover)}' +
    '.dsh-devtools-terminal-guide-main{position:absolute;inset:0;width:100%;height:100%;padding:0;border-radius:0}' +
    '.dsh-devtools-terminal-guide-main:focus-visible{outline-offset:-2px}' +
    '.dsh-devtools-terminal-guide-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;' +
    'width:26px;height:26px;color:var(--dsw-alias-label-secondary);pointer-events:none;position:relative}' +
    '.dsh-devtools-terminal-guide-text{display:flex;flex-direction:column;flex:1;gap:3px;min-width:0;' +
    'pointer-events:none;position:relative}' +
    '.dsh-devtools-terminal-guide-title-row{display:flex;align-items:center;gap:4px;min-width:0}' +
    '.dsh-devtools-terminal-guide-title{font-size:14px;line-height:1.4;white-space:nowrap;overflow:hidden;' +
    'text-overflow:ellipsis}' +
    '.dsh-devtools-terminal-guide-description{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary);' +
    'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.dsh-devtools-terminal-guide-menu{flex:none;display:flex;pointer-events:auto}' +
    '.dsh-devtools-terminal-guide-trigger{flex:none;width:20px;height:20px;padding:0;border-radius:4px}' +
    '.dsh-devtools-terminal-guide-trigger svg{width:14px;height:14px;color:var(--dsw-alias-label-tertiary)}' +
    '.dsh-devtools-terminal-guide-shortcut{pointer-events:none;position:relative}',
)

/** 平台「新建终端」命令的 id（快捷键提示读它）。 */
const TERMINAL_NEW = 'terminal.new'

/** Shell 下拉菜单的状态机。 */
type ShellMenuState =
  | { readonly phase: 'loading' }
  | {
      readonly phase: 'ready'
      readonly shells: TerminalShellsLike['shells']
      readonly selected?: string
    }
  | { readonly phase: 'failed'; readonly message: string }

/** 引导卡片的 props：槽运行时给的运行时 props + 宿主 shell 服务注入面。 */
export type TerminalGuideProps = PropsRuntime<'sidebar.right.tab.guide.entry'> & InjectFace<TerminalGuideInjected>

/**
 * 「终端」引导卡片。
 *
 * @param props - 槽运行时 props（标题 / 描述 / 页签动作）与 shell 注入面。
 * @returns 一张可点的卡片；宿主提供 shell 服务时标题右边还带下拉菜单。
 */
export function TerminalGuide(props: TerminalGuideProps): ReactNode {
  const { useTabInfo, useShortcuts, title, description, loadShells, selectShell } = props
  const { tab } = useTabInfo()
  // 平台在这个位置显示「新建终端」的有效快捷键（默认 Ctrl+`）；绑定被用户改过也显示改后的。
  const shortcut = useShortcuts((entries) => entries.find((entry) => entry.id === TERMINAL_NEW))
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<ShellMenuState>({ phase: 'loading' })

  // 每次打开（或重试）才去问宿主有哪些 shell：列表可能随环境变化，打开时读最新的一份。
  useEffect(() => {
    if (!open || loadShells === undefined) return undefined
    const lifetime = new AbortController()
    loadShells(lifetime.signal).then(
      (choices) => {
        if (lifetime.signal.aborted) return
        setState(
          choices.selectedShell === undefined
            ? { phase: 'ready', shells: choices.shells }
            : { phase: 'ready', shells: choices.shells, selected: choices.selectedShell },
        )
      },
      (error: unknown) => {
        if (lifetime.signal.aborted) return
        setState({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
      },
    )
    return () => {
      lifetime.abort()
    }
  }, [open, attempt, loadShells])

  const items: MenuEntry[] = (() => {
    if (state.phase === 'loading') return [{ id: 'loading', label: t('shellLoading'), disabled: true }]
    if (state.phase === 'failed') {
      return [
        { id: 'error', label: t('failed', { message: state.message }), disabled: true },
        { id: 'retry', label: t('retry') },
      ]
    }
    if (state.shells.length === 0) return [{ id: 'empty', label: t('shellEmpty'), disabled: true }]
    return state.shells.map((shell) => ({ id: shell.path, label: shell.name }))
  })()

  /** 菜单选择：失败项是「重试」，其余是一项 shell。 */
  const choose = (path: string): void => {
    if (state.phase === 'failed') {
      setState({ phase: 'loading' })
      setAttempt((value) => value + 1)
      return
    }
    selectShell?.(path)
    setOpen(false)
    tab.actions.openTab('terminal', { replaceTab: true, params: { shellPath: path } })
  }

  const shellMenu =
    loadShells === undefined ? null : (
      <Menu
        open={open}
        portal
        autoFocus
        align="end"
        className="dsh-devtools-terminal-guide-menu"
        items={items}
        selectedId={state.phase === 'ready' ? state.selected : undefined}
        onClose={() => {
          setOpen(false)
        }}
        onSelect={choose}
        anchor={
          <Button
            variant="ghost"
            className="dsh-devtools-terminal-guide-trigger"
            aria-label={t('shell')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              setState({ phase: 'loading' })
              setOpen((value) => !value)
            }}
          >
            <IconChevronDownOutlineRegular />
          </Button>
        }
      />
    )

  return (
    <div className="dsh-devtools-terminal-guide">
      {/* 整卡可点：绝对定位的透明按钮铺满卡片；文字层 pointer-events:none 让点击穿透到这里。 */}
      <Button
        variant="ghost"
        className="dsh-devtools-terminal-guide-main"
        aria-label={description === undefined ? title : `${title} ${description}`}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => {
          // 与平台终端一致：替换引导页本身（引导页只是空态，不是要保留的页面）。
          tab.actions.openTab('terminal', { replaceTab: true })
        }}
      />
      <span className="dsh-devtools-terminal-guide-icon" aria-hidden="true">
        {/* 平台自己的终端插画 —— 与旁边「文件」「Git」卡片同一套，别再自己画。 */}
        <PluginArtworkTerminal size={description === undefined ? 22 : 26} />
      </span>
      <span className="dsh-devtools-terminal-guide-text">
        <span className="dsh-devtools-terminal-guide-title-row">
          <span className="dsh-devtools-terminal-guide-title" aria-hidden="true">
            {title}
          </span>
          {shellMenu}
        </span>
        {description !== undefined && (
          <span className="dsh-devtools-terminal-guide-description" aria-hidden="true">
            {description}
          </span>
        )}
      </span>
      {shortcut !== undefined && shortcut.keys.length > 0 && (
        <ShortcutKeys keys={shortcut.keys} className="dsh-devtools-terminal-guide-shortcut" />
      )}
    </div>
  )
}
