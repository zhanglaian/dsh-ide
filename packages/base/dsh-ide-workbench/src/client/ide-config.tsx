/**
 * 工作台在「IDE 配置」里的节：**按 catalog 的每个工具链 kind、每个语言服务生成**。
 *
 * ## 为什么不再有两个整页组
 *
 * 旧形态把「环境与工具链」「语言服务」各注册成一个整页组（票 12）。Domain-first
 * 之后页面按域组织：一个 Java 页里要同时出现 JDK、Maven、Gradle、Java 语言服务、
 * JDTLS、高级，所以 workbench 不再注册「所有工具链」「所有语言服务」两页，
 * 而是为 catalog 里的每一项注册**一个节**：
 *
 * | 节 id | 来源 | 域 / 域内 order |
 * | --- | --- | --- |
 * | `toolchain.<kind>` | catalog `kinds[]` | catalog kind 的 `domain` / `order` |
 * | `language-service.<languageKey>` | v2 `/devtools-languages/providers` 的 provider `languages` | 复用的语言域 / 域内固定 40 |
 * | `domain.<domainId>.advanced` | workbench 自己 | 该域，固定 90 |
 *
 * 一个节只挂一块面板：环境面板接 `kind` 过滤（只画这一种工具链），语言服务面板接
 * 语言域过滤（只画这个域的 provider，并按「language-server / 有 schema / 可操作产物」
 * 精简只读技术项）。面板 id = 节 id。
 *
 * v2 语言节与旧 catalog `languageServices[]` / v1 注册面无关：目录由
 * `loadProviderSettings()` 单独读取，失败时仅保留全局 `provider-settings`
 * （其它提供者与工具）兜底，工具链节照常；控制器收到 provider 目录后增量注册语言节。
 *
 * 节来源（`owner`）也来自 catalog：JDK 是核心 / runs，Maven / Gradle / 各语言服务
 * 分别归各自的插件；旧 catalog 没带来源信息时才回退到本包（生成者）。
 *
 * ## 每个生成的域一个只读「高级」节
 *
 * 设置文件 / 读取诊断 / 节来源是域级信息；按 kind、按服务重复会把同一个路径画五
 * 遍。所以每个真正生成了节的域再注册一个 `domain.<id>.advanced`（order 90），
 * 面板见 `advanced-settings.tsx`。
 *
 * ## 生命周期
 *
 * catalog 是异步的（`globalSettingsCatalog()`），节在它到达后才出现；`update()`
 * 收到新 catalog 时增量增删（同 id 且内容没变的不动），卸载时全部撤掉。登记面与
 * 面板槽是两个独立的依赖（外壳缺席任一个都不该影响另一个），所以控制器把「已
 * 登记 / 已挂面板 / 当前 catalog」分开存，任一变化时尝试补齐；attach / detach 幂等。
 *
 * ⚠️ `update()` 目前只在装配时（以及后续显式调用）发生：`globalSettingsCatalog()`
 *   读一次就够，没有「catalog 变更事件」订阅。所以运行期新注册的语言服务 / 工具链
 *   不会自动长出新节，卸载插件也要等下一次装配置才消失（spec US16 的「卸载即消失」
 *   依赖宿主的 catalog 变更事件，另开票，不在本轮）。
 *
 * ## 旧宿主 / 旧插件
 *
 * - catalog 端点缺席时退回 `globalSettings()` 的 JDK 单行（与旧设置页同一降级），
 *   所以旧宿主上至少还有 `toolchain.jdk` 一节；连这个都没有时页面显示外壳的空态。
 * - catalog 条目缺 `domain`（票 03 之前的宿主）时，节**不带域**：页面按契约把
 *   它合成单节域，行为与旧版一致；这种条目也不会产生「高级」节。
 *
 * ## 文案
 *
 * 节标题用 catalog 给的 label（宿主/插件自己的显示名）；域的 locale 键（如
 * `domain.java`）由本包 8 套字典解析。未知键原样返回，不让界面冒出 `undefined`。
 */
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import {
  EMPTY_IDE_CONFIG_SOURCE,
  type IdeConfigDomainRef,
  type IdeConfigGroup,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import type { IdeConfigDomainDeclaration } from '@zhangzhian/dsh-ide-shared/ide-config-domain'
import { AdvancedSettingsSection } from './advanced-settings.js'
import type { AdvancedSettingsCatalogLike, AdvancedSettingsSectionSource } from './advanced-settings.js'
import { EnvironmentSettingsSection, jdkOnlyCatalogOf, type GlobalSettingsCatalogViewLike } from './environment-settings.js'
import { ProviderSettingsSection, type ProviderSettingsProvider } from './provider-settings.js'
import type { ProviderLanguageName } from './language-center.js'
import {
  LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT,
  LANGUAGE_SERVICE_SECTION_ORDER,
  languageConfigGroupsOf,
  type LanguageConfigGroup,
} from './language-config.js'
import { tOptional } from './locale/index.js'

/**
 * `ctx.ideConfig` 的类型。
 *
 * ⚠️ `Context` 必须真的被用到：shared 的 `declare module '@deepseek-ai/cordis'`
 * 只有在 cordis 的模块符号已从**同一个文件**解析过时才会并进真正的 `Context`
 * （与 `dsh-ide-git` 的同名片遇到的是同一个坑）。
 */
type IdeConfigRegistration = Context['ideConfig']

/** 「IDE 配置」页声明的自定义面板子槽（页面按节 id 取面板）。 */
export const IDE_CONFIG_PANEL_SLOT = 'ide.config.panel'

/** 本包在 profile 里的包名（高级节「节来源」里显示贡献方用）。 */
export const WORKBENCH_IDE_CONFIG_OWNER = 'dsh-ide-workbench'

/** 工具链节的 id 前缀：`toolchain.<kind>`。 */
export const TOOLCHAIN_IDE_CONFIG_SECTION_PREFIX = 'toolchain.'

/**
 * 通用「提供者设置」节的 id。
 *
 * 这一节不来自 catalog（catalog 只描述工具链与语言服务），因此不带 `domain`：
 * 页面按旧插件兼容路径把它合成一个单节域，标题走本包字典的
 * `providerSettings.title`。目录读不到时它仍然可用（Provider 列表来自语言平台）。
 */
export const PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ID = 'provider-settings'

/**
 * 「其它提供者与工具」兜底节的排序。
 *
 * 排在所有语言域之后（含 Vue 等未来动态语言域；动态域可用 order 严格小于
 * `LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT`），作为左侧导航的最后一个入口。
 */
export const PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER = LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT

/** 域级「高级」节的 id 后缀：`domain.<domainId>.advanced`。 */
export const DOMAIN_ADVANCED_IDE_CONFIG_SECTION_SUFFIX = '.advanced'

/** 域级「高级」节的域内 order（spec：高级固定 90）。 */
export const DOMAIN_ADVANCED_IDE_CONFIG_SECTION_ORDER = 90

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 「IDE 配置」某一节下方的自定义面板（id = 节 id）。 */
    'ide.config.panel': {
      kind: 'list'
      scope: 'root'
    }
  }
}

