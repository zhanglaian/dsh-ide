/**
 * 编辑器左侧的**运行入口**（v3 的主入口；左键直接运行，右键弹平台菜单）。
 *
 * ▶ 不再自己占一条 gutter：它和问题徽标共用**信号列**（`signal-gutter.ts`），
 * 位置在行号与折箭之间。本文件只提供标记与手势，列的挂载归 `CodeEditor`。
 *
 * ## 行为（对齐 IDEA）
 *
 * - 哪个文件、哪一行有 ▶ 由各语言 / 运行时 / 框架插件客户端注册的 detector
 *   决定（本文件不再认识具体语言）；
 * - 未建配置：灰色 ▶；已建配置：**绿色** ▶（`api.configuredLines` 给行号）；
 * - **左键（或键盘 Enter / 空格、触屏短按）→ 直接运行**；
 * - **右键 / Shift+F10 / 下箭头 / ContextMenu 键 / 触屏长按 → 弹菜单**：
 *   运行 / 调试（能力说不可运行 / 不可调试时对应项整项不出现）/ 分隔 / 打开运行
 *   配置。菜单选中后启动类动作走**和以前完全一样**的启动链路（先建配置再启动）；
 * - 触屏**短按**仍然是直接运行（长按才弹菜单）；合成的 mousedown 忽略，
 *   所以一次 tap 不会既跑一次又弹一次菜单；
 * - 失败（文件不在 Maven 模块里、脚本不存在…）→ 编辑器顶部弹一句原因，
 *   绝不"点了没反应"。run-failure-and-diagnostics 票 01 起，**启动失败**已经以
 *   控制台形态落在正确的底部工具窗（运行 / 调试 / 构建 / 服务），编辑器只弹一句
 *   短提示（长原因 / 诊断 / 完整日志在那边可滚动、可复制）。
 *
 * ## 菜单为什么不在本文件里画
 *
 * 票 07 把票 02 手写的那套 DOM 菜单（`showMenu` + 内联 `MENU_STYLE` + WeakMap 收口）
 * **整块删了**，换成平台 `Menu`：它自带视口钳制、portal（不被编辑器 overflow 裁切）、
 * 键盘走位 / Enter / Esc、以及主题令牌。本文件只产出一份**纯数据的请求**
 * （`RunMenuRequest`，见 `requestMenuOf` 的调用点），由 React 层
 * `run-menu.tsx` 渲染 —— gutter 事件发生在 CodeMirror 的 DOM 层，没有 React 上下文，
 * 所以用 `RunMenuHost` 这个一方法接口把手势转交给宿主（`CodeEditor` 里的
 * `RunMenuLayer`）。`runMenuEntries` 与 `gutterGestureOf` 都是纯函数，单测直接断言。
 *
 * ## 判据归插件
 *
 * 编辑器里的锚点来自 runs 汇总的客户端 detector（`api.anchors`）；点击后宿主按
 * `kind` 找同名 `want` 的插件 provider，用**磁盘文本**重新校验并 materialize。
 * 插件的客户端 detector 与宿主 materialize 共用自己包里的一份纯扫描函数，行号
 * 与判定不跨包复制。基础编辑器与 shared 只保留通用契约和 npm 脚本这一份通用判据。
 *
 * ## 发给宿主的只有位置
 *
 * 主类名由宿主读磁盘重新得出 —— 缓冲区可能还没保存（用户刚打了一半），
 * 拿它去跑就是在跑一个不存在的东西。
 *
 * ## 跨 bundle 的调试 / 运行 / 打开配置入口
 *
 * runs 包按结构提供 `launch(..., mode)` / `debugSupport(...)` / `runSupport(...)` /
 * `openConfig(...)`；这里**不 import 它的运行时值**，只在类型上声明可选方法。
 * 任一成员缺席（旧版运行组件）时对应菜单项**不渲染** —— 不可用的动作不出现，
 * 不画灰按钮。
 *
 * 运行能力同样由 runs 侧读宿主给的 `config.capability.run`（ADR-0014）：已有配置
 * 说不能运行时「运行」项不出现；锚点还没有配置时 runs 侧保持乐观（gutter 是建
 * 配置入口）。gutter 自己**不再按锚点种类 / `run.via` 判**。文件插件不 import
 * runs 的实现，所以热更新的概念在这里不存在：菜单固定为 运行 / 调试 / 打开运行
 * 配置（spec D5）。
 */
import { RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state'
import { EditorView, GutterMarker, ViewPlugin, gutter, type BlockInfo } from '@codemirror/view'
import type { EditorRunAnchor, EditorRunApi, EditorRunMark, EditorRunOutcome } from './run-api.js'
import { showEditorNotice } from './notice.js'
import { t } from '../locale/index.js'

/** 超过这个长度的文件不扫锚点（gutter 不该在大文件上每次按键扫全文）。 */
const MAX_SCAN_CHARS = 400_000

/** 长按判定时长（毫秒）。 */
const LONG_PRESS_MS = 500

/** 长按后到 mousedown 之间还认作"触屏"的窗口（毫秒）。 */
const TOUCH_SUPPRESS_MS = 900

/**
 * 启动模式：gutter 菜单能发起的两种（运行 / 调试）。
 *
 * 热更新**不是启动模式**（spec D2 / D5）：它挂在已运行实例上、由会话视图工具栏
 * 负责，gutter 里不再有它。
 */
export type GutterLaunchMode = 'run' | 'debug'

/**
 * 一条锚点的**运行能力**（runs 侧读宿主 `config.capability.run` 后给的快照）。
 *
 * 与 {@link GutterDebugSupport} 同一套跨 bundle 手法：文件插件只消费布尔值。
 * - 已落盘配置 `supported: false` → 「运行」项**整项不出现**（spec D5：不可用的
 *   动作不画灰）；
 * - 锚点还没有落盘配置 → runs 侧保持乐观（`supported: true`，gutter 是建配置入口）；
 * - 旧版 runs 没有 `runSupport` → 菜单保持今天的形状（运行项恒在，不回退推导）。
 */
export interface GutterRunSupport {
  /** 这条锚点对应的配置能不能运行。 */
  readonly supported: boolean
  /** 不可用原因（给人看的一句话；可用时省略）。 */
  readonly reason?: string
}

/**
 * 一条锚点的**调试能力**（runs 侧读宿主 `config.capability.debug` 后给的快照）。
 *
 * 文件插件只消费布尔值：`supported: false`（兜底 / 单文件运行 / 缺 dev loop /
 * 运行组件太旧）时「调试」项**整项不出现**（spec D5：不可用的动作不画灰）。
 */
export interface GutterDebugSupport {
  /** 这条锚点对应的配置能不能调试。 */
  readonly supported: boolean
  /** 不可用原因（给人看的一句话；可用时省略）。 */
  readonly reason?: string
}

/**
 * runs 包可以额外提供的调试 / 打开配置面（结构类型；旧版没有）。
 *
 * 与 `run-api.ts` 的 `EditorRunApi` 同一套手法：不 import runs 的代码，只声明
 * 真正用到的成员。缺一个成员时对应菜单项不渲染（见 {@link runMenuEntries}）。
 */
export interface GutterLaunchApi extends EditorRunApi {
  /**
   * 建配置后按模式启动（`run` 是 `launch(..., 'run')` 的旧名字）。
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   * @param mode - `run` / `debug`。
   * @returns 启动结果。
   */
  launch?(
    sessionId: string,
    path: string,
    anchor: EditorRunAnchor,
    mode: GutterLaunchMode,
  ): Promise<EditorRunOutcome>
  /**
   * 打开这条锚点对应的运行配置（runs 新版才有；缺省 = 这一项不出现）。
   *
   * 打开的是**运行配置编辑器**（不是启动），所以不给返回值：配置面板自己有
   * 错误区，这里弹提示反而两处报同一件事。
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   */
  openConfig?(sessionId: string, path: string, anchor: EditorRunAnchor): void
  /**
   * 这条锚点对应的配置能不能调试（**同步**：菜单打开那一刻就要决定出不出现）。
   *
   * 能力由 runs 侧读宿主给的 `config.capability.debug`（ADR-0014）；旧版 runs
   * 没有这个成员时「调试」项不出现（不可用动作不渲染）。
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   * @returns 可调试性 + 不可用原因。
   */
  debugSupport?(sessionId: string, path: string, anchor: EditorRunAnchor): GutterDebugSupport
  /**
   * 这条锚点对应的配置能不能运行（**同步**：菜单打开那一刻就要决定出不出现）。
   *
   * 能力由 runs 侧读宿主给的 `config.capability.run`（ADR-0014）：已落盘配置说
   * 不可运行时「运行」项不出现；锚点还没有配置时 runs 侧返回乐观值（gutter 是
   * 建配置入口）。旧版 runs 没有这个成员时运行项照旧出现（今天的菜单形状，
   * 不回退到按锚点种类猜）。
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   * @returns 可运行性 + 不可用原因。
   */
  runSupport?(sessionId: string, path: string, anchor: EditorRunAnchor): GutterRunSupport
}

/** 一条锚点的 gutter 标记（▶）。 */
class RunMark extends GutterMarker {
  /**
   * @param configured - 已经有配置（画绿色）。
   * @param label - hover 文案。
   * @param line - 1-based 行号（菜单 / 键盘操作靠它回查锚点）。
   */
  constructor(
    readonly configured: boolean,
    readonly label: string,
    readonly line: number,
  ) {
    super()
  }

  override toDOM(): Node {
    const span = document.createElement('span')
    span.className = this.configured ? 'dsh-files-run-mark is-configured' : 'dsh-files-run-mark'
    /* 三角形由 CSS 画（`::before` + border），不依赖字体里的 ▶ 字形：字形大小随
     * 字体/缩放漂，也和右边 12px 的问题徽标对不齐。 */
    span.title = this.label
    span.setAttribute('role', 'button')
    span.setAttribute('aria-label', this.label)
    // 键盘可达 —— Enter/空格运行，Shift+F10 / ContextMenu / 下箭头开菜单；
    // 桌面左键直接运行，右键（contextmenu）开同一个菜单。
    span.setAttribute('tabindex', '0')
    span.setAttribute('aria-haspopup', 'menu')
    span.setAttribute('data-run-line', String(this.line))
    return span
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof RunMark &&
      other.configured === this.configured &&
      other.label === this.label &&
      other.line === this.line
    )
  }
}

