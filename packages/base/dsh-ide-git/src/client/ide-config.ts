/**
 * Git 在「IDE 配置」里的**节**：声明、值来源、登记入口。
 *
 * Git 域（domain id `git`，域 order 70）里三节：
 *
 * | 节 | order | 面板 |
 * | --- | --- | --- |
 * | `git`（提交信息） | 10 | AI 提交信息编辑器 |
 * | `git.path`（Git 路径） | 20 | 目录选择按钮（值本身是节里的 path 行） |
 * | `git.config`（只读配置） | 90 | loader 生效值只读网格 |
 *
 * 页面左侧只有一个「Git」入口；两节面板 id = 节 id，各自独立注册。
 *
 * ## 一节只有一行，复杂的都在面板
 *
 * 组里只声明 `enabled`（开关）。provider / model / reasoningEffort / prompt 是
 * 提示词编辑器那类"没点保存不算数"的界面，塞进固定行会变成一行塞四个控件；
 * 只读 loader 配置（票 13）是 14 个标量 + 三段语义分组，做成行会把编辑器压到
 * 列表最下面。两样都由 `git-group-panel.tsx` 注册进 `ide.config.panel`。
 *
 * ## 为什么值来源要分 `read` / `write` / `reset` 三个动作
 *
 * 页面的行由通用控件渲染，它只知道"键 → 值 + 有没有用户覆盖"，不知道宿主那边
 * 是 patch 还是整段替换。这里把 Git 的 `saveCommitMessageSettings` 适配成三种
 * 语义（见 shared 的 `IdeConfigSource`）：
 *
 * - `read()`：`commitMessageSettings()` 一次，投影成快照；
 * - `write(patch)`：只发补丁里的键（现在只有 `enabled`）—— 不发整份设置，
 *   否则面板保存会顺手把用户在行里刚切的开关覆盖回去；
 * - `reset(keys)`：**从用户层删掉** `enabled`（`{ unset: ['enabled'] }`），
 *   不是写回 `configured.enabled`。整组"全部恢复默认"仍由面板里的现有按钮负责
 *   （它发 `{ reset: true }`，删掉整个用户层），不走这里。
 *
 * ## `overrides` 的口径
 *
 * 与 spec 一致：**看用户层有没有这个键，不看值**。宿主在 `customizedKeys` 里
 * 逐字段报告"存过没有"；行上只关心 `enabled`。哪怕用户把开关设成和部署默认
 * 一样的值，只要他存过，就算已修改。
 *
 * ## `subscribe` 为什么省略
 *
 * 提交信息设置没有变更事件（唯一会改它的是本页与旧设置页，旧页已降级为提示）。
 * 票里明确约定页面在挂载/重试时读，所以这里不造一个假的订阅。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  EMPTY_IDE_CONFIG_SOURCE,
  describeIdeConfigError,
  type IdeConfigDomainRef,
  type IdeConfigGroup,
  type IdeConfigSnapshot,
  type IdeConfigSource,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import type {
  GitCommitMessageSettings,
  GitCommitMessageSettingsPatch,
  GitPathSettings,
} from '../contract.js'
import { t, type GitLocaleKey } from './locale/index.js'
import { gitClient, type GitClientFace } from './remote.js'

/**
 * `ctx.ideConfig` 的类型。
 *
 * ⚠️ 上面的 `Context` 必须真的被用到：shared 的 `declare module '@deepseek-ai/cordis'`
 * 只有在 cordis 的模块符号已从**同一个文件**解析过时才会并进真正的 `Context`；
 * 否则那份 d.ts 会被当成同名环境模块，`ctx.inject` / `ctx.get` 在整个客户端
 * 程序里一起消失（编译期一屏 TS2339）。所以用 `Context['ideConfig']` 把它拉进来。
 */
type IdeConfigRegistration = Context['ideConfig']

/** 提交信息节的 id；也是 `ide.config.panel` 里面板的 id（页面按节 id 取面板）。 */
export const GIT_IDE_CONFIG_GROUP_ID = 'git'

/** 只读配置节的 id；也是它自己那块面板的 id。 */
export const GIT_CONFIG_IDE_CONFIG_GROUP_ID = 'git.config'

