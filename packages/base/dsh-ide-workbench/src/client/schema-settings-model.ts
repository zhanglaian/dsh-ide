/**
 * Language Platform v2 Provider 设置 Schema 的**通用 UI 模型**（ADR-0035 §8、
 * 实施方案 §4.4 / W4 设置 Schema 的 UI 面）。
 *
 * ## 职责
 *
 * - 把 provider 声明的设置 Schema 子集（`object/string/number/boolean/array`、
 *   `title/description/default/enum/properties/required/additionalProperties/items`）
 *   扁平化成可渲染的字段列表；
 * - 复用 `@zhangzhian/dsh-ide-shared/language-v2` 的 `validateSettingsSchema`、
 *   `resolveProviderSettings`、`validateSettingsValue`：默认值 → 全局 → 项目合并后
 *   的生效值、校验问题与三层结构都来自 shared，模型不另写一套合并/校验规则；
 * - 提供不可变的层 patch、字段输入解析与字段级校验，供通用表单使用。
 *
 * ## 边界
 *
 * - 纯 TS：不 import React / DOM / Cordis / 任何具体 provider 或语言包；
 *   provider 的 id、显示名、描述、Schema 与各层原始值全部来自入参。
 * - 不读写磁盘、不调远端；写哪一层、何时保存由宿主设置页 / 项目覆盖 UI 决定。
 * - 权限敏感字段（密钥等）**不进入普通 schema**，走平台 secret 机制。schema 子集
 *   没有密钥类型或掩码关键字，本模型也不为任何字段名做特殊处理。
 * - 嵌套对象按 `path` 扁平化（如 `nested.depth`）；数组整体是一个字段，不把数组
 *   元素拆成独立字段。
 */

import {
  mergeSettingsLayers,
  resolveProviderSettings,
  validateSettingsSchema,
  validateSettingsValue,
  type ResolvedProviderSettings,
  type SettingsSchema,
  type SettingsSchemaIssue,
  type SettingsSchemaType,
} from '@zhangzhian/dsh-ide-shared/language-v2'

// ────────────────────────────── 输入与模型形状 ──────────────────────────────

/** 渲染一个 provider 设置节所需的全部数据（由宿主设置服务 / 项目配置提供）。 */
export interface ProviderSchemaSettingsInput {
  /** canonical provider id（原样透传给 `onChange` 与 `data-*` 标记）。 */
  readonly providerId: string
  /** 展示名（来自 provider / manifest 的 label，不从 id 猜测）。 */
  readonly name: string
  /** 可选说明（通用文案，原样展示）。 */
  readonly description?: string
  /** provider 声明的设置 Schema（按 shared 的 `SettingsSchema` 子集）。 */
  readonly schema: SettingsSchema
  /** 用户全局层原始值（缺省 = 空对象）。 */
  readonly global?: Readonly<Record<string, unknown>>
  /** 工作区项目层原始值（缺省 = 空对象）。 */
  readonly project?: Readonly<Record<string, unknown>>
}

/** 字段类型（与 shared 的 Schema 子集同口径；`enum` 通过 `enum` 另标）。 */
export type SchemaSettingsFieldType = SettingsSchemaType

/** 生效值来源：项目覆盖 > 全局 > Schema 默认 > 未设置。 */
export type SchemaSettingsFieldSource = 'project' | 'global' | 'default' | 'unset'

/** 枚举候选（同时用于 `<select>` 的 value 字符串化与展示）。 */
export interface SchemaSettingsEnumOption {
  readonly value: string | number | boolean
  readonly label: string
}

