/**
 * 全局设置**目录**（ADR-0021 / 票 03）：把全局值与已注册工具链规格的
 * `settings` 描述符合成设置页可直接渲染的数据。
 *
 * 纯函数，不读文件、不认识具体工具链：JDK 是核心里唯一没有规格的核心种类，
 * 在这里用一份内置描述符补上（仅当 Java 域已有已注册组件时才输出，避免没装
 * 语言插件时出现只有 JDK 的 Java 页）；其它 kind 全部来自规格自己的声明。
 */
import type { IdeConfigDomainDeclaration } from '@zhangzhian/dsh-ide-shared/ide-config-domain'
import type { ToolchainSettingField, ToolchainSpec } from '@zhangzhian/dsh-ide-shared/toolchain'
import { toolchainSettingError } from '@zhangzhian/dsh-ide-shared/toolchain'
import type {
  GlobalSettingsCatalogView,
  GlobalSettingsFieldView,
  GlobalSettingsKindView,
  GlobalSettingsView,
} from './contract.js'

/** JDK 是核心拥有的工具链种类（没有 `ToolchainSpec`），用内置描述符补齐。 */
export const JDK_TOOLCHAIN_KIND = 'jdk'

/** 核心内置的 JDK 全局字段。 */
export const JDK_GLOBAL_SETTINGS: readonly ToolchainSettingField[] = Object.freeze([
  { key: 'path', label: 'toolchain.jdk.path', type: 'path' },
])

/**
 * 核心内置 JDK 描述符的域声明：**Java 域**（IDE 配置票 03；spec「域与节的分配」）。
 *
 * 与 build-maven / build-gradle / lang-java 的 Java 域声明、以及运行包自己在
 * `src/client/ide-config.ts` 里的 `RUNS_IDE_CONFIG_JAVA_DOMAIN` **逐字一致**
 * （票 05 约定的 Java 域字面量；01 的登记簿会在注册时校验同域描述）。
 */
export const JDK_IDE_CONFIG_DOMAIN: IdeConfigDomainDeclaration = Object.freeze({
  id: 'java',
  order: 10,
  label: 'domain.java',
  description: 'domain.java.description',
})

/** JDK 设置节在 Java 域内的顺序（spec：环境 JDK 10）。 */
export const JDK_IDE_CONFIG_SECTION_ORDER = 10

/**
 * 核心内置 JDK 描述符的贡献方（spec 的 `owner`）。
 *
 * JDK 没有插件规格，描述符归核心（本包 `dsh-ide-runs`）：「高级」里的节来源
 * 显示它为 runs 而不是生成节的 workbench。
 */
export const JDK_IDE_CONFIG_OWNER = 'dsh-ide-runs'

/**
 * 是否注册了 Java 域里的组件（构建工具工具链规格或 Java 语言服务）。
 *
 * JDK 是核心里唯一没有 `ToolchainSpec` 的内置种类；但只有装了 Java 相关插件
 * （Maven / Gradle / Java 语言服务中的任意一个）时，它才该作为 Java 页的一节出现。
 * 裸装基础 IDE、一个语言插件都没有时，内置 JDK 描述符不能单独把「Java」页顶到
 * 「扩展」里（spec US13 / US16：只看到已安装语言的域；卸载后域随之消失）。
 *
 * @param specs - 已注册的工具链规格。
 * @param languageServices - 已注册的语言服务来源。
 * @returns 至少有 Java 域贡献时为 true。
 */
function hasJavaDomainContributor(specs: readonly ToolchainSpec[]): boolean {
  const javaDomainId = JDK_IDE_CONFIG_DOMAIN.id
  return specs.some((spec) => spec.domain?.id === javaDomainId)
}

/**
 * 造一份目录视图。
 *
 * 顺序：JDK 先（用户最常用），其余按规格注册顺序。每个字段带上当前全局值；
 * JDK 的旧 `devJavaPath` 以 `legacyValue` 出现（只提示，不自动写）。
 *
 * JDK 只在 Java 域有已注册组件时出现（见 {@link hasJavaDomainContributor}）；
 * 没有任何语言/构建插件时 `kinds` 不含 JDK，Java 页也不会出现。
 *
 * 语言服务是**并列**的 `languageServices` 数组（ADR-0023 第 7 条）：它们不进
 * `kinds`，旧设置页按 `kinds` 渲染工具链的行为一个字都不变。检测事实
 * （`inspection`）由宿主先探测再传进来 —— 本函数保持纯函数。
 *
 * @param view - 全局设置视图（文件状态 + 值 + legacy）。
 * @param specs - 已注册的工具链规格。
 * @param languageServices - 已注册语言服务的定义 + 检测事实（省略 = 没有语言服务）。
 * @returns 目录视图。
 */