/** 一个工具链 kind 在 catalog 视图里用到的最小子集（结构镜像，不 import runs 包）。 */
export interface WorkbenchIdeCatalogKindLike {
  readonly kind: string
  readonly label: string
  readonly domain?: IdeConfigDomainDeclaration
  readonly order?: number
  /** 贡献方包名（catalog 的 `owner`；省略 = 由生成方兜底）。 */
  readonly owner?: string
}

/** catalog 视图里生成节用到的最小子集（旧宿主 / 旧数据缺 `kinds`）。 */
export interface WorkbenchIdeCatalogLike {
  readonly path: string
  readonly exists: boolean
  readonly diagnostics: readonly string[]
  readonly kinds?: readonly WorkbenchIdeCatalogKindLike[]
}

/** 远端成功 / 失败（平台 `RemoteResult` 的结构子集）。 */
type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

/** 读 catalog 只需要这两个端点（都按可选声明：旧宿主可能只有其一）。 */
export interface WorkbenchIdeCatalogFace {
  globalSettingsCatalog?(): Promise<RemoteResultLike<WorkbenchIdeCatalogLike>>
  globalSettings?(): Promise<RemoteResultLike<GlobalSettingsCatalogViewLike>>
}

/** 登记面（外壳的 `ctx.ideConfig`；`groups` / `subscribe` 用于高级节的来源列表）。 */
export interface WorkbenchIdeConfigRegistryLike {
  register(group: IdeConfigGroup): () => void
  groups?(): readonly IdeConfigGroup[]
  subscribe?(listener: () => void): () => void
}