/** 一个可渲染的叶子字段（扁平化后的描述）。 */
export interface SchemaSettingsField {
  /** 完整点分路径，例如 `nested.depth`；数组字段就是它自己的路径。 */
  readonly path: string
  /** 路径分段（按 key；用于 `patchSettingsLayer`，key 含点号时也不会歧义）。 */
  readonly segments: readonly string[]
  /** 叶子 key（路径最后一段）。 */
  readonly key: string
  /** 展示标签：`title`（非空）否则 `key`。 */
  readonly label: string
  /** Schema 声明的 `title`（没有时 undefined）。 */
  readonly title: string | undefined
  /** Schema 声明的 `description`（没有时 undefined）。 */
  readonly description: string | undefined
  /** 字段类型；Schema 未声明/非法时按 enum/default 推断，供表单选控件。 */
  readonly type: SchemaSettingsFieldType
  /** 原始 enum 候选（合法且非空时才出现）。 */
  readonly enum?: readonly (string | number | boolean)[]
  /** enum → 选项（`label` 为 `String(value)`）。 */
  readonly options?: readonly SchemaSettingsEnumOption[]
  /** 是否由父级 `required` 数组声明为必填。 */
  readonly required: boolean
  /** 对象嵌套深度（顶层字段为 0）。 */
  readonly level: number
  /** 对应的叶子 Schema（字段级校验与输入解析用；保持原始声明）。 */
  readonly schema: SettingsSchema
  /** 合并后的生效值（缺失时 undefined）。 */
  readonly value: unknown
  /** `layers.defaults` 在该路径的值（Schema 默认值，含父对象默认带入的嵌套值）。 */
  readonly default: unknown
  /** `layers.global` 在该路径的原始值（未写时 undefined）。 */
  readonly global: unknown
  /** `layers.project` 在该路径的原始值（未写时 undefined）。 */
  readonly project: unknown
  /** 生效值来源（按层判断，见 {@link SchemaSettingsFieldSource}）。 */
  readonly source: SchemaSettingsFieldSource
  /** 归属到该字段的校验问题（按路径精确匹配或数组下标/子路径前缀归属）。 */
  readonly issues: readonly SettingsSchemaIssue[]
}

/** 一个 provider 的解析结果（表单渲染的完整输入）。 */
export interface SchemaSettingsProviderModel {
  readonly providerId: string
  readonly name: string
  readonly description?: string
  /** Schema 自身的问题（不支持的关键字、非法类型等）；非空时 UI 给警告并尽量渲染。 */
  readonly schemaIssues: readonly SettingsSchemaIssue[]
  /** 扁平化后的叶子字段（声明顺序、深度优先）。 */
  readonly fields: readonly SchemaSettingsField[]
  /** 合并后的生效值（默认值 → 全局 → 项目）。 */
  readonly effective: Readonly<Record<string, unknown>>
  /** 对生效值的完整校验问题（带 `$` 前缀路径；包含未归属到具体字段的根/对象级问题）。 */
  readonly issues: readonly SettingsSchemaIssue[]
  /** shared 解析出的三层结构（默认值 / 全局 / 项目）。 */
  readonly layers: ResolvedProviderSettings['layers']
}

// ────────────────────────────── 小工具 ──────────────────────────────

/** 是否为普通对象（非 null、非数组）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 定义自有可枚举属性（避免 `__proto__` 之类的 key 改到原型）。 */
function assignOwn(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

/** 深拷贝设置值：数组/普通对象逐层复制，其它值原样保留。 */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) assignOwn(out, key, cloneValue(item))
    return out
  }
  return value
}

/** 把一个层对象深拷贝成可变副本（非普通对象按空对象处理）。 */
function cloneLayer(layer: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return isPlainObject(layer) ? (cloneValue(layer) as Record<string, unknown>) : {}
}

/** 按路径读取值；中间不是普通对象或 key 不存在时返回 undefined。 */
function valueAtPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

/** 合法 Schema 类型判断（运行时防御非法 schema）。 */
function isSchemaType(value: unknown): value is SettingsSchemaType {
  return value === 'object' || value === 'string' || value === 'number' || value === 'boolean' || value === 'array'
}

/** 合法 enum 标量判断。 */
function isEnumValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** 校验 Schema 自身；畸形输入不抛错（返回一条可读问题）。 */
function validateSchemaSafely(schema: unknown): readonly SettingsSchemaIssue[] {
  try {
    return validateSettingsSchema(schema)
  } catch (error) {
    return [{ path: '$', message: error instanceof Error ? error.message : String(error) }]
  }
}

/**
 * 给 shared 解析器用的"清洗后" Schema：只保留形状合法的关键字与子 Schema。
 *
 * 原始 Schema 的问题由 `validateSettingsSchema` 报为 `schemaIssues`；这里不重复报，
 * 只避免一个畸形子项（例如 null 子属性、非数组 enum）让整个 provider 的默认值/
 * 校验全部失效，做到"尽量渲染"。
 */