export function globalSettingsCatalogOf(
  view: GlobalSettingsView,
  specs: readonly ToolchainSpec[],
): GlobalSettingsCatalogView {
  const kinds: GlobalSettingsKindView[] = []
  const seen = new Set<string>()

  const addKind = (
    kind: string,
    label: string,
    fields: readonly ToolchainSettingField[],
    legacyFields: Readonly<Record<string, string>> = {},
    domain?: IdeConfigDomainDeclaration,
    order?: number,
    owner?: string,
  ): void => {
    if (fields.length === 0 || seen.has(kind)) return
    seen.add(kind)
    const rows: GlobalSettingsFieldView[] = fields.map((field) => {
      const fullKey = `${kind}.${field.key}`
      const value = view.values[fullKey] ?? ''
      const legacyValue = view.legacy[fullKey] ?? legacyFields[field.key]
      return {
        key: field.key,
        label: field.label,
        type: field.type,
        ...(field.options === undefined ? {} : { options: field.options }),
        ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
        ...(field.secret === true ? { secret: true } : {}),
        ...(field.default === undefined ? {} : { defaultValue: field.default }),
        value,
        ...(legacyValue === undefined || legacyValue === '' ? {} : { legacyValue }),
      }
    })
    kinds.push({
      kind,
      label,
      ...(domain === undefined ? {} : { domain }),
      ...(order === undefined ? {} : { order }),
      ...(owner === undefined ? {} : { owner }),
      fields: rows,
    })
  }

  if (hasJavaDomainContributor(specs)) {
    addKind(
      JDK_TOOLCHAIN_KIND,
      'JDK',
      JDK_GLOBAL_SETTINGS,
      {},
      JDK_IDE_CONFIG_DOMAIN,
      JDK_IDE_CONFIG_SECTION_ORDER,
      JDK_IDE_CONFIG_OWNER,
    )
  }
  for (const spec of specs) {
    addKind(
      spec.kind,
      spec.label,
      spec.settings ?? [],
      spec.legacySettings?.() ?? {},
      spec.domain,
      spec.sectionOrder,
      spec.owner,
    )
  }

  return {
    ...view,
    kinds,
  }
}

/**
 * 校验一次全局设置补丁（纯函数；宿主端点与测试共用）。
 *
 * - 键名必须是合法形状；
 * - 已注册 kind 的字段按描述符校验 type/enum/boolean；
 * - `secret` 字段 v1 不允许写普通设置文件（凭据存储后续接）；
 * - **语言服务**（`<serviceId>.<field>`）按同一套描述符校验（枚举/长度/秘密位）；
 * - 未知键允许（跨版本/跨插件保留）。
 * @param catalog - 当前目录（含描述符）。
 * @param patch - 要写入的补丁。
 * @returns 可读错误；合法时 undefined。
 */
export function validateGlobalSettingsPatch(
  catalog: GlobalSettingsCatalogView,
  patch: { readonly set?: Readonly<Record<string, string>>; readonly remove?: readonly string[] },
): string | undefined {
  for (const key of [...Object.keys(patch.set ?? {}), ...(patch.remove ?? [])]) {
    if (!/^[a-z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+)*$/u.test(key) || key.length > 128) {
      return `invalid global settings key: ${key}`
    }
  }
  for (const [key, value] of Object.entries(patch.set ?? {})) {
    const dot = key.indexOf('.')
    if (dot === -1) continue
    const kind = catalog.kinds.find((item) => item.kind === key.slice(0, dot))
    const field = kind?.fields.find((item) => item.key === key.slice(dot + 1))
    if (field === undefined) continue
    if (field.secret === true && value.trim() !== '') {
      return `"${key}" is a secret setting; this version stores secrets only in the credential store`
    }
    const error = toolchainSettingError(
      {
        key: field.key,
        label: field.label,
        type: field.type,
        ...(field.options === undefined ? {} : { options: field.options }),
        ...(field.secret === true ? { secret: true } : {}),
      },
      value.trim(),
    )
    if (error !== undefined) return `invalid value for "${key}": ${error}`
  }
  return undefined
}
