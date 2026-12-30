/**
 * 工作台把 v2 语言平台 provider 目录投影成「按语言域组织的 IDE 配置节」的纯模型。
 *
 * ## 为什么需要这一层
 *
 * `/devtools-languages/providers` 是 provider 视角的数据：每个 provider 声明自己的
 * `languages`（例如 TypeScript 语言服务声明 `['javascript', 'typescript']`，而 TS 的
 * run provider 只声明 `['typescript']`）。直接把 `languages` 数组当组键会把同一个
 * 语言域拆成两组（「JavaScript / TypeScript」与「TypeScript」），而且 IDE 配置页的
 * 导航需要**域**（`domain.java` / `domain.typescript` …）才能把语言服务与工具链
 * 归在一起。
 *
 * 所以这里：
 * - 把已知的语言别名（`javascript` → `typescript`）归并成稳定的域键；
 * - 优先复用 catalog 里已存在的域声明（工具链节已经声明过的同一个域；`IdeConfigRegistry`
 *   要求同域每次逐字一致）；
 * - catalog 里暂时没有、但属于第一方已知语言域的（例如只装了 Vue 语言包、没有工具链
 *   kind），回退到与第一方声明逐字一致的内建域描述；
 * - 其余语言（未来插件）按 provider 数据动态成域：域 id = 稳定语言键，域标题来自
 *   后端 `languages: [{ id, name }]` 名称表，order 在已用域序之后按固定步长分配，
 *   不撞已有域；
 * - 没有声明语言的 provider（run / build / toolchain 等 workspace 级技术能力）留在
 *   全局「其它提供者与工具」节，不凭空造一个语言域。
 *
 * 本模块纯函数、零 IO；不改写任何 provider 数据，也不包含具体 provider id。
 */
import type { IdeConfigDomainRef } from '@zhangzhian/dsh-ide-shared/ide-config'
import type { IdeConfigDomainDeclaration } from '@zhangzhian/dsh-ide-shared/ide-config-domain'
import type { ProviderLanguageName } from './language-center.js'
import type { ProviderSettingsProvider } from './provider-settings.js'

/** 每个语言域下「语言服务」节的 id 前缀。 */
export const LANGUAGE_SERVICE_SECTION_PREFIX = 'language-service.'

/** 语言域内「语言服务」节的固定 order（工具链节之后、域级高级节 90 之前）。 */
export const LANGUAGE_SERVICE_SECTION_ORDER = 40

/** 动态域 order 起点；只跳过已占用的 order，不按语言名硬编码。 */
export const LANGUAGE_DOMAIN_DYNAMIC_ORDER_BASE = 100

/** 动态域 order 步长，给未来手工声明留空档。 */
export const LANGUAGE_DOMAIN_DYNAMIC_ORDER_STEP = 10

/**
 * 动态语言域 order 的严格上界（不含）。
 *
 * 全局「其它提供者与工具」兜底节排在这个值之后，所以**未来动态语言域**仍全部
 * 位于它前面。区间 `[BASE, LIMIT)` 留给动态语言（step 10，近 1 万个槽），足够
 * 覆盖后续新增语言；区间耗尽时抛错而不是悄悄越过兜底节。
 */
export const LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT = 100_000

/**
 * 语言 id → 语言域键的已知别名。
 *
 * 目前只有 JavaScript 与 TypeScript 共用同一个语言服务域（TypeScript 语言服务同时
 * 服务两种语言）。未列出的语言 id 原样作为域键，因此未来语言不需要改这里。
 */
const LANGUAGE_DOMAIN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  javascript: 'typescript',
})

/** 第一方已知语言域的规范声明（与 catalog 工具链域声明逐字一致）。 */
interface KnownLanguageDomain {
  readonly declaration: IdeConfigDomainDeclaration
  /** 该域覆盖的语言 id（含别名来源）；用于节内 provider 过滤。 */
  readonly languageIds: readonly string[]
}

const KNOWN_LANGUAGE_DOMAINS: Readonly<Record<string, KnownLanguageDomain>> = Object.freeze({
  java: {
    declaration: {
      id: 'java',
      order: 10,
      label: 'domain.java',
      description: 'domain.java.description',
    },
    languageIds: ['java'],
  },
  typescript: {
    declaration: {
      id: 'typescript',
      order: 20,
      label: 'domain.typescript',
      description: 'domain.typescript.description',
    },
    languageIds: ['javascript', 'typescript'],
  },
  python: {
    declaration: {
      id: 'python',
      order: 30,
      label: 'domain.python',
      description: 'domain.python.description',
    },
    languageIds: ['python'],
  },
})

/** 动态域的通用说明文案键（域标题本身来自 `languages` 名称表）。 */
const DYNAMIC_DOMAIN_DESCRIPTION_KEY = 'languageService.domainDescription'