function sanitizeSchema(schema: unknown): SettingsSchema | undefined {
  if (!isPlainObject(schema)) return undefined
  const raw = schema as SettingsSchema
  const clean: { -readonly [K in keyof SettingsSchema]?: SettingsSchema[K] } = {}
  if (isSchemaType(raw.type)) clean.type = raw.type
  if (typeof raw.title === 'string') clean.title = raw.title
  if (typeof raw.description === 'string') clean.description = raw.description
  if (raw.default !== undefined) clean.default = raw.default
  if (Array.isArray(raw.enum)) {
    const values = raw.enum.filter(isEnumValue)
    if (values.length > 0) clean.enum = values
  }
  if (isPlainObject(raw.properties)) {
    const properties: Record<string, SettingsSchema> = {}
    for (const [key, child] of Object.entries(raw.properties)) {
      const cleanedChild = sanitizeSchema(child)
      if (cleanedChild !== undefined) assignOwn(properties, key, cleanedChild)
    }
    clean.properties = properties
  }
  if (Array.isArray(raw.required)) {
    clean.required = raw.required.filter((key): key is string => typeof key === 'string')
  }
  if (typeof raw.additionalProperties === 'boolean') clean.additionalProperties = raw.additionalProperties
  const cleanedItems = sanitizeSchema(raw.items)
  if (cleanedItems !== undefined) clean.items = cleanedItems
  return clean
}

/** 解析设置（默认 → 全局 → 项目 + 校验）；畸形 schema 清洗后仍尽量解析，异常时退化为仅合并层。 */
function resolveSafely(
  schema: unknown,
  global: Readonly<Record<string, unknown>>,
  project: Readonly<Record<string, unknown>>,
): ResolvedProviderSettings {
  try {
    return resolveProviderSettings(sanitizeSchema(schema), { global, project })
  } catch {
    let value: Record<string, unknown>
    try {
      value = mergeSettingsLayers([global, project])
    } catch {
      value = { ...global, ...project }
    }
    return { value, issues: [], layers: { defaults: {}, global, project } }
  }
}

/** 问题路径去掉 shared 的 `$` 前缀（`$.a.b` → `a.b`，`$[0]` → `[0]`，`$` → 空串）。 */
function normalizeIssuePath(path: string): string {
  if (path === '' || path === '$') return ''
  if (path.startsWith('$.')) return path.slice(2)
  if (path.startsWith('$')) return path.slice(1)
  return path
}

/** 一条校验问题是否归属到某个字段（精确路径 / 数组下标 / 更深子路径前缀）。 */
function issueBelongsToField(fieldPath: string, issuePath: string): boolean {
  const normalized = normalizeIssuePath(issuePath)
  if (normalized === '') return false
  if (normalized === fieldPath) return true
  if (!normalized.startsWith(fieldPath)) return false
  const next = normalized.charAt(fieldPath.length)
  return next === '.' || next === '['
}

// ────────────────────────────── 字段扁平化 ──────────────────────────────

/** 校验的类型 → 字段类型；未声明或非法时按 enum/default 推断（只影响控件选择）。 */
function fieldTypeOf(schema: SettingsSchema): SchemaSettingsFieldType {
  if (isSchemaType(schema.type)) return schema.type
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const first: unknown = schema.enum[0]
    if (typeof first === 'boolean') return 'boolean'
    if (typeof first === 'number') return 'number'
    if (typeof first === 'string') return 'string'
  }
  const fallback = schema.default
  if (typeof fallback === 'boolean') return 'boolean'
  if (typeof fallback === 'number') return 'number'
  if (Array.isArray(fallback)) return 'array'
  if (isPlainObject(fallback)) return 'object'
  return 'string'
}

/** 字段的 enum / options：只接受非空、由标量组成的 enum。 */
function enumOptionsOf(schema: SettingsSchema): {
  readonly values: readonly (string | number | boolean)[]
  readonly options: readonly SchemaSettingsEnumOption[]
} | undefined {
  if (!Array.isArray(schema.enum)) return undefined
  const values = schema.enum.filter(isEnumValue)
  if (values.length === 0) return undefined
  return {
    values,
    options: values.map((value) => {
      const label = schema.enumLabels?.[String(value)]
      return {
        value,
        label: typeof label === 'string' && label.trim() !== '' ? label : String(value),
      }
    }),
  }
}

