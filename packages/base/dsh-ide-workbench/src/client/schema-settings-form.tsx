/**
 * Language Platform v2 Provider 设置 Schema 的**通用 React 表单**（ADR-0035 §8、
 * 实施方案 §4.4 / W4 设置 Schema 的 UI 面）。
 *
 * ## 接线点（本文件不直接挂到任何现有 IDE 配置页）
 *
 * 由设置页 / 项目覆盖 UI 嵌入：
 *
 * - 把宿主平台设置服务返回的每个 provider 的 `providerId`、显示名、描述、设置
 *   Schema、`global` 原始值与项目配置里的 `project` 原始值组装成
 *   `providers`（`ProviderSchemaSettingsInput[]`）传入；
 * - 用 `layer` + `onLayerChange` 控制当前编辑的作用域（全局 / 项目）；不传
 *   `layer` 时组件自己维护作用域切换（初始 `global`）；
 * - `onChange(providerId, layer, values)` 给出**该层的新原始值对象**（不可变
 *   patch 后），由父组件写入平台设置服务 / 项目配置；组件本身不写盘、不调远端、
 *   不 import 任何具体 provider 或语言包；
 * - 父组件把保存状态（`saving`）与外部错误（`errors`）回传即可。`errors` 的键：
 *   provider 级用 `providerId`；字段级用 `schemaSettingsErrorKeyOf(providerId, path)`
 *   （即 `providerId:path`）。
 *
 * ## 渲染口径
 *
 * - 每个 provider 一个 `<section>`：名称、描述、Schema 自身问题（警告，仍尽量渲染
 *   可识别字段）、生效值校验问题汇总、字段列表；
 * - 字段来自 `buildProviderSettingsModel`（shared 的默认值 → 全局 → 项目解析）：
 *   boolean 用 checkbox、枚举用 `<select>`、number/string 用输入框、数组用
 *   textarea（逗号/换行或 JSON 数组）；显示生效来源徽标与默认值；
 * - 控件当前显示"正在编辑的层"的值；该层未覆盖时显示从下层继承的值（并标
 *   `data-inherited="true"`）。有显式覆盖时可点「清除覆盖」删除该层 key（回退继承）；
 * - 输入先经 `valueFromInput` 解析/校验，合法才调用 `onChange`；非法输入保留本地
 *   草稿并显示解析错误。模型校验问题（父组件回传的值经 shared 校验）显示在字段下方；
 * - 项目层额外提供「重置为默认值」：把 Schema 默认值显式写入项目层。路径类字段的默认
 *   值为 `""`，显式空串会覆盖全局手动路径并回到自动；这与「清除覆盖」（删除项目字段、
 *   回退继承全局）是两种明确不同的操作；
 * - 文案默认中文，可由 `labels` 覆盖（导出英文预设
 *   `SCHEMA_SETTINGS_LABELS_EN`）；组件不依赖工作台 locale 字典，方便独立复用。
 * - 权限敏感字段（密钥等）不进入普通 schema，走平台 secret 机制；这里不渲染密钥
 *   输入，也不为任何字段名做特殊处理。
 *
 * 纯受控：值来自 `providers`，本地只保留未回传的输入草稿与解析错误；SSR 可渲染。
 */
import { useId, useState, type ReactNode } from 'react'
import {
  buildProviderSettingsModel,
  fieldInputTextOf,
  patchSettingsLayer,
  schemaSettingsErrorKeyOf,
  valueFromInput,
  type ProviderSchemaSettingsInput,
  type SchemaSettingsField,
  type SchemaSettingsFieldSource,
  type SchemaSettingsProviderModel,
} from './schema-settings-model.js'
import { SCHEMA_SETTINGS_CSS } from './schema-settings-styles.js'

// ────────────────────────────── 文案 ──────────────────────────────

