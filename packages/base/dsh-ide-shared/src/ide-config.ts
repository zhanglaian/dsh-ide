/**
 * 「IDE 配置」的数据面：字段 / 节（旧称配置组）/ 域 / 来源 / 快照的契约、
 * 纯登记簿与视图投影。
 *
 * 与 `registries.ts` 同一套约束：**零 IO、零 cordis、零 Node 内置模块、零 React**，
 * 只放数据与纯函数。登记簿沿用三条不变量：
 * 1. `register()` 返回**幂等**注销闭包，而且只撤自己注册的那一份（同 id 被重新注册
 *    后，旧闭包的迟到调用不能误删新组）；
 * 2. `subscribe()` 的退订**不进** revision —— revision 只统计登记内容的变化；
 * 3. 空 id 与重复 id 在**落表之前**抛（接线错误要响亮）。
 *
 * 域是节声明里的一个值对象，没有独立生命周期：页面按 `domain.id` 聚合，同域
 * 描述必须逐字一致（注册时校验）。没有 `domain` 的旧节投影成单节域，行为与
 * 旧版一致。
 *
 * 节与字段里只存 locale **键**；文案由客户端传入的 `translate` 解析，本模块
 * 不读环境、不带字典。
 */

/** 配置行的类型（固定几种，不做通用 schema 引擎）。 */
export type IdeConfigFieldType = 'boolean' | 'enum' | 'number' | 'string' | 'path' | 'secret' | 'readonly'

/** 快照里能看到的值；标量，够覆盖设置项。 */
export type IdeConfigValue = string | number | boolean

/** 一组配置的读取状态。 */
export type IdeConfigStatus = 'loading' | 'ready' | 'unavailable' | 'error'

/** enum 字段的候选：写入值 + 文案的 locale 键。 */
export interface IdeConfigOption {
  /** 写进快照的值。 */
  readonly value: string
  /** 候选项文案的 locale 键（投影时才翻译）。 */
  readonly label: string
}

/** 一条配置行的声明。 */
export interface IdeConfigField {
  /** 快照里读写用的键（组内唯一）。 */
  readonly key: string
  readonly type: IdeConfigFieldType
  /** 行标题的 locale 键。 */
  readonly label: string
  /** 行说明的 locale 键。 */
  readonly hint?: string
  /** 搜索别名（不翻译）。 */
  readonly keywords?: readonly string[]
  /** enum 候选；`label` 是 locale 键。 */
  readonly options?: readonly IdeConfigOption[]
  /** 改完要重开对应面板或 DSH 才生效。 */
  readonly requiresReload?: boolean
}

/** 一组配置的读取结果。 */
export interface IdeConfigSnapshot {
  readonly status: IdeConfigStatus
  /** 已读到的值；缺键 = 没有值。 */
  readonly values: Readonly<Record<string, IdeConfigValue | undefined>>
  /**
   * 有用户层覆盖的键。
   *
   * 判定只看"用户层有没有这个键"，不看值是否等于默认值。三种来源的口径：
   * - tunnel：`settings.json` 本身就是用户层（端口 0 / 空路径 = 没覆盖）；
   * - git：宿主逐字段报告用户层键（`customizedKeys`），存过就算；
   * - remote：没有用户层/默认层之分，恒为空集（页面上不显示「已修改」）。
   */
  readonly overrides: ReadonlySet<string>
  /** `status === 'error'` 时的可读原因（来源已翻译成用户能看的文本）。 */
  readonly error?: string
}

/** 写入补丁：`undefined` 表示删除该键（回到默认）。 */
export type IdeConfigPatch = Readonly<Record<string, IdeConfigValue | undefined>>

/**
 * 一组的读写绑定。
 *
 * `write` / `reset` 返回写后重新读到的快照，页面不用再补一次 `read()`。
 */
export interface IdeConfigSource {
  read(): Promise<IdeConfigSnapshot>
  write(patch: IdeConfigPatch): Promise<IdeConfigSnapshot>
  reset(keys: readonly string[]): Promise<IdeConfigSnapshot>
  /** 外部变化时刷新；没有变更事件的来源可以省略。 */
  subscribe?(listener: () => void): () => void
}