/** 父级 `required` 数组 → 集合（畸形输入忽略）。 */
function requiredKeysOf(schema: SettingsSchema): ReadonlySet<string> {
  const required = schema.required
  if (!Array.isArray(required)) return new Set()
  return new Set(required.filter((key): key is string => typeof key === 'string'))
}

/** 一个对象容器是否该继续下钻（type=object，或未写 type 但带 properties）。 */
function looksLikeObjectSchema(schema: SettingsSchema): boolean {
  if (schema.type === 'object') return true
  return schema.type === undefined && isPlainObject(schema.properties)
}

/**
 * 递归扁平化 Schema 的属性（对象容器下钻；数组/标量/枚举作为叶子）。
 *
 * @param schema - provider 根 Schema（运行时可能畸形）。
 * @param resolved - shared 的解析结果。
 * @returns 扁平字段（声明顺序、深度优先）。
 */
function flattenFields(schema: unknown, resolved: ResolvedProviderSettings): readonly SchemaSettingsField[] {
  if (!isPlainObject(schema)) return []
  const root = schema as SettingsSchema
  if (!isPlainObject(root.properties)) return []
  const fields: SchemaSettingsField[] = []

  /**
   * @param properties - 当前对象的 properties（普通对象）。
   * @param parentPath - 当前对象路径（根为空数组）。
   * @param parentRequired - 当前对象的 required 集合。
   * @param level - 当前子字段的嵌套深度。
   */
  const visit = (
    properties: Readonly<Record<string, unknown>>,
    parentPath: readonly string[],
    parentRequired: ReadonlySet<string>,
    level: number,
  ): void => {
    for (const [key, rawChild] of Object.entries(properties)) {
      if (!isPlainObject(rawChild)) continue
      const child = rawChild as SettingsSchema
      const segments = [...parentPath, key]
      const childProperties = isPlainObject(child.properties) ? child.properties : undefined

      if (looksLikeObjectSchema(child)) {
        // 对象是容器：只把叶子字段扁平化出来；空对象没有可编辑叶子。
        if (childProperties !== undefined && Object.keys(childProperties).length > 0) {
          visit(childProperties, segments, requiredKeysOf(child), level + 1)
        }
        continue
      }

      const path = segments.join('.')
      const title = typeof child.title === 'string' ? child.title : undefined
      const description = typeof child.description === 'string' ? child.description : undefined
      const enumInfo = enumOptionsOf(child)
      const value = valueAtPath(resolved.value, segments)
      const defaultValue = valueAtPath(resolved.layers.defaults, segments)
      const globalValue = valueAtPath(resolved.layers.global, segments)
      const projectValue = valueAtPath(resolved.layers.project, segments)
      const source: SchemaSettingsFieldSource =
        projectValue !== undefined
          ? 'project'
          : globalValue !== undefined
            ? 'global'
            : defaultValue !== undefined
              ? 'default'
              : 'unset'
      const issues = resolved.issues.filter((issue) => issueBelongsToField(path, issue.path))
      fields.push({
        path,
        segments,
        key,
        label: title !== undefined && title !== '' ? title : key,
        title,
        description,
        type: fieldTypeOf(child),
        ...(enumInfo === undefined ? {} : { enum: enumInfo.values, options: enumInfo.options }),
        required: parentRequired.has(key),
        level,
        schema: child,
        value,
        default: defaultValue,
        global: globalValue,
        project: projectValue,
        source,
        issues,
      })
    }
  }

  visit(root.properties, [], requiredKeysOf(root), 0)
  return fields
}

// ────────────────────────────── 构建模型 ──────────────────────────────

/**
 * 构建一个 provider 的设置模型（唯一渲染输入）。
 *
 * 顺序：校验 Schema（不通过时仍继续）→ shared 解析（默认 → 全局 → 项目 + 校验）
 * → 递归扁平化 properties → 标注每字段的值/来源/归属校验问题。
 *
 * 永不抛：畸形 Schema / 层输入退化为可读的 `schemaIssues` 警告 + 尽量渲染。
 *
 * @param input - provider 身份、Schema 与两层原始值。
 * @returns provider 设置模型。
 */