/** 通用表单的全部可覆盖文案（默认中文；传 `labels` 可局部覆盖）。 */
export interface SchemaSettingsLabels {
  /** 作用域切换按钮组的 aria-label。 */
  readonly layerSwitcher: string
  /** 全局作用域按钮。 */
  readonly layerGlobal: string
  /** 项目作用域按钮。 */
  readonly layerProject: string
  /** 保存中提示。 */
  readonly saving: string
  /** 没有 provider 时的空态。 */
  readonly empty: string
  /** provider 没有可渲染字段时的提示。 */
  readonly noFields: string
  /** Schema 自身非法时的警告标题。 */
  readonly invalidSchema: string
  /** 生效值校验问题汇总的标题。 */
  readonly issues: string
  /** 必填标记。 */
  readonly required: string
  /** 默认值前缀（展示为 `<defaultLabel>: <value>`）。 */
  readonly defaultLabel: string
  /** 枚举字段当前没有值时下拉占位项。 */
  readonly unsetOption: string
  /** 数组字段的输入说明。 */
  readonly arrayHint: string
  /** 清除当前层覆盖的按钮。 */
  readonly reset: string
  /** 项目层显式写入字段默认值（覆盖全局继承）的按钮。 */
  readonly resetDefault: string
  readonly sourceDefault: string
  readonly sourceGlobal: string
  readonly sourceProject: string
  readonly sourceUnset: string
}

/** 默认中文文案。 */
export const SCHEMA_SETTINGS_LABELS_ZH: SchemaSettingsLabels = {
  layerSwitcher: '设置作用域',
  layerGlobal: '全局设置',
  layerProject: '项目设置',
  saving: '保存中…',
  empty: '没有可配置的设置。',
  noFields: '这个提供方没有声明可配置的设置项。',
  invalidSchema: '设置 Schema 无效（以下问题已跳过或尽量渲染）：',
  issues: '校验问题',
  required: '必填',
  defaultLabel: '默认值',
  unsetOption: '未设置',
  arrayHint: '以逗号或换行分隔；也可以输入 JSON 数组（例如 ["a", "b"]）。',
  reset: '清除覆盖',
  resetDefault: '重置为默认值',
  sourceDefault: '默认',
  sourceGlobal: '全局',
  sourceProject: '项目',
  sourceUnset: '未设置',
}

/** 英文预设（需要英文界面时整个作为 `labels` 传入）。 */
export const SCHEMA_SETTINGS_LABELS_EN: SchemaSettingsLabels = {
  layerSwitcher: 'Settings scope',
  layerGlobal: 'Global settings',
  layerProject: 'Project settings',
  saving: 'Saving…',
  empty: 'No settings available.',
  noFields: 'This provider declares no configurable settings.',
  invalidSchema: 'Invalid settings schema (the issues below were skipped or rendered best-effort):',
  issues: 'Validation issues',
  required: 'Required',
  defaultLabel: 'Default',
  unsetOption: 'Not set',
  arrayHint: 'Separate values with commas or new lines; or enter a JSON array (e.g. ["a", "b"]).',
  reset: 'Clear override',
  resetDefault: 'Reset to default',
  sourceDefault: 'Default',
  sourceGlobal: 'Global',
  sourceProject: 'Project',
  sourceUnset: 'Not set',
}

/** 合并默认中文与调用方覆盖（运行时忽略非字符串覆盖项）。 */
function resolveLabels(overrides: Partial<SchemaSettingsLabels> | undefined): SchemaSettingsLabels {
  if (overrides === undefined) return SCHEMA_SETTINGS_LABELS_ZH
  const merged: Record<string, string> = { ...SCHEMA_SETTINGS_LABELS_ZH }
  for (const key of Object.keys(SCHEMA_SETTINGS_LABELS_ZH)) {
    const value = (overrides as Readonly<Record<string, unknown>>)[key]
    if (typeof value === 'string' && value !== '') merged[key] = value
  }
  return merged as unknown as SchemaSettingsLabels
}

/** 生效来源 → 文案。 */
function sourceLabelOf(labels: SchemaSettingsLabels, source: SchemaSettingsFieldSource): string {
  switch (source) {
    case 'project':
      return labels.sourceProject
    case 'global':
      return labels.sourceGlobal
    case 'default':
      return labels.sourceDefault
    case 'unset':
      return labels.sourceUnset
  }
}

// ────────────────────────────── 纯映射（可单测） ──────────────────────────────

/** 字段类型/枚举 → 控件种类。 */
export type SchemaSettingsControlKind = 'select' | 'checkbox' | 'textarea' | 'number' | 'text'