/** 面板登记函数：`id` = 节 id，组件零 prop（页面按节 id 取）。 */
export type WorkbenchIdeConfigPanelRegistrar = (id: string, component: () => ReactNode) => () => void

/** 生成计划的运行时钩子（控制器注入；纯函数调用可省略）。 */
export interface WorkbenchIdeConfigPlanOptions {
  /** 高级面板读的「当前 catalog 文件状态」；省略 = 用本次计划里的 catalog 快照。 */
  readonly getCatalogFile?: () => AdvancedSettingsCatalogLike | undefined
  /** 高级面板的「节来源」读取；省略 = 用本次计划里的节快照。 */
  readonly getSections?: (domainId: string) => readonly AdvancedSettingsSectionSource[]
  /** 高级面板的数据变化订阅；省略 = 不订阅。 */
  readonly subscribe?: (listener: () => void) => () => void
  /**
   * 是否总是挂载通用「提供者设置」节（W4）。
   *
   * 默认 false。工作台入口已改为不启用该兜底页（语言服务设置全部归各语言页）；
   * 此选项仅为旧调用 / 测试保留兼容。
   */
  readonly includeProviderSettings?: boolean | undefined
  /**
   * v2 语言平台的 provider 目录（`GET /devtools-languages/providers` 的归一结果）。
   *
   * 省略时只按 catalog 生成工具链节（既有行为不变）；给出后按 provider 的
   * `languages` 生成各语言域的 `language-service.<languageKey>` 节。
   */
  readonly providers?: readonly ProviderSettingsProvider[] | undefined
  /** 顶层语言显示名表（`{ id, name }`；动态域标题来自它）。 */
  readonly languages?: readonly ProviderLanguageName[] | undefined
}

/** 生成计划：节声明 + 面板组件（面板 id = 节 id）。 */
export interface WorkbenchIdeConfigPlan {
  readonly groups: readonly IdeConfigGroup[]
  readonly panels: readonly {
    readonly id: string
    readonly component: () => ReactNode
  }[]
}

/** 节 / 域文案的解析：认识的键走本包字典，不认识的（宿主 label）原样返回。 */
function translateWorkbenchKey(key: string): string {
  return tOptional(key) ?? key
}

/**
 * 工具链 kind → 节 id。
 * @param kind - 工具链种类。
 * @returns `toolchain.<kind>`。
 */
export function toolchainIdeConfigSectionIdOf(kind: string): string {
  return `${TOOLCHAIN_IDE_CONFIG_SECTION_PREFIX}${kind}`
}

/**
 * 域 id → 域级高级节 id。
 * @param domainId - 域 id。
 * @returns `domain.<domainId>.advanced`。
 */
export function domainAdvancedIdeConfigSectionIdOf(domainId: string): string {
  return `domain.${domainId}${DOMAIN_ADVANCED_IDE_CONFIG_SECTION_SUFFIX}`
}

/**
 * 把宿主 / 插件给的域声明转成登记簿要的域引用。
 * @param declaration - catalog 条目上的域声明。
 * @returns 域引用；没有声明时 undefined（旧数据走单节域回退）。
 */
function domainRefOf(declaration: IdeConfigDomainDeclaration | undefined): IdeConfigDomainRef | undefined {
  if (declaration === undefined) return undefined
  return {
    id: declaration.id,
    order: declaration.order,
    label: declaration.label,
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
  }
}

/**
 * 造一个工具链节：`toolchain.<kind>`。
 *
 * @param kind - catalog 里的 kind 条目。
 * @param order - 域内 order（catalog 的 `order`；旧数据按 catalog 顺序兜底）。
 * @returns 节声明；字段留空，内容与可见标题由 kind 过滤后的环境面板承担。
 */
function createToolchainIdeConfigSection(kind: WorkbenchIdeCatalogKindLike, order: number): IdeConfigGroup {
  const domain = domainRefOf(kind.domain)
  const localizedLabelKey = `environmentSettings.kind.${kind.kind}`
  return {
    id: toolchainIdeConfigSectionIdOf(kind.kind),
    order,
    ...(domain === undefined ? {} : { domain }),
    // 「高级」里的节来源：catalog 带贡献方就用它（JDK = runs、Maven = build-maven…），
    // 旧 catalog 没有来源信息才回退到生成者 workbench。
    owner: kind.owner ?? WORKBENCH_IDE_CONFIG_OWNER,
    label: tOptional(localizedLabelKey) === undefined ? kind.label : localizedLabelKey,
    keywords: ['toolchain', kind.kind],
    // 扁平设置项直接以字段名（JDK 路径 / Maven 地址 / Gradle 地址）为可见标题，页面只留读屏标题。
    panelOwnsHeading: true,
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: translateWorkbenchKey,
  }
}