export function buildProviderSettingsModel(input: ProviderSchemaSettingsInput): SchemaSettingsProviderModel {
  const schema: unknown = input.schema
  const schemaIssues = validateSchemaSafely(schema)
  const globalLayer = isPlainObject(input.global) ? input.global : {}
  const projectLayer = isPlainObject(input.project) ? input.project : {}
  const resolved = resolveSafely(schema, globalLayer, projectLayer)
  const fields = flattenFields(schema, resolved)
  return {
    providerId: input.providerId,
    name: input.name,
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    schemaIssues,
    fields,
    effective: resolved.value,
    issues: resolved.issues,
    layers: resolved.layers,
  }
}

// ────────────────────────────── 层 patch（不可变） ──────────────────────────────

/**
 * 不可变地写入某一层的某个路径。
 *
 * - 深拷贝整层（包括数组值与未改动的子树），原层与传入值都不会被修改；
 * - 路径经过的对象不存在或不是普通对象时自动创建；
 * - 路径段是**对象属性名**（key 含点号请直接传分段，例如 `['a.b', 'c']`）；
 *   数组字段作为整体值写入/替换，不与旧数组合并；
 * - `value === undefined` 表示**删除**该覆盖：删除叶子，并向上清理变空的对象；
 * - 空路径视为无操作，返回层的深拷贝。
 *
 * @param layer - 当前层原始值（非普通对象按空对象处理）。
 * @param path - 路径分段（非空）。
 * @param value - 新值；undefined = 删除覆盖。
 * @returns 新的层对象。
 */
export function patchSettingsLayer(
  layer: Readonly<Record<string, unknown>> | undefined,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const base = isPlainObject(layer) ? layer : {}
  if (path.length === 0) return cloneLayer(base)
  return patchRecordAt(base, path, 0, value)
}

/** 递归 patch 实现：返回新对象；value 为 undefined 时删除并清理空对象。 */
function patchRecordAt(
  record: Readonly<Record<string, unknown>>,
  path: readonly string[],
  index: number,
  value: unknown,
): Record<string, unknown> {
  const key = path[index]
  const out: Record<string, unknown> = {}
  if (key === undefined) throw new RangeError('patchSettingsLayer path index out of range')
  for (const [entryKey, entryValue] of Object.entries(record)) {
    if (entryKey !== key) assignOwn(out, entryKey, cloneValue(entryValue))
  }
  if (index === path.length - 1) {
    if (value !== undefined) assignOwn(out, key, cloneValue(value))
    return out
  }
  const existing = Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
  const child = isPlainObject(existing) ? existing : {}
  const patchedChild = patchRecordAt(child, path, index + 1, value)
  if (value !== undefined || Object.keys(patchedChild).length > 0) assignOwn(out, key, patchedChild)
  return out
}

// ────────────────────────────── 字段输入解析与校验 ──────────────────────────────

/** 字段输入解析结果：成功给转换后的值；失败给可读原因（不抛错）。 */
export type SchemaSettingsInputResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string }

/** 校验失败时把 shared 的问题路径转成相对字段的说明。 */
function formatFieldIssue(issue: SettingsSchemaIssue): string {
  if (issue.path === '' || issue.path === '$') return issue.message
  const where = issue.path.startsWith('$.')
    ? issue.path.slice(2)
    : issue.path.startsWith('$')
      ? issue.path.slice(1)
      : issue.path
  return where === '' ? issue.message : `${where}: ${issue.message}`
}

/**
 * 校验一个字段值是否符合其 Schema（复用 shared 的 `validateSettingsValue`）。
 *
 * `value === undefined` 表示"未设置"：可选字段合法；必填字段返回缺失原因。
 * 否则返回所有问题的可读拼接（数组项带 `[i]` 前缀），失败原因不抛错。
 *
 * @param field - 扁平字段（带原始叶子 Schema）。
 * @param value - 待校验值。
 * @returns 错误消息；合法时为 undefined。
 */
