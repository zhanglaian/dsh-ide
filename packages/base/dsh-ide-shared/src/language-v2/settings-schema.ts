/**
 * Language Platform v2 —— Provider 设置 JSON Schema 子集与通用校验/合并（ADR-0035 §4.4）。
 *
 * 支持子集：object / string / number / boolean / array / enum / default / description /
 * title / enumLabels / i18n / properties / required / additionalProperties / items。
 * `i18n` 只覆盖展示文案（title / description / enumLabels），不改字段名、类型或校验；
 * 设置服务按 provider 作用域合并：内置默认 → 用户全局 → 工作区项目；schema 负责默认值、
 * 校验和错误信息。
 *
 * 合并语义：对象深合并，标量 / 数组由后层整体覆盖（显式空字符串 `""` 也覆盖前层，
 * 不会继承）；只有字段缺省才继承下层。路径类字段的 `""` 由 provider Schema / 读取器
 * 解释为自动，因此项目层显式 `""` 可清除继承的全局手动路径；删除字段才回退继承。
 */
export type SettingsSchemaType = 'object' | 'string' | 'number' | 'boolean' | 'array'

/**
 * 设置 Schema 某个语言的文案覆盖。
 *
 * 只覆盖展示文本，不改变字段名、类型、默认值或校验语义；`properties` 以 Schema
 * 的属性名成树，未列出的字段回退到 Schema 自带的英文 `title` / `description`。
 */
export interface SettingsSchemaTranslation {
  readonly title?: string
  readonly description?: string
  /** 枚举值（字符串化后）→ 当前语言下显示的文案。 */
  readonly enumLabels?: Readonly<Record<string, string>>
  /** 子对象属性的文案，键与 `properties` 一致。 */
  readonly properties?: Readonly<Record<string, SettingsSchemaTranslation>>
}

/** JSON Schema 子集节点。 */
export interface SettingsSchema {
  readonly type?: SettingsSchemaType
  readonly title?: string
  readonly description?: string
  /** 枚举值（字符串化后）→ 展示文案；缺省时直接显示枚举值。 */
  readonly enumLabels?: Readonly<Record<string, string>>
  /** 多语言展示文案覆盖，键为语言标签（如 zh / en）；校验与解析不读取它。 */
  readonly i18n?: Readonly<Record<string, SettingsSchemaTranslation>>
  readonly default?: unknown
  readonly enum?: readonly (string | number | boolean)[]
  readonly properties?: Readonly<Record<string, SettingsSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: SettingsSchema
}

/** 一条校验问题（schema 或值）。 */
export interface SettingsSchemaIssue {
  readonly path: string
  readonly message: string
}

const SCHEMA_KEYS = new Set([
  'type',
  'title',
  'description',
  'enumLabels',
  'i18n',
  'default',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'items',
])