/**
 * 造域级只读「高级」节：`domain.<domainId>.advanced`，域内 order 90。
 *
 * @param domainId - 域 id。
 * @param domain - 域引用（必须与同域其它节逐字一致，否则登记簿注册时抛）。
 * @returns 节声明；字段留空，内容由高级面板承担。
 */
function createDomainAdvancedIdeConfigSection(domainId: string, domain: IdeConfigDomainRef): IdeConfigGroup {
  return {
    id: domainAdvancedIdeConfigSectionIdOf(domainId),
    order: DOMAIN_ADVANCED_IDE_CONFIG_SECTION_ORDER,
    domain,
    owner: WORKBENCH_IDE_CONFIG_OWNER,
    label: 'advancedSettings.title',
    description: 'advancedSettings.description',
    keywords: ['advanced', domainId],
    surface: 'diagnostics',
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: translateWorkbenchKey,
  }
}

/**
 * 造通用「提供者设置」节：不绑定 catalog / 语言 / 工具包，只读 Language Platform
 * 的设置端点。字段为空，内容全部由零 prop 的 `ProviderSettingsSection` 面板承担。
 *
 * @returns 节声明。
 */
function createProviderSettingsIdeConfigSection(): IdeConfigGroup {
  return {
    id: PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ID,
    order: PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER,
    owner: WORKBENCH_IDE_CONFIG_OWNER,
    label: 'providerSettings.title',
    description: 'providerSettings.description',
    keywords: ['provider', 'providers', 'settings', 'schema', 'language-platform'],
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: translateWorkbenchKey,
  }
}

/**
 * 「提供者设置」节的面板：通用组件自己加载 provider 列表 / 渲染 Schema 表单。
 * @returns 零 prop 的面板组件。
 */
function createProviderSettingsPanel(): () => ReactNode {
  return function ProviderSettingsPanel(): ReactNode {
    return <ProviderSettingsSection />
  }
}

/**
 * 造一个语言域下的「语言服务」节：`language-service.<languageKey>`。
 *
 * 域复用 catalog / 第一方既有声明（同域逐字一致），未知语言走动态域；节里只
 * 渲染归入该域、且满足精简规则的 provider（面板自己再取一次实时数据并过滤）。
 */
function createLanguageConfigSection(group: LanguageConfigGroup): IdeConfigGroup {
  return {
    id: group.sectionId,
    order: LANGUAGE_SERVICE_SECTION_ORDER,
    domain: group.domain,
    owner: WORKBENCH_IDE_CONFIG_OWNER,
    label: 'languageService.sectionTitle',
    description: 'languageService.sectionDescription',
    keywords: ['language-service', group.domainKey, group.displayName, ...group.languageIds],
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: translateWorkbenchKey,
  }
}

/**
 * 一个语言域节的面板：只渲染该域的 provider，组件内部仍会按最新 `/providers`
 * 数据重新过滤，所以新注册 provider / 新出现的 Schema 与产物不会被计划快照冻结。
 */
function createLanguageConfigPanel(group: LanguageConfigGroup): () => ReactNode {
  const languageIds = [...group.languageIds]
  const groupTitle = group.panelTitle
  return function LanguageConfigPanel(): ReactNode {
    return (
      <ProviderSettingsSection
        languageIds={languageIds}
        groupMode="single"
        groupTitle={groupTitle}
      />
    )
  }
}

/**
 * 一个工具链节的面板：接 `kind` 过滤的环境页（只渲染这一种工具链）。
 * @param kind - 工具链种类。
 * @returns 零 prop 的面板组件。
 */
function createToolchainSettingsPanel(kind: string): () => ReactNode {
  return function ToolchainSettingsPanel(): ReactNode {
    return <EnvironmentSettingsSection kind={kind} />
  }
}

