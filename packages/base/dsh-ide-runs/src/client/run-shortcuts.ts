/**
 * 全局快捷键：`Shift+F10` 运行 / `Shift+F9` 调试（票 02）。
 *
 * ## 目标按「运行」页的选中配置
 *
 * `ShortcutCommand.resolve()` 是**同步**的（平台在 keydown 里直接调），没有 React
 * 上下文、也没有会话参数。启动目标从 `run-pane-store.ts` 的模块级快照拿
 * （`selectedLaunchTarget()`），选中配置时把 `{ sessionId, configId }` 一起记下。
 *
 * 没选中配置时**不静默**：`resolve()` 返回 `blocked` + 可读原因，同时通过通知面
 * 弹一句「先在运行页选中一条配置」——否则用户按了没反应，只会以为快捷键坏了。
 *
 * ## 为什么默认键位不是六档全 `Shift+F10`
 *
 * 平台快捷键注册会对「desktop/web × macos/windows/linux」六档逐一校验默认键位：
 *
 * - `runtime === 'desktop'` 且 Windows/macOS：任意组合都放行 → **真正的
 *   `Shift+F10` / `Shift+F9`**（IDEA 键位，本票主目标）；
 * - 其它档位：全 Shift 的组合被判 `modifier-required`（平台认为"只有修饰键"无法
 *   作为应用命令），Web 还有额外的白名单（F10/F9 只接受 primary+alt/shift）。
 *
 * 所以 editable 默认键位按档位声明：desktop win/mac = `Shift+F10`，desktop linux /
 * web win/mac = `Ctrl+Shift+F10`（mac 是 `⌘⇧F10`），web linux 不声明（平台 Web
 * 白名单没有合法组合）。**真正的 `Shift+F10` 在其余档位由「固定键」兜底**
 * （`registerFixed` + `observeFixedInput`，平台 ui-theme 的字号快捷键同款手法），
 * 这样 IDEA 键位在 Linux 桌面 / Web 里也能按 —— 只要浏览器把该键送进 DOM。
 *
 * ⚠️ 注册一律 try/catch + `console.warn`：默认键位撞车会让 `register()` 抛
 *    `Conflicting shortcut defaults`，绝不能让它把整个插件启动打断（files 包
 *    踩过这个坑：平台工作区插件整个 pending，界面只剩 "Failed to load plugins"）。
 */