/** Git 路径节的 id；也是它自己那块面板的 id。 */
export const GIT_PATH_IDE_CONFIG_GROUP_ID = 'git.path'

/** 提交信息节的域内 order：Git 域第一节（spec.md:179）。 */
const GIT_IDE_CONFIG_ORDER = 10

/** Git 路径节的域内 order：提交信息之后、只读配置之前。 */
const GIT_PATH_IDE_CONFIG_ORDER = 20

/** 只读配置节的域内 order：域内的「高级」位置（spec.md:179）。 */
const GIT_CONFIG_IDE_CONFIG_ORDER = 90

/**
 * 「Git」域声明。
 *
 * `label` / `description` 是 Git 字典里的键（8 套字典齐）；域比节高一层，
 * 节标题是「提交信息」，所以页面上不会出现两个「Git」标题。
 */
export const GIT_DOMAIN: IdeConfigDomainRef = {
  id: 'git',
  order: 70,
  label: 'domain.git',
  description: 'domain.git.description',
  group: 'base',
}

/** 取 Git Remote 调用面；测试传假实现。 */
export type GitClientLookup = () => GitClientFace | undefined

/** 提示词编辑器里能改的四个字段（`enabled` 不在这里）。 */
export interface CommitMessageDraft {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
  readonly prompt: string
}

/**
 * 把当前生效设置投影成页面快照。
 *
 * 只有 `enabled` 是组里的行；覆盖位来自宿主的 `customizedKeys`（用户层有键 = 已修改）。
 *
 * @param settings - `commitMessageSettings()` 的结果。
 * @returns 快照（`status: 'ready'`，值 + 覆盖位）。
 */
export function snapshotOfCommitMessageSettings(settings: GitCommitMessageSettings): IdeConfigSnapshot {
  const overrides = new Set<string>()
  if (settings.customizedKeys.includes('enabled')) overrides.add('enabled')
  return {
    status: 'ready',
    values: { enabled: settings.enabled },
    overrides,
  }
}

/**
 * 面板保存的补丁：**只带编辑器的四个字段**。
 *
 * 显式不带 `enabled`：那个开关属于组里的行，面板保存时不能替它做决定（面板
 * 打开期间用户可能已经在行里切过）。
 *
 * @param draft - 面板当前的草稿。
 * @returns 交给 `saveCommitMessageSettings` 的补丁。
 */
export function commitMessagePatchOf(draft: CommitMessageDraft): GitCommitMessageSettingsPatch {
  return {
    provider: draft.provider,
    model: draft.model,
    reasoningEffort: draft.reasoningEffort,
    prompt: draft.prompt,
  }
}

/**
 * 造 Git 节的 `IdeConfigSource`。
 *
 * @param getClient - 取调用面；默认取 `installGitClient()` 装上的那一份。
 * @returns 读写绑定。
 */
export function createGitConfigSource(getClient: GitClientLookup = gitClient): IdeConfigSource {
  const read = async (): Promise<IdeConfigSnapshot> => {
    const client = getClient()
    if (client === undefined) return { status: 'unavailable', values: {}, overrides: new Set() }
    const result = await client.git.commitMessageSettings()
    if (!result.ok) {
      return {
        status: 'error',
        values: {},
        overrides: new Set(),
        error: t('settings.failedReadAi', { p1: describeIdeConfigError(result.error) }),
      }
    }
    return snapshotOfCommitMessageSettings(result.value)
  }

  const requireClient = (): GitClientFace => {
    const client = getClient()
    if (client === undefined) throw new Error(t('settings.remoteReady'))
    return client
  }

  const reset = async (keys: readonly string[]): Promise<IdeConfigSnapshot> => {
    if (!keys.includes('enabled')) return read()
    const client = requireClient()
    // 真正删掉用户键，而不是写回部署默认：以后 loader 默认变了还能跟着走。
    const result = await client.git.saveCommitMessageSettings({ unset: ['enabled'] })
    if (!result.ok) throw new Error(describeIdeConfigError(result.error))
    return snapshotOfCommitMessageSettings(result.value)
  }

  return {
    read,
    async write(patch) {
      const enabled = patch.enabled
      // 契约：`undefined` = 删除该键（回到默认）。页面上的开关只会发布尔值，
      // 但适配层要按契约把"删除"翻译成 `unset`。
      if (enabled === undefined) return reset(['enabled'])
      if (typeof enabled !== 'boolean') throw new Error(`enabled must be a boolean (got ${typeof enabled})`)
      const client = requireClient()
      const result = await client.git.saveCommitMessageSettings({ enabled })
      if (!result.ok) throw new Error(describeIdeConfigError(result.error))
      return snapshotOfCommitMessageSettings(result.value)
    },
    reset,
  }
}