/**
 * 一个域的只读「高级」面板：文件状态 / 诊断来自控制器，来源列表来自登记簿。
 * @param getCatalog - 当前 catalog 文件状态。
 * @param getSections - 当前域里的节。
 * @param subscribe - 数据变化通知。
 * @returns 零 prop 的面板组件。
 */
function createDomainAdvancedSettingsPanel(
  getCatalog: () => AdvancedSettingsCatalogLike | undefined,
  getSections: () => readonly AdvancedSettingsSectionSource[],
  subscribe: (listener: () => void) => () => void,
): () => ReactNode {
  return function DomainAdvancedSettingsPanel(): ReactNode {
    return <AdvancedSettingsSection getCatalog={getCatalog} getSections={getSections} subscribe={subscribe} />
  }
}

/** 节的「内容签名」：id 相同但内容不同时注销重注册，相同就不动（避免无谓闪动）。 */
function signatureOfGroup(group: IdeConfigGroup): string {
  return JSON.stringify({
    id: group.id,
    order: group.order,
    label: group.label,
    description: group.description ?? null,
    domain:
      group.domain === undefined
        ? null
        : {
            id: group.domain.id,
            order: group.domain.order,
            label: group.domain.label,
            description: group.domain.description ?? null,
          },
    owner: group.owner ?? null,
    keywords: [...(group.keywords ?? [])],
    surface: group.surface ?? null,
    panelOwnsHeading: group.panelOwnsHeading === true,
  })
}

/**
 * catalog → 该注册的节与面板的**完整计划**（纯函数，不碰登记面）。
 *
 * 工具链与语言服务条目缺 `domain` 时按旧数据回退：不带域，页面合成单节域；这种
 * 条目也不产生高级节。域级高级节只覆盖「真的生成了节」的域。
 *
 * @param catalog - catalog 视图；undefined = 没有 catalog（未开启
 *   `includeProviderSettings` 时计划为空；开启时只产出通用「提供者设置」节）。
 * @returns 计划。
 */
export function workbenchIdeConfigPlanOf(
  catalog: WorkbenchIdeCatalogLike | undefined,
  options: WorkbenchIdeConfigPlanOptions = {},
): WorkbenchIdeConfigPlan {
  const includeProviderSettings = options.includeProviderSettings === true
  if (catalog === undefined && !includeProviderSettings) return { groups: [], panels: [] }
  const getCatalogFile =
    options.getCatalogFile ?? (() => (catalog === undefined ? undefined : controllerFileOf(catalog)))
  const subscribe = options.subscribe ?? (() => () => undefined)
  const getSections =
    options.getSections ?? ((domainId: string) => sectionsOfDomainOf(groups, domainId))
  const groups: IdeConfigGroup[] = []
  const panels: { id: string; component: () => ReactNode }[] = []
  /** 域 id → 域引用（同一域的多项必须给同一个引用）。 */
  const domains = new Map<string, IdeConfigDomainRef>()

  /** catalog 条目没给 order 时的兜底：按 catalog 顺序给唯一值，不和显式 order 抢。 */
  let fallbackOrder = 0
  const orderOf = (explicit: number | undefined): number => {
    fallbackOrder += 10
    return explicit ?? fallbackOrder
  }

  const addGroup = (group: IdeConfigGroup, component: () => ReactNode): void => {
    groups.push(group)
    panels.push({ id: group.id, component })
    if (group.domain !== undefined && !domains.has(group.domain.id)) {
      domains.set(group.domain.id, group.domain)
    }
  }

  for (const kind of catalog?.kinds ?? []) {
    addGroup(
      createToolchainIdeConfigSection(kind, orderOf(kind.order)),
      createToolchainSettingsPanel(kind.kind),
    )
  }
  // 语言平台 provider 目录 → 每个语言域一个「语言服务」节。catalog 里已有的域
  // 声明优先复用（与工具链节同域逐字一致）；没有 catalog 时第一方已知域回退到
  // 规范声明，未来语言按名称表动态成域。
  const languageGroups = languageConfigGroupsOf(
    options.providers ?? [],
    options.languages ?? [],
    (catalog?.kinds ?? []).flatMap((kind) => (kind.domain === undefined ? [] : [kind.domain])),
  )
  for (const languageGroup of languageGroups) {
    addGroup(
      createLanguageConfigSection(languageGroup),
      createLanguageConfigPanel(languageGroup),
    )
  }
  for (const [domainId, domain] of domains) {
    const group = createDomainAdvancedIdeConfigSection(domainId, domain)
    addGroup(
      group,
      createDomainAdvancedSettingsPanel(
        getCatalogFile,
        () => getSections(domainId),
        subscribe,
      ),
    )
  }
  if (includeProviderSettings) {
    addGroup(createProviderSettingsIdeConfigSection(), createProviderSettingsPanel())
  }
  return { groups, panels }
}