const SCHEMA_TYPES = new Set(['object', 'string', 'number', 'boolean', 'array'])
const TRANSLATION_KEYS = new Set(['title', 'description', 'enumLabels', 'properties'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateStringMap(
  value: unknown,
  at: string,
  label: string,
  issues: SettingsSchemaIssue[],
): void {
  if (!isPlainObject(value)) {
    issues.push({ path: at, message: `${label} must be an object of strings` })
    return
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      issues.push({ path: `${at}.${key}`, message: `${label} values must be strings` })
    }
  }
}

/** 校验一条语言覆盖（只允许 title / description / enumLabels / properties）。 */
function validateSchemaTranslation(
  value: unknown,
  at: string,
  issues: SettingsSchemaIssue[],
): void {
  if (!isPlainObject(value)) {
    issues.push({ path: at, message: 'translation must be an object' })
    return
  }
  for (const key of Object.keys(value)) {
    if (!TRANSLATION_KEYS.has(key)) {
      issues.push({ path: `${at}.${key}`, message: `unsupported translation keyword "${key}"` })
    }
  }
  for (const key of ['title', 'description'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      issues.push({ path: `${at}.${key}`, message: `${key} must be a string` })
    }
  }
  if (value['enumLabels'] !== undefined) {
    validateStringMap(value['enumLabels'], `${at}.enumLabels`, 'enumLabels', issues)
  }
  if (value['properties'] !== undefined) {
    if (!isPlainObject(value['properties'])) {
      issues.push({ path: `${at}.properties`, message: 'translation properties must be an object' })
    } else {
      for (const [key, child] of Object.entries(value['properties'])) {
        validateSchemaTranslation(child, `${at}.properties.${key}`, issues)
      }
    }
  }
}

function scalarMatchesType(type: SettingsSchemaType | undefined, value: unknown): boolean {
  switch (type) {
    case undefined:
      return value !== undefined
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
  }
}

function enumAllows(schema: SettingsSchema, value: unknown): boolean {
  return schema.enum === undefined || schema.enum.includes(value as never)
}

/**
 * 校验一份 Schema 本身是否在支持子集内（provider 声明设置 Schema 时由内核在加载期调用）。
 */
export function validateSettingsSchema(schema: unknown, path = ''): readonly SettingsSchemaIssue[] {
  const issues: SettingsSchemaIssue[] = []
  const at = path === '' ? '$' : path
  if (!isPlainObject(schema)) return [{ path: at, message: 'schema must be an object' }]
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYS.has(key)) issues.push({ path: `${at}.${key}`, message: `unsupported schema keyword "${key}"` })
  }
  const schemaType = schema.type as SettingsSchemaType | undefined
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !SCHEMA_TYPES.has(schema.type))) {
    issues.push({ path: `${at}.type`, message: `type must be one of ${[...SCHEMA_TYPES].join(', ')}` })
  }
  for (const key of ['title', 'description'] as const) {
    if (schema[key] !== undefined && typeof schema[key] !== 'string') {
      issues.push({ path: `${at}.${key}`, message: `${key} must be a string` })
    }
  }
  if (schema.enumLabels !== undefined) {
    validateStringMap(schema.enumLabels, `${at}.enumLabels`, 'enumLabels', issues)
  }
  if (schema.i18n !== undefined) {
    if (!isPlainObject(schema.i18n)) {
      issues.push({ path: `${at}.i18n`, message: 'i18n must be an object of translations' })
    } else {
      for (const [locale, translation] of Object.entries(schema.i18n)) {
        if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u.test(locale)) {
          issues.push({ path: `${at}.i18n.${locale}`, message: 'i18n locale must be a language tag' })
          continue
        }
        validateSchemaTranslation(translation, `${at}.i18n.${locale}`, issues)
      }
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      issues.push({ path: `${at}.enum`, message: 'enum must be a non-empty array' })
    } else {
      for (const value of schema.enum) {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
          issues.push({ path: `${at}.enum`, message: 'enum values must be strings, numbers or booleans' })
        }
      }
      if (schemaType !== undefined && schema.enum.some((value) => !scalarMatchesType(schemaType, value))) {
        issues.push({ path: `${at}.enum`, message: 'enum values must match the declared type' })
      }
    }
  }
  if (schema.default !== undefined) {
    if (!scalarMatchesType(schemaType, schema.default)) {
      issues.push({ path: `${at}.default`, message: 'default must match the declared type' })
    } else if (schema.enum !== undefined && Array.isArray(schema.enum) && !schema.enum.includes(schema.default as never)) {
      issues.push({ path: `${at}.default`, message: 'default must be one of the enum values' })
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      issues.push({ path: `${at}.properties`, message: 'properties must be an object of schemas' })
    } else {
      for (const [key, child] of Object.entries(schema.properties)) {
        issues.push(...validateSettingsSchema(child, `${at}.properties.${key}`))
      }
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
      issues.push({ path: `${at}.required`, message: 'required must be an array of strings' })
    } else if (schema.properties !== undefined && isPlainObject(schema.properties)) {
      for (const key of schema.required) {
        if (!(key in schema.properties)) {
          issues.push({ path: `${at}.required`, message: `required property "${key}" is not declared in properties` })
        }
      }
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    issues.push({ path: `${at}.additionalProperties`, message: 'additionalProperties must be a boolean' })
  }
  if (schema.items !== undefined) {
    if (schema.type !== undefined && schema.type !== 'array') {
      issues.push({ path: `${at}.items`, message: 'items is only valid for array schemas' })
    }
    issues.push(...validateSettingsSchema(schema.items, `${at}.items`))
  }
  return issues
}

