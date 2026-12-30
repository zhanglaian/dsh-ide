/**
 * 物理键协议：校验、归一（`primary` 按平台展开）、事件 → 手势、键帽格式化。
 *
 * ## 为什么用 `event.code` 而不是 `event.key`
 *
 * `key` 是**字符**：macOS 上 Option+J 产出 `∆`，德语布局上 Ctrl+Alt+B 产出 `{`，
 * 非 US 布局上字母位置也不同。`code` 是**物理按键位置**，与 IDEA 的原生键位、
 * 平台的 `ShortcutBinding.code` 天然对齐，跨布局不会失配。
 *
 * ## 为什么要过滤 AltGraph 与输入法组合态
 *
 * - Windows 上 `AltGr` 在浏览器里表现为 Ctrl+Alt。不过滤的话，德语布局按
 *   `AltGr+B`（输入 `{`）会命中 `Ctrl+Alt+B` 这类模板键 —— 用户明明在打字，
 *   光标却跳走了。
 * - 输入法组合期间（`isComposing`）的按键属于输入法，编辑器一律不抢。
 *
 * ## 键帽为什么按平台、而不是按字符串翻译
 *
 * 用户看到的是「自己键盘上的那个符号」：macOS 用 ⌘⇧B，Windows/Linux 用
 * Ctrl+Shift+B。设置页、录制提示、文档都用这一个函数，不各写一套（否则同一
 * 个键在三个地方三种写法）。
 */
import type {
  KeyBinding,
  KeyEventLike,
  KeyGesture,
  KeyModifier,
  ResolvedBinding,
  ResolvedModifier,
  ShortcutPlatform,
} from './types.js'

/**
 * 平台快捷键系统支持的**具名**物理键。
 *
 * 抄自平台的 `normalizeBinding`：它只认字母/数字/F1–F24 + 这一批符号键。编辑器
 * 自己的键位可以更宽，但本票的键位要和平台配置互换，所以校验规则保持一致 ——
 * 不一致的话，今天能存的键到票 05 写回平台时会被拒绝。
 */
