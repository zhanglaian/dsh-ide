/**
 * 项目配置弹窗：项目作用域的 IDE 配置。
 *
 * - 工具链按 IDE 域分组，一行只表达一个来源：项目覆盖 / 继承全局 / 项目自带
 *   wrapper / 未配置；项目覆盖无效时就地报错，不静默退回全局；
 * - 项目页只写当前工作区的覆盖与通用项目设置。下载、安装和全局默认值属于
 *   IDE 配置（全局），这里只提供跳转；
 * - `ProjectConfigDialogView` 是纯渲染（平台 Modal 经 props 注入，SSR 可直接摆
 *   各中间态）；取数、保存、重读工作区解析和跨作用域导航都在容器里。
 *
 * 遮罩 / portal / 焦点循环由平台 `Modal` 负责；草稿统一由底栏「应用 / 确定」
 * 提交，保存中不可关窗，未保存关闭先确认。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { IconWarningOutlineMedium, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ProjectConfigGroup } from './types.js'
import { NS, t, tOptional } from '../locale/index.js'
import { IconCloseOutline16, IconFolderOutline16 } from '../icons.js'
import {
  addEnvRow,
  closeDecision,
  configGroupIds,
  draftOf,
  draftSignature,
  draftToValues,
  envRowsOf,
  invalidToolchainFieldsOf,
  nextGroupIndex,
  patchEnvRow,
  projectToolchainRowsOf,
  removeEnvRow,
  toolchainFieldsOf,
  type ConfigGroupId,
  type EnvRow,
  type ProjectConfigDiagnostic,
  type ProjectConfigDraft,
  type ProjectConfigGlobalCatalogLike,
  type ProjectConfigValues,
  type ProjectToolchainOrigin,
  type ProjectToolchainRowModel,
  type ToolchainField,
  type WorkspaceToolchainsView,
} from './model.js'
import { loadProjectConfig, loadProjectConfigGlobals, saveProjectConfig } from './remote.js'
import { requestDirectoryPick } from './directory-dialog.js'
import { projectConfigGroups } from './groups.js'
import { projectConfigRuntime } from './open-service.js'
import { closeProjectConfig, projectConfigSnapshot, subscribeProjectConfig, type ProjectConfigTarget } from './store.js'

/** 工具链字段的显示名（品牌名不翻译；语言插件声明的字段按字典键兜底）。 */
const TOOLCHAIN_LABEL: Readonly<Record<ToolchainField, string>> = {
  jdk: 'JDK',
  maven: 'Maven',
  gradle: 'Gradle',
  node: 'Node.js',
  python: 'Python',
}

/** 工具链在项目里承担的职责（不参与解析，只帮用户认出该改哪一行）。 */
const TOOLCHAIN_ROLE_KEY = {
  jdk: 'projectConfig.toolchain.role.jdk',
  maven: 'projectConfig.toolchain.role.maven',
  gradle: 'projectConfig.toolchain.role.gradle',
  node: 'projectConfig.toolchain.role.node',
  python: 'projectConfig.toolchain.role.python',
} as const

/**
 * 工具链字段显示名：品牌名 → 字典键（`projectConfig.toolchain.<field>`）→ 原始 id。
 * @param field - 字段 id。
 * @returns 显示名。
 */
function toolchainLabelOf(field: ToolchainField): string {
  return TOOLCHAIN_LABEL[field] ?? tOptional(`projectConfig.toolchain.${field}`) ?? field
}

/**
 * 工具链职责的本地化文案（未知 kind 不编造职责）。
 * @param field - 字段 id。
 * @returns 职责或 undefined。
 */
function toolchainRoleOf(field: ToolchainField): string | undefined {
  const key = TOOLCHAIN_ROLE_KEY[field as keyof typeof TOOLCHAIN_ROLE_KEY]
  return key === undefined ? undefined : t(key)
}

/**
 * 把一个值拆成适合行内展示的路径：保留开头和结尾，中间省略。
 *
 * 路径关键信息往往在两端（发行版目录、`Contents/Home` / `bin/java`）；只靠 CSS
 * 尾部截断会把版本和入口一起藏掉。完整值仍在 title 与输入框里。
 * @param raw - 原始路径或命令。
 * @param max - 最大字符数。
 * @returns 展示用字符串。
 */