/** 在 i18n 表里按语言标签找覆盖（忽略大小写；zh-CN → zh-CN → zh）。 */
function translationForLocale(
  i18n: Readonly<Record<string, SettingsSchemaTranslation>>,
  locale: string,
): SettingsSchemaTranslation[] {
  const normalized = locale.trim().replaceAll('_', '-').toLowerCase()
  if (normalized === '') return []
  const base = normalized.split('-')[0] ?? normalized
  // 先基础语言（zh），再精确地区（zh-CN）：后者只覆盖自己写出的字段，其余继续继承。
  const candidates = base === normalized ? [normalized] : [base, normalized]
  const chain: SettingsSchemaTranslation[] = []
  for (const candidate of candidates) {
    const found = Object.entries(i18n).find(([key]) => key.toLowerCase() === candidate)?.[1]
    if (found !== undefined) chain.push(found)
  }
  return chain
}

/** 递归套用一份语言覆盖（不改原 Schema；保留没有覆盖的字段）。 */
function applySchemaTranslation(
  schema: SettingsSchema,
  translation: SettingsSchemaTranslation,
): SettingsSchema {
  const { i18n: _ignored, ...base } = schema
  const out: { -readonly [K in keyof SettingsSchema]: SettingsSchema[K] } = { ...base }
  if (typeof translation.title === 'string') out.title = translation.title
  if (typeof translation.description === 'string') out.description = translation.description
  if (translation.enumLabels !== undefined) {
    out.enumLabels = { ...(schema.enumLabels ?? {}), ...translation.enumLabels }
  }
  if (schema.properties !== undefined && translation.properties !== undefined) {
    const properties: Record<string, SettingsSchema> = {}
    for (const [key, child] of Object.entries(schema.properties)) {
      const childTranslation = translation.properties[key]
      properties[key] =
        childTranslation === undefined
          ? child
          : applySchemaTranslation(child, childTranslation)
    }
    out.properties = properties
  }
  return out
}

/**
 * 取当前语言下的展示用 Schema：`i18n[locale]` 覆盖 `title` / `description` /
 * `enumLabels`（可逐层覆盖子属性）。`zh-CN` 先继承 `zh` 再叠加自己的覆盖；未覆盖
 * 部分回退到 Schema 自带的英文文案。
 *
 * 纯函数、不修改入参；没有该语言覆盖时原样返回入参。只用于展示与表单渲染，
 * 字段名、校验、合并与持久化仍使用原 Schema。
 *
 * @param schema - Provider 声明的设置 Schema。
 * @param locale - 当前界面语言标签（如 `zh` / `zh-CN` / `en`）。
 * @returns 套用当前语言文案的 Schema。
 */
export function localizeSettingsSchema(schema: SettingsSchema, locale: string): SettingsSchema {
  if (schema.i18n === undefined) return schema
  let localized = schema
  for (const translation of translationForLocale(schema.i18n, locale)) {
    localized = applySchemaTranslation(localized, translation)
  }
  return localized
}

