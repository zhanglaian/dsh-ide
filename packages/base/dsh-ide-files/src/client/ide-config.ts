/**
 * 本包在「IDE 配置」里的**三个节**，同属「编辑器」域（domain id `editor`，
 * 域 order 50）：
 *
 * | 节 | 域内 order | 内容 |
 * | --- | --- | --- |
 * | `editor.preferences` | 5 | 自动折行、默认打开方式（真实的本地用户偏好，声明式设置行） |
 * | `files` | 10 | 文件组件的生效配置（只读，由面板承担） |
 * | `keymap` | 20 | 键盘映射（可改键，由面板承担） |
 *
 * ## 域描述为什么只写一份
 *
 * 同一域由多个节声明，登记簿要求 `id` / `order` / `label` / `description`
 * **逐字一致**（运行期校验）。所以所有节共用 {@link EDITOR_DOMAIN} 这一个常量，
 * 任何一处改动都不会和另一处漂移。
 *
 * ## 为什么只有偏好节有行
 *
 * 两页旧面板都是"页面自带表单"：文件页展示部署方决定的生效配置（只读），
 * 键盘映射页是可改键的编辑器。把它们拆成通用行会变成一行塞一个表格，所以字段
 * 留空、界面原样由 `ide.config.panel` 的两个面板承载。
 *
 * 编辑器偏好（折行 / 默认打开方式）则是每个用户的阅读习惯：两项都是标量，放进
 * 声明式设置行，由外壳统一渲染开关、下拉与恢复默认；来源读写 localStorage 的
 * 同一对键，和已经打开的查看器实时同步（见 `prefs.ts`）。
 *
 * ## 面板节的来源为什么是"恒 ready 的空快照"
 *
 * `IdeConfigSource` 是节契约的必填项，页面**只在 `status: 'ready'` 时才渲染
 * 面板**。给 `unavailable` 就等于"面板不出现"，而且没有任何报错。这里没有可读
 * 的键，两个面板节都用共享的 {@link EMPTY_IDE_CONFIG_SOURCE}。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  EMPTY_IDE_CONFIG_SOURCE,
  type IdeConfigDomainRef,
  type IdeConfigGroup,
  type IdeConfigSnapshot,
  type IdeConfigSource,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import { t, type FilesLocaleKey } from './locale/index.js'
import { loadCaps } from './api.js'
import {
  overriddenEditorPreferences,
  readEditorPreferences,
  resetEditorPreference,
  subscribeEditorPreferences,
  writeEditorPreference,
  type EditorPreferenceFallback,
  type EditorPreferenceKey,
  type PreferenceStorage,
} from './prefs.js'

/**
 * 「编辑器」域声明：三个节共用。
 *
 * `label` / `description` 是 files 字典里的键（8 套字典齐），页面按域内排最前
 * 的节的 `translate` 解析。
 */
export const EDITOR_DOMAIN: IdeConfigDomainRef = {
  id: 'editor',
  order: 50,
  label: 'domain.editor',
  description: 'domain.editor.description',
  group: 'base',
}

/** 「编辑器偏好」节 id。 */
export const EDITOR_PREFERENCES_IDE_CONFIG_GROUP_ID = 'editor.preferences'

/** 编辑器的偏好排在文件与键盘映射之前（域内 order 5）。 */
export const EDITOR_PREFERENCES_IDE_CONFIG_ORDER = 5

/**
 * 节 id；也是 `ide.config.panel` 里面板的 id（页面按节 id 取面板）。
 */
export const FILES_IDE_CONFIG_GROUP_ID = 'files'

/** 节内 order：文件在偏好之后（键盘映射 20 之后）。 */
export const FILES_IDE_CONFIG_ORDER = 10

/** 「键盘映射」节 id；面板 id 同名。 */
export const KEYMAP_IDE_CONFIG_GROUP_ID = 'keymap'

/** 节内 order（20 —— 紧跟文件节 10）。 */
export const KEYMAP_IDE_CONFIG_ORDER = 20

/**
 * `ctx.ideConfig` 的类型。
 *
 * ⚠️ 上面的 `Context` 必须真的被用到：shared 的 `declare module '@deepseek-ai/cordis'`
 * 只有在 cordis 的模块符号已从**同一个文件**解析过时才会并进真正的 `Context`。
 */
type IdeConfigRegistration = Context['ideConfig']

/**
 * 造「编辑器偏好」节声明。
 *
 * @returns 节声明；`translate` 绑 files 自己的 locale 命名空间。
 */
