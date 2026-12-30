/**
 * 编辑器键位注册表的共享类型。
 *
 * ## 为什么绑定形状与平台快捷键一致
 *
 * 默认键和用户改的键都要能用同一套 JSON 存储，将来也要能和平台快捷键配置互换
 * （票 05 的平台桥）。所以 {@link KeyBinding} 沿用平台 `ShortcutBinding` 的
 * 「物理键 code + 修饰键集合」形状：`{ code: 'KeyD', modifiers: ['primary'] }`。
 * 这里不直接 import 平台类型，是因为平台包还允许两段组合键（`secondCode`），
 * 而本票明确不做多段序列；形状**结构兼容**即可，不把平台的演进绑进来。
 *
 * ## primary 与「同一套模板」
 *
 * 模板只有一套（IDEA 的 Windows/Linux 键位），但 `primary` 在 macOS 上要展开成
 * `meta`（⌘）、在 Windows/Linux 上展开成 `control`（Ctrl）——这和仓库现有的
 * CodeMirror `Mod-` 写法是同一个语义。展开只发生在**解析**时（见 binding.ts），
 * 存储和表里始终是平台中立的那一份，所以不需要按端分叉模板。
 *
 * ## 行 vs 命令
 *
 * 命令（{@link KeymapCommand}）是「这条命令是什么、怎么执行」；行
 * （{@link KeymapRow}）是「这条命令当前生效的键是什么、键来自哪里」，由
 * 命令表 + 模板 + 用户 patch 解析出来。设置页只看行，分派器只看行。
 */
import type { EditorView } from '@codemirror/view'
import type { FilesLocaleKey } from '../locale/index.js'

/** 收到按键的设备平台；与平台快捷键系统的 `ShortcutPlatform` 同名同值。 */
export type ShortcutPlatform = 'macos' | 'windows' | 'linux'

/** 声明时的修饰键：`primary` 在 macOS 上是 ⌘、其它平台是 Ctrl。 */
export type KeyModifier = 'primary' | 'control' | 'alt' | 'shift' | 'meta'

/** 解析后的修饰键：`primary` 已经按平台展开，只剩物理修饰键。 */
export type ResolvedModifier = Exclude<KeyModifier, 'primary'>

/** 一条可存储的键位（物理键 + 修饰键集合），与平台 `ShortcutBinding` 结构兼容。 */
export interface KeyBinding {
  /** `KeyboardEvent.code`（`KeyD` / `Digit1` / `ArrowLeft` / `F12` …）。 */
  readonly code: string
  /** 修饰键集合；顺序无所谓，解析时会归一。 */
  readonly modifiers: readonly KeyModifier[]
}

/** 一次按键手势解析出的物理键 + 修饰键集合（顺序已归一）。 */
export interface ResolvedBinding {
  /** `KeyboardEvent.code`。 */
  readonly code: string
  /** 归一后的修饰键顺序：control → alt → shift → meta。 */
  readonly modifiers: readonly ResolvedModifier[]
}

/** 一次按键事件的**规范化**形状（不依赖 DOM，便于纯函数测试）。 */
export interface KeyGesture {
  /** `KeyboardEvent.code`。 */
  readonly code: string
  /** Ctrl（Windows/Linux 的主修饰键，macOS 上是真正的 Control）。 */
  readonly ctrlKey: boolean
  /** Alt / Option。 */
  readonly altKey: boolean
  /** Shift。 */
  readonly shiftKey: boolean
  /** Meta（macOS 上是 ⌘，Windows 上是 Win 键）。 */
  readonly metaKey: boolean
}

/**
 * 分派器需要的最小键盘事件面。
 *
 * 不直接用 `KeyboardEvent`：测试里没有真实浏览器事件；而分派器只需要这几个
 * 字段。`getModifierState` 也可能缺席（老浏览器/桩事件），所以是可选的。
 */
export interface KeyEventLike {
  readonly code?: string | undefined
  readonly ctrlKey?: boolean | undefined
  readonly altKey?: boolean | undefined
  readonly shiftKey?: boolean | undefined
  readonly metaKey?: boolean | undefined
  /** 输入法组合态：为 true 时一律放行，不抢键。 */
  readonly isComposing?: boolean | undefined
  /** Windows 上 AltGr = Ctrl+Alt，必须靠它区分。 */
  readonly getModifierState?: ((key: 'AltGraph') => boolean) | undefined
}

/** 设置页分组（顺序即展示顺序）。 */
export type KeymapGroup = 'editing' | 'navigation' | 'search' | 'run' | 'workbench'

/** 谁执行这条命令：编辑器内（我们）还是平台（平台快捷键服务）。 */
export type KeymapOwner = 'editor' | 'platform'