/** "重算一次"的信号（配置变化时用；文档变化由 `docChanged` 覆盖）。 */
const refreshMarks = StateEffect.define<null>()

/** 菜单项 id（运行 / 调试 / 打开运行配置；spec D5：固定三项，没有第四项）。 */
export type RunMenuId = 'run' | 'debug' | 'open-config'

/** 菜单里的一项（模型层，纯函数产出；React 渲染与测试共用）。 */
export interface RunMenuEntry {
  /** 动作 id。 */
  readonly id: RunMenuId
  /** 菜单文字（已过 `t()`）。 */
  readonly label: string
  /**
   * 能不能点。
   *
   * ★ 今天恒为 true：不可用的动作**整项不出现**（spec D5 不画灰按钮），所以
   *   构造器只产出可执行项。字段保留给"禁用但仍可见"的将来需求。
   */
  readonly enabled: boolean
  /** 行尾提示：可用时是快捷键（`Shift+F10` / `Shift+F9`）。 */
  readonly hint?: string
  /** 无障碍名字。 */
  readonly ariaLabel: string
  /** 这一项前面画一条分隔线（今天只有「打开运行配置」）。 */
  readonly separatorBefore: boolean
}

/**
 * 这个锚点的 gutter 菜单结构（纯函数：不含 DOM，单测直接断言）。
 *
 * ## 能力表（spec D5）
 *
 * | 条件 | 运行 | 调试 | 打开运行配置 |
 * | --- | --- | --- | --- |
 * | 没配置 / 旧版 runs 无 `runSupport` / `runSupport.supported === true` | 出现 | — | — |
 * | 已落盘配置 `runSupport.supported === false` | **不出现** | — | — |
 * | runs 提供 `launch` **且** `debugSupport.supported === true` | — | 出现 | — |
 * | 否则（npm 锚点 / 兜底 / 单文件运行 / 旧运行组件 / 锚点无配置且非 Java）| — | **不出现** | — |
 * | runs 提供 `openConfig` | — | — | 出现 |
 * | 否则 | — | — | **不出现** |
 *
 * 菜单的完整集合是**三项**（运行 / 调试 / 打开运行配置），任何锚点、任何实例
 * 状态下都不会出现第四项。不可用的动作**不渲染**（不画灰按钮、不写禁用原因）。
 *
 * 运行 / 调试能力由 runs 侧从宿主给的 `config.capability.run` /
 * `config.capability.debug` 映射而来（ADR-0014）：这里只认布尔值，**不再**按
 * 锚点种类 / `run.via` 推导。锚点还没有落盘配置时运行项保持乐观（gutter 是建
 * 配置入口），配置建出来之后下一次弹菜单按真实能力判。
 *
 * 分隔线在「打开运行配置」之前，由 {@link RunMenuEntry.separatorBefore} 表达。
 *
 * @param options - 锚点种类 + runs 提供的三项能力（运行 / 调试 / 启动 / 打开配置）。
 * @returns 菜单项（运行 / 调试 / 打开运行配置，不可用项已剔除）。
 */
export function runMenuEntries(options: {
  readonly anchorKind: EditorRunAnchor['kind']
  /** runs 提供 `launch`（调试入口）。 */
  readonly launchAvailable: boolean
  /** runs 提供 `openConfig`（能打开运行配置编辑器）。 */
  readonly openConfigAvailable?: boolean
  /**
   * 锚点的运行能力；`undefined` = 旧版 runs 没有 `runSupport`（保持今天的菜单
   * 形状：运行项照旧出现，不回退到按锚点种类猜）。
   */
  readonly run?: GutterRunSupport | undefined
  /**
   * 锚点的调试能力；`undefined` = 旧版 runs 没有 `debugSupport`（无从判断 →
   * 调试项不出现，不回退到按锚点种类猜）。
   */
  readonly debug?: GutterDebugSupport | undefined
}): readonly RunMenuEntry[] {
  const entries: RunMenuEntry[] = []
  /*
   * 运行项：已落盘配置的能力说不可运行时**整项不出现**（spec D5 不画灰项）；
   * 没有配置 / 旧版 runs 没有 `runSupport` 时保持乐观（今天的形状）。
   */
  if (options.run?.supported !== false) {
    entries.push({
      id: 'run',
      label: t('run.menu.run'),
      enabled: true,
      hint: 'Shift+F10',
      ariaLabel: t('run.menu.run'),
      separatorBefore: false,
    })
  }
  // 调试项只在实际可调试时出现；原因不需要渲染（spec D5 不画灰项）。
  if (options.launchAvailable && options.debug?.supported === true) {
    entries.push({
      id: 'debug',
      label: t('run.menu.debug'),
      enabled: true,
      hint: 'Shift+F9',
      ariaLabel: t('run.menu.debug'),
      separatorBefore: false,
    })
  }
  if (options.openConfigAvailable === true) {
    entries.push({
      id: 'open-config',
      label: t('run.menu.openConfig'),
      enabled: true,
      ariaLabel: t('run.menu.openConfig'),
      separatorBefore: true,
    })
  }
  return entries
}