/**
 * 没有字段的节读到的快照：就绪、无值、无覆盖（读写都由节面板承担）。
 *
 * 这是面板型节的公共约定（工具链 / 语言服务 / Git 只读配置 / 文件与键盘映射）：
 * 页面只在 `ready` 时才渲染面板 —— 给 `unavailable` / `error` 就等于面板永远不
 * 出现且没有报错。字段为空时页面没有可写入口，`write` / `reset` 按契约返回同一份
 * 快照。放在共享契约里，是因为贡献方各写一份匿名空来源时行为会悄悄分叉。
 */
export const EMPTY_IDE_CONFIG_SNAPSHOT: IdeConfigSnapshot = Object.freeze({
  status: 'ready',
  values: Object.freeze({}),
  overrides: new Set<string>(),
})

/**
 * 没有字段的节的来源：三个动作都返回 {@link EMPTY_IDE_CONFIG_SNAPSHOT}。
 *
 * 只给「内容完全由节面板承担」的节用；有字段的节必须接真实来源。
 */
export const EMPTY_IDE_CONFIG_SOURCE: IdeConfigSource = Object.freeze({
  async read() {
    return EMPTY_IDE_CONFIG_SNAPSHOT
  },
  async write() {
    return EMPTY_IDE_CONFIG_SNAPSHOT
  },
  async reset() {
    return EMPTY_IDE_CONFIG_SNAPSHOT
  },
})

/**
 * 域声明：节声明里的一个值对象（页面左侧导航的一项）。
 *
 * 域没有独立的生命周期：它由声明它的节带出来。同一 `id` 的所有节必须给出逐字
 * 一致的 `order` / `label` / `description`，注册时校验（`keywords` 只用于诊断，
 * 允许不同）。
 */
/** 左侧导航的一级分组。 */
export type IdeConfigDomainGroup = 'base' | 'extensions'

/**
 * 节的呈现面：普通设置，还是只读诊断。
 *
 * `settings` 进入导航、节页签与搜索；`diagnostics` 是不展示的整节只读归类，
 * 不占导航、主内容或搜索。
 */
export type IdeConfigSurface = 'settings' | 'diagnostics'

export interface IdeConfigDomainRef {
  readonly id: string
  /** 域的全局顺序；决定左侧导航顺序。 */
  readonly order: number
  /**
   * 左侧导航的一级分组：`base` = 基础/系统能力，`extensions` = 扩展插件。
   *
   * 省略 = `extensions`：第三方插件默认归到「扩展」，不会因为忘了写这个字段
   * 就挤进系统级的基础设置。同一域的所有声明必须给相同的 `group`。
   */
  readonly group?: IdeConfigDomainGroup
  /** 域标题的 locale 键；由节的 translate 解析。 */
  readonly label: string
  /** 域说明的 locale 键；可选。 */
  readonly description?: string
  /** 搜索/诊断别名；不参与渲染，也不参与同域一致性校验。 */
  readonly keywords?: readonly string[]
}

