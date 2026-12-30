/**
 * 键位注册表：命令表 + 模板 + 用户 patch 的唯一事实来源。
 *
 * ## 三个纯函数是核心缝
 *
 * - {@link resolveRows}：给定「模板 + patch + 平台」，算出当前生效的每一行
 *   （设置页要的「当前键 / 来源」）；
 * - {@link dispatchGesture}：给定一次手势，算出**哪条命令**会被执行
 *   （编辑器分派器要的答案，也是测试钉行为的地方）；
 * - {@link describeCandidate}：给定一个候选组合，描述它会命中什么
 *   （录制的预览、冲突提示要的文案）。
 *
 * 三者都不碰 DOM，也不执行处理器，所以可以完全脱离浏览器测试。
 * {@link createKeymapRegistry} 只是在外面套一层「当前 patch 是什么 +
 * 按键时执行哪个处理器」的壳。
 *
 * ## 三态怎么落到行上
 *
 * - 没 patch → `default`，用模板键；
 * - patch 是键 → `override`，用用户键；
 * - patch 是 null → `blocked`：**保留模板键**用来吞掉它，但处理器不执行。
 *   屏蔽不能是「没有键」，否则事件会落回 CodeMirror 内置绑定（比如把某条默认
 *   `Ctrl+F` 的命令屏蔽后，`Ctrl+F` 反而打开了编辑器搜索），用户会以为没改成功。
 *
 * ## 为什么改 patch 不需要重建编辑器
 *
 * 分派器（extension.ts）每次按键读的都是注册表**当前**的 model；设置页改完
 * `setPatch` / `setBinding` 后，下一次按键立刻生效 —— 不用 Compartment，
 * 不用重挂 EditorView（重挂会丢撤销栈与光标）。
 */