/** 稳定的命令 id：可存储、不随文案变。 */
export type KeymapCommandId = string

/** 编辑器命令处理器：返回 true 表示这次按键已被消费。 */
export type EditorCommandRun = (view: EditorView) => boolean

/** 命令表里的一行（不包含当前键——键由模板 + patch 解析）。 */
export interface KeymapCommand {
  /** 稳定 id，例如 `editor.duplicateLine`。 */
  readonly id: KeymapCommandId
  /** 设置页分组。 */
  readonly group: KeymapGroup
  /** 执行方。平台命令的 `run` 为空。 */
  readonly owner: KeymapOwner
  /** locale 文案键（动作名）。 */
  readonly labelKey: FilesLocaleKey
  /** 搜索别名（中文 / 英文 / 习惯叫法），不含键组合。 */
  readonly aliases: readonly string[]
  /** 本命令在默认模板里的键；没有默认值时为 null。 */
  readonly defaultBinding: KeyBinding | null
  /** 编辑器命令的处理器；平台命令省略。 */
  readonly run?: EditorCommandRun | undefined
}

/** 模板：命令 id → 默认键。新增一套模板只需要再提供一份这样的映射。 */
export type KeymapTemplate = Readonly<Record<string, KeyBinding>>

/**
 * 用户 patch（持久化的只有**改过的行**）。
 *
 * `bindings[id] === null` 表示「屏蔽」：该命令默认占用的那个键仍然被分派器吃掉，
 * 但什么都不执行（否则会落回 CodeMirror 内置行为，用户会以为没改成功）。
 * 恢复默认 = 从 map 里删掉这一项。
 */
export interface KeymapPatch {
  /** 存储结构版本；读到别的版本一律当没有 patch。 */
  readonly schemaVersion: 1
  /** 模板 id（本期只有 `idea`；字段为以后换模板预留）。 */
  readonly template: string
  /** 只存改过的行：id → 覆盖键 / null（屏蔽）。 */
  readonly bindings: Readonly<Record<string, KeyBinding | null>>
}

/**
 * 一行的键来源。
 *
 * - `default`：模板默认键；
 * - `override`：用户覆盖；
 * - `blocked`：用户显式屏蔽（键仍被吞掉）；
 * - `unbound`：没有默认键、也没有覆盖；
 * - `builtin`：**类型级预留**（spec 要求「来源」字段给未来 CodeMirror 内置键留位置，
 *   当前生产链路不会产生这个值）。
 */
export type KeymapRowSource = 'default' | 'override' | 'blocked' | 'unbound' | 'builtin'

/** 解析后的「当前生效的一行」：设置页与分派器都只看它。 */
export interface KeymapRow {
  /** 命令本身。 */
  readonly command: KeymapCommand
  /** 键来自哪里。 */
  readonly source: KeymapRowSource
  /** 模板里的默认键（解析后）；没有默认值时为 null。 */
  readonly defaultBinding: ResolvedBinding | null
  /**
   * 当前生效的键：
   * - 默认 / 覆盖：就是该键；
   * - 屏蔽：仍保留模板默认键，用来**吞掉**它（不执行任何命令）；
   * - 未绑定：null。
   */
  readonly binding: ResolvedBinding | null
}

/** 纯函数分派需要的全部输入（命令表 + 模板 + patch + 平台）。 */
export interface KeymapModel {
  readonly commands: readonly KeymapCommand[]
  readonly template: KeymapTemplate
  readonly patch: KeymapPatch
  readonly platform: ShortcutPlatform
}

/** 一次手势命中的结果。 */
export interface KeymapMatch {
  /** 命中的行。 */
  readonly row: KeymapRow
  /** 命中的命令。 */
  readonly command: KeymapCommand
  /** 命中的键。 */
  readonly binding: ResolvedBinding
  /** 命中的是「屏蔽」行：该吞掉按键但不执行命令。 */
  readonly blocked: boolean
}

/** 候选组合的描述（录制的预览、状态提示用）。 */
export interface CandidateDescription {
  /** 归一后的键。 */
  readonly binding: ResolvedBinding
  /** 键帽文案（`Ctrl+Shift+B` / `⌘⇧B`）。 */
  readonly keycap: string
  /** 命中的命令；这个键当前没被占用时省略。 */
  readonly command: KeymapCommand | undefined
  /** 命中命令的动作名（已按当前语言翻译）。 */
  readonly label: string | undefined
  /** 命中命令的分组。 */
  readonly group: KeymapGroup | undefined
  /** 命中命令的执行方。 */
  readonly owner: KeymapOwner | undefined
  /** 命中的是「屏蔽」行。 */
  readonly blocked: boolean
}