/** 一个节（旧称「配置组」；页面右侧的一块设置）。 */
export interface IdeConfigGroup {
  readonly id: string
  /** 域内顺序；同 order 保持注册顺序（不再当作全页全局顺序）。 */
  readonly order: number
  /** 所属域；缺省 = 旧插件：页面合成一个单节域，行为与旧版一致。 */
  readonly domain?: IdeConfigDomainRef
  /** 贡献方包名，只用于「高级」里的来源展示与排障。 */
  readonly owner?: string
  /** 组标题的 locale 键。 */
  readonly label: string
  /** 组说明的 locale 键。 */
  readonly description?: string
  /** 搜索别名（不翻译）。 */
  readonly keywords?: readonly string[]
  /**
   * 呈现面：省略 = `settings`。
   *
   * 整节完全只读、不承担任何设置或操作时声明 `diagnostics`。页面不展示这类节，
   * 也不把它们放进左侧导航、主内容或搜索。这个字段只决定是否展示，不改变来源 / 写入契约。
   */
  readonly surface?: IdeConfigSurface
  /** 行声明；顺序就是页面里的行顺序。 */
  readonly fields: readonly IdeConfigField[]
  /**
   * 面板自己承担**可见标题**（例如语言服务卡片头）。
   *
   * 默认 `false`：页面在节头渲染可见的 h3。声明 `true` 时页面只保留**读屏**
   * 用的视觉隐藏标题，不再重复渲染可见标题 —— 只对带 `ide.config.panel` 的节有意义。
   */
  readonly panelOwnsHeading?: boolean
  readonly source: IdeConfigSource
  /**
   * 本组文案的解析函数。
   *
   * 贡献方绑自己的 locale 命名空间（`ctx.locale.bind(ns)` 的结果），这样组名、
   * 行标题与候选文案都按贡献方的字典翻译，页面不需要认识别人的命名空间。
   * 缺省 = 用页面自己的解析函数（壳自己的组，或不经翻译的英文键）。
   */
  readonly translate?: IdeConfigTranslate
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * IDE 配置页的分组注册面。
     *
     * 由 `@zhangzhian/dsh-ide-config` 外壳 `provide`；贡献方
     * `ctx.inject(['ideConfig'], (scoped) => scoped.ideConfig.register(group))`。
     * 没装外壳的组合里 `inject` 静默不执行 —— 那是设计，不是错误。
     *
     * 声明放这里而不是外壳包里：贡献方只需要依赖 shared，不必为了一个类型去
     * import 别人的 bundle（与 `workbench` 自己补 slot 类型是同一类做法，但服务
     * 只有一个形状，集中声明才不会两份定义漂移）。
     */
    ideConfig: IdeConfigRegistry
  }
}

/** 登记簿变化时通知（页面据此重算投影）。 */
export type IdeConfigRegistryListener = () => void

/**
 * 节登记簿（`ctx.ideConfig` 背后的纯登记簿）。
 *
 * 插件注册节（旧称配置组）；`projectIdeConfig` 按 `domain.id` 把节聚合成域。
 * `groups()` 返回冻结的稳定引用：内容没变时复用同一数组，内容变了才换新
 * （revision 同时 +1）。
 */
export class IdeConfigRegistry {
  private readonly byId = new Map<string, IdeConfigGroup>()
  private readonly listeners = new Set<IdeConfigRegistryListener>()
  private revisionCount = 0
  private projection: readonly IdeConfigGroup[] | undefined
  private projectionRevision = -1

  /**
   * 注册一个节（旧称「配置组」）。
   *
   * @param group - 分组声明（`id` 是查找键）。
   * @returns 幂等的注销闭包；只在表里那条仍是本次注册的那一份时才真正删除。
   * @throws `id` 为空 / 重复时抛；同一 `domain.id` 的 `order` / `label` /
   * `description` 与已注册的节不一致时也抛（接线错误要响亮）。
   */
  register(group: IdeConfigGroup): () => void {
    const id = group.id
    assertNonEmptyId(id, 'ide config group registration needs a non-empty id')
    if (this.byId.has(id)) throw new Error(`ide config group "${id}" is already registered`)
    this.assertDomainConsistent(group)
    this.byId.set(id, group)
    this.changed()

    let active = true
    return () => {
      if (!active) return
      active = false
      // 防重复注册竞态：外部可能已注销过，同一个 id 又被别的插件重新注册。
      if (this.byId.get(id) !== group) return
      this.byId.delete(id)
      this.changed()
    }
  }

  /**
   * 全部节（按 `order` 升序；同 order 保持注册顺序）。
   *
   * `order` 是**域内顺序**；这里仍给一个确定的总顺序，供投影先拿到稳定输入。
   * 返回**冻结的稳定引用**：没有登记变化时调用方拿到同一数组；有变化时换新。
   *
   * @returns 升序投影。
   */
  groups(): readonly IdeConfigGroup[] {
    if (this.projection !== undefined && this.projectionRevision === this.revisionCount) return this.projection
    const ordered = [...this.byId.values()].sort((left, right) => left.order - right.order)
    this.projection = Object.freeze(ordered)
    this.projectionRevision = this.revisionCount
    return this.projection
  }