/** 一次 gutter 手势的结论（纯数据；事件层只负责填坐标与行号）。 */
export type GutterGesture =
  | { readonly type: 'menu'; readonly line: number; readonly x: number; readonly y: number }
  | { readonly type: 'run'; readonly line: number }
  | { readonly type: 'ignore' }

/** 手势来源（桌面鼠标 / 右键菜单事件 / 键盘）。触屏短按由 pointerup 计时器单独处理。 */
export type GutterGestureInput =
  | {
      readonly type: 'mouse'
      /** `MouseEvent.button`。 */
      readonly button: number
      /** 最近是否发生过触屏（合成的 mousedown 要交给 pointerup 决定 tap / 长按）。 */
      readonly touchRecent: boolean
      readonly line: number
      readonly x: number
      readonly y: number
    }
  | { readonly type: 'context-menu'; readonly line: number; readonly x: number; readonly y: number }
  | {
      readonly type: 'key'
      /** `KeyboardEvent.key`。 */
      readonly key: string
      readonly shiftKey: boolean
      readonly line: number
      readonly x: number
      readonly y: number
    }

/** 什么都不做的结论（共享常量：避免热点路径每次都新造对象）。 */
const IGNORE: GutterGesture = { type: 'ignore' }

/**
 * 一次手势该做什么（纯函数：事件层把 `button` / `key` / 坐标填进来即可）。
 *
 * 这里单独抽出来是因为左键 / 右键 / 键盘手势的语义最容易在后续重构里悄悄漂移，
 * 单测直接钉这个函数的输出。
 *
 * 规则：
 * - 左键（且不是触屏合成的 mousedown）→ 直接运行；
 * - 右键菜单事件 → 菜单；
 * - Enter / 空格 → 直接运行（票 02 的键盘快捷路径保留）；
 * - Shift+F10 / ContextMenu 键 / 下箭头 → 菜单；
 * - 其余（含触屏合成的 mousedown、Esc）→ 不处理。
 *
 * @param input - 手势来源。
 * @returns 菜单 / 运行 / 不处理。
 */
export function gutterGestureOf(input: GutterGestureInput): GutterGesture {
  if (input.type === 'mouse') {
    if (input.button !== 0) return IGNORE
    // 触屏合成的 mousedown：交给 pointerup —— 短按运行、长按弹菜单，只做一次。
    if (input.touchRecent) return IGNORE
    return { type: 'run', line: input.line }
  }
  if (input.type === 'context-menu') {
    return { type: 'menu', line: input.line, x: input.x, y: input.y }
  }
  if (input.key === 'Enter' || input.key === ' ') {
    return { type: 'run', line: input.line }
  }
  if ((input.key === 'F10' && input.shiftKey) || input.key === 'ContextMenu' || input.key === 'ArrowDown') {
    return { type: 'menu', line: input.line, x: input.x, y: input.y }
  }
  return IGNORE
}

/**
 * 菜单锚点与翻边方向（纯函数：单测直接断言"锚在鼠标坐标、下半屏往上翻"）。
 *
 * 平台 `Menu` 的指针锚定参数是 `anchorPoint`（与 `event.clientX/clientY` 同一
 * 客户端视口坐标系）；**0.2.2 起旧的「量矩形」定位参数已被删除**，而且宿主不会 spread
 * 未知 props —— 旧写法在运行时会被静默丢弃。所以这里只产出 `anchorPoint`。
 *
 * 向上还是向下由 `side` 决定（指针在视口下半部就 `top`，菜单朝上展开）；横向夹取
 * 也在这里（见 {@link runMenuPlacementOf} 的说明）。
 */
export interface RunMenuPlacement {
  /** 喂给 `Menu.anchorPoint` 的客户端视口坐标（= 这次手势的 clientX/clientY）。 */
  readonly anchorPoint: {
    readonly x: number
    readonly y: number
  }
  /** 菜单从锚点下方（`bottom`）还是上方（`top`）展开。 */
  readonly side: 'top' | 'bottom'
}