/** 校验一个设置值是否满足 Schema。 */
export function validateSettingsValue(schema: SettingsSchema, value: unknown, path = ''): readonly SettingsSchemaIssue[] {
  const issues: SettingsSchemaIssue[] = []
  const at = path === '' ? '$' : path
  if (schema.type !== undefined && !scalarMatchesType(schema.type, value)) {
    issues.push({ path: at, message: `expected ${schema.type}` })
    return issues
  }
  if (!enumAllows(schema, value)) {
    issues.push({ path: at, message: `expected one of ${(schema.enum ?? []).map((item) => String(item)).join(', ')}` })
    return issues
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => {
      issues.push(...validateSettingsValue(schema.items as SettingsSchema, item, `${at}[${String(index)}]`))
    })
    return issues
  }
  if (isPlainObject(value) && schema.properties !== undefined) {
    const properties = schema.properties
    for (const key of schema.required ?? []) {
      if (!(key in value) || value[key] === undefined) {
        issues.push({ path: `${at}.${key}`, message: `required property "${key}" is missing` })
      }
    }
    for (const [key, item] of Object.entries(value)) {
      const child = properties[key]
      if (child === undefined) {
        if (schema.additionalProperties === false) {
          issues.push({ path: `${at}.${key}`, message: `unknown property "${key}"` })
        }
        continue
      }
      issues.push(...validateSettingsValue(child, item, `${at}.${key}`))
    }
    return issues
  }
  if (schema.type === 'object' && schema.additionalProperties === false && isPlainObject(value)) {
    if (Object.keys(value).length > 0) issues.push({ path: at, message: 'unknown properties are not allowed' })
  }
  return issues
}

function collectDefaults(schema: SettingsSchema): { readonly has: boolean; readonly value: unknown } {
  if (schema.default !== undefined) return { has: true, value: structuredClone(schema.default) }
  if (schema.type === 'object' || schema.properties !== undefined) {
    const out: Record<string, unknown> = {}
    let has = false
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      const nested = collectDefaults(child)
      if (nested.has) {
        out[key] = nested.value
        has = true
      }
    }
    return { has, value: out }
  }
  return { has: false, value: undefined }
}

/** 递归计算 Schema 声明的默认值（没有默认值返回 undefined；对象根总是返回对象）。 */
export function defaultsOfSchema(schema: SettingsSchema): unknown {
  if (schema.default !== undefined) return structuredClone(schema.default)
  if (schema.type === 'object' || schema.properties !== undefined) {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      const nested = collectDefaults(child)
      if (nested.has) out[key] = nested.value
    }
    return out
  }
  return undefined
}

function isMergeable(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value)
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const previous = out[key]
    out[key] = isMergeable(previous) && isMergeable(value) ? deepMerge(previous, value) : structuredClone(value)
  }
  return out
}

/**
 * 合并多层设置：对象深合并，数组/标量后层覆盖前层。
 *
 * 显式标量（包括 `""` / `false`）同样覆盖前层；只有缺省（`undefined`）不覆盖。
 * 这使项目层能写入显式空字符串来重置继承的全局值（路径字段 = 自动），而缺席字段
 * 仍保持继承语义。不修改入参。
 */
export function mergeSettingsLayers(
  layers: readonly (Readonly<Record<string, unknown>> | undefined)[],
): Record<string, unknown> {
  let out: Record<string, unknown> = {}
  for (const layer of layers) {
    if (layer !== undefined) out = deepMerge(out, layer as Record<string, unknown>)
  }
  return out
}

/** 一轮解析的结果：生效值 + 校验问题 + 合并后的默认/全局/项目层。 */
export interface ResolvedProviderSettings {
  readonly value: Record<string, unknown>
  readonly issues: readonly SettingsSchemaIssue[]
  readonly layers: {
    readonly defaults: Readonly<Record<string, unknown>>
    readonly global: Readonly<Record<string, unknown>>
    readonly project: Readonly<Record<string, unknown>>
  }
}

/**
 * 按 provider Schema 解析设置：内置默认 → 用户全局 → 工作区项目，校验合并结果。
 *
 * schema 省略时不做默认值/校验，只合并层。
 */
export function resolveProviderSettings(
  schema: SettingsSchema | undefined,
  layers: {
    readonly global?: Readonly<Record<string, unknown>>
    readonly project?: Readonly<Record<string, unknown>>
  },
): ResolvedProviderSettings {
  const defaults = schema === undefined ? {} : (defaultsOfSchema(schema) as Record<string, unknown>)
  const globalLayer = layers.global ?? {}
  const projectLayer = layers.project ?? {}
  const value = mergeSettingsLayers([defaults, globalLayer, projectLayer])
  const issues = schema === undefined ? [] : validateSettingsValue(schema, value)
  return { value, issues, layers: { defaults, global: globalLayer, project: projectLayer } }
}
