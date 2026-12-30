/**
 * 通用运行配置编辑器：字段、顺序、控件与条件全部来自宿主投影的
 * `RunConfigEditorView`。这里不认识 npm、Java、Python 等模板 id，也不推导
 * 工具链；新增语言只需要模板声明，不需要改这个文件。
 */
import { useState, type FormEvent, type ReactNode } from 'react'
import type {
  LaunchConfig,
  RunConfigEditorView,
  RunConfigFieldView,
  WorkspaceToolchainsView,
} from '../launch/contract.js'
import { hasAdvancedValues, isFieldVisible, type RunConfigDraft, type RunConfigEnvRow } from './run-config-form.js'
import { runToolchainDisplayOf } from './run-toolchain-display.js'
import { localized, t } from './locale/index.js'

/** 平台 Modal 的最小可注入契约（纯视图不直接依赖平台组件，SSR 可替换为测试壳）。 */
export interface RunConfigModalContract {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly closeLabel: string
  readonly className?: string
  readonly contentClassName?: string
  readonly footer?: ReactNode
  readonly children?: ReactNode
}

/** 与平台 `Modal` 同形的组件签名。 */
export type RunConfigModalComponent = (props: RunConfigModalContract) => ReactNode

/** 通用编辑器 props。 */
export interface RunConfigEditorProps {
  readonly draft: RunConfigDraft
  readonly view: RunConfigEditorView
  /** 模板展示名（插件提供）。 */
  readonly templateLabel: string
  /** 编辑已有配置时的原配置（新建 / 复制也用来展示当前命令）。 */
  readonly base?: LaunchConfig
  readonly toolchains?: WorkspaceToolchainsView
  /** 平台 Modal（由适配层注入；纯视图自身不画遮罩）。 */
  readonly modal: RunConfigModalComponent
  readonly onChange: (next: RunConfigDraft) => void
  readonly onCancel: () => void
  readonly onSave: () => void
  readonly busy: boolean
  /** 校验 / 保存失败原因，显示在字段下方、操作栏上方。 */
  readonly error?: string
}

const ADD_VARIABLE = { zh: '添加变量', en: 'Add variable' } as const
const VARIABLE_NAME = { zh: '变量名', en: 'Variable' } as const
const VARIABLE_VALUE = { zh: '值', en: 'Value' } as const
const REMOVE_VARIABLE = { zh: '移除变量', en: 'Remove variable' } as const
const EXPECTED_PORT = { zh: '预计端口', en: 'Expected port' } as const
const EXPECTED_PORT_HINT = { zh: '例如 5173', en: 'e.g. 5173' } as const
const SAVING = { zh: '保存中…', en: 'Saving…' } as const
const ON = { zh: '开启', en: 'On' } as const
const OFF = { zh: '关闭', en: 'Off' } as const
const CLOSE = { zh: '关闭', en: 'Close' } as const
const DEFAULT_NAME = { zh: '新配置', en: 'New configuration' } as const

/**
 * 文本类控件的当前值。option 字段未触碰时用控件默认值，不写回草稿。
 * @param draft - 草稿。
 * @param field - 字段。
 * @returns 文本值。
 */
function textValueOf(draft: RunConfigDraft, field: RunConfigFieldView): string {
  const binding = field.binding
  if (binding.source === 'option') {
    if (Object.hasOwn(draft.options, binding.key)) return draft.options[binding.key] ?? ''
    if (field.control === 'toggle') return 'false'
    if (field.control === 'select') return field.options?.[0]?.value ?? ''
    return ''
  }
  switch (binding.key) {
    case 'name':
      return draft.name
    case 'cwd':
      return draft.cwd
    case 'argv':
      return draft.argv
    case 'programArgs':
      return draft.programArgs
    case 'vmArgs':
      return draft.vmArgs
    case 'fallback':
      return draft.fallback ? 'fallback' : 'default'
    case 'devStrategy':
      return draft.devStrategy
    case 'autoHotReload':
      return draft.autoHotReload ? 'true' : 'false'
    default:
      return ''
  }
}

