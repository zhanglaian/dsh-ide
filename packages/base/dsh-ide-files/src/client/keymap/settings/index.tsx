/**
 * 「键盘映射」设置页的**接线层**：注册表 + 平台服务 + 本地存储探测 → 纯视图。
 *
 * ## 数据从哪来
 *
 * - **行**：`keymapRegistry().rows()` —— 01 的单一事实来源（命令表 + IDEA 模板 +
 *   用户 patch 解析后的当前生效行）。设置页不复制任何键位常量。
 * - **键帽**：`formatKeybinding()`（视图层调）—— 与编辑器、提示、文档共用一套格式化。
 * - **状态**：平台快捷键服务的 `shortcuts.describeBinding()`（冲突 / 保留），
 *   经 `describeWithShortcuts()` 适配；平台服务缺席时降级为「不校验」，仍然渲染。
 * - **存储状态**：只读探测 `localStorage`（不写）：不可用 / 数据损坏分别给出可读说明。
 *
 * ## 04 的可编辑能力怎么接
 *
 * 行尾的 `KeymapRowEditor`（改键 / 清除屏蔽 / 恢复默认）通过视图的 `actionSlot`
 * 挂载；改动经 `applyKeymapBinding()` 写存储 + 装进注册表，然后 `version + 1`
 * 让页面重新读 `rows()`。**分派器每次按键读注册表当前 model**，所以保存后
 * 下一次按键就生效 —— 不刷新页面、不重建 `EditorView`。
 *
 * 应用命令（`owner = 'platform'`）由 05 接入：同一页的「应用快捷键」分组 + 平台写回编辑器。
 * 平台服务可能晚于首屏渲染就绪，所以注册进槽的是可订阅的 `KeymapSettingsHost`。
 *
 * ## 为什么这里读 `keymapRegistry()` 单例
 *
 * 编辑器的分派器（`editorKeymapExtension()`）读的也是同一个单例：设置页看到的
 * 行就是下一次按键生效的行，不存在"设置页一套、编辑器一套"的漂移。
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { keymapRegistry } from '../index.js'
import type { KeymapRegistry } from '../index.js'
import { t } from '../../locale/index.js'
import { countKeymapOverrides, resetAllKeymapBindings } from './editing.js'
import { KeymapRowEditor } from './editor.js'
import {
  describeWithShortcuts,
  probeKeymapStorage,
  type KeymapShortcutsFace,
  type KeymapStorageStatus,
} from './model.js'
import { platformShortcutRows, type PlatformShortcutsBridge } from './platform.js'
import { PlatformShortcutRowEditor } from './platform-editor.js'
import { KeymapSettingsView } from './view.js'

/*
 * 平台快捷键服务的**可订阅持有者**（票 05 的晚就绪缺口）。
 *
 * `src/client/index.tsx` 在 `scoped.inject(['shortcuts'], …)` 里把服务装进来；服务
 * 可能比用户第一次点开设置页晚到。注册进槽的 `KeymapSettingsHost` 订阅这个持有者，
 * 服务一到就重渲染 —— 应用快捷键分组不会"第一次打开永远看不到"。
 */
let platformFace: PlatformShortcutsBridge | undefined
const platformFaceListeners = new Set<() => void>()

/**
 * 装上（或卸下）平台快捷键服务面。
 *
 * @param face - 服务面；undefined 表示服务缺席 / 已卸载。
 */
export function setPlatformShortcutsFace(face: PlatformShortcutsBridge | undefined): void {
  if (platformFace === face) return
  platformFace = face
  for (const listener of platformFaceListeners) listener()
}

/**
 * 当前平台快捷键服务面。
 *
 * @returns 服务面；缺席时 undefined。
 */
export function platformShortcutsFace(): PlatformShortcutsBridge | undefined {
  return platformFace
}

/**
 * 订阅服务面的到齐 / 卸载。
 *
 * @param listener - 变化回调。
 * @returns 退订函数。
 */
export function subscribePlatformShortcuts(listener: () => void): () => void {
  platformFaceListeners.add(listener)
  return () => {
    platformFaceListeners.delete(listener)
  }
}

/**
 * 设置页宿主：从可订阅持有者取平台服务，再交给纯容器。
 *
 * 槽框架注册的是这个组件（而不是直接注册 `KeymapSettingsSection`），所以平台
 * 服务晚到时会自动重渲染。
 *
 * @returns 设置页正文。
 */
export function KeymapSettingsHost(): ReactNode {
  const face = useSyncExternalStore(subscribePlatformShortcuts, platformShortcutsFace, platformShortcutsFace)
  // 同一个真实服务同时满足「候选校验面」和「平台桥面」；这里按结构各自收窄。
  return (
    <KeymapSettingsSection
      shortcuts={face as unknown as KeymapShortcutsFace | undefined}
      platformShortcuts={face}
    />
  )
}

/** 容器的全部输入（都可选：槽框架不给额外 props 时按默认行为跑）。 */
export interface KeymapSettingsSectionProps {
  /** 平台快捷键服务面；省略时降级（不校验冲突 / 保留）。 */
  readonly shortcuts?: KeymapShortcutsFace | undefined
  /** 注册表；省略时用 01 的进程内单例（与编辑器分派器同一个）。 */
  readonly registry?: KeymapRegistry | undefined
  /** 存储状态；省略时只读探测 `localStorage`（测试注入用）。 */
  readonly storage?: KeymapStorageStatus | undefined
  /** 平台快捷键服务面（票 05：应用命令目录 + 写回）；缺席时这一组不渲染。 */
  readonly platformShortcuts?: PlatformShortcutsBridge | undefined
}