/**
 * 算一次菜单锚点 / 翻边 / 横向钳制。
 *
 * ## 坐标层（票 10 复盘点）
 *
 * 平台 `Menu` 的指针锚定参数是 `anchorPoint`，坐标系**就是 `event.clientX/clientY`
 * 的客户端视口坐标**（不是页面坐标、不是面板局部坐标）。这里传的一直是同一层
 * 坐标；错层会整体偏移一个面板原点 —— 和旧的「量矩形」机制同一个坑。
 *
 * ## 横向钳制为什么在我们这边
 *
 * 票 10 起菜单列表改为「零尺寸 fixed 包裹元素 + 绝对定位」（见 `run-menu.tsx`），
 * 不再让平台对 portaled 列表做 CSS anchor 定位 —— 那种定位在宿主里一旦解析不到
 * 锚点就会退回 `.portal` 的 `bottom/right: 12px`（即窗口右下角，用户报的 bug）。
 * 代价是平台不再帮我们做视口夹取，所以这里把 x 夹到 `[12, 视口宽 - 菜单最小宽]`。
 * 菜单从 gutter 弹出（靠左），正常情况下 x 原样通过。
 *
 * @param options - 鼠标视口坐标 + 视口尺寸。
 * @returns `anchorPoint` + 展开方向。
 */
export function runMenuPlacementOf(options: {
  readonly x: number
  readonly y: number
  readonly viewportHeight: number
  /** 视口宽（客户端视口坐标的单位）；省略 = 不夹取（测试 / 未知环境）。 */
  readonly viewportWidth?: number
}): RunMenuPlacement {
  const margin = 12
  // compact 菜单的平台最小宽度是 156px，留一点余量免得卡片贴边被压。
  const minMenuWidth = 168
  const maxX = options.viewportWidth === undefined ? undefined : Math.max(margin, options.viewportWidth - minMenuWidth)
  const x = maxX === undefined ? options.x : Math.min(Math.max(options.x, margin), maxX)
  return {
    anchorPoint: { x, y: options.y },
    side: options.y > options.viewportHeight / 2 ? 'top' : 'bottom',
  }
}

/** 打开菜单的一次请求（纯数据：坐标 + 菜单项 + 选中回调）。 */
export interface RunMenuRequest {
  /** 视口坐标（clientX）—— 菜单锚点就是鼠标位置。 */
  readonly x: number
  /** 视口坐标（clientY）。 */
  readonly y: number
  /** 菜单项（不可用动作已剔除；`separatorBefore` 表达分隔）。 */
  readonly entries: readonly RunMenuEntry[]
  /**
   * 选中一项。`run` / `debug` 走启动链路，`open-config` 打开运行配置。
   *
   * 菜单先关、焦点先还给编辑器，然后才回调（见 `run-menu.tsx` 的 `activate`）。
   */
  readonly onSelect: (id: RunMenuId) => void
}

/**
 * 菜单宿主：gutter 手势把请求交给它，React 层负责真正渲染平台 `Menu`。
 *
 * 为什么是"一个方法"的接口而不是直接渲染：CodeMirror 的 gutter 事件层没有
 * React 上下文，而 `Menu` 是平台 React 组件。`CodeEditor` 用一份稳定的宿主对象
 * 把两边接起来（`RunMenuLayer` 在挂载时填 `open`，卸载时置空）——
 * 这样菜单的生命周期跟着编辑器 React 树走，不需要 WeakMap 收口。
 */
export interface RunMenuHost {
  /**
   * 打开菜单（同一时间只会有一个；再开一次 = 换位置换内容）。
   * @param request - 坐标 + 菜单项 + 选中回调。
   */
  open(request: RunMenuRequest): void
}

/** 没有宿主时的兜底（测试 / 极端组合下不假装弹了菜单）。 */
export const NOOP_RUN_MENU_HOST: RunMenuHost = {
  open(): void {
    /* 没有 React 层就什么都不弹：比弹一个无主浮层干净。 */
  },
}

/**
 * 锚点 + 已配置行号 → 标记集合。
 * @param doc - 文档文本。
 * @param anchors - 锚点。
 * @param configured - 已有配置的行号。
 * @returns 标记集合。
 */
function marksOf(
  doc: string,
  anchors: readonly EditorRunMark[],
  configured: ReadonlySet<number>,
): RangeSet<GutterMarker> {
  const lineStarts: number[] = [0]
  for (let index = 0; index < doc.length; index += 1) {
    if (doc[index] === '\n') lineStarts.push(index + 1)
  }
  const seen = new Set<number>()
  const marks: { from: number; to: number; value: GutterMarker }[] = []
  for (const anchor of anchors) {
    const from = lineStarts[anchor.line - 1]
    // 行号越界（文档刚被删短）或同一行重复：跳过，别让 RangeSet 断言崩掉
    if (from === undefined || seen.has(from)) continue
    seen.add(from)
    const has = configured.has(anchor.line)
    marks.push({
      from,
      to: from,
      value: new RunMark(has, has ? `${anchor.label} (configured)` : anchor.label, anchor.line),
    })
  }
  return RangeSet.of(marks, true)
}