export function compactToolchainValue(raw: string, max = 62): string {
  const value = raw.trim()
  if (value.length <= max) return value
  const tail = Math.max(24, Math.floor((max - 1) * 0.56))
  const head = Math.max(12, max - 1 - tail)
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

/** 状态徽标文案键。 */
const ORIGIN_BADGE_KEY = {
  project: 'projectConfig.source.project',
  inherited: 'projectConfig.source.inherited',
  workspace: 'projectConfig.source.workspace',
  missing: 'projectConfig.source.missing',
} as const satisfies Record<ProjectToolchainOrigin, string>

/** 状态徽标的语义色调（CSS 只管颜色，文字始终存在）。 */
const ORIGIN_TONE: Readonly<Record<ProjectToolchainOrigin, string>> = {
  project: 'is-project',
  inherited: 'is-inherited',
  workspace: 'is-workspace',
  missing: 'is-missing',
}

/** 平台 Modal 的**契约子集**（视图只依赖这些；生产默认 `PlatformModal`）。 */
export interface ProjectConfigModalContract {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly closeLabel: string
  readonly className: string
  readonly children: ReactNode
}

/** 假 Modal 的注入形态（SSR 测试用；见文件头）。 */
export type ProjectConfigModalComponent = (props: ProjectConfigModalContract) => ReactNode

/** 生产用平台 Modal：portal 到 body + 框架级遮罩 + Esc/Tab/焦点归还（headless：卡内布局自绘）。 */
const PlatformModal: ProjectConfigModalComponent = (props) => (
  <Modal open={props.open} onClose={props.onClose} title={props.title} className={props.className} headless>
    {props.children}
  </Modal>
)

/** 一个左侧分组在视图里的样子。 */
export interface DialogNavItem {
  readonly id: ConfigGroupId
  readonly label: string
}

/** 工具链候选的加载状态（loading / ready / error 三档都要有可读文案）。 */
/** 纯渲染组件的 props（容器算好后传入；测试直接摆）。 */
export interface ProjectConfigDialogViewProps {
  readonly title: string
  /** 工作区路径（头部副标题；完整路径，空间不足时省略）。 */
  readonly subtitle: string
  /**
   * 管理全局配置：跳到新的「IDE 配置」页对应域。省略 = 当前宿主没有导航服务，
   * 不渲染入口（不制造点了没反应的按钮）。
   */
  readonly onOpenEnvironmentSettings?: ((domainId?: string) => void) | undefined
  readonly navItems: readonly DialogNavItem[]
  readonly activeGroup: ConfigGroupId
  readonly onSelectGroup: (id: ConfigGroupId) => void
  readonly onGroupKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
  readonly toolchainFields: readonly ToolchainField[]
  /**
   * 运行环境状态行（由容器用 `projectToolchainRowsOf` 从草稿、全局目录、真实解析
   * 与宿主诊断算出）。每行只表达一个来源：项目覆盖 / 继承全局 / 项目自带 / 缺失。
   */
  readonly toolchainRows?: readonly ProjectToolchainRowModel[] | undefined
  /** 初始展开编辑器的字段（仅用于静态预览 / SSR 中间态；正常打开都是摘要态）。 */
  readonly initialEditingFields?: readonly ToolchainField[] | undefined
  readonly draft: ProjectConfigDraft
  readonly onChange: (next: ProjectConfigDraft) => void
  /** 不属于具体工具链行的项目配置问题（坏 JSON、未知坏字段等）。 */
  readonly diagnostics: readonly string[]
  readonly busy: boolean
  readonly dirty: boolean
  /** 已弹出「放弃改动？」确认。 */
  readonly confirmingDiscard: boolean
  /** 加载中（远端还没回来；表单禁用）。 */
  readonly loading: boolean
  readonly error?: string | undefined
  readonly notice?: string | undefined
  readonly onRequestClose: () => void
  readonly onApply: () => void
  readonly onOk: () => void
  /** 工具链分组：浏览目录（平台选择器；不可用时给可读提示）。 */
  readonly onBrowse: (field: ToolchainField) => void
  readonly onConfirmDiscard: () => void
  readonly onKeepEditing: () => void
  /** Modal 注入点（省略 = 平台 Modal；测试传假实现）。 */
  readonly modal?: ProjectConfigModalComponent | undefined
}

/**
 * 分组 navigator（`role="tablist"`，IDEA Settings 左侧列表语义）。
 * @param props - 见 {@link ProjectConfigDialogViewProps}。
 * @returns 左侧列表。
 */
function GroupNav(props: ProjectConfigDialogViewProps): ReactNode {
  const { navItems, activeGroup, onSelectGroup, onGroupKeyDown } = props
  return (
    <div className="dsh-project-config-nav" role="tablist" aria-orientation="vertical" aria-label={t('projectConfig.groups')}>
      {navItems.map((item, index) => {
        const active = item.id === activeGroup
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`dsh-project-config-tab-${item.id}`}
            aria-selected={active}
            aria-controls="dsh-project-config-panel"
            tabIndex={active ? 0 : -1}
            className={active ? 'dsh-project-config-nav-item is-active' : 'dsh-project-config-nav-item'}
            data-group={item.id}
            onClick={() => onSelectGroup(item.id)}
            onKeyDown={(event) => onGroupKeyDown(event, index)}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * 一个运行环境字段的状态行。
 *
 * 静止时只回答「现在用什么、来自哪一层」，包括已保存的项目覆盖也只显示一条
 * 摘要；点「更改 / 覆盖…」后才展开独占整行的输入。来源来自真实解析（wrapper
 * 标记 / 生效条目），不再由前端拿空字符串和全局第一字段猜继承。
 * @param props - 行模型 + 视图回调。
 * @returns 一行运行环境设置。
 */
function ToolchainRowView({
  row,
  index,
  props,
  editing,
  onReveal,
  onDone,
  onCancelEdit,
  onClear,
}: {
  readonly row: ProjectToolchainRowModel
  readonly index: number
  readonly props: ProjectConfigDialogViewProps
  readonly editing: boolean
  readonly onReveal: () => void
  readonly onDone: () => void
  readonly onCancelEdit: () => void
  readonly onClear: () => void
}): ReactNode {
  const { draft, onChange } = props
  const field = row.field
  const label = toolchainLabelOf(field)
  const role = toolchainRoleOf(field)
  const isProject = row.origin === 'project'
  const invalid = row.invalid
  const badgeText = invalid
    ? t('projectConfig.source.invalid')
    : t(ORIGIN_BADGE_KEY[row.origin])
  const badgeTone = invalid ? 'is-invalid' : ORIGIN_TONE[row.origin]
  const inputId = `dsh-project-config-toolchain-${field}`
  const errorId = `${inputId}-error`
  const errorText = invalid
    ? t('projectConfig.toolchain.invalidHint', { p1: label })
    : undefined
  const wrapperName = row.effectivePath?.replace(/[/\\]+$/u, '').split(/[/\\]/u).at(-1) ?? ''
  const projectDisplayValue = row.projectValue.trim() !== '' ? row.projectValue : row.savedProjectValue ?? ''
  const primary =
    row.origin === 'inherited'
      ? row.version ?? compactToolchainValue(row.effectivePath ?? row.globalValue ?? '')
      : row.origin === 'workspace'
        ? wrapperName
        : row.version !== undefined
          ? row.version
          : compactToolchainValue(row.effectivePath ?? projectDisplayValue)
  // 只有主值来自版本号/命令名时才补一行完整路径；没有版本时主值已经是路径，
  // 不再在下面重复同一串路径。
  const secondary =
    row.origin === 'workspace'
      ? row.effectivePath
      : row.version !== undefined && row.effectivePath !== undefined
        ? row.effectivePath
        : undefined
  const missingHint = row.globalValue === undefined
    ? t('projectConfig.toolchain.missingHint', { p1: label })
    : t('projectConfig.toolchain.missingGlobalHint', { p1: label })
  const errorNote = errorText === undefined ? null : (
    <p className="dsh-project-config-tool-note is-error" id={errorId} role="alert" data-toolchain-error={field}>
      <IconWarningOutlineMedium size={13} aria-hidden="true" />
      <span>{errorText}</span>
    </p>
  )
  return (
    <div
      className={`dsh-project-config-tool-row${invalid ? ' is-invalid' : ''}${editing ? ' is-editing' : ''}`}
      data-toolchain-field={field}
      data-toolchain-origin={invalid ? 'invalid' : row.origin}
      data-toolchain-dirty={row.dirty ? 'true' : undefined}
      data-toolchain-editing={editing ? 'true' : undefined}
    >
      <div className="dsh-project-config-tool-name">
        <span className="dsh-project-config-tool-title">{label}</span>
        {role === undefined ? null : <span className="dsh-project-config-tool-role">{role}</span>}
      </div>

      <div className="dsh-project-config-tool-content">
        {editing ? (
          <div className="dsh-project-config-tool-editor">
            <div className="dsh-project-config-path-field">
              <input
                id={inputId}
                className="dsh-project-config-input dsh-project-config-path-input"
                value={draft.toolchain[field] ?? ''}
                spellCheck={false}
                autoFocus
                aria-label={label}
                aria-invalid={invalid ? true : undefined}
                aria-describedby={errorText === undefined ? undefined : errorId}
                placeholder={t('projectConfig.toolchain.overridePlaceholder', { p1: label })}
                data-toolchain-path={field}
                {...(index === 0 && !props.loading ? { 'data-modal-autofocus': true } : {})}
                disabled={props.loading}
                onChange={(event) => onChange({ ...draft, toolchain: { ...draft.toolchain, [field]: event.target.value } })}
              />
              <button
                type="button"
                className="dsh-project-config-icon-btn"
                aria-label={`${t('projectConfig.toolchain.browse')} ${label}`}
                title={t('projectConfig.toolchain.browse')}
                data-toolchain-browse={field}
                disabled={props.loading}
                onClick={() => props.onBrowse(field)}
              >
                <IconFolderOutline16 size={15} />
              </button>
            </div>
            {errorNote}
            <div className="dsh-project-config-editor-actions">
              <button
                type="button"
                className="dsh-project-config-text-btn"
                data-toolchain-cancel-edit={field}
                disabled={props.busy || props.loading}
                onClick={onCancelEdit}
              >
                {t('projectConfig.action.cancel')}
              </button>
              <button
                type="button"
                className="dsh-project-config-text-btn is-action"
                data-toolchain-edit-done={field}
                disabled={props.busy || props.loading}
                onClick={onDone}
              >
                {t('projectConfig.action.done')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="dsh-project-config-tool-summary">
              <div className="dsh-project-config-tool-value">
                <span className={`dsh-project-config-source ${badgeTone}`} data-toolchain-badge={invalid ? 'invalid' : row.origin}>
                  {invalid ? <IconWarningOutlineMedium size={12} aria-hidden="true" /> : null}
                  {badgeText}
                </span>
                {row.origin === 'missing' ? null : (
                  <span
                    className={`dsh-project-config-tool-primary${row.origin === 'workspace' || row.version === undefined ? ' is-mono' : ''}`}
                    data-toolchain-effective={field}
                    data-project-config-inherit={row.origin === 'inherited' ? field : undefined}
                    title={row.effectivePath ?? projectDisplayValue}
                  >
                    {primary}
                  </span>
                )}
                {row.origin === 'project' && row.dirty ? (
                  <span className="dsh-project-config-pending" data-toolchain-pending={field}>
                    {row.pendingRemoval
                      ? t('projectConfig.toolchain.pendingRemoval')
                      : t('projectConfig.toolchain.pending')}
                  </span>
                ) : null}
              </div>
              {row.origin === 'missing' ? (
                <p className="dsh-project-config-tool-note is-warning" data-toolchain-missing={field}>
                  <IconWarningOutlineMedium size={13} aria-hidden="true" />
                  <span>{missingHint}</span>
                </p>
              ) : null}
              {row.origin === 'workspace' ? (
                <p className="dsh-project-config-tool-note">{t('projectConfig.toolchain.workspaceHint')}</p>
              ) : null}
              {secondary !== undefined && secondary !== primary ? (
                <span className="dsh-project-config-tool-path" title={secondary}>
                  {compactToolchainValue(secondary, 62)}
                </span>
              ) : null}
              {errorNote}
            </div>
            <div className="dsh-project-config-tool-actions">
              {isProject ? (
                <>
                  {row.pendingRemoval ? null : (
                    <button
                      type="button"
                      className="dsh-project-config-text-btn is-action"
                      data-toolchain-edit={field}
                      disabled={props.loading}
                      onClick={onReveal}
                    >
                      {t('projectConfig.action.change')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={row.pendingRemoval ? 'dsh-project-config-text-btn is-action' : 'dsh-project-config-text-btn'}
                    {...(row.pendingRemoval
                      ? { 'data-toolchain-undo-clear': field }
                      : { 'data-toolchain-clear': field })}
                    disabled={props.busy || props.loading}
                    onClick={onClear}
                  >
                    {row.pendingRemoval
                      ? t('projectConfig.action.undoClear')
                      : t('projectConfig.action.clearOverride')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="dsh-project-config-text-btn is-action"
                    data-toolchain-override={field}
                    disabled={props.loading}
                    onClick={onReveal}
                  >
                    {row.origin === 'missing'
                      ? t('projectConfig.action.setProject')
                      : t('projectConfig.action.override')}
                  </button>
                  {row.origin === 'missing' && props.onOpenEnvironmentSettings !== undefined ? (
                    <button
                      type="button"
                      className="dsh-project-config-text-btn"
                      data-toolchain-organize-global={field}
                      disabled={props.loading}
                      onClick={() => props.onOpenEnvironmentSettings?.(row.domainId)}
                    >
                      {t('projectConfig.action.configureGlobal')}
                      <span aria-hidden="true"> ↗</span>
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 各 IDE 域在项目页里的简短说明（与 IDE 配置的域说明同口径，只讲项目能做什么）。 */
const TOOLCHAIN_SECTION_DESCRIPTION_KEY = {
  java: 'projectConfig.runtime.section.java',
  typescript: 'projectConfig.runtime.section.typescript',
  python: 'projectConfig.runtime.section.python',
  toolchain: 'projectConfig.runtime.section.other',
} as const

/**
 * 取领域说明；插件新增了外壳不认识的域时返回 undefined，不编造用途。
 * @param id - IDE 域 id（或没有域元数据时的兜底分组 `toolchain`）。
 * @returns 说明或 undefined。
 */
function toolchainSectionDescriptionOf(id: string): string | undefined {
  const key = TOOLCHAIN_SECTION_DESCRIPTION_KEY[id as keyof typeof TOOLCHAIN_SECTION_DESCRIPTION_KEY]
  return key === undefined ? undefined : t(key)
}

/**
 * 运行环境分组：按 IDE 配置的领域分节，每节一张细边卡片，卡片内只列状态行。
 *
 * 不在这里下载或写全局默认——那是 IDE 配置（全局）的动作。本项目页只写
 * 当前工作区的项目覆盖；缺工具时把人带到全局对应域。
 * @param props - 见 {@link ProjectConfigDialogViewProps}。
 * @returns 工具链设置列表。
 */
function ToolchainGroup(props: ProjectConfigDialogViewProps): ReactNode {
  const { draft, onChange } = props
  const fields = props.toolchainFields
  const [editingFields, setEditingFields] = useState<readonly ToolchainField[]>(props.initialEditingFields ?? [])
  if (fields.length === 0) return <p className="dsh-project-config-empty">{t('projectConfig.noToolchain')}</p>
  const rows = props.toolchainRows ?? projectToolchainRowsOf(fields, draft.toolchain, draft.toolchain)
  const sections: { readonly id: string; readonly rows: ProjectToolchainRowModel[] }[] = []
  for (const row of rows) {
    const id = row.domainId ?? 'toolchain'
    const existing = sections.find((section) => section.id === id)
    if (existing === undefined) sections.push({ id, rows: [row] })
    else existing.rows.push(row)
  }
  const reveal = (field: ToolchainField): void => {
    setEditingFields([field])
  }
  const finishEditing = (field: ToolchainField): void => {
    setEditingFields((current) => current.filter((item) => item !== field))
  }
  const cancelEditing = (field: ToolchainField, savedProjectValue: string | undefined): void => {
    finishEditing(field)
    onChange({ ...draft, toolchain: { ...draft.toolchain, [field]: savedProjectValue ?? '' } })
  }
  const clearOverride = (field: ToolchainField, savedProjectValue: string | undefined): void => {
    finishEditing(field)
    onChange({ ...draft, toolchain: { ...draft.toolchain, [field]: savedProjectValue ?? '' } })
  }
  return (
    <div className="dsh-project-config-toolchains" data-project-config-toolchains="">
      {sections.map((section) => {
        const title = section.id === 'toolchain'
          ? t('projectConfig.toolchain.section')
          : tOptional(`domain.${section.id}`) ?? t('projectConfig.toolchain.section')
        return (
          <section className="dsh-project-config-tool-section" data-toolchain-domain={section.id} key={section.id}>
            <header className="dsh-project-config-section-head">
              <h4 className="dsh-project-config-section-title">{title}</h4>
              {toolchainSectionDescriptionOf(section.id) === undefined ? null : (
                <p className="dsh-project-config-section-desc">{toolchainSectionDescriptionOf(section.id)}</p>
              )}
            </header>
            <div className="dsh-project-config-tool-list">
              {section.rows.map((row) => {
                const field = row.field
                const index = rows.findIndex((item) => item.field === field)
                const editing = editingFields.includes(field)
                return (
                  <ToolchainRowView
                    key={field}
                    row={row}
                    index={index}
                    props={props}
                    editing={editing}
                    onReveal={() => reveal(field)}
                    onDone={() => finishEditing(field)}
                    onCancelEdit={() => cancelEditing(field, row.savedProjectValue)}
                    onClear={() => clearOverride(field, row.savedProjectValue)}
                  />
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}

/**
 * 一行环境变量（key / value 输入 + 删除 + 行内错误）。
 * @param props - 行数据 + 回调。
 * @returns 表格行。
 */
function EnvRowView(props: {
  readonly row: EnvRow
  readonly index: number
  readonly disabled: boolean
  readonly onChange: (index: number, patch: Partial<Pick<EnvRow, 'key' | 'value'>>) => void
  readonly onRemove: (index: number) => void
}): ReactNode {
  const { row, index } = props
  return (
    <div className="dsh-project-config-env-row" data-env-row={index}>
      <input
        className="dsh-project-config-input dsh-project-config-env-key"
        value={row.key}
        spellCheck={false}
        aria-label={t('projectConfig.env.key')}
        placeholder={t('projectConfig.env.key')}
        data-env-key={index}
        disabled={props.disabled}
        onChange={(event) => props.onChange(index, { key: event.target.value })}
      />
      <span className="dsh-project-config-env-equals">=</span>
      <input
        className="dsh-project-config-input dsh-project-config-env-value"
        value={row.value}
        spellCheck={false}
        aria-label={t('projectConfig.env.value')}
        placeholder={t('projectConfig.env.value')}
        data-env-value={index}
        disabled={props.disabled}
        onChange={(event) => props.onChange(index, { value: event.target.value })}
      />
      <button
        type="button"
        className="dsh-project-config-btn"
        aria-label={t('projectConfig.env.remove')}
        title={t('projectConfig.env.remove')}
        data-env-remove={index}
        disabled={props.disabled}
        onClick={() => props.onRemove(index)}
      >
        ×
      </button>
      {row.error === undefined ? null : (
        <span className="dsh-project-config-hint is-error" data-env-row-error={index}>
          {row.error}
        </span>
      )}
    </div>
  )
}

/**
 * 环境变量分组：键值表格（增删 + 就地校验）。
 * @param props - 见 {@link ProjectConfigDialogViewProps}。
 * @returns 环境变量表单。
 */
function EnvGroup(props: ProjectConfigDialogViewProps): ReactNode {
  const { draft, onChange } = props
  const table = envRowsOf(draft.env)
  const firstError = table.errors[0]
  return (
    <div className="dsh-project-config-env" data-env-table="">
      {table.rows.length === 0 ? (
        <p className="dsh-project-config-empty">{t('projectConfig.env.empty')}</p>
      ) : (
        table.rows.map((row, index) => (
          <EnvRowView
            key={index}
            row={row}
            index={index}
            disabled={props.loading}
            onChange={(rowIndex, patch) => onChange({ ...draft, env: patchEnvRow(draft.env, rowIndex, patch) })}
            onRemove={(rowIndex) => onChange({ ...draft, env: removeEnvRow(draft.env, rowIndex) })}
          />
        ))
      )}
      <div className="dsh-project-config-row">
        <button
          type="button"
          className="dsh-project-config-btn"
          data-env-add=""
          disabled={props.loading}
          {...(table.rows.length === 0 && !props.loading ? { 'data-modal-autofocus': true } : {})}
          onClick={() => onChange({ ...draft, env: addEnvRow(draft.env) })}
        >
          {t('projectConfig.env.add')}
        </button>
        {firstError === undefined ? null : (
          <span className="dsh-project-config-hint is-error" data-env-error="">
            {firstError}
          </span>
        )}
      </div>
    </div>
  )
}

/**
 * 纯渲染的弹窗（整卡：头部 + 左分组 + 右表单 + 底栏；Modal 由 `modal` prop 注入）。
 * @param props - 见 {@link ProjectConfigDialogViewProps}。
 * @returns 弹窗。
 */
export function ProjectConfigDialogView(props: ProjectConfigDialogViewProps): ReactNode {
  const ModalComponent = props.modal ?? PlatformModal
  const { draft, onChange, activeGroup } = props
  const titleId = useId()
  const status =
    props.loading
      ? { text: t('projectConfig.loading'), className: 'dsh-project-config-status' }
      : props.error !== undefined
        ? { text: props.error, className: 'dsh-project-config-status is-error' }
        : props.notice !== undefined
          ? { text: props.notice, className: 'dsh-project-config-status' }
          : props.dirty
            ? { text: t('projectConfig.dirty'), className: 'dsh-project-config-status' }
            : { text: '', className: 'dsh-project-config-status' }

  return (
    <ModalComponent
      open
      onClose={props.onRequestClose}
      title={props.title}
      closeLabel={t('projectConfig.close')}
      className="dsh-project-config-modal"
    >
      <div className="dsh-project-config" data-project-config-dialog="" data-project-config-group={activeGroup}>
        <header className="dsh-project-config-head">
          <div className="dsh-project-config-heading">
            <h2 className="dsh-project-config-title" id={titleId}>
              {props.title}
            </h2>
            <span className="dsh-project-config-scope">{t('projectConfig.scopeBadge')}</span>
          </div>
          <div className="dsh-project-config-head-meta">
            <span className="dsh-project-config-sub" title={props.subtitle}>
              {props.subtitle}
            </span>
            <span className="dsh-project-config-scope-hint">{t('projectConfig.scopeHint')}</span>
          </div>
          <div className="dsh-project-config-head-actions">
            {props.onOpenEnvironmentSettings === undefined ? null : (
              <button
                type="button"
                className="dsh-project-config-global-link"
                data-project-config-open-environment-settings=""
                onClick={() => props.onOpenEnvironmentSettings?.()}
              >
                {t('projectConfig.openEnvironmentSettings')}
                <span aria-hidden="true"> ↗</span>
              </button>
            )}
            <button
              type="button"
              className="dsh-project-config-close"
              aria-label={t('projectConfig.close')}
              data-project-config-close=""
              onClick={props.onRequestClose}
            >
              <IconCloseOutline16 size={16} />
            </button>
          </div>
        </header>

        {props.confirmingDiscard ? (
          <div className="dsh-project-config-confirm" role="alert" data-project-config-confirm="">
            <span className="dsh-project-config-confirm-text">{t('projectConfig.discardConfirm')}</span>
            <span className="dsh-project-config-confirm-actions">
              <button type="button" className="dsh-project-config-btn" data-project-config-keep="" onClick={props.onKeepEditing}>
                {t('projectConfig.keepEditing')}
              </button>
              <button
                type="button"
                className="dsh-project-config-btn is-danger"
                data-project-config-discard=""
                onClick={props.onConfirmDiscard}
              >
                {t('projectConfig.discard')}
              </button>
            </span>
          </div>
        ) : null}

        <div className="dsh-project-config-body">
          <GroupNav {...props} />
          <div
            className="dsh-project-config-form"
            id="dsh-project-config-panel"
            role="tabpanel"
            aria-labelledby={`dsh-project-config-tab-${activeGroup}`}
            data-project-config-panel={activeGroup}
          >
            {props.loading ? (
              <p className="dsh-project-config-empty" data-project-config-loading="">
                {t('projectConfig.loading')}
              </p>
            ) : (
              <>
                <header className="dsh-project-config-pane-head">
                  <h3 className="dsh-project-config-pane-title">
                    {activeGroup === 'toolchain'
                      ? t('projectConfig.group.toolchain')
                      : t('projectConfig.group.env')}
                  </h3>
                  <p className="dsh-project-config-pane-desc">
                    {activeGroup === 'toolchain'
                      ? t('projectConfig.runtime.description')
                      : t('projectConfig.env.description')}
                  </p>
                </header>
                {activeGroup === 'toolchain' ? <ToolchainGroup {...props} /> : <EnvGroup {...props} />}
              </>
            )}

            {props.diagnostics.length === 0 ? null : (
              <div className="dsh-project-config-issues" role="alert" data-project-config-diagnostics="">
                <span className="dsh-project-config-issues-title">{t('projectConfig.issuesTitle')}</span>
                {props.diagnostics.map((message, index) => (
                  <p key={`${index}:${message}`} className="dsh-project-config-issues-line">
                    {message}
                  </p>
                ))}
              </div>
            )}
          </div>
        </div>

        <footer className="dsh-project-config-foot">
          <span
            className={status.className}
            role="status"
            data-project-config-status={props.error === undefined ? 'info' : 'error'}
          >
            {status.text}
          </span>
          <div className="dsh-project-config-foot-actions">
            <button type="button" className="dsh-project-config-btn is-quiet" data-project-config-cancel="" disabled={props.busy} onClick={props.onRequestClose}>
              {t('projectConfig.cancel')}
            </button>
            <button
              type="button"
              className="dsh-project-config-btn"
              data-project-config-apply=""
              disabled={props.busy || !props.dirty || props.loading}
              onClick={props.onApply}
            >
              {t('projectConfig.apply')}
            </button>
            <button
              type="button"
              className="dsh-project-config-btn is-primary"
              data-project-config-ok=""
              disabled={props.busy || props.loading}
              onClick={props.onOk}
            >
              {t('projectConfig.ok')}
            </button>
          </div>
        </footer>
      </div>
    </ModalComponent>
  )
}

/** 容器 props。 */
export interface ProjectConfigDialogProps {
  readonly target: ProjectConfigTarget
  readonly groups: readonly ProjectConfigGroup[]
  readonly onClose: () => void
}

/**
 * 弹窗容器：读远端 + 草稿 + 下载/保存 + 脏检查 + 关闭确认。
 * @param props - 见 {@link ProjectConfigDialogProps}。
 * @returns 弹窗（平台 Modal portal 到 body）。
 */
export function ProjectConfigDialog({ target, groups, onClose }: ProjectConfigDialogProps): ReactNode {
  const scope = useMemo(
    () => ({ ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }), workspacePath: target.workspacePath }),
    [target.sessionId, target.workspacePath],
  )
  const toolchainFields = useMemo(() => toolchainFieldsOf(groups), [groups])
  const ids = useMemo(() => configGroupIds(toolchainFields.length > 0), [toolchainFields.length])
  const navItems = useMemo((): readonly DialogNavItem[] => {
    const labels: Record<ConfigGroupId, string> = {
      toolchain: t('projectConfig.group.toolchain'),
      env: t('projectConfig.group.env'),
    }
    return ids.map((id) => ({ id, label: labels[id] }))
  }, [ids])

  const [draft, setDraft] = useState<ProjectConfigDraft | undefined>(undefined)
  /** 磁盘上的最近一份配置（保留未声明工具链键、判断项目值是否待保存用）。 */
  const [savedValues, setSavedValues] = useState<ProjectConfigValues | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [activeGroup, setActiveGroup] = useState<ConfigGroupId>(() =>
    target.group !== undefined && ids.includes(target.group) ? target.group : ids[0] ?? 'env',
  )
  /** 结构化诊断：工具链路径问题映射到对应行，其余才进整页问题区。 */
  const [diagnostics, setDiagnostics] = useState<readonly ProjectConfigDiagnostic[]>([])
  /** 工作区真实解析视图：每行「继承全局 / 项目自带」的事实来源。 */
  const [effectiveToolchains, setEffectiveToolchains] = useState<WorkspaceToolchainsView | undefined>(undefined)
  /** 全局目录只用于缺失提示与领域归属；读取失败不阻塞项目配置编辑。 */
  const [globalCatalog, setGlobalCatalog] = useState<ProjectConfigGlobalCatalogLike | undefined>(undefined)
  const [savedSignature, setSavedSignature] = useState('')
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  /** 有未保存草稿时点「管理全局配置」：先确认放弃，再离开本弹窗。 */
  const [pendingGlobalDomain, setPendingGlobalDomain] = useState<string | undefined>(undefined)

  /** 把一份磁盘配置装进表单（打开时、保存成功后）。 */
  const hydrate = useCallback((values: ProjectConfigValues) => {
    const next = draftOf(values)
    setSavedValues(values)
    setDraft(next)
    setSavedSignature(draftSignature(next))
    setLoaded(true)
  }, [])

  // 打开时读配置；target 变了（理论上不会，弹窗是单例）也重读。
  useEffect(() => {
    let alive = true
    void loadProjectConfig(scope).then((result) => {
      if (!alive) return
      if (!result.ok) {
        setError(result.error)
        setLoaded(true)
        return
      }
      hydrate(result.value.view.config)
      setDiagnostics(result.value.view.diagnostics)
      setEffectiveToolchains(result.value.toolchains)
    })
    void loadProjectConfigGlobals().then((catalog) => {
      if (alive) setGlobalCatalog(catalog)
    })
    return () => {
      alive = false
    }
  }, [scope, hydrate])

  /*
   * 打开瞬间弹窗还在「正在读取配置」态，平台的 `data-modal-autofocus` 只在层
   * 挂载时生效（那一刻表单还没渲染）。配置回来后把焦点补到当前分组第一个输入
   * 上 —— 键盘用户从右键菜单进来可以直接开始编辑。只做一次，避免抢用户焦点。
   */
  const focusedOnLoad = useRef(false)
  useEffect(() => {
    if (loaded === false || focusedOnLoad.current) return
    focusedOnLoad.current = true
    const element = document.querySelector<HTMLElement>('[data-project-config-dialog] [data-modal-autofocus]')
    element?.focus()
  }, [loaded])

  const dirty = draft !== undefined && draftSignature(draft) !== savedSignature

  /** 每行来源/生效值由真实解析得出，不再让视图拿输入框字符串和全局首字段对比。 */
  const invalidFields = useMemo(() => invalidToolchainFieldsOf(diagnostics), [diagnostics])
  const toolchainRows = useMemo(
    () =>
      projectToolchainRowsOf(
        toolchainFields,
        draft?.toolchain ?? {},
        savedValues?.toolchain ?? {},
        globalCatalog,
        effectiveToolchains,
        invalidFields,
      ),
    [draft?.toolchain, effectiveToolchains, globalCatalog, invalidFields, savedValues?.toolchain, toolchainFields],
  )
  const generalDiagnostics = useMemo(
    () =>
      diagnostics
        .filter((item) => !(item.code === 'missing-path' && /toolchain\.[a-z]/u.test(item.message)))
        .map((item) => item.message),
    [diagnostics],
  )

  /** 保存（应用与确定共用）。语言服务覆盖不在本弹窗编辑，仍由 draftToValues 原样保留。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (draft === undefined) return false
    const built = draftToValues(draft, toolchainFields, savedValues)
    if (!built.ok) {
      setError(built.error)
      setNotice(undefined)
      return false
    }
    setBusy(true)
    setError(undefined)
    const saved = await saveProjectConfig(scope, built.values)
    if (!saved.ok) {
      setBusy(false)
      setError(saved.error)
      return false
    }
    hydrate(saved.value.config)
    setDiagnostics(saved.value.diagnostics)
    const refreshed = await loadProjectConfig(scope)
    setBusy(false)
    if (refreshed.ok) {
      hydrate(refreshed.value.view.config)
      setDiagnostics(refreshed.value.view.diagnostics)
      setEffectiveToolchains(refreshed.value.toolchains)
    }
    setNotice(t('projectConfig.saved'))
    setPendingGlobalDomain(undefined)
    setConfirmingDiscard(false)
    return true
  }, [draft, hydrate, savedValues, scope, toolchainFields])

  /** 关闭请求（X / 取消 / Esc / 遮罩）：脏检查 → 确认或直接关。 */
  const requestClose = useCallback((): void => {
    if (confirmingDiscard) {
      setConfirmingDiscard(false)
      setPendingGlobalDomain(undefined)
      return
    }
    const decision = closeDecision({ dirty, busy })
    if (decision === 'blocked') {
      setError(t('projectConfig.busyClose'))
      return
    }
    if (decision === 'confirm') {
      setNotice(undefined)
      setConfirmingDiscard(true)
      return
    }
    onClose()
  }, [busy, confirmingDiscard, dirty, onClose])

  const onApply = useCallback((): void => {
    void save()
  }, [save])

  const onOk = useCallback((): void => {
    if (!dirty) {
      onClose()
      return
    }
    void save().then((ok) => {
      if (ok) onClose()
    })
  }, [dirty, onClose, save])

  /** 浏览：打开平台的应用内目录浏览器；选中后只改草稿，保存仍由弹窗负责。 */
  const onBrowse = useCallback(
    (field: ToolchainField): void => {
      setNotice(undefined)
      requestDirectoryPick({
        apply: (picked) => {
          setDraft((current) => (current === undefined ? current : { ...current, toolchain: { ...current.toolchain, [field]: picked } }))
          setNotice(undefined)
        },
        onError: (message) => setError(message),
      })
    },
    [],
  )

  const navAvailable = ideConfigNavOf() !== undefined
  /**
   * 跳到新的「IDE 配置」对应域。工具链属于全局机器配置：项目页只把人带过去，
   * 不在本弹窗里安装或直接改全局。草稿未保存时先确认，避免导航丢改动。
   */
  const onOpenGlobal = useCallback(
    (requested?: string): void => {
      const nav = ideConfigNavOf()
      if (nav === undefined) return
      const destination =
        requested ??
        toolchainRows.find((row) => row.origin === 'project')?.domainId ??
        toolchainRows[0]?.domainId ??
        'java'
      if (dirty) {
        setNotice(undefined)
        setPendingGlobalDomain(destination)
        setConfirmingDiscard(true)
        return
      }
      nav.openDomain(destination)
      onClose()
    },
    [dirty, onClose, toolchainRows],
  )

  const onConfirmDiscard = useCallback((): void => {
    setConfirmingDiscard(false)
    if (pendingGlobalDomain !== undefined) {
      const destination = pendingGlobalDomain
      setPendingGlobalDomain(undefined)
      ideConfigNavOf()?.openDomain(destination)
    }
    onClose()
  }, [onClose, pendingGlobalDomain])

  return (
    <ProjectConfigDialogView
      title={t('projectConfig.title')}
      subtitle={target.workspacePath}
      onOpenEnvironmentSettings={navAvailable ? onOpenGlobal : undefined}
      navItems={navItems}
      activeGroup={activeGroup}
      onSelectGroup={setActiveGroup}
      onGroupKeyDown={(event, index) => {
        const next = nextGroupIndex(event.key, index, navItems.length)
        if (next === undefined) return
        event.preventDefault()
        setActiveGroup(navItems[next]?.id ?? activeGroup)
      }}
      toolchainFields={toolchainFields}
      toolchainRows={toolchainRows}
      draft={draft ?? EMPTY_FORM_DRAFT}
      onChange={(next) => {
        setDraft(next)
        setNotice(undefined)
      }}
      diagnostics={generalDiagnostics}
      busy={busy}
      dirty={dirty}
      confirmingDiscard={confirmingDiscard}
      loading={!loaded}
      error={error}
      notice={notice}
      onRequestClose={requestClose}
      onApply={onApply}
      onOk={onOk}
      onBrowse={onBrowse}
      onConfirmDiscard={onConfirmDiscard}
      onKeepEditing={() => {
        setConfirmingDiscard(false)
        setPendingGlobalDomain(undefined)
      }}
    />
  )
}

/** 新 IDE 配置页的域导航最小面（跨 bundle 只认服务形状，不 import 对方实现）。 */
interface IdeConfigNavLike {
  openDomain(domainId: string): void
}

/**
 * 从弹窗运行期上下文取全局 IDE 配置导航；外壳缺席/旧宿主返回 undefined。
 * @returns 导航面或 undefined。
 */
function ideConfigNavOf(): IdeConfigNavLike | undefined {
  const runtime = projectConfigRuntime()
  if (runtime === undefined) return undefined
  const value = (runtime as unknown as { get(name: string): unknown }).get('ideConfigNav')
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as Partial<IdeConfigNavLike>).openDomain === 'function'
    ? (value as IdeConfigNavLike)
    : undefined
}

/**
 * 加载期的空表单（只用于让 View 的 props 有稳定形状；`loading: true` 时内容不显示）。
 *
 * 单独建一个常量而不是 `emptyDraft()`：`emptyDraft` 每次返回新对象，会让 View 的
 * memo 化 props 每次都变 —— 没有必要。
 */
const EMPTY_FORM_DRAFT: ProjectConfigDraft = draftOf({})

/**
 * 遮罩层入口（注册进 `shell.overlay`）。
 *
 * 没打开时返回 null；打开时用**当前**分组注册表快照渲染（provider 可能在弹窗
 * 打开期间才注册）。遮罩 / portal 现在由平台 `Modal` 负责（不再自己画 mask）。
 * @param props - 打开状态 + 分组 + 关闭回调。
 * @returns 弹窗或 null。
 */
export function ProjectConfigDialogOverlay(props: {
  readonly open: boolean
  readonly target: ProjectConfigTarget | undefined
  readonly groups: readonly ProjectConfigGroup[]
  readonly onClose: () => void
}): ReactNode {
  if (!props.open || props.target === undefined) return null
  return <ProjectConfigDialog target={props.target} groups={props.groups} onClose={props.onClose} />
}

/** locale 命名空间（注册时声明用；导出给调试/测试）。 */
export { NS as PROJECT_CONFIG_LOCALE_NS }

/**
 * `shell.overlay` 里注册的常驻组件：订阅打开状态与分组注册表，关闭时返回 null。
 *
 * 它自己不做业务：真正的弹窗是 `ProjectConfigDialog`（有远端读取/保存）。
 * @returns 弹窗或 null。
 */
export function ProjectConfigOverlayHost(): ReactNode {
  const state = useSyncExternalStore(subscribeProjectConfig, projectConfigSnapshot, projectConfigSnapshot)
  const registry = projectConfigGroups()
  const [, forceRevision] = useState(0)
  useEffect(() => registry.subscribe(() => forceRevision((value) => value + 1)), [registry])
  return (
    <ProjectConfigDialogOverlay
      open={state.target !== undefined}
      target={state.target}
      groups={registry.list()}
      onClose={closeProjectConfig}
    />
  )
}