/**
 * catalog → 高级面板要的文件状态。
 * @param catalog - catalog 视图。
 * @returns `{ path, exists, diagnostics }`。
 */
function controllerFileOf(catalog: WorkbenchIdeCatalogLike): AdvancedSettingsCatalogLike {
  return { path: catalog.path, exists: catalog.exists, diagnostics: catalog.diagnostics }
}

/**
 * 一组节声明里某个域的「节来源」（id + 已翻译标题 + 贡献方）。
 *
 * @param groups - 节声明（登记簿全量或控制器自有的）。
 * @param domainId - 域 id。
 * @returns 来源列表（不含本域的高级节自身）。
 */
function sectionsOfDomainOf(
  groups: readonly IdeConfigGroup[],
  domainId: string,
): readonly AdvancedSettingsSectionSource[] {
  const advancedId = domainAdvancedIdeConfigSectionIdOf(domainId)
  const sources: AdvancedSettingsSectionSource[] = []
  for (const group of groups) {
    if (group.domain?.id !== domainId) continue
    if (group.id === advancedId) continue
    const label = group.translate === undefined ? group.label : group.translate(group.label)
    sources.push({
      id: group.id,
      label,
      ...(group.owner === undefined ? {} : { owner: group.owner }),
    })
  }
  return sources
}

/** 已登记的一个节：声明 + 内容签名 + 注销闭包。 */
interface RegisteredGroup {
  readonly group: IdeConfigGroup
  readonly signature: string
  dispose(): void
}

/** 已注册的一块面板：组件 + 注销闭包。 */
interface RegisteredPanel {
  readonly component: () => ReactNode
  /** 所属节当前签名：语言域的过滤条件变了，面板闭包也要换新。 */
  readonly signature: string
  dispose(): void
}

/** 节 / 面板控制器选项（工作台入口已不启用通用兜底页；仅兼容旧调用 / 测试）。 */
export interface WorkbenchIdeConfigControllerOptions {
  /** 是否总是挂载通用「提供者设置」节（默认 false；工作台入口已不启用）。 */
  readonly includeProviderSettings?: boolean | undefined
}

/**
 * catalog 驱动的节 / 面板控制器。
 *
 * 三个输入轴（登记面、面板槽、catalog）各自独立到达，任一变化时尝试补齐：
 * 先撤「计划里没有了或内容变了」的，再补「计划里有但还没登记」的。id 相同的
 * 内容没变就不动 —— catalog 重取一次不会让页面闪一下。
 */
export class WorkbenchIdeConfigSections {
  private catalogValue: WorkbenchIdeCatalogLike | undefined
  private providerValues: readonly ProviderSettingsProvider[] = []
  private languageNames: readonly ProviderLanguageName[] = []
  private registry: WorkbenchIdeConfigRegistryLike | undefined
  private panelRegistrar: WorkbenchIdeConfigPanelRegistrar | undefined
  private readonly includeProviderSettings: boolean
  private readonly groups = new Map<string, RegisteredGroup>()
  private readonly panels = new Map<string, RegisteredPanel>()
  private readonly listeners = new Set<() => void>()
  private disposed = false

  constructor(options: WorkbenchIdeConfigControllerOptions = {}) {
    this.includeProviderSettings = options.includeProviderSettings === true
  }

  /**
   * 接上登记面。已接上同一个登记面时幂等。
   * @param registry - 外壳的 `ctx.ideConfig`。
   * @returns 注销闭包（只撤自己，不影响面板）。
   */
  attachRegistry(registry: WorkbenchIdeConfigRegistryLike): () => void {
    if (this.disposed) return () => undefined
    if (this.registry !== undefined && this.registry !== registry) this.disposeGroups()
    this.registry = registry
    this.syncGroups()
    return () => {
      if (this.registry !== registry) return
      this.registry = undefined
      this.disposeGroups()
    }
  }