import type { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { bindingFromGesture, detectPlatform, formatKeybinding, gestureFromEvent, resolveBinding, sameResolvedBinding } from './binding.js'
import { EDITOR_COMMANDS } from './commands/index.js'
import { decodeKeymapPatch, loadKeymapPatch, saveKeymapPatch, storedBindingOf, withKeymapBinding, type KeymapStorage } from './patch.js'
import { IDEA_TEMPLATE, IDEA_TEMPLATE_ID } from './template.js'
import type {
  CandidateDescription,
  KeyBinding,
  KeyEventLike,
  KeyGesture,
  KeymapCommand,
  KeymapMatch,
  KeymapModel,
  KeymapPatch,
  KeymapRow,
  KeymapTemplate,
  ShortcutPlatform,
} from './types.js'

/**
 * 把命令表 + 模板 + patch 解析成当前生效的行。
 *
 * @param model - 纯输入。
 * @returns 与命令表同序的行。
 */
export function resolveRows(model: KeymapModel): readonly KeymapRow[] {
  return model.commands.map((command) => {
    const templateBinding = model.template[command.id]
    const defaultBinding =
      templateBinding === undefined ? null : (resolveBinding(templateBinding, model.platform) ?? null)
    const stored = storedBindingOf(model.patch, command.id)
    if (stored === null) {
      // 屏蔽：键还在（吞掉它），但没有处理器会执行。
      return { command, source: 'blocked', defaultBinding, binding: defaultBinding }
    }
    if (stored !== undefined) {
      const overridden = resolveBinding(stored, model.platform)
      if (overridden !== undefined) return { command, source: 'override', defaultBinding, binding: overridden }
    }
    return {
      command,
      source: defaultBinding === null ? 'unbound' : 'default',
      defaultBinding,
      binding: defaultBinding,
    }
  })
}

/**
 * 一次手势命中的命令（按命令表顺序，先到先得）。
 *
 * 平台命令（owner = platform）不在这里分派：它们的执行归平台快捷键服务。
 *
 * @param model - 纯输入。
 * @param gesture - 一次按键。
 * @returns 命中结果；没命中 / 物理键非法时 undefined。
 */
export function dispatchGesture(model: KeymapModel, gesture: KeyGesture): KeymapMatch | undefined {
  const gestureBinding = bindingFromGesture(gesture)
  if (gestureBinding === undefined) return undefined
  for (const row of resolveRows(model)) {
    if (row.command.owner !== 'editor') continue
    if (row.binding === null) continue
    if (!sameResolvedBinding(row.binding, gestureBinding)) continue
    return { row, command: row.command, binding: row.binding, blocked: row.source === 'blocked' }
  }
  return undefined
}

/**
 * 描述一个候选组合（录制预览 / 冲突提示用）。
 *
 * @param model - 纯输入。
 * @param gesture - 候选按键。
 * @returns 描述；物理键非法（平台不支持的键）时 undefined。
 */
export function describeCandidate(model: KeymapModel, gesture: KeyGesture): CandidateDescription | undefined {
  const binding = bindingFromGesture(gesture)
  if (binding === undefined) return undefined
  const match = dispatchGesture(model, gesture)
  return {
    binding,
    keycap: formatKeybinding(binding, model.platform),
    command: match?.command,
    label: match === undefined ? undefined : t(match.command.labelKey),
    group: match?.command.group,
    owner: match?.command.owner,
    blocked: match?.blocked === true,
  }
}

/** 构造注册表的可选参数（测试注入用；都是可选的）。 */
export interface KeymapRegistryOptions {
  /** 命令表；省略时用聚合好的 {@link EDITOR_COMMANDS}。 */
  readonly commands?: readonly KeymapCommand[] | undefined
  /** 默认键模板；省略时用 {@link IDEA_TEMPLATE}。 */
  readonly template?: KeymapTemplate | undefined
  /** 模板 id；省略时用 `idea`。 */
  readonly templateId?: string | undefined
  /** 设备平台；省略时探测当前环境。 */
  readonly platform?: ShortcutPlatform | undefined
  /** 初始 patch；省略时从存储读。 */
  readonly patch?: KeymapPatch | undefined
  /** 存储面；省略时用 `localStorage`。 */
  readonly storage?: KeymapStorage | undefined
}

/** 键位注册表：编辑器分派器与设置页共用的那一个对象。 */
export interface KeymapRegistry {
  /** 设备平台（`primary` 展开用）。 */
  readonly platform: ShortcutPlatform
  /** 当前模板 id。 */
  readonly templateId: string
  /** 当前 patch。 */
  patch(): KeymapPatch
  /** 当前完整输入（纯函数用）。 */
  model(): KeymapModel
  /** 当前生效的每一行。 */
  rows(): readonly KeymapRow[]
  /** 换一份 patch（可持久化）。 */
  setPatch(patch: KeymapPatch, options?: { readonly persist?: boolean }): void
  /** 改一行（可持久化）：键 = 覆盖，null = 屏蔽，undefined = 恢复默认。 */
  setBinding(id: string, binding: KeyBinding | null | undefined, options?: { readonly persist?: boolean }): void
  /** 重新从存储读 patch（外部改了存储 / 跨页签）。 */
  reload(): void
  /** 分派器入口：命中即返回 true（吞键）；未命中一律 false（绝不 preventDefault）。 */
  handle(view: EditorView, event: KeyEventLike): boolean
}

/**
 * 造一个注册表。
 *
 * @param options - 可选：命令表 / 模板 / 平台 / patch / 存储（测试与以后的多模板用）。
 * @returns 注册表。
 */
export function createKeymapRegistry(options: KeymapRegistryOptions = {}): KeymapRegistry {
  const platform = options.platform ?? detectPlatform()
  const templateId = options.templateId ?? IDEA_TEMPLATE_ID
  const commands = options.commands ?? EDITOR_COMMANDS
  const template = options.template ?? IDEA_TEMPLATE
  const storage = options.storage
  let patch = options.patch === undefined ? loadKeymapPatch(storage) : decodeKeymapPatch(options.patch)

  const model = (): KeymapModel => ({ commands, template, patch, platform })

  /** 换成一份合法 patch（解码同时把坏值挡在外面）。 */
  const persist = (next: KeymapPatch): void => {
    patch = decodeKeymapPatch(next)
  }

  return {
    platform,
    templateId,
    patch: () => patch,
    model,
    rows: () => resolveRows(model()),
    setPatch(next, settings = {}) {
      persist(next)
      if (settings.persist !== false) saveKeymapPatch(patch, storage)
    },
    setBinding(id, binding, settings = {}) {
      persist(withKeymapBinding(patch, id, binding))
      if (settings.persist !== false) saveKeymapPatch(patch, storage)
    },
    reload() {
      patch = loadKeymapPatch(storage)
    },
    handle(view, event) {
      const gesture = gestureFromEvent(event)
      if (gesture === undefined) return false
      const match = dispatchGesture(model(), gesture)
      if (match === undefined) return false
      // 屏蔽行的语义就是「吃掉键、什么都不做」。
      if (match.blocked) return true
      const run = match.command.run
      if (run === undefined) return false
      try {
        return run(view)
      } catch (error) {
        /*
         * 分派器挂在**每一次按键**上：某条命令抛错不能把整个编辑器的键盘处理
         * 打断（否则用户会看到「随便按什么键都报错」）。打日志 + 放行是最小伤害。
         */
        console.error('[devtools-files] 编辑器键位命令执行失败', error)
        return false
      }
    },
  }
}

/** 进程内单例（编辑器扩展用）。 */
let singleton: KeymapRegistry | undefined

/**
 * 取编辑器共用的注册表（懒创建）。
 *
 * 懒创建的原因：模块加载时可能还没有 DOM / `localStorage`（测试先 import 再
 * `installDom`），早读会拿到空 patch 且不再更新。
 *
 * @returns 单例注册表。
 */
export function keymapRegistry(): KeymapRegistry {
  singleton ??= createKeymapRegistry()
  return singleton
}

/**
 * 当前已注册、可由 id 执行的编辑器命令（不含平台命令与无处理器命令）。
 *
 * 现有键位命令的处理器只接收 `EditorView`，不支持 LSP 命令参数；调用方带
 * `args` 时必须先确认 args 为空，避免静默丢弃参数。
 */
function editorCommandById(id: string): KeymapCommand | undefined {
  return keymapRegistry()
    .model()
    .commands.find((command) => command.id === id && command.owner === 'editor' && command.run !== undefined)
}

/**
 * 按命令 id 执行一条已注册的编辑器命令（供 v2 CodeAction 等外部调用共用）。
 *
 * 只消费当前键位注册表里的命令；`args` 非空时返回 false（现有命令不接受参数）。
 * 未命中 / 抛错一律返回 false，不抛给调用方。
 *
 * @param view - 当前编辑器视图。
 * @param id - 键位命令 id。
 * @param args - LSP command.arguments（原样传入；非空则不执行）。
 * @returns 命令是否成功执行。
 */
export function executeKeymapCommand(
  view: EditorView,
  id: string,
  args: readonly unknown[] = [],
): boolean {
  if (args.length > 0) return false
  const command = editorCommandById(id)
  if (command?.run === undefined) return false
  try {
    return command.run(view) === true
  } catch (error) {
    console.error('[devtools-files] 编辑器键位命令执行失败', error)
    return false
  }
}

/**
 * 某条命令能否由当前编辑器键位注册表执行（无副作用；供代码动作菜单决定是否可选）。
 *
 * @param id - 键位命令 id。
 * @param args - LSP command.arguments（原样传入；非空时不可执行）。
 * @returns 是否可执行。
 */
export function hasKeymapCommand(id: string, args: readonly unknown[] = []): boolean {
  if (args.length > 0) return false
  return editorCommandById(id) !== undefined
}