/**
 * 写入文本类字段。
 * @param draft - 当前草稿。
 * @param field - 字段。
 * @param value - 新文本值。
 * @returns 新草稿。
 */
function withTextValue(draft: RunConfigDraft, field: RunConfigFieldView, value: string): RunConfigDraft {
  const binding = field.binding
  if (binding.source === 'option') return { ...draft, options: { ...draft.options, [binding.key]: value } }
  switch (binding.key) {
    case 'name':
      return { ...draft, name: value }
    case 'cwd':
      return { ...draft, cwd: value }
    case 'argv':
      return { ...draft, argv: value }
    case 'programArgs':
      return { ...draft, programArgs: value }
    case 'vmArgs':
      return { ...draft, vmArgs: value }
    case 'fallback':
      return { ...draft, fallback: value === 'fallback' }
    case 'devStrategy':
      return { ...draft, devStrategy: value === 'jbr' || value === 'jrebel' ? value : '' }
    case 'autoHotReload':
      return { ...draft, autoHotReload: value === 'true' }
    default:
      return draft
  }
}

/** 下拉壳：统一原生 select 的外观与键盘行为。 */
function SelectShell({
  id,
  ariaLabel,
  value,
  onChange,
  children,
}: {
  readonly id?: string
  readonly ariaLabel?: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <span className="dsh-runs-cfg-select-wrap">
      <select
        {...(id === undefined ? {} : { id })}
        {...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel })}
        className="dsh-runs-cfg-select"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
      <span className="dsh-runs-cfg-select-caret" aria-hidden="true" />
    </span>
  )
}

/**
 * 通用运行配置编辑器。
 * @param props - 见 {@link RunConfigEditorProps}。
 * @returns 节点。
 */