/** 归一一个语言 id：去空白 + 小写（v2 manifest 的 id 都是小写）。 */
function normalizedLanguageIdOf(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * 语言 id → 语言域键（已合并已知别名）。
 * @param languageId - provider 声明的语言 id。
 * @returns 稳定域键；空 id 返回空串。
 */
export function languageDomainKeyOf(languageId: string): string {
  const id = normalizedLanguageIdOf(languageId)
  if (id === '') return ''
  return LANGUAGE_DOMAIN_ALIASES[id] ?? id
}

/**
 * 一个 provider 归属的语言域键。
 *
 * 单语言（或归并后单域）的 provider 返回该域键；跨多个无关域的 provider 返回排序
 * 后的组合键（`a+b`），保证它只出现一次；没有声明语言的 provider 返回 undefined。
 *
 * @param provider - 归一后的 provider 元数据。
 * @returns 稳定域键或 undefined。
 */
export function providerLanguageDomainKeyOf(provider: ProviderSettingsProvider): string | undefined {
  const keys: string[] = []
  for (const raw of provider.languages ?? []) {
    if (typeof raw !== 'string') continue
    const key = languageDomainKeyOf(raw)
    if (key === '' || keys.includes(key)) continue
    keys.push(key)
  }
  if (keys.length === 0) return undefined
  keys.sort((left, right) => left.localeCompare(right))
  return keys.join('+')
}

/**
 * 语言域键 → 节 id。
 * @param domainKey - 稳定域键。
 * @returns `language-service.<sanitized domainKey>`。
 */
export function languageSectionIdOf(domainKey: string): string {
  const sanitized = domainKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return `${LANGUAGE_SERVICE_SECTION_PREFIX}${sanitized === '' ? 'other' : sanitized}`
}

/** 归一化后的语言域组。 */
export interface LanguageConfigGroup {
  /** 稳定域键（`java` / `typescript` / `python` / 动态语言键）。 */
  readonly domainKey: string
  /** 节声明用的域引用（同域与 catalog 工具链逐字一致）。 */
  readonly domain: IdeConfigDomainRef
  /** 归入此域的 provider 实际声明的语言 id（含已知别名来源；排序稳定）。 */
  readonly languageIds: readonly string[]
  /** 来自 `languages` 名称表的展示名（缺名时退回 id）。 */
  readonly displayName: string
  /** 节内单组标题：名称表齐全时用 `displayName`，否则用域 locale 键。 */
  readonly panelTitle: string
  /** 节 id（稳定）：`language-service.<domainKey>`。 */
  readonly sectionId: string
  /** 归属此域的 provider（原顺序，不丢任何 provider）。 */
  readonly providers: readonly ProviderSettingsProvider[]
  /** 排序用的域序（用于测试 / 调试）。 */
  readonly order: number
}

/** 动态成域的展示名。 */
function displayNameOf(
  languageIds: readonly string[],
  nameOf: ReadonlyMap<string, string>,
  tableIndexOf: ReadonlyMap<string, number>,
): { readonly displayName: string; readonly allNamed: boolean } {
  const ordered = [...languageIds].sort((left, right) => {
    const li = tableIndexOf.get(left)
    const ri = tableIndexOf.get(right)
    if (li !== undefined && ri !== undefined) return li - ri
    if (li !== undefined) return -1
    if (ri !== undefined) return 1
    return left.localeCompare(right)
  })
  const names = ordered.map((id) => nameOf.get(id) ?? id)
  return {
    displayName: names.join(' / '),
    allNamed: ordered.every((id) => nameOf.has(id)),
  }
}

/**
 * provider 列表 + 语言名称表 + catalog 已声明域 → 按语言域归并的配置组。
 *
 * @param providers - 归一后的 provider 列表（来自 `/devtools-languages/providers`）。
 * @param languages - 顶层语言显示名表（可缺省）。
 * @param catalogDomains - catalog 里已声明的域（可缺省；用于同域描述一致性）。
 * @returns 按域序 / 域键稳定排序的组列表；没有声明语言的 provider 不产生组。
 */
export function languageConfigGroupsOf(
  providers: readonly ProviderSettingsProvider[],
  languages: readonly ProviderLanguageName[] = [],
  catalogDomains: readonly IdeConfigDomainDeclaration[] = [],
): LanguageConfigGroup[] {
  const nameOf = new Map<string, string>()
  const tableIndexOf = new Map<string, number>()
  for (const language of languages) {
    const id = normalizedLanguageIdOf(language.id)
    if (id === '' || nameOf.has(id)) continue
    const name = language.name.trim()
    nameOf.set(id, name === '' ? id : name)
    tableIndexOf.set(id, tableIndexOf.size)
  }

  const catalogById = new Map<string, IdeConfigDomainDeclaration>()
  for (const declaration of catalogDomains) {
    const id = declaration.id.trim().toLowerCase()
    if (id === '' || catalogById.has(id)) continue
    catalogById.set(id, declaration)
  }

  interface GroupDraft {
    readonly domainKey: string
    readonly languageIds: Set<string>
    readonly providers: ProviderSettingsProvider[]
    readonly firstIndex: number
  }
  const drafts = new Map<string, GroupDraft>()
  providers.forEach((provider, index) => {
    const domainKey = providerLanguageDomainKeyOf(provider)
    if (domainKey === undefined) return
    let draft = drafts.get(domainKey)
    if (draft === undefined) {
      draft = {
        domainKey,
        languageIds: new Set<string>(),
        providers: [],
        firstIndex: index,
      }
      drafts.set(domainKey, draft)
    }
    draft.providers.push(provider)
    for (const raw of provider.languages ?? []) {
      if (typeof raw !== 'string') continue
      const id = normalizedLanguageIdOf(raw)
      if (id !== '') draft.languageIds.add(id)
    }
  })

  // 已占用 order：catalog 域 + 内建已知域（即使当前没有出现，也不让动态域撞上）。
  const usedOrders = new Set<number>()
  for (const declaration of catalogById.values()) usedOrders.add(declaration.order)
  for (const known of Object.values(KNOWN_LANGUAGE_DOMAINS)) usedOrders.add(known.declaration.order)

  // 先为每个域确定已有声明（catalog 优先 / 第一方回退 / 动态）。
  interface PendingGroup {
    readonly draft: GroupDraft
    readonly known?: KnownLanguageDomain | undefined
    readonly catalog?: IdeConfigDomainDeclaration | undefined
  }
  const pending: PendingGroup[] = []
  const dynamicPending: PendingGroup[] = []
  for (const draft of drafts.values()) {
    const catalog = catalogById.get(draft.domainKey)
    const known = KNOWN_LANGUAGE_DOMAINS[draft.domainKey]
    const entry: PendingGroup = {
      draft,
      ...(known === undefined ? {} : { known }),
      ...(catalog === undefined ? {} : { catalog }),
    }
    if (catalog !== undefined || known !== undefined) pending.push(entry)
    else dynamicPending.push(entry)
  }

  // 动态域按「语言名称表顺序 + 域键」稳定排序后分配未被占用的 order。
  const firstTableIndex = (draft: GroupDraft): number => {
    if (draft.languageIds.size === 0) return Number.MAX_SAFE_INTEGER
    let minimum = Number.MAX_SAFE_INTEGER
    for (const id of draft.languageIds) {
      const index = tableIndexOf.get(id)
      if (index !== undefined && index < minimum) minimum = index
    }
    return minimum
  }
  dynamicPending.sort((left, right) => {
    const leftIndex = firstTableIndex(left.draft)
    const rightIndex = firstTableIndex(right.draft)
    if (leftIndex !== rightIndex) return leftIndex - rightIndex
    return left.draft.domainKey.localeCompare(right.draft.domainKey)
  })
  let nextDynamicOrder = LANGUAGE_DOMAIN_DYNAMIC_ORDER_BASE
  const dynamicOrders = new Map<string, number>()
  for (const entry of dynamicPending) {
    while (
      nextDynamicOrder < LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT &&
      usedOrders.has(nextDynamicOrder)
    ) {
      nextDynamicOrder += LANGUAGE_DOMAIN_DYNAMIC_ORDER_STEP
    }
    if (nextDynamicOrder >= LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT) {
      throw new Error(
        `language config: dynamic domain order range exhausted below ${String(LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT)}`,
      )
    }
    dynamicOrders.set(entry.draft.domainKey, nextDynamicOrder)
    usedOrders.add(nextDynamicOrder)
    nextDynamicOrder += LANGUAGE_DOMAIN_DYNAMIC_ORDER_STEP
  }

  const groups: LanguageConfigGroup[] = []
  for (const entry of [...pending, ...dynamicPending]) {
    const { draft, known, catalog } = entry
    const languageIds = [...draft.languageIds]
    // 已知域包含别名来源（例如只有 TypeScript provider 时，javascript 也归到同域）。
    if (known !== undefined) {
      for (const id of known.languageIds) {
        if (!languageIds.includes(id)) languageIds.push(id)
      }
    }
    const { displayName, allNamed } = displayNameOf(languageIds, nameOf, tableIndexOf)
    let domain: IdeConfigDomainRef
    let order: number
    if (catalog !== undefined) {
      const declaration = catalogById.get(draft.domainKey) ?? catalog
      order = declaration.order
      domain = {
        id: declaration.id,
        order: declaration.order,
        label: declaration.label,
        ...(declaration.description === undefined ? {} : { description: declaration.description }),
      }
    } else if (known !== undefined) {
      const declaration = known.declaration
      order = declaration.order
      domain = {
        id: declaration.id,
        order: declaration.order,
        label: declaration.label,
        ...(declaration.description === undefined ? {} : { description: declaration.description }),
      }
    } else {
      order = dynamicOrders.get(draft.domainKey) ?? LANGUAGE_DOMAIN_DYNAMIC_ORDER_BASE
      domain = {
        id: draft.domainKey,
        order,
        label: displayName,
        description: DYNAMIC_DOMAIN_DESCRIPTION_KEY,
      }
    }
    groups.push({
      domainKey: draft.domainKey,
      domain,
      languageIds: languageIds.sort((left, right) => left.localeCompare(right)),
      displayName,
      panelTitle: allNamed ? displayName : domain.label,
      sectionId: languageSectionIdOf(draft.domainKey),
      providers: draft.providers,
      order,
    })
  }
  groups.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.domainKey.localeCompare(right.domainKey)
  })
  return groups
}