  /**
   * 订阅登记变化。
   *
   * @param listener - 注册/注销时调用（不含订阅本身）。
   * @returns 退订闭包；退订不改变 revision、不通知任何监听者。
   */
  subscribe(listener: IdeConfigRegistryListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 变化版本号（缓存失效用）。
   *
   * 从 0 起；每次**真正改变登记内容**的注册/注销 +1。订阅/退订不计。
   *
   * @returns 当前 revision。
   */
  revision(): number {
    return this.revisionCount
  }

  /**
   * 校验新节带的域描述与已注册的同域节逐字一致。
   *
   * 域没有独立生命周期，标签/顺序只能由节声明带出来；多个包声明同一域时一旦
   * 漂移，左侧标签或排序会静默分叉。所以这里在**落表之前**抛。`keywords` 只用于
   * 诊断，不参与一致性校验。
   *
   * @param group - 待注册的节。
   * @throws 同 `domain.id` 已有节且 `order` / `label` / `description` 不完全相同时抛。
   */
  private assertDomainConsistent(group: IdeConfigGroup): void {
    const domain = group.domain
    if (domain === undefined) return
    for (const existing of this.byId.values()) {
      const existingDomain = existing.domain
      if (existingDomain === undefined || existingDomain.id !== domain.id) continue
      if (
        existingDomain.order === domain.order &&
        existingDomain.group === domain.group &&
        existingDomain.label === domain.label &&
        existingDomain.description === domain.description
      ) {
        continue
      }
      throw new Error(
        `ide config domain "${domain.id}" is declared inconsistently by "${existing.id}" and "${group.id}": ` +
          'order / group / label / description must be identical (keywords may differ)',
      )
    }
  }

  /**
   * 记一次内容变化并通知订阅者。
   *
   * 先递增 revision 再通知：监听者在回调里读到的 revision 已经包含本次变化。
   */
  private changed(): void {
    this.revisionCount += 1
    for (const listener of [...this.listeners]) listener()
  }
}

/** enum 候选的投影：文案已经过 `translate`。 */
export interface IdeConfigOptionView {
  readonly value: string
  readonly label: string
}

/** 一条配置行的投影。 */
export interface IdeConfigRowView {
  readonly key: string
  readonly label: string
  readonly hint?: string
  readonly type: IdeConfigFieldType
  /** 解析后的值；没有值时按类型给空（见 `emptyValue`）。 */
  readonly value: IdeConfigValue | undefined
  /** enum 候选（非 enum 为空数组）。 */
  readonly options: readonly IdeConfigOptionView[]
  /** 是否被用户层覆盖；`readonly` 行永远为 false。 */
  readonly overridden: boolean
  readonly requiresReload: boolean
  readonly readonly: boolean
  /** 字段声明的搜索别名（不参与渲染；保留在契约里给分组声明共用）。 */
  readonly keywords: readonly string[]
}

/** 一个节的投影（域内的一块设置）。 */
export interface IdeConfigGroupView {
  readonly id: string
  readonly order: number
  readonly label: string
  readonly description?: string
  readonly status: IdeConfigStatus
  /** `status === 'error'` 时的可读原因。 */
  readonly error?: string
  readonly rows: readonly IdeConfigRowView[]
  /** 面板自己承担可见标题（页面只保留无障碍标题）；缺省 false。 */
  readonly panelOwnsHeading: boolean
  /** 呈现面：默认 `settings`；只读节声明为 `diagnostics`。 */
  readonly surface: IdeConfigSurface
  /** 组的搜索别名（不参与渲染；保留在契约里给分组声明共用）。 */
  readonly keywords: readonly string[]
}

/** 一个域的投影：导航的一项 + 域内按 order 排好的节。 */
export interface IdeConfigDomainView {
  readonly id: string
  readonly order: number
  /** 归一后的导航分组：域声明没写 group 时为 `extensions`。 */
  readonly group: IdeConfigDomainGroup
  readonly label: string
  readonly description?: string
  /** 域内节，按节 order 升序；同 order 保持注册顺序。 */
  readonly sections: readonly IdeConfigGroupView[]
  /** 域的「已修改」计数：本域所有节里 `overridden` 行数之和。 */
  readonly overriddenCount: number
}

/** 页面视图：域 + 域内的节。 */
export interface IdeConfigView {
  readonly domains: readonly IdeConfigDomainView[]
}

/** 文案解析函数：locale 键 → 当前语言的文案。 */
export type IdeConfigTranslate = (key: string) => string

/**
 * 把登记簿、每组快照与文案解析投影成页面视图。
 *
 * 纯函数：不读来源、不读环境。域按 `domain.order` 排（同 order 保持首次出现
 * 顺序），域内节按节 `order` 排（同 order 保持传入顺序）。缺失的快照按
 * `loading` 处理，缺失的值按类型给空，但 `overridden` 仍只由快照的覆盖位决定。
 *
 * 没有 `domain` 的旧节合成单节域：`id = 节 id`、`order = 节 order`、
 * `label = 节 label`，行为与旧版一致。域文案的 locale 键取自域声明，用域内排
 * 最前的节自己的 `translate` 解析（贡献方绑的字典），缺省用页面传入的解析函数。
 *
 * @param groups - 登记簿投影（或任意分组表）。
 * @param snapshots - 按组 id 索引的快照。
 * @param translate - 文案解析。
 * @returns 页面可直接渲染的域视图。
 */
export function projectIdeConfig(
  groups: readonly IdeConfigGroup[],
  snapshots: ReadonlyMap<string, IdeConfigSnapshot>,
  translate: IdeConfigTranslate,
): IdeConfigView {
  const domains = new Map<string, PendingDomain>()
  for (const group of groups) {
    const ref = group.domain ?? { id: group.id, order: group.order, label: group.label }
    // 节自己的解析函数优先：贡献方的 locale 键只在它自己的字典里。
    const translateGroup = group.translate ?? translate
    let domain = domains.get(ref.id)
    if (domain === undefined) {
      domain = { ref, fallbackTranslate: translate, sections: [] }
      domains.set(ref.id, domain)
    }
    domain.sections.push({
      order: group.order,
      translate: translateGroup,
      view: projectSection(group, snapshots, translateGroup),
    })
  }

  return {
    domains: [...domains.values()]
      .sort((left, right) => left.ref.order - right.ref.order)
      .map((domain) => projectDomain(domain)),
  }
}

/** 投影中间态：域描述 + 该域已知的节（尚未按节 order 排）。 */
interface PendingDomain {
  readonly ref: IdeConfigDomainRef
  /** 域内没有节自带 translate 时的兜底（页面传入的解析函数）。 */
  readonly fallbackTranslate: IdeConfigTranslate
  readonly sections: {
    readonly order: number
    readonly translate: IdeConfigTranslate
    readonly view: IdeConfigGroupView
  }[]
}

/** 收尾一个域：域内节按 order 稳定排序，并算域级已修改计数。 */
function projectDomain(domain: PendingDomain): IdeConfigDomainView {
  const ordered = domain.sections.slice().sort((left, right) => left.order - right.order)
  // 域文案的 locale 键来自域声明；用域内排最前的节自己的字典解析（贡献方绑的
  // 命名空间），没有就回落到页面传入的解析函数。
  const translate = ordered[0]?.translate ?? domain.fallbackTranslate
  const sections = ordered.map((section) => section.view)
  const overriddenCount = sections.reduce(
    (sum, section) => sum + section.rows.filter((row) => row.overridden).length,
    0,
  )
  // 域文案由贡献方的字典解析。目录里可能出现页面字典不认识的新域（第三方插件
  // 声明的 `domain.kotlin` 这类键）：翻译不出来的键**不能原样显示**，否则导航上
  // 会出现 locale 键名。回退到稳定的域 id；域说明宁可省略。
  const label = translatedLabelOf(translate, domain.ref.label) ?? domain.ref.id
  const description =
    domain.ref.description === undefined
      ? undefined
      : translatedLabelOf(translate, domain.ref.description)
  return {
    id: domain.ref.id,
    order: domain.ref.order,
    group: domain.ref.group ?? 'extensions',
    label,
    ...(description === undefined ? {} : { description }),
    sections,
    overriddenCount,
  }
}

/**
 * 解析一段贡献方文案；解析不出来（返回值仍是 locale 键本身）时返回 undefined。
 *
 * 判据同时要求「有 `.` 分段」：`JDK` / `Java 语言服务` 这类已经是**显示名**的
 * label 允许原样出现（旧宿主 / 旧插件不绑 translate 时的兼容路径），不会被误判
 * 成未翻译的键。
 *
 * @param translate - 贡献方（或页面）的解析函数。
 * @param key - 声明的文案 / 显示名。
 * @returns 译文；解析不出且形似 locale 键时 undefined。
 */
function translatedLabelOf(translate: IdeConfigTranslate, key: string): string | undefined {
  const translated = translate(key)
  if (translated !== key) return translated
  return LOCALE_KEY_SHAPE.test(key) ? undefined : key
}

/** 形似 locale 键（`domain.kotlin` / `settings.commitMessageSection`）。 */
const LOCALE_KEY_SHAPE = /^[a-z][\w-]*(\.[\w-]+)+$/i

/** 投影一个节（组）：快照缺失时状态为 loading。 */
function projectSection(
  group: IdeConfigGroup,
  snapshots: ReadonlyMap<string, IdeConfigSnapshot>,
  translate: IdeConfigTranslate,
): IdeConfigGroupView {
  const snapshot = snapshots.get(group.id)
  return {
    id: group.id,
    order: group.order,
    label: translate(group.label),
    ...(group.description === undefined ? {} : { description: translate(group.description) }),
    status: snapshot?.status ?? 'loading',
    ...(snapshot?.error === undefined ? {} : { error: snapshot.error }),
    rows: group.fields.map((field) => projectRow(field, snapshot, translate)),
    panelOwnsHeading: group.panelOwnsHeading === true,
    surface: group.surface === 'diagnostics' ? 'diagnostics' : 'settings',
    keywords: [...(group.keywords ?? [])],
  }
}

/** 投影一行；快照缺失时所有键都没有值。 */
function projectRow(
  field: IdeConfigField,
  snapshot: IdeConfigSnapshot | undefined,
  translate: IdeConfigTranslate,
): IdeConfigRowView {
  const readonly = field.type === 'readonly'
  return {
    key: field.key,
    label: translate(field.label),
    ...(field.hint === undefined ? {} : { hint: translate(field.hint) }),
    type: field.type,
    value: snapshot?.values[field.key] ?? emptyValue(field.type),
    options: (field.options ?? []).map((option) => ({ value: option.value, label: translate(option.label) })),
    overridden: !readonly && (snapshot?.overrides.has(field.key) ?? false),
    requiresReload: field.requiresReload === true,
    readonly,
    keywords: [...(field.keywords ?? [])],
  }
}

/**
 * 没有值时页面显示什么。
 *
 * 只有 boolean 与文本类有天然的空值；number / enum / secret / readonly 的空就是
 * 「没有」，用 `undefined` 表示 —— 0 和空串都是合法的用户值，不能拿来冒充空。
 */
function emptyValue(type: IdeConfigFieldType): IdeConfigValue | undefined {
  switch (type) {
    case 'boolean':
      return false
    case 'string':
    case 'path':
      return ''
    default:
      return undefined
  }
}

/**
 * 把来源错误变成一句用户能读的文案。
 *
 * 来源约定 `read` / `write` / `reset` 的 reject 带可读 reason；宿主下发的错误经
 * SRC 解码后也可能是对象（`{ code, message }`），直接 `String()` 会得到
 * `[object Object]`，所以对象走 JSON。页面壳与三个贡献方共用这一份，避免四份
 * 复制各写各的（行为已经分叉过）。
 *
 * @param error - 抛出来的东西。
 * @returns 可读原因。
 */
export function describeIdeConfigError(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message
  if (typeof error === 'string' && error.trim() !== '') return error
  if (typeof error === 'object' && error !== null) {
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

/**
 * 拒绝空键。
 *
 * 空标识会造出「表非空、但按任何正常标识都查不到」的幽灵条目；接线错误应当在
 * 注册那一刻就抛，而不是等页面渲染出来才发现。
 */
function assertNonEmptyId(id: string, message: string): void {
  if (id.trim() === '') throw new Error(message)
}