  /**
   * 接上面板槽登记函数。已接上同一个登记函数时幂等。
   * @param register - 面板登记函数。
   * @returns 注销闭包（只撤自己，不影响登记面里的节）。
   */
  attachPanels(register: WorkbenchIdeConfigPanelRegistrar): () => void {
    if (this.disposed) return () => undefined
    if (this.panelRegistrar !== undefined && this.panelRegistrar !== register) this.disposePanels()
    this.panelRegistrar = register
    this.syncPanels()
    return () => {
      if (this.panelRegistrar !== register) return
      this.panelRegistrar = undefined
      this.disposePanels()
    }
  }

  /**
   * 更新 catalog（undefined = 清空全部节与面板）。
   *
   * 增量：同 id 且内容签名相同的节 / 面板不动；其余注销后按新计划重注册。
   * @param catalog - 新的 catalog 视图。
   */
  update(catalog: WorkbenchIdeCatalogLike | undefined): void {
    if (this.disposed) return
    this.catalogValue = catalog
    this.syncGroups()
    this.syncPanels()
    this.notify()
  }

  /**
   * 更新 v2 语言平台 provider 目录（按语言域生成 / 更新「语言服务」节）。
   *
   * 传空数组 = 撤掉全部语言域节（全局 `provider-settings` 兜底仍在，若已开启）。
   * 增量：同 id 且内容签名相同的节 / 面板不动；语言域过滤条件（`keywords` 里的
   * 语言 id / 展示名）变了才重注册。
   *
   * @param providers - 归一后的 provider 列表。
   * @param languages - 顶层语言显示名表。
   */
  updateLanguageProviders(
    providers: readonly ProviderSettingsProvider[],
    languages: readonly ProviderLanguageName[] = [],
  ): void {
    if (this.disposed) return
    this.providerValues = [...providers]
    this.languageNames = [...languages]
    this.syncGroups()
    this.syncPanels()
    this.notify()
  }

  /**
   * 当前 catalog 的文件状态（高级面板的直接输入）。
   * @returns `{ path, exists, diagnostics }`；没有 catalog 时 undefined。
   */
  catalogFile(): AdvancedSettingsCatalogLike | undefined {
    return this.catalogValue === undefined ? undefined : controllerFileOf(this.catalogValue)
  }

  /**
   * 订阅「catalog 或登记内容变化」（高级面板的节来源列表用）。
   *
   * 同时挂上登记簿自己的订阅：别的包（runs / 语言包）后注册的节也要出现在来源
   * 列表里。
   *
   * @param listener - 变化回调。
   * @returns 退订闭包。
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    const registryOff = this.registry?.subscribe?.(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
      registryOff?.()
    }
  }

  /**
   * 某个域的节来源（id + 已翻译标题 + 贡献方）。
   *
   * 优先读登记簿全量（含别的包贡献的节，例如 Java 域里的 `runs.jdtls`）；登记面
   * 没提供 `groups()` 时退回本控制器自己的节。
   *
   * @param domainId - 域 id。
   * @returns 来源列表。
   */
  sectionsOfDomain(domainId: string): readonly AdvancedSettingsSectionSource[] {
    const all = this.registry?.groups?.() ?? [...this.groups.values()].map((entry) => entry.group)
    return sectionsOfDomainOf(all, domainId)
  }

  /** 撤掉全部节与面板（幂等）。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeGroups()
    this.disposePanels()
    this.listeners.clear()
    this.registry = undefined
    this.panelRegistrar = undefined
    this.catalogValue = undefined
    this.providerValues = []
    this.languageNames = []
  }

  /** 当前 catalog + 运行时钩子 → 生成计划。 */
  private plan(): WorkbenchIdeConfigPlan {
    return workbenchIdeConfigPlanOf(this.catalogValue, {
      getCatalogFile: () => this.catalogFile(),
      getSections: (domainId) => this.sectionsOfDomain(domainId),
      subscribe: (listener) => this.subscribe(listener),
      includeProviderSettings: this.includeProviderSettings,
      providers: this.providerValues,
      languages: this.languageNames,
    })
  }