export function createEditorPreferencesIdeConfigGroup(): IdeConfigGroup {
  return {
    id: EDITOR_PREFERENCES_IDE_CONFIG_GROUP_ID,
    order: EDITOR_PREFERENCES_IDE_CONFIG_ORDER,
    domain: EDITOR_DOMAIN,
    label: 'editorPrefs.section',
    description: 'editorPrefs.section.description',
    keywords: ['editor', 'preferences', 'word wrap', 'preview', 'open mode', 'files'],
    fields: [
      {
        key: 'wordWrap',
        type: 'boolean',
        label: 'settings.wordWrap',
        hint: 'settings.wordWrap.note',
        keywords: ['wrap', 'word wrap', 'soft wrap', '折行'],
      },
      {
        key: 'previewMode',
        type: 'enum',
        label: 'settings.previewMode',
        hint: 'editorPrefs.previewMode.hint',
        keywords: ['preview', 'open mode', 'editor', '打开方式'],
        options: [
          { value: 'auto', label: 'settings.previewMode.auto' },
          { value: 'editor', label: 'settings.previewMode.editor' },
          { value: 'preview', label: 'settings.previewMode.preview' },
        ],
      },
    ],
    source: createEditorPreferencesSource(),
    translate: (key) => t(key as FilesLocaleKey),
  }
}

/**
 * 造编辑器偏好的 `IdeConfigSource`。
 *
 * 读写 localStorage 的两个偏好键；`overrides` 只看用户层有没有存过，不看值是否
 * 等于默认（契约口径）。默认值来自宿主配置（`loadCaps()`），拿不到时用
 * `DEFAULT_CAPS`。测试可以注入默认值与内存 storage。
 *
 * @param loadDefaults - 取宿主默认值；省略 = `loadCaps()`。
 * @param storage - 存储面；省略 = 浏览器 localStorage。
 * @returns 读写绑定。
 */
export function createEditorPreferencesSource(
  loadDefaults: () => Promise<EditorPreferenceFallback> = loadCaps,
  storage: PreferenceStorage | null | undefined = undefined,
): IdeConfigSource {
  const snapshot = async (): Promise<IdeConfigSnapshot> => {
    const defaults = await loadDefaults()
    return {
      status: 'ready',
      values: { ...readEditorPreferences(defaults, storage) },
      overrides: new Set<string>(overriddenEditorPreferences(storage)),
    }
  }
  return {
    read: snapshot,
    async write(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (key !== 'wordWrap' && key !== 'previewMode') continue
        const preference = key as EditorPreferenceKey
        if (value === undefined) {
          resetEditorPreference(preference, storage)
        } else if (key === 'wordWrap' && typeof value === 'boolean') {
          writeEditorPreference('wordWrap', value, storage)
        } else if (
          key === 'previewMode' &&
          (value === 'auto' || value === 'editor' || value === 'preview')
        ) {
          writeEditorPreference('previewMode', value, storage)
        }
      }
      return snapshot()
    },
    async reset(keys) {
      for (const key of keys) {
        if (key === 'wordWrap' || key === 'previewMode') {
          resetEditorPreference(key, storage)
        }
      }
      return snapshot()
    },
    subscribe: (listener) => subscribeEditorPreferences(listener),
  }
}

/**
 * 造「文件」节声明。
 *
 * @returns 节声明；`translate` 绑 files 自己的 locale 命名空间。
 */
export function createFilesIdeConfigGroup(): IdeConfigGroup {
  return {
    id: FILES_IDE_CONFIG_GROUP_ID,
    order: FILES_IDE_CONFIG_ORDER,
    domain: EDITOR_DOMAIN,
    label: 'tab.settings',
    keywords: ['file', 'files', 'editor', 'preview', 'limits'],
    surface: 'diagnostics',
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: (key) => t(key as FilesLocaleKey),
  }
}

/**
 * 造「键盘映射」节声明。
 *
 * @returns 节声明；`translate` 绑 files 自己的 locale 命名空间。
 */
export function createKeymapIdeConfigGroup(): IdeConfigGroup {
  return {
    id: KEYMAP_IDE_CONFIG_GROUP_ID,
    order: KEYMAP_IDE_CONFIG_ORDER,
    domain: EDITOR_DOMAIN,
    label: 'keymap.tab',
    keywords: ['keymap', 'keyboard', 'shortcut', 'binding', 'keys'],
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: (key) => t(key as FilesLocaleKey),
  }
}

/**
 * 把三个节登记到 `ctx.ideConfig`（`index.tsx` 在动态 inject 回调里调）。
 *
 * @param registry - 外壳提供的登记面。
 * @returns 注销闭包（三个节一起撤）。
 */
export function installFilesIdeConfig(
  registry: Pick<IdeConfigRegistration, 'register'>,
): () => void {
  const disposePreferences = registry.register(createEditorPreferencesIdeConfigGroup())
  let disposeFiles: () => void
  try {
    disposeFiles = registry.register(createFilesIdeConfigGroup())
  } catch (error) {
    disposePreferences()
    throw error
  }
  let disposeKeymap: () => void
  try {
    disposeKeymap = registry.register(createKeymapIdeConfigGroup())
  } catch (error) {
    disposeFiles()
    disposePreferences()
    throw error
  }
  return () => {
    disposeKeymap()
    disposeFiles()
    disposePreferences()
  }
}