export function RunConfigEditor({
  draft,
  view,
  templateLabel,
  base,
  toolchains,
  modal,
  onChange,
  onCancel,
  onSave,
  busy,
  error,
}: RunConfigEditorProps): ReactNode {
  const initialAdvanced = hasAdvancedValues(view, draft)
  const [showAdvanced, setShowAdvanced] = useState(initialAdvanced)
  const visible = view.fields.filter((field) => isFieldVisible(field, draft))
  const basic = visible.filter((field) => field.section === 'basic')
  const advanced = visible.filter((field) => field.section === 'advanced')
  const configTitle = draft.name.trim() === '' ? (base?.name ?? localized(DEFAULT_NAME)) : draft.name.trim()
  const modalTitle = draft.id === '' ? t('rc.newConfig') : t('rc.editTitle')
  const hasCommandField = visible.some((field) => field.id === 'command')
  const prefix = `dsh-runs-field-${draft.id === '' ? 'new' : draft.id}`
  const formId = `${prefix}-form`

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!busy) onSave()
  }
  const close = (): void => {
    if (!busy) onCancel()
  }

  const renderControl = (field: RunConfigFieldView): ReactNode => {
    const id = `${prefix}-${field.id}`
    if (field.control === 'portPolicy') {
      return (
        <>
          <div className="dsh-runs-cfg-port-row">
            <SelectShell
              ariaLabel={localized({ zh: '端口识别方式', en: 'Port detection' })}
              value={draft.portMode}
              onChange={(value) => onChange({ ...draft, portMode: value === 'off' ? 'off' : 'auto' })}
            >
              <option value="auto">{t('rc.portAuto')}</option>
              <option value="off">{t('rc.portOff')}</option>
            </SelectShell>
            <input
              id={id}
              className="dsh-runs-cfg-input dsh-runs-cfg-input-port"
              inputMode="numeric"
              aria-label={localized(EXPECTED_PORT)}
              placeholder={localized(EXPECTED_PORT_HINT)}
              value={draft.portExpected}
              disabled={draft.portMode === 'off'}
              onChange={(event) => onChange({ ...draft, portExpected: event.target.value })}
            />
          </div>
        </>
      )
    }
    if (field.control === 'toolchain') {
      const info = view.toolchain
      if (info === undefined || field.binding.source !== 'config' || field.binding.key !== 'toolchain') return null
      const entries = (toolchains?.entries ?? []).filter((entry) => entry.kind === info.kind)
      const selectedMissing = draft.toolchainId !== '' && !entries.some((entry) => entry.id === draft.toolchainId)
      const hint = runToolchainDisplayOf(view, toolchains, draft.toolchainId)
      return (
        <>
          <SelectShell id={id} value={draft.toolchainId} onChange={(value) => onChange({ ...draft, toolchainId: value })}>
            <option value="">{t('rc.toolchainInherit')}</option>
            {selectedMissing ? (
              <option value={draft.toolchainId}>{t('rc.toolchainMissing', { p1: draft.toolchainId })}</option>
            ) : null}
            {entries.map((entry) => (
              <option key={entry.id} value={entry.id} title={entry.path}>
                {`${info.label}${entry.version === undefined || entry.version === '' ? '' : ` ${entry.version}`} — ${entry.path}`}
              </option>
            ))}
          </SelectShell>
          {hint === undefined ? null : (
            <span className={`dsh-runs-cfg-hint${hint.warning ? ' is-warning' : ''}`}>{hint.text}</span>
          )}
        </>
      )
    }
    if (field.control === 'keyValue') {
      if (field.binding.source !== 'config' || field.binding.key !== 'env') return null
      const updateRow = (index: number, patch: Partial<RunConfigEnvRow>): void => {
        onChange({ ...draft, env: draft.env.map((row, at) => (at === index ? { ...row, ...patch } : row)) })
      }
      return (
        <div className="dsh-runs-cfg-env">
          {draft.env.map((row, index) => (
            <div className="dsh-runs-cfg-env-row" key={index}>
              <input
                className="dsh-runs-cfg-input dsh-runs-cfg-env-key"
                spellCheck={false}
                autoComplete="off"
                aria-label={`${localized(VARIABLE_NAME)} ${String(index + 1)}`}
                placeholder={localized(VARIABLE_NAME)}
                value={row.key}
                onChange={(event) => updateRow(index, { key: event.target.value })}
              />
              <input
                className="dsh-runs-cfg-input dsh-runs-cfg-env-value"
                spellCheck={false}
                autoComplete="off"
                aria-label={`${localized(VARIABLE_VALUE)} ${String(index + 1)}`}
                placeholder={localized(VARIABLE_VALUE)}
                value={row.value}
                onChange={(event) => updateRow(index, { value: event.target.value })}
              />
              <button
                type="button"
                className="dsh-runs-cfg-env-remove"
                title={localized(REMOVE_VARIABLE)}
                aria-label={`${localized(REMOVE_VARIABLE)} ${String(index + 1)}`}
                onClick={() => onChange({ ...draft, env: draft.env.filter((_, at) => at !== index) })}
              >
                <span className="dsh-runs-cfg-env-remove-glyph" aria-hidden="true">
                  ×
                </span>
              </button>
            </div>
          ))}
          <button
            type="button"
            className="dsh-runs-cfg-env-add"
            onClick={() => onChange({ ...draft, env: [...draft.env, { key: '', value: '' }] })}
          >
            <span aria-hidden="true">+</span>
            {localized(ADD_VARIABLE)}
          </button>
        </div>
      )
    }

    const value = textValueOf(draft, field)
    if (field.control === 'select') {
      return (
        <SelectShell id={id} value={value} onChange={(next) => onChange(withTextValue(draft, field, next))}>
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {localized(option.label)}
            </option>
          ))}
        </SelectShell>
      )
    }
    if (field.control === 'toggle') {
      const on = value === 'true'
      return (
        <button
          type="button"
          id={id}
          role="switch"
          aria-checked={on}
          className={`dsh-runs-cfg-toggle${on ? ' is-on' : ''}`}
          onClick={() => onChange(withTextValue(draft, field, on ? 'false' : 'true'))}
        >
          <span className="dsh-runs-cfg-toggle-knob" aria-hidden="true" />
          <span>{localized(on ? ON : OFF)}</span>
        </button>
      )
    }
    if (field.control === 'textarea') {
      return (
        <textarea
          id={id}
          className="dsh-runs-cfg-area"
          value={value}
          spellCheck={false}
          placeholder={field.placeholder === undefined ? undefined : localized(field.placeholder)}
          onChange={(event) => onChange(withTextValue(draft, field, event.target.value))}
        />
      )
    }
    return (
      <input
        id={id}
        className={`dsh-runs-cfg-input${field.control === 'tokens' ? ' is-mono' : ''}${field.control === 'number' ? ' is-number' : ''}`}
        {...(field.control === 'number' ? { inputMode: 'decimal' as const } : {})}
        value={value}
        spellCheck={false}
        autoComplete="off"
        {...(field.id === 'name' && field.binding.source === 'config' && field.binding.key === 'name'
          ? { 'data-modal-autofocus': true }
          : {})}
        placeholder={field.placeholder === undefined ? undefined : localized(field.placeholder)}
        onChange={(event) => onChange(withTextValue(draft, field, event.target.value))}
      />
    )
  }

  const renderField = (field: RunConfigFieldView): ReactNode => {
    const id = `${prefix}-${field.id}`
    const label = localized(field.label)
    const group = field.control === 'keyValue'
    return (
      <div
        className="dsh-runs-cfg-field"
        data-runs-config-field={field.id}
        key={field.id}
        {...(group ? { role: 'group', 'aria-labelledby': `${id}-label` } : {})}
      >
        {group ? (
          <span className="dsh-runs-cfg-label" id={`${id}-label`}>
            {label}
          </span>
        ) : (
          <label className="dsh-runs-cfg-label" htmlFor={id}>
            {label}
          </label>
        )}
        {renderControl(field)}
        {field.hint === undefined ? null : <span className="dsh-runs-cfg-hint">{localized(field.hint)}</span>}
      </div>
    )
  }

  return modal({
    open: true,
    onClose: close,
    title: modalTitle,
    closeLabel: localized(CLOSE),
    className: 'dsh-runs-config-modal',
    contentClassName: 'dsh-runs-config-modal-content',
    footer: (
      <>
        <button type="button" className="dsh-runs-cfg-secondary" disabled={busy} onClick={close}>
          {t('rc.cancel')}
        </button>
        <button type="submit" form={formId} className="dsh-runs-cfg-primary" disabled={busy}>
          {busy ? localized(SAVING) : t('rc.save')}
        </button>
      </>
    ),
    children: (
      <div className="dsh-runs-cfg-editor" data-runs-config-editor={draft.kind}>
        <header className="dsh-runs-cfg-editor-head">
          <div className="dsh-runs-cfg-editor-heading">
            <div className="dsh-runs-cfg-editor-title" title={configTitle}>
              {configTitle}
            </div>
            <span className="dsh-runs-cfg-chip">{templateLabel}</span>
          </div>
          {hasCommandField || base === undefined || base.run.display.trim() === '' ? null : (
            <div className="dsh-runs-cfg-editor-current">
              <span>{t('rc.currentCommand')}</span>
              <code title={base.run.display}>{base.run.display}</code>
            </div>
          )}
        </header>

        <form id={formId} className="dsh-runs-cfg-form" onSubmit={submit} noValidate>
          <div className="dsh-runs-cfg-fields">{basic.map(renderField)}</div>

          {advanced.length === 0 ? null : (
            <>
              <button
                type="button"
                className="dsh-runs-cfg-more"
                aria-expanded={showAdvanced}
                aria-controls={`${prefix}-advanced`}
                onClick={() => setShowAdvanced((open) => !open)}
              >
                <span className={`dsh-runs-cfg-more-caret${showAdvanced ? ' is-open' : ''}`} aria-hidden="true" />
                <span>{showAdvanced ? t('rc.lessOptions') : t('rc.moreOptions')}</span>
              </button>
              {showAdvanced ? (
                <div className="dsh-runs-cfg-fields dsh-runs-cfg-advanced" id={`${prefix}-advanced`}>
                  {advanced.map(renderField)}
                </div>
              ) : null}
            </>
          )}

          {error === undefined || error === '' ? null : (
            <p className="dsh-runs-cfg-form-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </div>
    ),
  })
}