/**
 * 选哪个控件：非空 enum（非数组/对象）→ select；boolean → checkbox；
 * array → textarea；number → number；其余 → 单行文本。
 *
 * @param field - 扁平字段。
 * @returns 控件种类。
 */
export function schemaSettingsControlKindOf(field: SchemaSettingsField): SchemaSettingsControlKind {
  if (field.enum !== undefined && field.enum.length > 0 && field.type !== 'array' && field.type !== 'object') {
    return 'select'
  }
  switch (field.type) {
    case 'boolean':
      return 'checkbox'
    case 'array':
      return 'textarea'
    case 'number':
      return 'number'
    default:
      return 'text'
  }
}

/** 校验问题 → 汇总行文本（`<path>: <message>`）。 */
function issueSummaryText(issue: { readonly path: string; readonly message: string }): string {
  const path = issue.path === '' ? '$' : issue.path
  return `${path}: ${issue.message}`
}

/** 字段下方的问题文本：归属于本字段时去掉重复路径；数组项/子路径保留相对位置。 */
function fieldIssueText(fieldPath: string, issue: { readonly path: string; readonly message: string }): string {
  const raw = issue.path
  if (raw === '' || raw === '$') return issue.message
  const normalized = raw.startsWith('$.') ? raw.slice(2) : raw.startsWith('$') ? raw.slice(1) : raw
  if (normalized === fieldPath) return issue.message
  if (normalized.startsWith(`${fieldPath}.`) || normalized.startsWith(`${fieldPath}[`)) {
    return `${normalized.slice(fieldPath.length)}: ${issue.message}`
  }
  return `${normalized}: ${issue.message}`
}

/** 字段值相等判断（默认值可能是数组/对象；用于判断是否仍需「重置为默认值」）。 */
function sameFieldValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!sameFieldValue(left[index], right[index])) return false
    }
    return true
  }
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left as Record<string, unknown>)
    const rightKeys = Object.keys(right as Record<string, unknown>)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false
      if (
        !sameFieldValue(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        )
      ) {
        return false
      }
    }
    return true
  }
  return false
}

// ────────────────────────────── 单个字段 ──────────────────────────────

interface FieldEditorProps {
  readonly providerId: string
  readonly field: SchemaSettingsField
  readonly layer: SchemaSettingsLayer
  readonly layerValues: Readonly<Record<string, unknown>>
  readonly labels: SchemaSettingsLabels
  readonly externalError: string | undefined
  readonly disabled: boolean
  readonly onChange: SchemaSettingsFormProps['onChange']
}

/**
 * 一个字段的编辑控件（带本地草稿/解析错误）。
 *
 * 草稿只在外部显示文本未变化时生效：父组件回传新的层值后，控件自动显示规范化
 * 后的外部值；父组件未回传时，输入内容仍留在草稿里不闪回。
 */