  /** 按当前 catalog 增量同步节。 */
  private syncGroups(): void {
    const desired = new Map<string, IdeConfigGroup>()
    for (const group of this.plan().groups) desired.set(group.id, group)

    // 先撤：计划里没有了，或同 id 内容变了（重复 id 必须先注销才能重注册）。
    for (const [id, current] of [...this.groups]) {
      const next = desired.get(id)
      if (next !== undefined && signatureOfGroup(next) === current.signature) continue
      current.dispose()
      this.groups.delete(id)
    }
    if (this.registry === undefined) return

    const added: RegisteredGroup[] = []
    try {
      for (const [id, group] of desired) {
        if (this.groups.has(id)) continue
        const dispose = this.registry.register(group)
        const entry: RegisteredGroup = { group, signature: signatureOfGroup(group), dispose }
        this.groups.set(id, entry)
        added.push(entry)
      }
    } catch (error) {
      // 注册到一半失败（例如同域描述不一致被登记簿拒绝）：把这一轮加进去的撤掉，
      // 不留「一半节在、一半节不在」的登记面，错误照抛给接线方。
      for (const entry of added) {
        entry.dispose()
        this.groups.delete(entry.group.id)
      }
      throw error
    }
  }

  /** 按当前 catalog 增量同步面板。 */
  private syncPanels(): void {
    const plan = this.plan()
    const groupSignatures = new Map(
      plan.groups.map((group) => [group.id, signatureOfGroup(group)]),
    )
    const desired = new Map<string, { readonly component: () => ReactNode; readonly signature: string }>()
    for (const panel of plan.panels) {
      desired.set(panel.id, {
        component: panel.component,
        signature: groupSignatures.get(panel.id) ?? panel.id,
      })
    }
    // 面板组件是计划快照（高级面板闭包着控制器 getter、语言节闭包着过滤条件）：
    // 同 id 且所属节签名没变就不动；语言域过滤条件变了才换新组件。
    for (const [id, current] of [...this.panels]) {
      const next = desired.get(id)
      if (next !== undefined && next.signature === current.signature) continue
      current.dispose()
      this.panels.delete(id)
    }
    if (this.panelRegistrar === undefined) return
    const added: string[] = []
    try {
      for (const [id, entry] of desired) {
        if (this.panels.has(id)) continue
        const dispose = this.panelRegistrar(id, entry.component)
        this.panels.set(id, { component: entry.component, signature: entry.signature, dispose })
        added.push(id)
      }
    } catch (error) {
      // 同 syncGroups：注册到一半失败时撤掉这一轮加进去的，错误照抛给接线方。
      for (const id of added) {
        this.panels.get(id)?.dispose()
        this.panels.delete(id)
      }
      throw error
    }
  }

  /** 撤掉全部已登记节。 */
  private disposeGroups(): void {
    for (const entry of this.groups.values()) entry.dispose()
    this.groups.clear()
  }

  /** 撤掉全部已注册面板。 */
  private disposePanels(): void {
    for (const entry of this.panels.values()) entry.dispose()
    this.panels.clear()
  }

  /** 通知订阅者。 */
  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * 造一个 catalog 驱动的节 / 面板控制器（每个 `apply()` 一个）。
 * @param options - 控制器选项（省略 = 只按 catalog 生成节，保持既有单测计划）。
 * @returns 控制器。
 */
export function createWorkbenchIdeConfigSections(
  options: WorkbenchIdeConfigControllerOptions = {},
): WorkbenchIdeConfigSections {
  return new WorkbenchIdeConfigSections(options)
}

/**
 * 读一次「IDE 配置」用的 catalog。
 *
 * `globalSettingsCatalog()` 优先；失败 / 缺席时退回 `globalSettings()` 的 JDK 单行
 * （与旧设置页同一降级）。**永不抛**：读不到就没有节，页面显示外壳的空态。
 *
 * @param face - `remote.runs` 的结构面；不可用时 undefined。
 * @returns catalog 视图；读不到时 undefined。
 */
export async function loadWorkbenchIdeCatalog(
  face: WorkbenchIdeCatalogFace | undefined,
): Promise<WorkbenchIdeCatalogLike | undefined> {
  if (face === undefined) return undefined
  try {
    const catalog = face.globalSettingsCatalog
    if (catalog !== undefined) {
      const result = await catalog.call(face)
      if (result.ok) return result.value
    }
  } catch {
    // 安静降级：下面再试一次老端点。
  }
  try {
    const settings = face.globalSettings
    if (settings === undefined) return undefined
    const result = await settings.call(face)
    if (!result.ok) return undefined
    return jdkOnlyCatalogOf(result.value)
  } catch {
    return undefined
  }
}