export function validateFieldInput(field: SchemaSettingsField, value: unknown): string | undefined {
  if (value === undefined) {
    return field.required ? `required property "${field.key}" is missing` : undefined
  }
  let issues: readonly SettingsSchemaIssue[]
  try {
    issues = validateSettingsValue(field.schema, value)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  if (issues.length === 0) return undefined
  return issues.map(formatFieldIssue).join('; ')
}

/** 数字文本：允许符号、小数、科学计数法；十六进制/Infinity/NaN 不接受。 */
const NUMBER_INPUT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** 解析数字输入文本（空串/非法/非有限都失败）。 */
function parseNumberInput(raw: string): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly message: string } {
  const text = raw.trim()
  if (text === '' || !NUMBER_INPUT.test(text)) return { ok: false, message: 'expected number' }
  const value = Number(text)
  if (!Number.isFinite(value)) return { ok: false, message: 'expected number' }
  return { ok: true, value }
}

/** 解析布尔输入（checkbox 传 boolean；文本接受 true/false/1/0/on/off）。 */
function parseBooleanInput(
  raw: string | boolean,
): { readonly ok: true; readonly value: boolean } | { readonly ok: false; readonly message: string } {
  if (typeof raw === 'boolean') return { ok: true, value: raw }
  const text = raw.trim().toLowerCase()
  if (text === 'true' || text === '1' || text === 'on') return { ok: true, value: true }
  if (text === 'false' || text === '0' || text === 'off') return { ok: true, value: false }
  return { ok: false, message: 'expected boolean' }
}

/** 枚举字段控件（select）判定：非数组/对象的非空 enum。 */
function hasEnumControl(field: SchemaSettingsField): boolean {
  return (
    Array.isArray(field.enum) &&
    field.enum.length > 0 &&
    field.type !== 'array' &&
    field.type !== 'object'
  )
}

/** 把 select 的字符串值转回枚举成员类型（失败时原样交给校验器给出一致消息）。 */
function coerceEnumInput(field: SchemaSettingsField, rawInput: string | boolean): unknown {
  if (typeof rawInput === 'boolean') return rawInput
  const values = field.enum ?? []
  if (values.some((value) => typeof value === 'string' && value === rawInput)) return rawInput
  if (field.type === 'number') {
    const parsed = parseNumberInput(rawInput)
    if (parsed.ok) return parsed.value
  }
  if (field.type === 'boolean') {
    const parsed = parseBooleanInput(rawInput)
    if (parsed.ok) return parsed.value
  }
  return rawInput
}

/** 数组项按解析后的值结束（统一走字段校验，返回 {ok:true,value} 或 {ok:false,message}）。 */
function finishFieldInput(field: SchemaSettingsField, value: unknown): SchemaSettingsInputResult {
  const error = validateFieldInput(field, value)
  return error === undefined ? { ok: true, value } : { ok: false, message: error }
}

/** 文本模式数组的项类型（优先 items.type，其次从 items.enum 首个标量推断）。 */
function arrayItemTypeOf(field: SchemaSettingsField): SettingsSchemaType | undefined {
  const items = field.schema.items
  if (!isPlainObject(items)) return undefined
  if (isSchemaType(items.type)) return items.type
  if (Array.isArray(items.enum) && items.enum.length > 0) {
    const first: unknown = items.enum[0]
    if (typeof first === 'number') return 'number'
    if (typeof first === 'boolean') return 'boolean'
    if (typeof first === 'string') return 'string'
  }
  return 'string'
}

/**
 * 解析数组输入文本。
 *
 * 规则（明确且可预测）：
 * 1. 去掉首尾空白后为空 → 空数组 `[]`；
 * 2. 以 `[` 开头 → 按 JSON 解析，必须是数组；JSON 非法直接报错（不悄悄退回分隔符模式）；
 * 3. 否则按逗号或换行（`\n` / `\r`）分隔，逐项 trim，丢弃空项；
 *    若 `items.type` 为 number/boolean，逐项转换成对应类型（失败报第几项）；
 *    文本模式不支持项内逗号/换行，需要时用 JSON 数组（如 `["a,b"]`）。
 */