const NAMED_CODES: ReadonlySet<string> = new Set([
  'Slash',
  'Comma',
  'Period',
  'Backslash',
  'Backquote',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Semicolon',
  'Quote',
  'Enter',
  'Escape',
  'Space',
  'Tab',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

/** 字母 / 数字 / F1–F24。 */
const CODE_PATTERN = /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/u

/** 归一后的修饰键顺序（也是键帽顺序）。 */
const MODIFIER_ORDER = ['control', 'alt', 'shift', 'meta'] as const satisfies readonly ResolvedModifier[]

/** 声明时合法的修饰键（运行时校验 patch 用）。 */
const DECLARED_MODIFIERS: ReadonlySet<string> = new Set(['primary', 'control', 'alt', 'shift', 'meta'])

/** 键帽里的键名（与平台 `presentBinding` 一致）。 */
const KEYCAP_NAMES: Readonly<Record<string, string>> = {
  Slash: '/',
  Comma: ',',
  Period: '.',
  Backslash: '\\',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Enter: 'Enter',
  Escape: 'Esc',
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
}

/**
 * 这个物理键能不能当快捷键用。
 *
 * @param code - `KeyboardEvent.code`。
 * @returns 合法时为 true。
 */
export function isValidBindingCode(code: string): boolean {
  return CODE_PATTERN.test(code) || NAMED_CODES.has(code)
}

/**
 * 把运行时拿到的 unknown 解析成一条合法键位（存储读取容错用）。
 *
 * @param raw - 从 JSON / 存储里读到的值。
 * @returns 合法键位；结构不符或键非法时 undefined。
 */
export function decodeBinding(raw: unknown): KeyBinding | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as { code?: unknown; modifiers?: unknown }
  if (typeof record.code !== 'string' || !isValidBindingCode(record.code)) return undefined
  if (!Array.isArray(record.modifiers)) return undefined
  const modifiers: KeyModifier[] = []
  for (const value of record.modifiers) {
    if (typeof value !== 'string' || !DECLARED_MODIFIERS.has(value)) return undefined
    const modifier = value as KeyModifier
    if (!modifiers.includes(modifier)) modifiers.push(modifier)
  }
  return { code: record.code, modifiers }
}

/**
 * 把声明的键位按平台展开成物理键集合。
 *
 * `primary`：macOS → meta（⌘），Windows/Linux → control（Ctrl）。重复或未知修饰键
 * 一律按非法处理（存储里的坏值不猜含义）。
 *
 * @param binding - 声明的键位。
 * @param platform - 收到输入的设备平台。
 * @returns 归一后的键位；键非法时 undefined。
 */
export function resolveBinding(binding: KeyBinding, platform: ShortcutPlatform): ResolvedBinding | undefined {
  if (!isValidBindingCode(binding.code)) return undefined
  const expanded = new Set<ResolvedModifier>()
  for (const modifier of binding.modifiers) {
    if (modifier === 'primary') expanded.add(platform === 'macos' ? 'meta' : 'control')
    else if (DECLARED_MODIFIERS.has(modifier)) expanded.add(modifier as ResolvedModifier)
    else return undefined
  }
  return { code: binding.code, modifiers: MODIFIER_ORDER.filter((modifier) => expanded.has(modifier)) }
}

/**
 * 一次按键事件 → 归一后的手势；输入法组合态 / AltGraph / 非法物理键返回 undefined。
 *
 * @param event - 键盘事件（或形状相同的桩）。
 * @returns 手势；应当放行时 undefined。
 */
export function gestureFromEvent(event: KeyEventLike): KeyGesture | undefined {
  // 输入法正在组词：这一次按键属于输入法，抢了就变成「打不了字」。
  if (event.isComposing === true) return undefined
  // Windows 的 AltGr = Ctrl+Alt：那是布局输入，不是快捷键。
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return undefined
  const code = event.code
  if (typeof code !== 'string' || code.length === 0) return undefined
  if (!isValidBindingCode(code)) return undefined
  return {
    code,
    ctrlKey: event.ctrlKey === true,
    altKey: event.altKey === true,
    shiftKey: event.shiftKey === true,
    metaKey: event.metaKey === true,
  }
}

/**
 * 手势 → 归一后的键位。
 *
 * @param gesture - 手势。
 * @returns 键位；物理键非法时 undefined。
 */
export function bindingFromGesture(gesture: KeyGesture): ResolvedBinding | undefined {
  if (!isValidBindingCode(gesture.code)) return undefined
  const modifiers: ResolvedModifier[] = []
  if (gesture.ctrlKey) modifiers.push('control')
  if (gesture.altKey) modifiers.push('alt')
  if (gesture.shiftKey) modifiers.push('shift')
  if (gesture.metaKey) modifiers.push('meta')
  return { code: gesture.code, modifiers }
}

/**
 * 两个归一后的键位是否完全相同（键 + 修饰键集合）。
 *
 * @param left - 键位。
 * @param right - 键位。
 * @returns 相同时为 true。
 */
export function sameResolvedBinding(left: ResolvedBinding, right: ResolvedBinding): boolean {
  if (left.code !== right.code) return false
  if (left.modifiers.length !== right.modifiers.length) return false
  return left.modifiers.every((modifier, index) => right.modifiers[index] === modifier)
}

/**
 * 键帽文案：macOS `⌘⇧B`，Windows/Linux `Ctrl+Shift+B`。
 *
 * 接受声明的键位或已解析的键位（`ResolvedBinding` 是 `KeyBinding` 的子集），
 * 所以设置页拿到行里的 `binding` 可以直接格式化，不用自己判断形状。
 *
 * @param binding - 键位；null 表示未绑定（返回空串，调用方自己显示「未绑定」）。
 * @param platform - 设备平台。
 * @returns 键帽文案；键非法时为空串。
 */
export function formatKeybinding(binding: KeyBinding | null, platform: ShortcutPlatform): string {
  if (binding === null) return ''
  const resolved = resolveBinding(binding, platform)
  if (resolved === undefined) return ''
  const key = KEYCAP_NAMES[resolved.code] ?? resolved.code.replace(/^(?:Key|Digit)/u, '')
  if (platform === 'macos') {
    /*
     * macOS 键帽按 ⌘⇧ 的顺序写（Apple 官方习惯），而不是和 Windows 一样从
     * Control 开始 —— 用户照着屏幕上写的去按，顺序错了会读成别的组合。
     */
    const symbols: Record<ResolvedModifier, string> = { control: '⌃', alt: '⌥', shift: '⇧', meta: '⌘' }
    const order: readonly ResolvedModifier[] = ['meta', 'control', 'alt', 'shift']
    return order.filter((modifier) => resolved.modifiers.includes(modifier)).map((modifier) => symbols[modifier]).join('') + key
  }
  const names: Record<ResolvedModifier, string> = { control: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta' }
  const parts = resolved.modifiers.map((modifier) => names[modifier])
  parts.push(key)
  return parts.join('+')
}

/**
 * CodeMirror 键名里的物理键写法（与 `KEYCAP_NAMES` 不同：这里要的是 CM 能解析的
 * 英文键名，而不是给人看的符号）。
 */
const CODEMIRROR_KEY_NAMES: Readonly<Record<string, string>> = {
  Slash: '/',
  Comma: ',',
  Period: '.',
  Backslash: '\\',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Enter: 'Enter',
  Escape: 'Escape',
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
}

/**
 * 命令表里的键位 → CodeMirror 的 key 字符串（`Mod-b` / `Ctrl-F12` / `Alt-Shift-ArrowUp`）。
 *
 * 迁移（票 02）后旧模块的键位常量从 IDEA 模板派生，这个函数是「表 ↔ 旧常量」
 * 的翻译层。**保留 `primary` 而不是展开成 Ctrl**：CodeMirror 的 `Mod` 在 macOS 上
 * 就是 ⌘，与模板的平台中立语义一致。
 *
 * @param binding - 声明的键位。
 * @returns CodeMirror 键名；物理键非法时为空串。
 */
export function toCodeMirrorKey(binding: KeyBinding): string {
  if (!isValidBindingCode(binding.code)) return ''
  const modifiers = new Set(binding.modifiers)
  const prefixes: string[] = []
  if (modifiers.has('primary')) prefixes.push('Mod')
  if (modifiers.has('control')) prefixes.push('Ctrl')
  if (modifiers.has('alt')) prefixes.push('Alt')
  if (modifiers.has('shift')) prefixes.push('Shift')
  if (modifiers.has('meta')) prefixes.push('Meta')
  // 字母键用 CM 惯用的小写（`Mod-b`），数字 / F 键原样，其余具名键查表。
  const name = /^Key[A-Z]$/u.test(binding.code)
    ? binding.code.slice(3).toLowerCase()
    : /^Digit[0-9]$/u.test(binding.code) || /^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(binding.code)
      ? binding.code.replace(/^Digit/u, '')
      : (CODEMIRROR_KEY_NAMES[binding.code] ?? binding.code)
  return [...prefixes, name].join('-')
}

/**
 * 探测当前设备平台。
 *
 * 只在浏览器里需要（编辑器运行时）；Node 测试不依赖探测，一律显式传平台。
 * 拿不到 `navigator`（或它没有平台信息）时按 Linux 处理：Linux 与 Windows 的
 * 主修饰键同为 Ctrl，猜错时的行为差异最小。
 *
 * @returns 平台。
 */
export function detectPlatform(): ShortcutPlatform {
  const view = globalThis as { navigator?: { platform?: string; userAgent?: string } }
  const raw = view.navigator?.platform ?? view.navigator?.userAgent ?? ''
  if (/mac|iphone|ipad/i.test(raw)) return 'macos'
  if (/win/i.test(raw)) return 'windows'
  return 'linux'
}