/**
 * 生成运行 gutter 扩展。
 * @param api - runs 提供的运行面（旧版只有 `run` / `configuredLines` / `subscribe`）。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param menuHost - 菜单宿主（默认不弹；真实编辑器传 React 层实现的宿主）。
 * @returns CodeMirror 扩展数组。
 */
export function runGutterExtensions(
  api: EditorRunApi,
  sessionId: string,
  path: string,
  menuHost: RunMenuHost = NOOP_RUN_MENU_HOST,
): Extension[] {
  /**
   * 当前文档里该画 ▶ 的锚点（只留 `primary`）。
   *
   * 走 runs 的 `api.anchors`（其内部是各插件 detector 的注册表）；旧版 runs 没有
   * 这个成员 → 不画图标（编辑器退化，不崩）。
   * @param text - 文档文本。
   * @returns 锚点。
   */
  const anchorsIn = (text: string): readonly EditorRunMark[] => {
    if (text.length > MAX_SCAN_CHARS) return []
    if (typeof api.anchors !== 'function') return []
    try {
      return api.anchors(sessionId, path, text).filter((anchor) => anchor.primary && anchor.line > 0)
    } catch {
      return []
    }
  }

  /**
   * 当前文档 → 标记集合。
   *
   * `configuredLines` **每次现取**：配置可能在面板里被删掉，gutter 要跟着变
   * （否则用户删了配置还以为没删掉）。
   * @param doc - 文档文本。
   * @returns 标记集合。
   */
  const build = (doc: string): RangeSet<GutterMarker> =>
    marksOf(doc, anchorsIn(doc), new Set(api.configuredLines(sessionId, path)))

  /** runs 的可选能力（旧版缺成员 → 对应菜单项不渲染）。 */
  const extended = api as GutterLaunchApi
  const launch = extended.launch
  const openConfig = extended.openConfig
  const debugSupport = extended.debugSupport
  const runSupport = extended.runSupport
  const launchAvailable = typeof launch === 'function'

  /**
   * 读一次运行能力（同步；runs 侧可能抛 —— 菜单不能因为一个查询炸掉）。
   *
   * `undefined` = runs 没提供 `runSupport` / 查询抛错：保持今天的菜单形状
   * （运行项出现），不回退到按锚点种类猜。
   * @param anchor - 锚点。
   * @returns 能力；没提供 `runSupport` / 查询抛错时为 undefined。
   */
  const runOf = (anchor: EditorRunMark): GutterRunSupport | undefined => {
    if (typeof runSupport !== 'function') return undefined
    try {
      return runSupport.call(api, sessionId, path, payloadOf(anchor))
    } catch {
      return undefined
    }
  }

  /**
   * 读一次调试能力（同步；runs 侧可能抛 —— 菜单不能因为一个查询炸掉）。
   *
   * @param anchor - 锚点。
   * @returns 能力；没提供 `debugSupport` / 查询抛错时为 undefined（调试项不出现）。
   */
  const debugOf = (anchor: EditorRunMark): GutterDebugSupport | undefined => {
    if (typeof debugSupport !== 'function') return undefined
    try {
      return debugSupport.call(api, sessionId, path, payloadOf(anchor))
    } catch {
      return undefined
    }
  }

  /**
   * 第 N 行上的锚点（文档文本每次现取：用户可能刚改过文件）。
   * @param view - 编辑器。
   * @param line - 1-based 行号。
   * @returns 锚点；这一行没有锚点时为 undefined。
   */
  const anchorAt = (view: EditorView, line: number): EditorRunMark | undefined =>
    anchorsIn(view.state.doc.toString()).find((anchor) => anchor.line === line)

  /**
   * 锚点 → 发给宿主的载荷（只有位置，没有命令）。
   * @param anchor - 锚点。
   * @returns 载荷。
   */
  const payloadOf = (anchor: EditorRunMark): EditorRunAnchor => ({
    kind: anchor.kind,
    ...(anchor.mainClass === undefined ? {} : { mainClass: anchor.mainClass }),
    ...(anchor.script === undefined ? {} : { script: anchor.script }),
  })

  /**
   * 事件落在哪一行：命中 ▶ 时用它自己的 `data-run-line`（marker 在行内的位置
   * 可能被行首 padding 挪过），否则用 CodeMirror 给的行。
   * @param view - 编辑器。
   * @param line - CodeMirror 事件回调给的行位置。
   * @param event - 原始事件。
   * @returns 1-based 行号。
   */
  const clickedLine = (view: EditorView, line: { readonly from: number }, event: Event): number => {
    const target = event.target
    const mark = target instanceof Element ? target.closest('.dsh-files-run-mark') : null
    if (mark === null) return view.state.doc.lineAt(line.from).number
    return Number(mark.getAttribute('data-run-line') ?? '0')
  }

  /**
   * 按模式启动并处理失败（失败一定说出来）。
   * @param view - 编辑器（提示条要挂在它的 DOM 里）。
   * @param mode - `run` / `debug`。
   * @param anchor - 锚点。
   */
  const fire = (view: EditorView, mode: GutterLaunchMode, anchor: EditorRunMark): void => {
    const payload = payloadOf(anchor)
    // `run` 一直走 `api.run`（旧版本运行组件只认它）；debug 需要 `launch`。
    const promise =
      mode !== 'run' && launch !== undefined
        ? launch.call(api, sessionId, path, payload, mode)
        : api.run(sessionId, path, payload)
    void promise
      .then((outcome) => {
        if (outcome.ok) return
        /*
         * 票 01（spec §5 T1）：启动失败现在以**控制台形态落在正确窗口**（运行 /
         * 调试 / 构建 / 服务，由路由表决定）。控制台已经有完整错误时**不再**在编辑器里
         * 弹一句重复提示（用户明确要求：控制台有报错就别再弹窗）。
         *
         * 只有「没有可读控制台」的失败（文件插件拿不到窗口，例如旧宿主 / 客户端未连上）
         * 才退回编辑器提示，避免失败被静默吞掉。
         */
        if (outcome.windowId !== undefined) return
        showEditorNotice(view, outcome.reason ?? 'This entry point cannot be launched from here')
      })
      .catch((cause: unknown) => {
        showEditorNotice(view, cause instanceof Error ? cause.message : String(cause))
      })
  }

  /**
   * 打开这条锚点的运行配置（菜单只在这一项可用时才渲染；这里是防御路径）。
   * @param view - 编辑器（提示条落点）。
   * @param anchor - 锚点。
   */
  const openConfigFor = (view: EditorView, anchor: EditorRunMark): void => {
    if (openConfig === undefined) {
      // 正常路径不会到这里（菜单项不出现）；防御旧宿主 + 键盘竞态。
      showEditorNotice(view, t('run.menu.openConfigUnsupported'))
      return
    }
    try {
      openConfig.call(api, sessionId, path, payloadOf(anchor))
    } catch (cause: unknown) {
      showEditorNotice(view, cause instanceof Error ? cause.message : String(cause))
    }
  }

  /**
   * 打开某个锚点的菜单（右键 / 长按 / 键盘共用同一个入口）。
   *
   * 能力查询在**打开那一刻**做：运行组件可能晚加载，下一次弹菜单就能反映最新
   * 能力，不需要重开编辑器。
   * @param view - 编辑器。
   * @param anchor - 锚点。
   * @param x - 视口坐标（clientX）。
   * @param y - 视口坐标（clientY）。
   */
  const openMenuFor = (view: EditorView, anchor: EditorRunMark, x: number, y: number): void => {
    menuHost.open({
      x,
      y,
      entries: runMenuEntries({
        anchorKind: anchor.kind,
        launchAvailable,
        openConfigAvailable: typeof openConfig === 'function',
        run: runOf(anchor),
        debug: debugOf(anchor),
      }),
      onSelect: (id) => {
        if (id === 'open-config') {
          openConfigFor(view, anchor)
          return
        }
        fire(view, id, anchor)
      },
    })
  }

  const marksField = StateField.define<RangeSet<GutterMarker>>({
    create: (state) => build(state.doc.toString()),
    update(value, transaction) {
      if (transaction.docChanged) return build(transaction.state.doc.toString())
      for (const effect of transaction.effects) {
        if (effect.is(refreshMarks)) return build(transaction.state.doc.toString())
      }
      return value
    },
  })

  /**
   * 触屏长按状态（桌面没有任何影响；触屏 tap 仍然 = 运行）。
   *
   * 浏览器对触屏会合成 mousedown —— 如果那个也当成"打开菜单"，一次 tap 就会
   * 既跑一次又弹一次菜单。所以触屏走 pointerdown/pointerup：短按运行、长按弹菜单，
   * 合成 mousedown 由 `lastTouchAt` 挡掉。
   */
  let touchPress: { line: number; x: number; y: number; at: number; timer: ReturnType<typeof setTimeout> } | undefined
  let lastTouchAt = 0

  /**
   * 清掉长按计时器。
   * @param runOnTap - 是否把这次当作短按（运行）。
   * @param view - 编辑器。
   */
  const endTouchPress = (runOnTap: boolean, view: EditorView): void => {
    const press = touchPress
    if (press === undefined) return
    touchPress = undefined
    clearTimeout(press.timer)
    if (!runOnTap) return
    const anchor = anchorAt(view, press.line)
    if (anchor !== undefined) fire(view, 'run', anchor)
  }

  /*
   * 运行 gutter 自己的事件处理器（一个函数按事件类型分派，四种事件共用同一套
   * 锚点查找与菜单逻辑）。
   */
  const handleGutterEvent = (view: EditorView, line: BlockInfo, event: Event): boolean => {
    switch (event.type) {
      /** 桌面左键 = **直接运行**；触屏合成事件忽略（交给 pointerup 决定）。 */
      case 'mousedown': {
        const mouse = event as MouseEvent
        const clicked = clickedLine(view, line, mouse)
        const anchor = clicked === 0 ? undefined : anchorAt(view, clicked)
        if (anchor === undefined) return false
        const gesture = gutterGestureOf({
          type: 'mouse',
          button: mouse.button,
          touchRecent: Date.now() - lastTouchAt < TOUCH_SUPPRESS_MS,
          line: clicked,
          x: mouse.clientX,
          y: mouse.clientY,
        })
        if (gesture.type === 'run') {
          fire(view, 'run', anchor)
          return true
        }
        if (gesture.type === 'menu') {
          openMenuFor(view, anchor, gesture.x, gesture.y)
          return true
        }
        return false
      }
      /** 触屏：按下开始长按计时；短按在 pointerup 时运行。 */
      case 'pointerdown': {
        const pointer = event as PointerEvent
        if (pointer.pointerType === 'mouse' || pointer.button !== 0) return false
        lastTouchAt = Date.now()
        const clicked = view.state.doc.lineAt(line.from).number
        const anchor = anchorAt(view, clicked)
        if (anchor === undefined) return false
        const x = pointer.clientX
        const y = pointer.clientY
        const timer = setTimeout(() => {
          touchPress = undefined
          openMenuFor(view, anchor, x, y)
        }, LONG_PRESS_MS)
        touchPress = { line: clicked, x, y, at: Date.now(), timer }
        // 移动/抬起/取消都收口；只挂一次，抬起后自己摘掉。
        const finish = (runOnTap: boolean): void => {
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onCancel)
          endTouchPress(runOnTap, view)
        }
        const onUp = (): void => finish(true)
        const onCancel = (): void => finish(false)
        window.addEventListener('pointerup', onUp, { once: true })
        window.addEventListener('pointercancel', onCancel, { once: true })
        return true
      }
      /** 右键（桌面）→ 同一个菜单。 */
      case 'contextmenu': {
        const mouse = event as MouseEvent
        const clicked = clickedLine(view, line, mouse)
        const anchor = clicked === 0 ? undefined : anchorAt(view, clicked)
        if (anchor === undefined) return false
        const gesture = gutterGestureOf({
          type: 'context-menu',
          line: clicked,
          x: mouse.clientX,
          y: mouse.clientY,
        })
        if (gesture.type !== 'menu') return false
        mouse.preventDefault()
        openMenuFor(view, anchor, gesture.x, gesture.y)
        return true
      }
      /** 键盘：Enter/空格运行；Shift+F10 / ContextMenu / 下箭头开菜单。Esc 由菜单自己管。 */
      case 'keydown': {
        const key = event as KeyboardEvent
        const clicked = clickedLine(view, line, key)
        const anchor = clicked === 0 ? undefined : anchorAt(view, clicked)
        if (anchor === undefined) return false
        const target = key.target
        const mark = target instanceof Element ? target.closest('.dsh-files-run-mark') : null
        const rect = mark === null ? undefined : mark.getBoundingClientRect()
        const gesture = gutterGestureOf({
          type: 'key',
          key: key.key,
          shiftKey: key.shiftKey,
          line: clicked,
          /*
           * 键盘开菜单的锚点用 ▶ 标记的**中心**（spec §A：键盘入口锚在标记矩形中心），
           * 用右下角会让菜单偏出半格，看着不像挂着这个图标。
           */
          x: rect === undefined ? 0 : rect.left + rect.width / 2,
          y: rect === undefined ? 0 : rect.top + rect.height / 2,
        })
        if (gesture.type === 'ignore') return false
        key.preventDefault()
        if (gesture.type === 'run') {
          fire(view, 'run', anchor)
        } else {
          openMenuFor(view, anchor, gesture.x, gesture.y)
        }
        return true
      }
      default:
        return false
    }
  }

  // 配置变化（面板里新建/删除、旧列表迁移完）→ 重算图标颜色
  const syncPlugin = ViewPlugin.fromClass(
    class {
      private readonly unsubscribe: () => void
      constructor(private readonly view: EditorView) {
        this.unsubscribe = api.subscribe(sessionId, () => {
          this.view.dispatch({ effects: refreshMarks.of(null) })
        })
      }
      destroy(): void {
        this.unsubscribe()
      }
    },
  )

  const marksGutter = gutter({
    class: 'dsh-files-run-gutter',
    markers: (view) => view.state.field(marksField),
    domEventHandlers: {
      mousedown: handleGutterEvent,
      pointerdown: handleGutterEvent,
      contextmenu: handleGutterEvent,
      keydown: handleGutterEvent,
    },
  })

  return [marksField, marksGutter, syncPlugin]
}