/**
 * 设置页正文（容器）。
 *
 * @param props - 平台服务 / 注册表 / 存储状态（测试或宿主注入）。
 * @returns 可浏览、可改键的键盘映射列表。
 */
export function KeymapSettingsSection({
  shortcuts,
  registry,
  storage,
  platformShortcuts,
}: KeymapSettingsSectionProps = {}): ReactNode {
  const [query, setQuery] = useState('')
  /** 每次改键 +1，用来强制重新读注册表（注册表本身不是可观察量）。 */
  const [version, setVersion] = useState(0)
  /** 同时只允许一行处于录制态。 */
  const [recordingId, setRecordingId] = useState<string | undefined>(undefined)
  /** 全部恢复失败的提示（靠近按钮）。 */
  const [resetAllError, setResetAllError] = useState<string | undefined>(undefined)
  /** 平台目录的版本号：目录 / 配置 / 语言变化时重新投影（平台目录本身可订阅）。 */
  const [platformVersion, setPlatformVersion] = useState(0)
  const activeRegistry = registry ?? keymapRegistry()
  const rows = useMemo(() => activeRegistry.rows(), [activeRegistry, version])
  const overrides = countKeymapOverrides(activeRegistry.patch(), activeRegistry.model().commands)
  const platformRows = useMemo(
    () => platformShortcutRows(platformShortcuts?.catalog.getSnapshot()),
    [platformShortcuts, platformVersion],
  )

  // 平台目录 / 配置 / 语言变了就重读（改键结果、其他窗口的改动都走这条通知）。
  useEffect(() => {
    const catalog = platformShortcuts?.catalog
    if (catalog === undefined) return undefined
    return catalog.subscribe(() => setPlatformVersion((value) => value + 1))
  }, [platformShortcuts])

  /** 全部恢复默认：清掉已知命令的覆盖与屏蔽（未知命令 id 保留）。 */
  const onResetAll = (): void => {
    const result = resetAllKeymapBindings(activeRegistry)
    setRecordingId(undefined)
    setVersion((value) => value + 1)
    setResetAllError(result.saved ? undefined : t('keymap.resetAll.failed'))
  }

  return (
    <KeymapSettingsView
      rows={rows}
      platform={activeRegistry.platform}
      describe={describeWithShortcuts(shortcuts)}
      storage={storage ?? probeKeymapStorage()}
      query={query}
      onQueryChange={setQuery}
      overridesCount={overrides}
      onResetAll={onResetAll}
      resetAllError={resetAllError}
      actionSlot={(row) => {
        // 平台命令（owner = platform）的键来自平台目录，归下面的 platformActionSlot。
        if (row.command.owner !== 'editor') return undefined
        const commandId = row.command.id
        return (
          <KeymapRowEditor
            row={row}
            registry={activeRegistry}
            describe={describeWithShortcuts(shortcuts)}
            recording={recordingId === commandId}
            onRecordingChange={(active) => setRecordingId(active ? commandId : undefined)}
            onChanged={() => setVersion((value) => value + 1)}
          />
        )
      }}
      platformRows={platformRows}
      platformActionSlot={
        platformShortcuts === undefined
          ? undefined
          : (row) => (
              <PlatformShortcutRowEditor
                row={row}
                bridge={platformShortcuts}
                platform={activeRegistry.platform}
                recording={recordingId === row.id}
                onRecordingChange={(active) => setRecordingId(active ? row.id : undefined)}
                onChanged={() => setPlatformVersion((value) => value + 1)}
              />
            )
      }
    />
  )
}

export { KeymapSettingsView } from './view.js'
export type { KeymapSettingsViewProps } from './view.js'
export { PlatformShortcutRowEditor, PlatformShortcutRowEditorView } from './platform-editor.js'
export type { PlatformShortcutRowEditorProps, PlatformShortcutRowEditorViewProps } from './platform-editor.js'
export {
  DEVTOOLS_SHORTCUT_PREFIX,
  describePlatformShortcuts,
  isDevtoolsShortcutId,
  platformFailureText,
  platformRowMatchesQuery,
  platformRowStatus,
  platformShortcutRows,
  resetPlatformBinding,
  savePlatformBinding,
} from './platform.js'
export type {
  PlatformBinding,
  PlatformSaveFailure,
  PlatformSaveOutcome,
  PlatformShortcutCatalogEntry,
  PlatformShortcutEdit,
  PlatformShortcutRow,
  PlatformShortcutsBridge,
} from './platform.js'
export { KeymapRowEditor, KeymapRowEditorView } from './editor.js'
export type { KeymapRowEditorProps, KeymapRowEditorViewProps } from './editor.js'
export { countKeymapOverrides, resetAllKeymapBindings, applyKeymapBinding, captureKeyboardEvent, candidateStatus } from './editing.js'
export type { CandidateStatus, CaptureRejection, CaptureResult, KeymapChangeResult } from './editing.js'
export {
  deriveRowStatus,
  describeWithShortcuts,
  filterKeymapGroups,
  isKeymapPatchDocument,
  matchesParsedKeyQuery,
  normalizeSearchText,
  parseKeyQuery,
  probeKeymapStorage,
  projectKeymapGroups,
  rowMatchesQuery,
  rowSource,
  rowSourceKey,
  KEYMAP_GROUP_ORDER,
  KEYMAP_SOURCE_LABEL_KEYS,
} from './model.js'
export type {
  DescribeBinding,
  KeymapGroupView,
  KeymapRowStatus,
  KeymapRowView,
  KeymapShortcutsFace,
  KeymapStatusView,
  KeymapSourceLabel,
  KeymapStorageStatus,
  PlatformBindingDescription,
} from './model.js'