function FieldEditor(props: FieldEditorProps): ReactNode {
  const { providerId, field, layer, labels, externalError, disabled, onChange } = props
  const inputId = useId()
  const [draft, setDraft] = useState<{ readonly external: string; readonly text: string } | undefined>(undefined)
  const [localError, setLocalError] = useState<string | undefined>(undefined)

  // 正在编辑的层的原始值；没有覆盖时显示从下层继承的值（项目 → 全局 → 默认）。
  const layerValue = layer === 'project' ? field.project : field.global
  const inheritedValue =
    layer === 'project' ? (field.global !== undefined ? field.global : field.default) : field.default
  const baseValue = layerValue !== undefined ? layerValue : inheritedValue
  const externalText = fieldInputTextOf(field, baseValue)
  const text = draft !== undefined && draft.external === externalText ? draft.text : externalText
  const kind = schemaSettingsControlKindOf(field)
  const canResetDefault =
    layer === 'project' &&
    field.default !== undefined &&
    onChange !== undefined &&
    !sameFieldValue(baseValue, field.default)

  const commit = (value: unknown): void => {
    const nextLayer = patchSettingsLayer(props.layerValues, field.segments, value)
    onChange?.(providerId, layer, nextLayer)
  }

  const applyRawText = (rawText: string): void => {
    setDraft({ external: externalText, text: rawText })
    const parsed = valueFromInput(field, rawText)
    if (!parsed.ok) {
      setLocalError(parsed.message)
      return
    }
    setLocalError(undefined)
    commit(parsed.value)
  }

  const applyBoolean = (next: boolean): void => {
    setDraft({ external: externalText, text: next ? 'true' : 'false' })
    const parsed = valueFromInput(field, next)
    if (!parsed.ok) {
      setLocalError(parsed.message)
      return
    }
    setLocalError(undefined)
    commit(parsed.value)
  }

  const clearOverride = (): void => {
    setDraft(undefined)
    setLocalError(undefined)
    commit(undefined)
  }

  const resetToDefault = (): void => {
    setDraft(undefined)
    setLocalError(undefined)
    commit(field.default)
  }

  const hasErrors = field.issues.length > 0 || localError !== undefined || externalError !== undefined
  const descriptionId = `${inputId}-description`
  const hintId = `${inputId}-hint`
  const errorsId = `${inputId}-errors`
  const describedByParts: string[] = []
  if (field.description !== undefined) describedByParts.push(descriptionId)
  if (kind === 'textarea') describedByParts.push(hintId)
  if (hasErrors) describedByParts.push(errorsId)
  const describedBy = describedByParts.length === 0 ? undefined : describedByParts.join(' ')
  const ariaInvalid = hasErrors ? true : undefined

  const defaultText = fieldInputTextOf(field, field.default)
  const defaultDisplayText = defaultText === '' && typeof field.default === 'string' ? '""' : defaultText

  const options = field.options ?? []
  const optionTexts = options.map((option) => String(option.value))
  const selectHasCurrent = optionTexts.includes(text)

  return (
    <div
      className={`dsh-wb-schema-field${hasErrors ? ' has-issues' : ''}`}
      data-field-path={field.path}
      data-field-key={field.key}
      data-field-type={field.type}
      data-field-control={kind}
      data-source={field.source}
      data-level={String(field.level)}
      data-required={field.required ? 'true' : 'false'}
      data-inherited={layerValue === undefined ? 'true' : 'false'}
    >
      <div className="dsh-wb-schema-field-head">
        <label className="dsh-wb-schema-field-label" htmlFor={inputId}>
          {field.label}
          {field.required ? (
            <span className="dsh-wb-schema-required-asterisk" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
        <div className="dsh-wb-schema-field-meta">
          <span className={`dsh-wb-schema-source is-${field.source}`} data-source-badge={field.source}>
            <span className="dsh-wb-schema-source-dot" aria-hidden="true" />
            {sourceLabelOf(labels, field.source)}
          </span>
          {field.default !== undefined ? (
            <span className="dsh-wb-schema-default" data-default-value={defaultDisplayText}>
              {labels.defaultLabel}: {defaultDisplayText}
            </span>
          ) : null}
          {field.required ? (
            <span className="dsh-wb-schema-required-tag" data-required-tag="">
              {labels.required}
            </span>
          ) : null}
          <code className="dsh-wb-schema-path" data-field-path-label="">
            {field.path}
          </code>
        </div>
      </div>

      {field.description !== undefined ? (
        <p className="dsh-wb-schema-field-description" id={descriptionId}>
          {field.description}
        </p>
      ) : null}

      <div className="dsh-wb-schema-controls">
        {kind === 'select' ? (
          <select
            id={inputId}
            className="dsh-wb-schema-select"
            data-field-input={field.path}
            value={text}
            disabled={disabled}
            aria-invalid={ariaInvalid}
            aria-describedby={describedBy}
            onChange={(event) => {
              applyRawText(event.target.value)
            }}
          >
            {selectHasCurrent ? null : (
              <option value={text} disabled={text === ''}>
                {text === '' ? labels.unsetOption : text}
              </option>
            )}
            {options.map((option, index) => (
              <option key={`${String(option.value)}-${String(index)}`} value={String(option.value)}>
                {option.label}
              </option>
            ))}
          </select>
        ) : kind === 'checkbox' ? (
          <input
            id={inputId}
            type="checkbox"
            className="dsh-wb-schema-checkbox"
            data-field-input={field.path}
            checked={text === 'true'}
            disabled={disabled}
            aria-invalid={ariaInvalid}
            aria-describedby={describedBy}
            onChange={(event) => {
              applyBoolean(event.target.checked)
            }}
          />
        ) : kind === 'textarea' ? (
          <textarea
            id={inputId}
            className="dsh-wb-schema-textarea"
            data-field-input={field.path}
            rows={3}
            value={text}
            spellCheck={false}
            disabled={disabled}
            aria-invalid={ariaInvalid}
            aria-describedby={describedBy}
            onChange={(event) => {
              applyRawText(event.target.value)
            }}
          />
        ) : (
          <input
            id={inputId}
            type="text"
            className={kind === 'number' ? 'dsh-wb-schema-input is-number' : 'dsh-wb-schema-input'}
            data-field-input={field.path}
            inputMode={kind === 'number' ? 'decimal' : undefined}
            value={text}
            spellCheck={false}
            disabled={disabled}
            aria-invalid={ariaInvalid}
            aria-describedby={describedBy}
            onChange={(event) => {
              applyRawText(event.target.value)
            }}
          />
        )}
        {layerValue !== undefined && onChange !== undefined ? (
          <button
            type="button"
            className="dsh-wb-schema-reset"
            data-action="clear-override"
            data-field-reset={field.path}
            disabled={disabled}
            onClick={clearOverride}
          >
            {labels.reset}
          </button>
        ) : null}
        {canResetDefault ? (
          <button
            type="button"
            className="dsh-wb-schema-reset"
            data-action="reset-default"
            data-field-reset-default={field.path}
            disabled={disabled}
            onClick={resetToDefault}
          >
            {labels.resetDefault}
          </button>
        ) : null}
      </div>

      {kind === 'textarea' ? (
        <p className="dsh-wb-schema-hint" id={hintId}>
          {labels.arrayHint}
        </p>
      ) : null}

      {hasErrors ? (
        <div className="dsh-wb-schema-errors" id={errorsId}>
          {externalError !== undefined ? (
            <p className="dsh-wb-schema-error" role="alert" data-field-external-error={field.path}>
              {externalError}
            </p>
          ) : null}
          {localError !== undefined ? (
            <p className="dsh-wb-schema-error" role="alert" data-parse-error={field.path}>
              {localError}
            </p>
          ) : null}
          {field.issues.map((issue, index) => (
            <p
              key={`${issue.path}-${String(index)}`}
              className="dsh-wb-schema-error"
              role="alert"
              data-field-issue-path={issue.path}
            >
              {fieldIssueText(field.path, issue)}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  )
}

// ────────────────────────────── Provider 节 ──────────────────────────────

interface ProviderSectionProps {
  readonly input: ProviderSchemaSettingsInput
  readonly layer: SchemaSettingsLayer
  readonly labels: SchemaSettingsLabels
  readonly saving: boolean
  readonly errors: Readonly<Record<string, string>> | undefined
  readonly onChange: SchemaSettingsFormProps['onChange']
  /** 是否渲染 provider 名称与描述（嵌在服务卡片里时卡头已展示）。 */
  readonly showProviderHeader: boolean
}

/** 一个 provider 的设置节（解析模型 → 标题/问题汇总 → 字段列表）。 */
function ProviderSection(props: ProviderSectionProps): ReactNode {
  const { input, layer, labels, saving, errors, onChange, showProviderHeader } = props
  const model: SchemaSettingsProviderModel = buildProviderSettingsModel(input)
  const layerValues: Readonly<Record<string, unknown>> = layer === 'project' ? (input.project ?? {}) : (input.global ?? {})
  const providerError = errors?.[input.providerId]

  return (
    <section className="dsh-wb-schema-provider" data-provider-id={input.providerId} data-layer={layer}>
      {showProviderHeader ? (
        <header className="dsh-wb-schema-provider-head">
          <h3 className="dsh-wb-schema-provider-title">{model.name}</h3>
          {model.description !== undefined && model.description !== '' ? (
            <p className="dsh-wb-schema-provider-description">{model.description}</p>
          ) : null}
        </header>
      ) : null}

      {providerError !== undefined ? (
        <p className="dsh-wb-schema-error" role="alert" data-provider-error={input.providerId}>
          {providerError}
        </p>
      ) : null}

      {model.schemaIssues.length > 0 ? (
        <div className="dsh-wb-schema-banner is-warn" role="alert" data-schema-issues="">
          <p className="dsh-wb-schema-banner-title">{labels.invalidSchema}</p>
          <ul className="dsh-wb-schema-issue-list">
            {model.schemaIssues.map((issue, index) => (
              <li key={`${issue.path}-${String(index)}`} data-schema-issue-path={issue.path}>
                {issueSummaryText(issue)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {model.issues.length > 0 ? (
        <div className="dsh-wb-schema-banner is-error" role="alert" data-issues="">
          <p className="dsh-wb-schema-banner-title">{labels.issues}</p>
          <ul className="dsh-wb-schema-issue-list">
            {model.issues.map((issue, index) => (
              <li key={`${issue.path}-${String(index)}`} data-issue-path={issue.path}>
                {issueSummaryText(issue)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {model.fields.length === 0 ? (
        <p className="dsh-wb-schema-no-fields" data-no-fields="">
          {labels.noFields}
        </p>
      ) : (
        <div className="dsh-wb-schema-fields">
          {model.fields.map((field) => (
            <FieldEditor
              key={`${layer}:${field.path}`}
              providerId={input.providerId}
              field={field}
              layer={layer}
              layerValues={layerValues}
              labels={labels}
              externalError={errors?.[schemaSettingsErrorKeyOf(input.providerId, field.path)]}
              disabled={saving}
              onChange={onChange}
            />
          ))}
        </div>
      )}
    </section>
  )
}

// ────────────────────────────── 表单 / 面板 ──────────────────────────────

/** 编辑作用域：用户全局设置或工作区项目设置。 */
export type SchemaSettingsLayer = 'global' | 'project'

/** 通用 Provider 设置表单的 props。 */
export interface SchemaSettingsFormProps {
  /** 每个 provider 的身份、Schema 与两层原始值（全部来自宿主）。 */
  readonly providers: readonly ProviderSchemaSettingsInput[]
  /** 受控编辑作用域；省略时组件内部维护（初始 `global`）。 */
  readonly layer?: SchemaSettingsLayer | undefined
  /** 用户切换作用域时回调；受控模式下父组件需更新 `layer`。 */
  readonly onLayerChange?: ((layer: SchemaSettingsLayer) => void) | undefined
  /**
   * 字段值变化回调：`values` 是被编辑层（`layer`）新原始值对象。
   * 父组件保存后应把新的 `provider.global` / `provider.project` 回传。
   */
  readonly onChange?:
    | ((providerId: string, layer: SchemaSettingsLayer, values: Readonly<Record<string, unknown>>) => void)
    | undefined
  /** 保存中：禁用所有控件/按钮并显示保存提示。 */
  readonly saving?: boolean | undefined
  /**
   * 外部错误：键 = `providerId`（provider 级）或
   * `schemaSettingsErrorKeyOf(providerId, fieldPath)`（字段级）。
   */
  readonly errors?: Readonly<Record<string, string>> | undefined
  /** 覆盖默认中文文案（可只传需要的键）。 */
  readonly labels?: Partial<SchemaSettingsLabels> | undefined
  /**
   * 是否显示全局/项目切换。默认：传了 `onLayerChange` 或 `layer` 未受控时显示；
   * 传 `false` 可隐藏（例如页面本身已有作用域切换）。
   */
  readonly showLayerSwitch?: boolean | undefined
  /**
   * 是否显示「保存中…」提示。默认 true；父组件已在页面顶部显示保存态时可传 false
   * 避免每个分组表单各重复一条。
   */
  readonly showSavingStatus?: boolean | undefined
  /**
   * 是否显示每个 provider 的名称与描述。默认 true；嵌在已经有卡片标题的语言服务页里
   * 可传 false，避免同一个服务名出现两次。
   */
  readonly showProviderHeader?: boolean | undefined
}

/**
 * 通用 Provider 设置表单（每个 provider 一节；字段由 Schema 扁平化驱动）。
 *
 * 纯受控 + 本地草稿：不写盘、不调远端，只通过 `onChange` 上报新的层原始值。
 *
 * @param props - 见 {@link SchemaSettingsFormProps}。
 * @returns 表单视图。
 */
export function SchemaSettingsForm(props: SchemaSettingsFormProps): ReactNode {
  const { providers, errors, onChange } = props
  const saving = props.saving === true
  const labels = resolveLabels(props.labels)
  const controlledLayer = props.layer
  const [internalLayer, setInternalLayer] = useState<SchemaSettingsLayer>('global')
  const activeLayer = controlledLayer ?? internalLayer
  const showLayerSwitch =
    props.showLayerSwitch ?? (props.onLayerChange !== undefined || controlledLayer === undefined)
  const showSavingStatus = props.showSavingStatus !== false
  const showProviderHeader = props.showProviderHeader !== false
  const layerSwitchLocked = controlledLayer !== undefined && props.onLayerChange === undefined

  const selectLayer = (next: SchemaSettingsLayer): void => {
    if (next === activeLayer || saving) return
    if (controlledLayer === undefined) setInternalLayer(next)
    props.onLayerChange?.(next)
  }

  return (
    <div
      className="dsh-wb-schema-settings"
      data-schema-settings=""
      data-layer={activeLayer}
      aria-busy={saving ? true : undefined}
    >
      <style>{SCHEMA_SETTINGS_CSS}</style>
      {showLayerSwitch && providers.length > 0 ? (
        <div className="dsh-wb-schema-topbar">
          <div className="dsh-wb-schema-layer-switch" role="group" aria-label={labels.layerSwitcher}>
            <button
              type="button"
              className="dsh-wb-schema-layer-btn"
              data-layer-switch="global"
              aria-pressed={activeLayer === 'global'}
              disabled={saving || layerSwitchLocked}
              onClick={() => {
                selectLayer('global')
              }}
            >
              {labels.layerGlobal}
            </button>
            <button
              type="button"
              className="dsh-wb-schema-layer-btn"
              data-layer-switch="project"
              aria-pressed={activeLayer === 'project'}
              disabled={saving || layerSwitchLocked}
              onClick={() => {
                selectLayer('project')
              }}
            >
              {labels.layerProject}
            </button>
          </div>
          {saving && showSavingStatus ? (
            <p className="dsh-wb-schema-saving" role="status" data-saving="">
              {labels.saving}
            </p>
          ) : null}
        </div>
      ) : saving && showSavingStatus ? (
        <p className="dsh-wb-schema-saving" role="status" data-saving="">
          {labels.saving}
        </p>
      ) : null}

      {providers.length === 0 ? (
        <p className="dsh-wb-schema-empty" data-empty="">
          {labels.empty}
        </p>
      ) : (
        providers.map((input, index) => (
          <ProviderSection
            key={`${input.providerId}:${String(index)}`}
            input={input}
            layer={activeLayer}
            labels={labels}
            saving={saving}
            errors={errors}
            onChange={onChange}
            showProviderHeader={showProviderHeader}
          />
        ))
      )}
    </div>
  )
}

/** `SchemaSettingsPanel` 的 props：表单 props + 可选面板标题/说明。 */
export interface SchemaSettingsPanelProps extends SchemaSettingsFormProps {
  /** 面板标题（`<h2>`）；省略时不渲染标题。 */
  readonly title?: string | undefined
  /** 面板说明；省略时不渲染。 */
  readonly description?: string | undefined
}

/**
 * 面板外壳：可选标题/说明 + {@link SchemaSettingsForm}。
 *
 * 设置页 / 项目覆盖弹窗可直接把本组件作为正文嵌入（接线见文件头）。
 *
 * @param props - 表单 props + 标题/说明。
 * @returns 面板视图。
 */
export function SchemaSettingsPanel(props: SchemaSettingsPanelProps): ReactNode {
  const { title, description, ...formProps } = props
  return (
    <section className="dsh-wb-schema-panel" data-schema-settings-panel="" aria-label={title}>
      {title !== undefined && title !== '' ? <h2 className="dsh-wb-schema-panel-title">{title}</h2> : null}
      {description !== undefined && description !== '' ? (
        <p className="dsh-wb-schema-panel-description">{description}</p>
      ) : null}
      <SchemaSettingsForm {...formProps} />
    </section>
  )
}