/**
 * 造 Git 节声明（Git 域里的「提交信息」节）。
 *
 * @param getClient - 取调用面；默认取 `installGitClient()` 装上的那一份。
 * @returns 节声明；`translate` 绑 Git 自己的 locale 命名空间。
 */
export function createGitIdeConfigGroup(getClient: GitClientLookup = gitClient): IdeConfigGroup {
  return {
    id: GIT_IDE_CONFIG_GROUP_ID,
    order: GIT_IDE_CONFIG_ORDER,
    domain: GIT_DOMAIN,
    label: 'settings.commitMessageSection',
    description: 'settings.gitGroupDescription',
    keywords: ['ai', 'commit', 'message', 'prompt'],
    fields: [
      {
        key: 'enabled',
        type: 'boolean',
        label: 'settings.aiCommitMessage2',
        hint: 'settings.commitBoxShows',
        keywords: ['ai', 'commit', 'enable'],
      },
    ],
    source: createGitConfigSource(getClient),
    // 节名 / 行文案是 `devtools-git` 命名空间里的键；页面自己的 `t` 查不到它们。
    translate: (key) => t(key as GitLocaleKey),
  }
}

/** 手动 Git 路径变更的订阅者（目录选择面板直接写 Remote 后通知页面重读）。 */
const gitPathListeners = new Set<() => void>()

/**
 * 订阅 Git 路径变化。
 * @param listener - 变化回调。
 * @returns 退订闭包。
 */
export function subscribeGitPathChanged(listener: () => void): () => void {
  gitPathListeners.add(listener)
  return () => {
    gitPathListeners.delete(listener)
  }
}

/** 通知所有订阅者：Git 路径被面板改过了。 */
export function notifyGitPathChanged(): void {
  for (const listener of [...gitPathListeners]) listener()
}

/**
 * 把 Git 路径设置投影成 IDE 配置快照。
 * @param settings - `gitPathSettings()` 的结果。
 * @returns 快照；非空路径算用户覆盖。
 */
export function snapshotOfGitPathSettings(settings: GitPathSettings): IdeConfigSnapshot {
  const path = settings.path.trim()
  return {
    status: 'ready',
    values: { path },
    overrides: path === '' ? new Set<string>() : new Set(['path']),
  }
}

/**
 * 造「Git 路径」节的值来源。
 *
 * - `read()`：读宿主当前的手动设置；
 * - `write({ path })`：空串 / undefined = 删除用户设置（自动查找），否则写入并立刻生效；
 * - `subscribe`：目录选择面板直接写 Remote 后通过 `notifyGitPathChanged` 触发重读。
 *
 * @param getClient - 取调用面；默认取 `installGitClient()` 装上的那一份。
 * @returns 读写绑定。
 */
export function createGitPathConfigSource(getClient: GitClientLookup = gitClient): IdeConfigSource {
  const read = async (): Promise<IdeConfigSnapshot> => {
    const client = getClient()
    if (client === undefined) return { status: 'unavailable', values: {}, overrides: new Set() }
    const result = await client.git.gitPathSettings()
    if (!result.ok) {
      return {
        status: 'error',
        values: {},
        overrides: new Set(),
        error: t('settings.failedReadGitPath', { p1: describeIdeConfigError(result.error) }),
      }
    }
    return snapshotOfGitPathSettings(result.value)
  }

  const requireClient = (): GitClientFace => {
    const client = getClient()
    if (client === undefined) throw new Error(t('settings.remoteReady'))
    return client
  }

  const reset = async (keys: readonly string[]): Promise<IdeConfigSnapshot> => {
    if (!keys.includes('path')) return read()
    const client = requireClient()
    const result = await client.git.saveGitPathSettings({ reset: true })
    if (!result.ok) throw new Error(describeIdeConfigError(result.error))
    return snapshotOfGitPathSettings(result.value)
  }

  return {
    read,
    async write(patch) {
      const value = patch.path
      // 契约：undefined = 删除该键（回到默认）。行里的空串等同于“自动查找”。
      if (value === undefined || (typeof value === 'string' && value.trim() === '')) {
        return reset(['path'])
      }
      if (typeof value !== 'string') throw new Error(`path must be a string (got ${typeof value})`)
      const client = requireClient()
      const result = await client.git.saveGitPathSettings({ path: value })
      if (!result.ok) throw new Error(describeIdeConfigError(result.error))
      return snapshotOfGitPathSettings(result.value)
    },
    reset,
    subscribe: subscribeGitPathChanged,
  }
}