function parseArrayInput(field: SchemaSettingsField, raw: string): SchemaSettingsInputResult {
  const text = raw.trim()
  if (text === '') return { ok: true, value: [] }
  if (text.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, message: 'expected a JSON array' }
    }
    if (!Array.isArray(parsed)) return { ok: false, message: 'expected a JSON array' }
    return { ok: true, value: parsed }
  }
  const tokens = text
    .split(/[,\r\n]/u)
    .map((token) => token.trim())
    .filter((token) => token !== '')
  const itemType = arrayItemTypeOf(field)
  const values: unknown[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    if (itemType === 'number') {
      const parsed = parseNumberInput(token)
      if (!parsed.ok) return { ok: false, message: `item ${index + 1}: expected number` }
      values.push(parsed.value)
    } else if (itemType === 'boolean') {
      const parsed = parseBooleanInput(token)
      if (!parsed.ok) return { ok: false, message: `item ${index + 1}: expected boolean` }
      values.push(parsed.value)
    } else {
      values.push(token)
    }
  }
  return { ok: true, value: values }
}

/**
 * 把控件原始输入转换为字段值并校验（`{ok:true,value}` / `{ok:false,message}`）。
 *
 * - 枚举（select）：把字符串值转回 string/number/boolean 成员，不在候选或类型不符时
 *   由 `validateSettingsValue` 给出 `expected one of ...` / `expected number` 等消息；
 * - boolean：checkbox 直接传 boolean；文本接受 true/false/1/0/on/off；
 * - number：接受十进制/小数/科学计数法；空串、非法文本、非有限值失败；
 * - string：原样保留（不 trim）；boolean 输入失败；
 * - array：见 {@link parseArrayInput}；转换结果再按 items/enum 走字段校验。
 *
 * @param field - 扁平字段（带原始叶子 Schema）。
 * @param rawInput - 控件原始值（文本/select 为 string，checkbox 为 boolean）。
 * @returns 解析与校验结果。
 */
export function valueFromInput(field: SchemaSettingsField, rawInput: string | boolean): SchemaSettingsInputResult {
  if (hasEnumControl(field)) {
    return finishFieldInput(field, coerceEnumInput(field, rawInput))
  }
  switch (field.type) {
    case 'boolean': {
      const parsed = parseBooleanInput(rawInput)
      return parsed.ok ? finishFieldInput(field, parsed.value) : parsed
    }
    case 'number': {
      if (typeof rawInput === 'boolean') return { ok: false, message: 'expected number' }
      const parsed = parseNumberInput(rawInput)
      return parsed.ok ? finishFieldInput(field, parsed.value) : parsed
    }
    case 'array': {
      if (typeof rawInput === 'boolean') return { ok: false, message: 'expected array' }
      const parsed = parseArrayInput(field, rawInput)
      return parsed.ok ? finishFieldInput(field, parsed.value) : parsed
    }
    case 'string': {
      if (typeof rawInput === 'boolean') return { ok: false, message: 'expected string' }
      return finishFieldInput(field, rawInput)
    }
    case 'object':
      return { ok: false, message: 'expected object' }
  }
}

/**
 * 把字段值格式化成输入控件文本（SSR 首屏与外部值变化后的规范显示）。
 *
 * 数组与对象用 JSON（可直接被 `valueFromInput` 的 JSON 模式读回）；字符串原样；
 * number/boolean 用 `String`；undefined 为空串。
 *
 * @param field - 扁平字段。
 * @param value - 字段值（默认/层/生效值均可）。
 * @returns 输入文本。
 */
export function fieldInputTextOf(field: SchemaSettingsField, value: unknown): string {
  if (value === undefined) return ''
  if (field.type === 'array' || Array.isArray(value) || isPlainObject(value)) {
    try {
      const serialized = JSON.stringify(value)
      return serialized === undefined ? '' : serialized
    } catch {
      return String(value)
    }
  }
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value === null) return 'null'
  return ''
}

/**
 * 外部错误（`errors` prop）的键：provider 级 = `providerId`；
 * 字段级 = `providerId:path`（例如 `kit#lint:nested.depth`）。
 *
 * @param providerId - provider id。
 * @param path - 字段路径（省略 = provider 级）。
 * @returns `errors` 表的键。
 */
export function schemaSettingsErrorKeyOf(providerId: string, path?: string): string {
  return path === undefined || path === '' ? providerId : `${providerId}:${path}`
}