import type {
  ShortcutCommand,
  ShortcutFixedCommand,
  ShortcutFixedInput,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import { t } from './locale/index.js'
import { launchSelectedConfiguration } from './run-launch.js'
import { selectedLaunchTarget } from './run-pane-store.js'

/** 「运行」命令 id（平台快捷键引用里的稳定 id）。 */
export const RUN_SHORTCUT_ID = 'devtools-runs.run' as ShortcutCommand['id']

/** 「调试」命令 id。 */
export const DEBUG_SHORTCUT_ID = 'devtools-runs.debug' as ShortcutCommand['id']

/** 固定键兜底的 id（不能与 editable 命令重名）。 */
export const RUN_FIXED_ID = 'devtools-runs.run.fixed' as ShortcutCommand['id']

/** 固定键兜底的 id。 */
export const DEBUG_FIXED_ID = 'devtools-runs.debug.fixed' as ShortcutCommand['id']

/**
 * 「运行」的默认键位。
 *
 * 声明顺序不影响校验（平台按档位逐个查）；`desktop:windows` / `desktop:macos` 是
 * IDEA 原键位，其余档位是平台合法的最接近组合（见文件头）。
 */
export const RUN_SHORTCUT_DEFAULTS = {
  'desktop:windows': { code: 'F10', modifiers: ['shift'] },
  'desktop:macos': { code: 'F10', modifiers: ['shift'] },
  'desktop:linux': { code: 'F10', modifiers: ['primary', 'shift'] },
  'web:windows': { code: 'F10', modifiers: ['primary', 'shift'] },
  'web:macos': { code: 'F10', modifiers: ['primary', 'shift'] },
} as const satisfies ShortcutCommand['defaults']

/** 「调试」的默认键位（IDEA 的 `Shift+F9`，档位规则同运行）。 */
export const DEBUG_SHORTCUT_DEFAULTS = {
  'desktop:windows': { code: 'F9', modifiers: ['shift'] },
  'desktop:macos': { code: 'F9', modifiers: ['shift'] },
  'desktop:linux': { code: 'F9', modifiers: ['primary', 'shift'] },
  'web:windows': { code: 'F9', modifiers: ['primary', 'shift'] },
  'web:macos': { code: 'F9', modifiers: ['primary', 'shift'] },
} as const satisfies ShortcutCommand['defaults']

/** 通知面（`contextMenus.notify` 的替身；测试里是记录器）。 */
export type LaunchShortcutNotify = (message: string) => void

/** 注册失败的告警函数（默认 console.warn；测试可注入）。 */
export type LaunchShortcutWarn = (message: string, cause: unknown) => void

/** 一次 `resolve()` 的结果（结构同平台 `ShortcutResolution`；类型没从 client 导出）。 */
type LaunchResolution =
  | { readonly status: 'handled'; run(): void }
  | { readonly status: 'blocked'; readonly reason: string }
  | { readonly status: 'pass' }

/**
 * 这一档要不要固定键兜底（`Shift+F10` 无法作为 editable 默认键位的档位）。
 *
 * @param runtime - `desktop` / `web`。
 * @param platform - `macos` / `windows` / `linux`。
 * @returns 需要兜底时为 true。
 */
export function fixedFallbackNeeded(runtime: 'desktop' | 'web', platform: 'macos' | 'windows' | 'linux'): boolean {
  return !(runtime === 'desktop' && (platform === 'windows' || platform === 'macos'))
}

/**
 * 固定键输入 → 启动模式（纯函数，测试用）。
 *
 * 只认**裸 `Shift+F10` / `Shift+F9`**（不带 Ctrl/Alt/Meta）；不认 repeat /
 * composing / 已被控件消费的输入 / 有 modal 打开时的输入（快捷键不该穿透弹窗）。
 * @param input - 平台固定键输入。
 * @returns `run` / `debug`；不匹配时为 `undefined`。
 */
export function fixedLaunchModeOf(input: ShortcutFixedInput): 'run' | 'debug' | undefined {
  if (input.type !== 'keydown') return undefined
  const { gesture, context } = input
  if (gesture.composing || gesture.defaultPrevented || gesture.repeat) return undefined
  if (context.modal !== null) return undefined
  if (!gesture.shift || gesture.control || gesture.alt || gesture.meta) return undefined
  if (gesture.code === 'F10') return 'run'
  if (gesture.code === 'F9') return 'debug'
  return undefined
}

/**
 * 一次启动失败的提示（只给**没落到控制台**的失败用）。
 *
 * 落到目标窗口控制台的失败已经有完整正文；再弹一句就是重复（用户 2026-12-09 反馈）。
 * @param notify - 通知面。
 * @param reason - 宿主/客户端给的原因；没有时用"启动失败"兜底。
 */
function reportFailure(notify: LaunchShortcutNotify | undefined, reason: string | undefined): void {
  if (notify === undefined) return
  try {
    notify(reason ?? t('shortcut.launchFailed', { p1: '?' }))
  } catch {
    // 通知面正在卸载：快捷键不该因为弹不出提示而抛异常。
  }
}

/**
 * 一次命令解析：有选中配置 → handled（启动）；没有 → blocked + 可读原因。
 *
 * @param mode - 启动模式。
 * @param notify - 通知面。
 * @returns 平台要求的解析结果。
 */
function resolveLaunch(mode: 'run' | 'debug', notify: LaunchShortcutNotify | undefined): LaunchResolution {
  if (selectedLaunchTarget() === undefined) {
    const reason = t('shortcut.noSelection')
    try {
      notify?.(reason)
    } catch {
      // 提示失败不影响 blocked 语义。
    }
    return { status: 'blocked', reason }
  }
  return {
    status: 'handled',
    run: () => {
      void launchSelectedConfiguration(mode).then((outcome) => {
        // 失败已经落目标窗口的控制台时不再弹通知（用户要求：控制台有报错就别重复提示）。
        if (!outcome.ok && outcome.windowId === undefined) reportFailure(notify, outcome.reason)
      })
    },
  }
}

/**
 * 两条可注册命令（`installLaunchShortcuts` 用；测试也直接读它们的元数据）。
 * @param notify - 通知面。
 * @returns 命令数组（运行在前、调试在后）。
 */
export function launchShortcutCommands(notify?: LaunchShortcutNotify): readonly ShortcutCommand[] {
  return [
    {
      id: RUN_SHORTCUT_ID,
      label: () => t('shortcut.run'),
      aliases: ['run', '运行'],
      defaults: RUN_SHORTCUT_DEFAULTS,
      regions: ['page', 'editable'],
      modals: [],
      resolve: () => resolveLaunch('run', notify),
    },
    {
      id: DEBUG_SHORTCUT_ID,
      label: () => t('shortcut.debug'),
      aliases: ['debug', '调试'],
      defaults: DEBUG_SHORTCUT_DEFAULTS,
      regions: ['page', 'editable'],
      modals: [],
      resolve: () => resolveLaunch('debug', notify),
    },
  ]
}

/**
 * 固定键兜底命令（`Shift+F10` / `Shift+F9` 的物理键）。
 *
 * `keys` 只用于快捷键参考里的展示；`bindings` 是平台校验的物理组合。
 * @returns 固定键命令。
 */
export function fixedLaunchCommands(): readonly ShortcutFixedCommand[] {
  return [
    {
      id: RUN_FIXED_ID,
      label: () => t('shortcut.run'),
      keys: ['Shift+F10'],
      bindings: [{ code: 'F10', modifiers: ['shift'] }],
      group: 'application',
    },
    {
      id: DEBUG_FIXED_ID,
      label: () => t('shortcut.debug'),
      keys: ['Shift+F9'],
      bindings: [{ code: 'F9', modifiers: ['shift'] }],
      group: 'application',
    },
  ]
}

/**
 * 把两条命令（+ 需要的固定键兜底）注册到平台快捷键服务。
 *
 * 每一处注册都单独 try/catch：任何一条撞车/不受支持都只 warn，不打断插件启动
 * （平台冲突抛在**后注册**的一方，抛出去会让整个 bundle 的 apply 失败）。
 *
 * @param shortcuts - 平台快捷键服务。
 * @param options - 通知面 / 告警函数。
 * @returns 注销函数（逆序释放，重复调用安全）。
 */
export function installLaunchShortcuts(
  shortcuts: Shortcuts,
  options: { readonly notify?: LaunchShortcutNotify; readonly warn?: LaunchShortcutWarn } = {},
): () => void {
  const warn: LaunchShortcutWarn =
    options.warn ?? ((message, cause) => console.warn(`[dsh-ide-runs] ${message}`, cause))
  const disposers: (() => void)[] = []
  /**
   * 注册一处；失败只 warn。
   * @param what - 日志里的名字。
   * @param register - 真正调用平台注册。
   */
  const guard = (what: string, register: () => () => void): void => {
    try {
      disposers.push(register())
    } catch (cause) {
      warn(`快捷键注册失败（${what}），已跳过；插件其余部分继续启动`, cause)
    }
  }

  for (const command of launchShortcutCommands(options.notify)) {
    guard(String(command.id), () => shortcuts.register(command))
  }

  if (fixedFallbackNeeded(shortcuts.runtime, shortcuts.platform)) {
    for (const command of fixedLaunchCommands()) {
      guard(String(command.id), () => shortcuts.registerFixed(command))
    }
    guard('fixed fallback input', () =>
      shortcuts.observeFixedInput((input) => {
        if (input.type !== 'keydown') return
        const mode = fixedLaunchModeOf(input)
        if (mode === undefined) return
        input.consume()
        void launchSelectedConfiguration(mode).then((outcome) => {
          if (!outcome.ok && outcome.windowId === undefined) reportFailure(options.notify, outcome.reason)
        })
      }),
    )
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch (cause) {
        warn('快捷键注销失败', cause)
      }
    }
  }
}