/**
 * 造「Git 路径」节声明（Git 域 order 20；提交信息与只读配置之间）。
 *
 * 行里是手动输入 / 粘贴的可执行文件或安装目录；下面的面板只负责接平台的
 * “选择目录”对话框。空串 = 自动查找。
 *
 * @param getClient - 取调用面；默认取 `installGitClient()` 装上的那一份。
 * @returns 节声明；`translate` 绑 Git 自己的 locale 命名空间。
 */
export function createGitPathIdeConfigGroup(getClient: GitClientLookup = gitClient): IdeConfigGroup {
  return {
    id: GIT_PATH_IDE_CONFIG_GROUP_ID,
    order: GIT_PATH_IDE_CONFIG_ORDER,
    domain: GIT_DOMAIN,
    label: 'settings.gitPathSection',
    description: 'settings.gitPathSectionDescription',
    keywords: ['git', 'path', 'executable', 'install'],
    fields: [
      {
        key: 'path',
        type: 'path',
        label: 'settings.gitPath',
        hint: 'settings.gitPathHint',
        keywords: ['git', 'path', 'exe', '可执行文件', '安装目录'],
      },
    ],
    source: createGitPathConfigSource(getClient),
    translate: (key) => t(key as GitLocaleKey),
  }
}

/**
 * 造 Git 的只读配置节声明（Git 域里的「只读配置」节，order 90）。
 *
 * 14 个 loader 生效值是只读事实：内容由 `GitLoaderConfigPanel` 承担，节里没有
 * 可编辑字段（`source` 用共享的空节来源，页面才会渲染面板）。改它要改 profile
 * 的补丁文件，页面上只给「改哪里」的说明。
 *
 * @returns 节声明；`translate` 绑 Git 自己的 locale 命名空间。
 */
export function createGitConfigIdeConfigGroup(): IdeConfigGroup {
  return {
    id: GIT_CONFIG_IDE_CONFIG_GROUP_ID,
    order: GIT_CONFIG_IDE_CONFIG_ORDER,
    domain: GIT_DOMAIN,
    label: 'settings.gitConfigSection',
    description: 'settings.gitConfigSectionDescription',
    keywords: ['git', 'config', 'loader', 'readonly'],
    surface: 'diagnostics',
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: (key) => t(key as GitLocaleKey),
  }
}

/**
 * 把三节登记到 `ctx.ideConfig`（`index.tsx` 在动态 inject 回调里调）。
 *
 * 任一节注册失败时把已注册的撤掉再抛：不留「一半节在、一半节不在」的登记面
 * （同域描述不一致时外壳应该整体不出现，而不是少一节）。
 *
 * @param registry - 外壳提供的登记面。
 * @param getClient - 取调用面（测试用）。
 * @returns 幂等注销闭包（三节一起撤）。
 */
export function installGitIdeConfig(
  registry: Pick<IdeConfigRegistration, 'register'>,
  getClient: GitClientLookup = gitClient,
): () => void {
  const dispose: Array<() => void> = []
  try {
    dispose.push(registry.register(createGitIdeConfigGroup(getClient)))
    dispose.push(registry.register(createGitPathIdeConfigGroup(getClient)))
    dispose.push(registry.register(createGitConfigIdeConfigGroup()))
    return () => {
      for (const undo of dispose.splice(0).reverse()) undo()
    }
  } catch (error) {
    for (const undo of dispose.splice(0).reverse()) undo()
    throw error
  }
}
