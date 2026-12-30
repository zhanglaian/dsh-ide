/**
 * 设置页「环境与工具链」：VS Code 风格扁平设置项 —— 字段名直接作标题，下接说明、全宽地址与目录选择。
 *
 * ## 这一页是什么
 *
 * 左侧栏「IDE 配置」里「环境与工具链」组的面板（槽 `ide.config.panel`，票 12
 * 起；旧「开发工具」页签已撤）。内容只有一件事：**用户自己填
 * 工具链路径**（`~/.dsh/dshIDE/settings.json`，ADR-0021）。行来自宿主给的
 * 设置目录（`globalSettingsCatalog()`），每行是一个 kind（JDK、Maven、…）。
 *
 * 数据全部来自 `remote.runs`（结构调用，不 import runs 包）：
 *
 * - `globalSettingsCatalog()`：值 + 所有已注册工具链的字段；
 * - `globalSettingsApply({ set })` / `globalSettingsReset(keys)`：写（空串 = 删）；
 * - `validateToolchain(session, kind, path)`：**保存时**校验一次（票 02）。用户
 *   主动点保存才发生，不扫盘、不读环境变量；结论只活在本页内存里、不落盘。
 *
 * 没有候选列表、没有「检测」、没有来源徽标、没有横幅 —— 这一页的反馈只有一处：
 * 保存后那一行显示版本（`21.0.5 ✓`）或一句可读原因。
 *
 * ## 硬约束
 *
 * - **安静降级**：端点缺失 / 调用失败都只给可读提示，不抛错。宿主没有
 *   `validateToolchain`（旧宿主），或者当前拿不到会话（校验要工作区作用域）时，
 *   保存**直接写盘、不显示版本** —— 宁可少一个版本号，不拦用户。
 * - **校验失败不写盘**：输入框保留用户刚填的值，好让他改。
 * - **纯逻辑与纯视图分离**：`toolchainSettingsModelOf` 只吃目录 / 草稿 / 校验反馈；
 *   `EnvironmentSettingsView` 只吃 props（SSR 测试直接驱动）；取数与动作在
 *   `useEnvironmentSettings` 里。
 * - **文案全部走 locale**（8 套字典键集由 `bundle.test.mjs` 对账）。
 *
 * ## 组件为什么可直接渲染
 *
 * 取数靠 `configureEnvironmentSettings()` 装上的根上下文（`apply()` 里装）；拿不到
 * 端点时页面只显示「宿主没有全局设置端点」，不抛错。所以它能独立 SSR / 单测
 * 渲染，也能直接放进「IDE 配置」的面板槽。
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { t, tOptional, type WorkbenchLocaleKey } from './locale/index.js'
import { useCurrentSession } from './session.js'
import { IconFolderOutline16 } from './icons.js'
import { requestDirectoryPick } from './project-config/directory-dialog.js'

// ────────────────────────────── 远端面（结构类型） ──────────────────────────────

/** 宿主 `GlobalSettingsView` 的结构子集（不 import runs 包，保持结构调用）。 */
export interface GlobalSettingsViewLike {
  /** 设置文件绝对路径。 */
  readonly path: string
  /** 文件在不在；false = 还没写过（不是错误）。 */
  readonly exists: boolean
  /** 当前值（已归一化；未知键保留）。 */
  readonly values: Readonly<Record<string, string>>
  /** 旧位置里的覆盖值。 */
  readonly legacy: Readonly<Record<string, string>>
  /** 可读诊断（`invalid-json` / `invalid-values` 等）；空数组 = 正常。 */
  readonly diagnostics: readonly string[]
}

/** 一次写入的补丁（与宿主契约同形；`set` 里的空串 = 删除该键）。 */
export interface GlobalSettingsPatchLike {
  readonly set?: Readonly<Record<string, string>>
  readonly remove?: readonly string[]
}

/** 字段类型（与宿主描述符一致）。 */
export type GlobalSettingsFieldType = 'path' | 'string' | 'enum' | 'boolean'

/** enum 的一个候选。 */
export interface GlobalSettingsFieldOptionLike {
  readonly value: string
  readonly label: string
}

/** 宿主 `GlobalSettingsFieldView` 的结构子集。 */
export interface GlobalSettingsFieldLike {
  /** 字段键（相对 kind；落盘为 `<kind>.<key>`）。 */
  readonly key: string
  /** 文案 key（客户端注册；缺省时原样显示）。 */
  readonly label: string
  readonly type: GlobalSettingsFieldType
  readonly options?: readonly GlobalSettingsFieldOptionLike[]
  readonly placeholder?: string
  readonly secret?: boolean
  /** 当前值（空串 = 未设置）。 */
  readonly value: string
  /** 旧位置里的值（提示用）。 */
  readonly legacyValue?: string
}

/** 宿主 `GlobalSettingsKindView` 的结构子集。 */
export interface GlobalSettingsKindLike {
  readonly kind: string
  /** 显示名（宿主给的 label；客户端优先按 kind 本地化）。 */
  readonly label: string
  /** 设置节所属的 IDE 配置域（票 03 起；旧宿主省略 = 单节域回退）。 */
  readonly domain?: import('@zhangzhian/dsh-ide-shared/ide-config-domain').IdeConfigDomainDeclaration
  /** 设置节在域内的顺序（票 03 起；旧宿主省略）。 */
  readonly order?: number
  readonly fields: readonly GlobalSettingsFieldLike[]
}

/** 宿主 `GlobalSettingsCatalogView` 的结构子集（设置目录）。 */
export interface GlobalSettingsCatalogViewLike extends GlobalSettingsViewLike {
  readonly kinds: readonly GlobalSettingsKindLike[]
}

/**
 * 宿主 `validateToolchain` 的结论（与 runs 的 `ToolchainValidation` 同形）。
 *
 * `reason` 的两种已知取值：`toolchain.pathInvalid`（路径下找不到可执行文件）、
 * `toolchain.notRunnable`（找到了但跑不起来 / 读不出版本，`detail` 带原始输出）。
 */
export type ToolchainValidationLike =
  | { readonly ok: true; readonly version?: string }
  | { readonly ok: false; readonly reason: string; readonly detail?: string }

/** 远端成功 / 失败（平台 `RemoteResult` 的结构子集）。 */
type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

/**
 * 本页用到的 `remote.runs` 端点（结构面）。
 *
 * `globalSettings` 是**入口判据**：旧宿主 / 没装 runs 时它缺席，页面显示一行
 * 降级提示。其余端点按可选声明 —— 缺 `validateToolchain` 时保存即直接写盘。
 */
export interface EnvironmentSettingsFace {
  globalSettings(): Promise<RemoteResultLike<GlobalSettingsViewLike>>
  /** 设置目录（工具链 kinds）。旧宿主没有 → 退回 JDK 一行。 */
  globalSettingsCatalog?(): Promise<RemoteResultLike<GlobalSettingsCatalogViewLike>>
  globalSettingsApply?(patch: GlobalSettingsPatchLike): Promise<RemoteResultLike<GlobalSettingsViewLike>>
  globalSettingsReset?(keys: readonly string[]): Promise<RemoteResultLike<GlobalSettingsViewLike>>
  /**
   * 保存时校验一个路径（宿主 `validateToolchain(workspaceFileScope, kind, path)`；
   * 线上第一个参数是会话 id）。旧宿主没有该端点 → 保存不校验。
   */
  validateToolchain?(session: string, kind: string, path: string): Promise<RemoteResultLike<ToolchainValidationLike>>
}

/** 客户端根上下文（拿 `remote.runs` 用；由 index.tsx configure）。 */
let clientContext: Context | undefined

/**
 * 安装上下文（apply 里调一次；没有远端时页面显示降级提示）。
 * @param ctx - 客户端根上下文；`undefined` = 卸载。
 * @returns 卸载函数（只清自己写进去的上下文，避免覆盖后来者）。
 */
export function configureEnvironmentSettings(ctx: Context | undefined): () => void {
  clientContext = ctx
  return () => {
    if (clientContext === ctx) clientContext = undefined
  }
}

/**
 * 读 `remote.runs` 的结构面。
 *
 * 不 import runs 包（跨 bundle 只能走运行时服务）；缺 `globalSettings` 就当作
 * 「这个宿主没有全局设置端点」。
 * @returns 面；不可用时 undefined。
 */
export function environmentSettingsFace(): EnvironmentSettingsFace | undefined {
  const runs = clientContext?.get('remote.runs') as Partial<EnvironmentSettingsFace> | undefined
  if (runs === undefined || typeof runs.globalSettings !== 'function') return undefined
  return runs as EnvironmentSettingsFace
}

// ────────────────────────────── 纯逻辑（可单测） ──────────────────────────────

/** 一条可读诊断：文案键 + 可选模板参数（原始串里的键名等）。 */
export interface EnvironmentSettingsDiagnostic {
  readonly key: WorkbenchLocaleKey
  readonly params?: Readonly<Record<string, string>> | undefined
}

/**
 * 把宿主给的诊断串翻译成一条可读文案。
 *
 * 认识的形状：`invalid-json` / `invalid-values` / `invalid-structure` /
 * `unknown-version` / `unreadable`，以及带参数的 `invalid-key:<key>` /
 * `invalid-value:<key>` / `value-too-long:<key>`。不认识的保留原文兜底 ——
 * 宿主以后加诊断时不能让它凭空消失。
 * @param raw - 宿主诊断串。
 * @returns 文案键 + 参数。
 */
export function environmentSettingsDiagnosticOf(raw: string): EnvironmentSettingsDiagnostic {
  switch (raw) {
    case 'invalid-json':
      return { key: 'environmentSettings.diagnostic.invalidJson' }
    case 'invalid-values':
      return { key: 'environmentSettings.diagnostic.invalidValues' }
    case 'invalid-structure':
      return { key: 'environmentSettings.diagnostic.invalidStructure' }
    case 'unknown-version':
      return { key: 'environmentSettings.diagnostic.unknownVersion' }
    case 'unreadable':
      return { key: 'environmentSettings.diagnostic.unreadable' }
    default:
      break
  }
  const colon = raw.indexOf(':')
  const prefix = colon === -1 ? raw : raw.slice(0, colon)
  const detail = colon === -1 ? raw : raw.slice(colon + 1)
  switch (prefix) {
    case 'invalid-key':
      return { key: 'environmentSettings.diagnostic.invalidKey', params: { p1: detail } }
    case 'invalid-value':
      return { key: 'environmentSettings.diagnostic.invalidValue', params: { p1: detail } }
    case 'value-too-long':
      return { key: 'environmentSettings.diagnostic.valueTooLong', params: { p1: detail } }
    default:
      return { key: 'environmentSettings.diagnostic.other', params: { p1: raw } }
  }
}

/**
 * 字段在全局面板里的**落盘键**：`<kind>.<field>`（ADR-0021 决策 4）。
 * @param kind - 工具链种类。
 * @param field - 相对字段键。
 * @returns 设置文件键。
 */
export function toolchainSettingKeyOf(kind: string, field: string): string {
  return `${kind}.${field}`
}

/**
 * 一个 kind 在表里取哪一行：**路径字段优先**，其次字符串字段，最后第一个字段。
 *
 * 表只给每个 kind 一行（票 02 的形状）；一个 kind 有多个字段时（例如 Python 的
 * `path` / `venv` / `packageManager`），这一页只提供它最主要的那个取值。
 * @param fields - 这个 kind 的字段。
 * @returns 主字段；没有字段时 undefined（这个 kind 不出行）。
 */
function primaryFieldOf(fields: readonly GlobalSettingsFieldLike[]): GlobalSettingsFieldLike | undefined {
  return fields.find((field) => field.type === 'path') ?? fields.find((field) => field.type === 'string') ?? fields[0]
}

/** 一条可读文案（键 + 模板参数）。 */
export interface ToolchainMessage {
  readonly key: WorkbenchLocaleKey
  readonly params?: Readonly<Record<string, string>> | undefined
}

/** 一行的校验 / 保存反馈（只活在内存里，不落盘）。 */
export type ToolchainRowFeedback =
  | { readonly status: 'ok'; readonly version?: string | undefined }
  | { readonly status: 'invalid'; readonly reason: string; readonly message: ToolchainMessage }
  | { readonly status: 'error'; readonly message: ToolchainMessage }

/** 表里的一行（一个工具链）。 */
export interface ToolchainRowModel {
  readonly kind: string
  /** 已知文案键（`environmentSettings.kind.<kind>`）；缺省时用 {@link title}。 */
  readonly titleKey: WorkbenchLocaleKey | undefined
  /** 宿主给的显示名（kind 本地化缺省值）。 */
  readonly title: string
  /** 相对字段键（`path` / `command` ...）。 */
  readonly fieldKey: string
  /** 落盘键（`<kind>.<field>`）。 */
  readonly storageKey: string
  /** 已知文案键（`environmentSettings.field.<label>`）；缺省时用 {@link label}。 */
  readonly labelKey: WorkbenchLocaleKey | undefined
  /** 宿主给的 label 原文。 */
  readonly label: string
  readonly type: GlobalSettingsFieldType
  readonly options: readonly GlobalSettingsFieldOptionLike[]
  readonly placeholder: string | undefined
  readonly secret: boolean
  /** 已保存的值（空串 = 未配置）。 */
  readonly value: string
  /** 输入框草稿（省略草稿时 = 当前值）。 */
  readonly draft: string
  /** 有值 = 已配置（显示值，否则显示「未配置」）。 */
  readonly configured: boolean
  /** 草稿非空且与已保存值不同才可保存。 */
  readonly canSave: boolean
  /** 最近一次保存的校验结果（没有就是没保存过 / 刚改过草稿）。 */
  readonly feedback: ToolchainRowFeedback | undefined
}

/** 整张表。 */
export interface ToolchainSettingsModel {
  /** 设置文件绝对路径。 */
  readonly filePath: string
  /** 文件在不在；false = 还没写过（显示「还没有全局设置」）。 */
  readonly exists: boolean
  /** 诊断串 → 可读文案。 */
  readonly diagnostics: readonly EnvironmentSettingsDiagnostic[]
  readonly rows: readonly ToolchainRowModel[]
}

/**
 * 目录视图 → 页面模型；**这张表的唯一实现**。
 *
 * @param catalog - 宿主 `globalSettingsCatalog()` 的视图；没有目录时 undefined。
 * @param drafts - 输入框草稿（键 = 落盘键）；省略 = 全部用当前值。
 * @param feedback - 落盘键 → 校验 / 保存反馈；省略 = 都没有。
 * @param onlyKind - 只算这一种工具链（单 kind 节面板；省略 = 整张表，旧入口用）。
 * @returns 模型；`catalog` 为 undefined 时也返回 undefined。
 */
export function toolchainSettingsModelOf(
  catalog: GlobalSettingsCatalogViewLike | undefined,
  drafts: Readonly<Record<string, string>> = {},
  feedback: Readonly<Record<string, ToolchainRowFeedback>> = {},
  onlyKind?: string,
): ToolchainSettingsModel | undefined {
  if (catalog === undefined) return undefined
  const rows: ToolchainRowModel[] = []
  for (const kind of catalog.kinds) {
    if (onlyKind !== undefined && kind.kind !== onlyKind) continue
    const field = primaryFieldOf(kind.fields)
    if (field === undefined) continue
    const storageKey = toolchainSettingKeyOf(kind.kind, field.key)
    const value = field.value ?? ''
    const draft = drafts[storageKey] ?? value
    const trimmed = draft.trim()
    rows.push({
      kind: kind.kind,
      titleKey: localeKeyOf(`environmentSettings.kind.${kind.kind}`),
      title: kind.label,
      fieldKey: field.key,
      storageKey,
      labelKey: localeKeyOf(`environmentSettings.field.${field.label}`),
      label: field.label,
      type: field.type,
      options: field.options ?? [],
      placeholder: field.placeholder,
      secret: field.secret === true,
      value,
      draft,
      configured: value.trim() !== '',
      canSave: trimmed !== '' && trimmed !== value.trim(),
      feedback: feedback[storageKey],
    })
  }
  return {
    filePath: catalog.path,
    exists: catalog.exists,
    diagnostics: catalog.diagnostics.map(environmentSettingsDiagnosticOf),
    rows,
  }
}

/**
 * 拼出来的动态键（`environmentSettings.kind.<kind>` 等）→ 认识的文案键。
 *
 * 用 `tOptional` 试读一次：不认识（新语言插件注册了外壳没见过的 kind）就返回
 * undefined，让视图退回 catalog 给的 label。
 * @param key - 候选文案键。
 * @returns 已知时同一个键（收窄成 `WorkbenchLocaleKey`）；否则 undefined。
 */
function localeKeyOf(key: string): WorkbenchLocaleKey | undefined {
  return tOptional(key) === undefined ? undefined : (key as WorkbenchLocaleKey)
}

/**
 * 目录视图 → 初始草稿表（每行用当前值；保存成功后按宿主归一化值回填）。
 * @param catalog - 宿主目录视图。
 * @returns 落盘键 → 草稿。
 */
export function environmentSettingsDraftsOf(
  catalog: GlobalSettingsCatalogViewLike | undefined,
): Readonly<Record<string, string>> {
  if (catalog === undefined) return {}
  const drafts: Record<string, string> = {}
  for (const kind of catalog.kinds) {
    const field = primaryFieldOf(kind.fields)
    if (field === undefined) continue
    drafts[toolchainSettingKeyOf(kind.kind, field.key)] = field.value ?? ''
  }
  return drafts
}

/**
 * 校验失败时「这个路径下该有什么」：给用户一个具体的文件名，而不是抽象概念。
 * @param kind - 工具链种类。
 * @param title - 显示名（不认识的 kind 用它兜底）。
 * @returns 可执行的相对路径或显示名。
 */
export function toolchainTargetOf(kind: string, title: string): string {
  switch (kind) {
    case 'jdk':
      return 'bin/java'
    case 'maven':
      return 'bin/mvn'
    case 'gradle':
      return 'bin/gradle'
    default:
      return title
  }
}

/**
 * 原始输出 → 第一行（`java -version` 的报错常常只在第一行说清问题）。
 * @param text - 宿主给的 `detail`。
 * @returns 第一行；空 / 全空白时 undefined。
 */
function firstLineOf(text: string | undefined): string | undefined {
  const line = (text ?? '').split(/\r?\n/u)[0]?.trim() ?? ''
  return line === '' ? undefined : line
}

/**
 * 校验结论 → 行内反馈（**校验文案映射的唯一实现**）。
 *
 * - `ok` + 版本 → 显示 `21.0.5 ✓`；`ok` 但没有版本（裸命令名）→ 不显示版本；
 * - `toolchain.pathInvalid` → 「路径无效：这个路径下没有 bin/java」；
 * - `toolchain.notRunnable` → 「跑不起来：<原始输出首行>」；
 * - 不认识的 reason 按「跑不起来」处理，并保留 reason 供断言 / 排查。
 * @param result - `validateToolchain` 的返回。
 * @param options - kind 与显示名（拼具体文件名用）。
 * @returns 行内反馈。
 */
export function toolchainValidationFeedbackOf(
  result: ToolchainValidationLike,
  options: { readonly kind: string; readonly title: string },
): ToolchainRowFeedback {
  if (result.ok) {
    const version = result.version?.trim() ?? ''
    return version === '' ? { status: 'ok' } : { status: 'ok', version }
  }
  if (result.reason === 'toolchain.pathInvalid') {
    return {
      status: 'invalid',
      reason: result.reason,
      message: {
        key: 'environmentSettings.validate.pathInvalid',
        params: { p1: toolchainTargetOf(options.kind, options.title) },
      },
    }
  }
  const detail = firstLineOf(result.detail)
  return {
    status: 'invalid',
    reason: result.reason,
    message:
      detail === undefined
        ? { key: 'environmentSettings.validate.notRunnableNoDetail' }
        : { key: 'environmentSettings.validate.notRunnable', params: { p1: detail } },
  }
}

// ── 动作结果 / 远端调用 ──

/** 页面上的动作分类（busy 文案 / 失败归属）。 */
export type EnvironmentSettingsActionKind = 'save' | 'clear'

/** 失败归属（决定行内文案键）。 */
export type EnvironmentSettingsFailureKind = 'load' | 'save' | 'clear' | 'validate'

/** 发给 {@link runEnvironmentSettingsAction} 的请求。 */
export type EnvironmentSettingsRequest =
  | { readonly kind: 'load' }
  | { readonly kind: 'apply'; readonly patch: GlobalSettingsPatchLike }
  | { readonly kind: 'reset'; readonly keys: readonly string[] }
  | { readonly kind: 'validate'; readonly session: string; readonly toolchain: string; readonly path: string }

/** {@link runEnvironmentSettingsAction} 的结果（互不覆盖）。 */
export interface EnvironmentSettingsOutcome {
  /** 设置类动作成功后的新视图。 */
  readonly view?: GlobalSettingsViewLike | undefined
  /** 校验动作的结论（只有 `validate` 有）。 */
  readonly validation?: ToolchainValidationLike | undefined
  /** 可读失败原因（端点缺失 / RPC 失败 / 异常）。 */
  readonly error?: string | undefined
}

/**
 * 异常 → 一行可读原因。
 * @param cause - 捕获到的任意异常。
 * @returns message 或字符串化。
 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 发一次远端动作；**不碰 React 状态**，便于单测。永不抛。
 *
 * 端点不存在时返回一句可读的「当前宿主没有…」；RPC 失败取 `error.message`；
 * 异常取 `message`。
 * @param face - `remote.runs` 的结构面；不可用时 undefined。
 * @param request - 动作。
 * @returns 结果。
 */
export async function runEnvironmentSettingsAction(
  face: EnvironmentSettingsFace | undefined,
  request: EnvironmentSettingsRequest,
): Promise<EnvironmentSettingsOutcome> {
  if (face === undefined) return { error: t('environmentSettings.unavailable') }
  try {
    switch (request.kind) {
      case 'load': {
        const result = await face.globalSettings()
        return result.ok ? { view: result.value } : { error: result.error.message }
      }
      case 'apply': {
        const apply = face.globalSettingsApply
        if (apply === undefined) return { error: t('environmentSettings.unavailable') }
        const result = await apply.call(face, request.patch)
        return result.ok ? { view: result.value } : { error: result.error.message }
      }
      case 'reset': {
        const reset = face.globalSettingsReset
        if (reset === undefined) return { error: t('environmentSettings.unavailable') }
        const result = await reset.call(face, request.keys)
        return result.ok ? { view: result.value } : { error: result.error.message }
      }
      case 'validate': {
        const validate = face.validateToolchain
        if (validate === undefined) return { error: t('environmentSettings.unavailable') }
        const result = await validate.call(face, request.session, request.toolchain, request.path)
        return result.ok ? { validation: result.value } : { error: result.error.message }
      }
    }
  } catch (cause) {
    return { error: messageOf(cause) }
  }
}

/**
 * 用一份老形状的全局设置视图造出「只有 JDK 一行」的目录（旧宿主 / catalog 失败时的降级）。
 * @param view - `globalSettings()` 的视图。
 * @returns 目录视图。
 */
export function jdkOnlyCatalogOf(view: GlobalSettingsViewLike): GlobalSettingsCatalogViewLike {
  const value = view.values[toolchainSettingKeyOf('jdk', 'path')] ?? ''
  return {
    ...view,
    kinds: [{ kind: 'jdk', label: 'JDK', fields: [{ key: 'path', label: 'toolchain.jdk.path', type: 'path', value }] }],
  }
}

/** 读一次设置数据的结果。 */
export type EnvironmentSettingsLoadResult =
  | { readonly mode: 'loaded'; readonly catalog: GlobalSettingsCatalogViewLike; readonly note?: string | undefined }
  | { readonly mode: 'failed'; readonly error: string }

/**
 * 读一次设置数据（catalog 优先，失败退回 JDK 一行）。
 * @param face - `remote.runs` 的结构面。
 * @returns 加载结果。
 */
export async function loadEnvironmentSettings(
  face: EnvironmentSettingsFace | undefined,
): Promise<EnvironmentSettingsLoadResult> {
  if (face === undefined) return { mode: 'failed', error: t('environmentSettings.unavailable') }
  let catalogError: string | undefined
  const catalog = face.globalSettingsCatalog
  if (catalog !== undefined) {
    try {
      const result = await catalog.call(face)
      if (result.ok) {
        if (result.value.kinds.length > 0) return { mode: 'loaded', catalog: result.value }
      } else {
        catalogError = result.error.message
      }
    } catch (cause) {
      catalogError = messageOf(cause)
    }
  }
  try {
    const result = await face.globalSettings()
    if (!result.ok) return { mode: 'failed', error: result.error.message }
    const fallback = jdkOnlyCatalogOf(result.value)
    return catalogError === undefined ? { mode: 'loaded', catalog: fallback } : { mode: 'loaded', catalog: fallback, note: catalogError }
  } catch (cause) {
    return { mode: 'failed', error: messageOf(cause) }
  }
}

/**
 * 失败归属 → 行内错误文案键。
 * @param kind - 哪一步失败。
 * @returns locale 键。
 */
export function environmentSettingsFailureKeyOf(kind: EnvironmentSettingsFailureKind): WorkbenchLocaleKey {
  switch (kind) {
    case 'load':
      return 'environmentSettings.error.load'
    case 'save':
      return 'environmentSettings.error.save'
    case 'clear':
      return 'environmentSettings.error.clear'
    case 'validate':
      return 'environmentSettings.error.validate'
  }
}

/**
 * 一次远端失败 → 行内反馈。
 * @param kind - 失败归属。
 * @param message - 可读原因。
 * @returns 反馈。
 */
function failureFeedback(kind: EnvironmentSettingsFailureKind, message: string): ToolchainRowFeedback {
  return { status: 'error', message: { key: environmentSettingsFailureKeyOf(kind), params: { p1: message } } }
}

/** 一次保存 / 清除的编排结果（不碰 React 状态，便于单测）。 */
export interface ToolchainWriteOutcome {
  /** 写成功后的新视图；没写盘时为 undefined。 */
  readonly view?: GlobalSettingsViewLike | undefined
  /** 真的写盘了吗（校验不过 / 校验失败 / 写失败 → false）。 */
  readonly applied: boolean
  /** 行内反馈（版本 / 可读原因）；没有反馈时 undefined。 */
  readonly feedback?: ToolchainRowFeedback | undefined
}

/**
 * **保存一行**：先校验、通过才写盘。
 *
 * 顺序：路径字段且宿主有 `validateToolchain` 且拿得到会话 → 校验一次；
 * 校验不过就**返回不写盘**（草稿由调用方保留在输入框里）；校验失败 / 写失败都给
 * 可读原因。宿主没有校验端点或没有会话时降级为「直接写、不带版本」。
 * @param face - `remote.runs` 的结构面；不可用时 undefined。
 * @param input - 这一行的 kind / 类型 / 落盘键 / 要写的值 / 会话。
 * @returns 写盘结果。
 */
export async function saveToolchainValue(
  face: EnvironmentSettingsFace | undefined,
  input: {
    readonly session: string | undefined
    readonly kind: string
    readonly title: string
    readonly type: GlobalSettingsFieldType
    readonly storageKey: string
    readonly value: string
  },
): Promise<ToolchainWriteOutcome> {
  if (face === undefined) {
    return { applied: false, feedback: failureFeedback('save', t('environmentSettings.unavailable')) }
  }
  let validated: ToolchainValidationLike | undefined
  if (input.type === 'path' && face.validateToolchain !== undefined && input.session !== undefined) {
    const outcome = await runEnvironmentSettingsAction(face, {
      kind: 'validate',
      session: input.session,
      toolchain: input.kind,
      path: input.value,
    })
    if (outcome.error !== undefined) return { applied: false, feedback: failureFeedback('validate', outcome.error) }
    validated = outcome.validation
    if (validated !== undefined && !validated.ok) {
      return { applied: false, feedback: toolchainValidationFeedbackOf(validated, { kind: input.kind, title: input.title }) }
    }
  }
  const written = await runEnvironmentSettingsAction(face, {
    kind: 'apply',
    patch: { set: { [input.storageKey]: input.value } },
  })
  if (written.error !== undefined) return { applied: false, feedback: failureFeedback('save', written.error) }
  return {
    applied: true,
    view: written.view,
    feedback:
      validated === undefined ? undefined : toolchainValidationFeedbackOf(validated, { kind: input.kind, title: input.title }),
  }
}

/**
 * **清除一行**：直接 reset 那个键。不校验、不二次确认。
 * @param face - `remote.runs` 的结构面；不可用时 undefined。
 * @param storageKey - 落盘键。
 * @returns 写盘结果。
 */
export async function clearToolchainValue(
  face: EnvironmentSettingsFace | undefined,
  storageKey: string,
): Promise<ToolchainWriteOutcome> {
  if (face === undefined) {
    return { applied: false, feedback: failureFeedback('clear', t('environmentSettings.unavailable')) }
  }
  const outcome = await runEnvironmentSettingsAction(face, { kind: 'reset', keys: [storageKey] })
  if (outcome.error !== undefined) return { applied: false, feedback: failureFeedback('clear', outcome.error) }
  return { applied: true, view: outcome.view }
}

// ────────────────────────────── 纯视图（可 SSR） ──────────────────────────────

/** 正在执行的动作（scope = 落盘键）。 */
export interface EnvironmentSettingsBusy {
  readonly scope: string
  readonly action: EnvironmentSettingsActionKind
}

/**
 * 一条反馈：版本（✓）或一句可读原因。
 * @param feedback - 行的反馈。
 * @returns 反馈节点；没有反馈时 null。
 */
function feedbackLine(feedback: ToolchainRowFeedback, storageKey: string): ReactNode {
  if (feedback.status === 'ok') {
    if (feedback.version === undefined) return null
    return (
      <span className="dsh-wb-env-settings-version" data-wb-env-settings-version={storageKey}>
        {t('environmentSettings.versionOk', { p1: feedback.version })}
      </span>
    )
  }
  const className = feedback.status === 'invalid' ? 'dsh-wb-env-settings-invalid' : 'dsh-wb-env-settings-error'
  const marker =
    feedback.status === 'invalid'
      ? { 'data-wb-env-settings-invalid': storageKey, 'data-wb-env-settings-invalid-reason': feedback.reason }
      : { 'data-wb-env-settings-error': storageKey }
  return (
    <p className={className} role="alert" {...marker}>
      {t(feedback.message.key, feedback.message.params)}
    </p>
  )
}

/** 字段控件的 id（`<label htmlFor>` 用；dots 换成 dashes 保持普通 id 形状）。 */
function fieldInputId(storageKey: string): string {
  return `dsh-wb-env-settings-${storageKey.replace(/[^a-zA-Z0-9_-]/gu, '-')}`
}

/**
 * 一个字段的输入控件（path/string → 文本框；enum → select；boolean → 勾选；
 * secret → password）。
 * @param row - 这一行的模型。
 * @param disabled - busy 时禁用。
 * @param onDraftChange - 草稿变化。
 * @param describedBy - 说明文字的 id。
 * @returns 控件。
 */
function fieldControlOf(
  row: ToolchainRowModel,
  disabled: boolean,
  onDraftChange: (storageKey: string, value: string) => void,
  describedBy: string,
): ReactNode {
  const id = fieldInputId(row.storageKey)
  if (row.type === 'boolean') {
    return (
      <input
        id={id}
        className="dsh-wb-env-settings-checkbox"
        type="checkbox"
        checked={row.draft === 'true'}
        disabled={disabled}
        onChange={(event) => {
          onDraftChange(row.storageKey, event.target.checked ? 'true' : 'false')
        }}
        aria-describedby={describedBy}
        data-wb-env-settings-control="boolean"
        data-wb-env-settings-field-input={row.storageKey}
      />
    )
  }
  if (row.type === 'enum') {
    return (
      <select
        id={id}
        className="dsh-wb-env-settings-select"
        value={row.draft}
        disabled={disabled}
        onChange={(event) => {
          onDraftChange(row.storageKey, event.target.value)
        }}
        aria-describedby={describedBy}
        data-wb-env-settings-control="enum"
        data-wb-env-settings-field-input={row.storageKey}
      >
        <option value="">{t('environmentSettings.enum.unset')}</option>
        {row.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    )
  }
  const placeholder = row.placeholder ?? (row.type === 'path' ? `/path/to/${row.kind}` : '')
  return (
    <input
      id={id}
      className={row.type === 'path' ? 'dsh-wb-env-settings-input has-picker' : 'dsh-wb-env-settings-input'}
      type={row.secret ? 'password' : 'text'}
      value={row.draft}
      placeholder={placeholder}
      title={row.secret || row.draft === '' ? undefined : row.draft}
      spellCheck={false}
      autoComplete="off"
      disabled={disabled}
      onChange={(event) => {
        onDraftChange(row.storageKey, event.target.value)
      }}
      aria-describedby={describedBy}
      data-wb-env-settings-control={row.secret ? 'secret' : row.type}
      data-wb-env-settings-field-input={row.storageKey}
    />
  )
}

/** 表里一行的 props。 */
interface ToolchainRowProps {
  readonly row: ToolchainRowModel
  readonly busy: EnvironmentSettingsBusy | undefined
  readonly onDraftChange: (storageKey: string, value: string) => void
  readonly onSave: (storageKey: string) => void
  readonly onClear: (storageKey: string) => void
  readonly onPickDirectory: ((storageKey: string) => void) | undefined
}

/**
 * 一个工具链：扁平设置项（无卡片）。标题与小字说明在上，地址输入占满整行、
 * 右侧紧跟「选择目录」，保存 / 清除在下一行左对齐；校验反馈只在校验后出现在控件下方。
 * @param props - 见 {@link ToolchainRowProps}。
 * @returns 工具链设置项。
 */
function ToolchainRow(props: ToolchainRowProps): ReactNode {
  const { row, busy } = props
  const disabled = busy !== undefined
  const saving = busy !== undefined && busy.scope === row.storageKey && busy.action === 'save'
  const clearing = busy !== undefined && busy.scope === row.storageKey && busy.action === 'clear'
  const title = row.titleKey === undefined ? row.title : t(row.titleKey)
  const label = row.labelKey === undefined ? row.label : t(row.labelKey)
  const hint = tOptional(`environmentSettings.hint.${row.kind}` as WorkbenchLocaleKey) ?? t('environmentSettings.hint')
  const inputId = fieldInputId(row.storageKey)
  const hintId = `${inputId}-hint`
  return (
    <div
      className="dsh-wb-env-settings-item"
      role="group"
      data-wb-env-settings-row={row.kind}
      data-wb-env-settings-name={row.kind}
      aria-label={title}
    >
      <div className="dsh-wb-env-settings-main">
        <label className="dsh-wb-env-settings-label" htmlFor={inputId}>
          {label}
        </label>
        <p id={hintId} className="dsh-wb-env-settings-context">
          {hint}
        </p>
      </div>
      <div className="dsh-wb-env-settings-control">
        <div className="dsh-wb-env-settings-field-row">
          {fieldControlOf(row, disabled, props.onDraftChange, hintId)}
          {row.type !== 'path' ? null : (
            <button
              type="button"
              className="dsh-wb-env-settings-icon-btn"
              disabled={disabled || props.onPickDirectory === undefined}
              aria-label={`${t('path.chooseDirectory')}：${label}`}
              title={t('path.chooseDirectory')}
              onClick={() => {
                props.onPickDirectory?.(row.storageKey)
              }}
              data-wb-env-settings-pick={row.storageKey}
            >
              <IconFolderOutline16 size={16} />
            </button>
          )}
        </div>
        {row.canSave || saving || row.configured || clearing ? (
          <div className="dsh-wb-env-settings-actions">
            {row.canSave || saving ? (
              <button
                type="button"
                className="dsh-wb-env-settings-btn is-primary"
                disabled={disabled || !row.canSave}
                onClick={() => {
                  props.onSave(row.storageKey)
                }}
                data-wb-env-settings-save={row.storageKey}
              >
                {saving ? t('environmentSettings.saving') : t('environmentSettings.save')}
              </button>
            ) : null}
            {row.configured || clearing ? (
              <button
                type="button"
                className="dsh-wb-env-settings-btn is-quiet"
                disabled={disabled || !row.configured}
                onClick={() => {
                  props.onClear(row.storageKey)
                }}
                data-wb-env-settings-clear={row.storageKey}
              >
                {clearing ? t('environmentSettings.clearing') : t('environmentSettings.clear')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {row.feedback === undefined ? null : (
        <div className="dsh-wb-env-settings-feedback">{feedbackLine(row.feedback, row.storageKey)}</div>
      )}
    </div>
  )
}

/** 设置页纯视图的 props（全部状态由外部给，SSR 测试直接驱动）。 */
export interface EnvironmentSettingsViewProps {
  /** false = 宿主没有全局设置端点（旧宿主 / runs 没加载）。 */
  readonly available: boolean
  /** 表格模型；undefined = 正在读取（或读取失败，见 `loadError`）。 */
  readonly model: ToolchainSettingsModel | undefined
  /** 正在执行的动作（非空时禁用输入与按钮）。 */
  readonly busy?: EnvironmentSettingsBusy | undefined
  /** 加载失败的可读原因。 */
  readonly loadError?: string | undefined
  readonly onDraftChange: (storageKey: string, value: string) => void
  readonly onSave: (storageKey: string) => void
  readonly onClear: (storageKey: string) => void
  readonly onPickDirectory?: ((storageKey: string) => void) | undefined
}

/**
 * 「环境与工具链」设置页的**纯视图**：每个工具链一条扁平设置项。
 *
 * 只读 props：不取数、不写远端、不碰上下文 —— SSR 测试可以直接喂每一种状态。
 * @param props - 见 {@link EnvironmentSettingsViewProps}。
 * @returns 设置页正文。
 */
export function EnvironmentSettingsView(props: EnvironmentSettingsViewProps): ReactNode {
  const model = props.model
  // 这块面板只挂在「IDE 配置」某个工具链节下面（页面已声明带名字的节 region），
  // 所以不再嵌套一个同名 region；表头 / 全局设置文件行 / 诊断 / 页脚提示都是域级
  // 信息，归每个域的「高级」节（见 `advanced-settings.tsx`），这里不再画。
  return (
    <div className="dsh-wb-env-settings" data-wb-env-settings="">
      {props.available ? null : (
        <p className="dsh-wb-env-settings-notice" role="status" data-wb-env-settings-unavailable="">
          {t('environmentSettings.unavailable')}
        </p>
      )}
      {!props.available ? null : model === undefined ? (
        props.loadError === undefined ? (
          <p className="dsh-wb-env-settings-status" data-wb-env-settings-loading="">
            {t('environmentSettings.loading')}
          </p>
        ) : (
          <p className="dsh-wb-env-settings-error" role="alert" data-wb-env-settings-error="load">
            {t('environmentSettings.error.load', { p1: props.loadError })}
          </p>
        )
      ) : model.rows.length === 0 ? (
        <p className="dsh-wb-env-settings-note" data-wb-env-settings-kind-missing="">
          {t('environmentSettings.kindMissing')}
        </p>
      ) : (
        <div className="dsh-wb-env-settings-cards" data-wb-env-settings-table="single">
          {model.rows.map((row) => (
            <ToolchainRow
              key={row.storageKey}
              row={row}
              busy={props.busy}
              onDraftChange={props.onDraftChange}
              onSave={props.onSave}
              onClear={props.onClear}
              onPickDirectory={props.onPickDirectory}
            />
          ))}
        </div>
      )}
    </div>
  )
}

// ────────────────────────────── 容器（取数 + 动作） ──────────────────────────────

/** Hook 的返回值。 */
interface EnvironmentSettingsState {
  readonly available: boolean
  readonly model: ToolchainSettingsModel | undefined
  readonly busy: EnvironmentSettingsBusy | undefined
  readonly loadError: string | undefined
  setDraft(storageKey: string, value: string): void
  pickDirectory(storageKey: string): void
  saveRow(storageKey: string): void
  clearRow(storageKey: string): void
}

/**
 * 设置页的取数 / 动作 hook。
 * @returns 视图状态与动作。
 */
export function useEnvironmentSettings(onlyKind?: string): EnvironmentSettingsState {
  const face = environmentSettingsFace()
  const available = face !== undefined
  // 校验要工作区作用域（宿主第一个参数是会话 id）。拿不到会话时保存不校验。
  const session = useCurrentSession()
  const [catalog, setCatalog] = useState<GlobalSettingsCatalogViewLike | undefined>(undefined)
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  const [feedback, setFeedback] = useState<Readonly<Record<string, ToolchainRowFeedback>>>({})
  const [busy, setBusy] = useState<EnvironmentSettingsBusy | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)

  // 读一次：catalog 优先；旧宿主 / catalog 失败退回 JDK 一行（页面里给可读说明）。
  //
  // ★ 依赖只放 `available` 布尔，不直接放 `face` 对象：`ctx.get('remote.runs')`
  //   每次调用可能返回新的结构代理，把对象放进依赖会让 effect 在每次渲染后重跑
  //   （真机表现为设置页一直「正在读取」并向宿主刷请求）。服务从无到有时
  //   `available` 会翻转，仍能触发一次加载。
  useEffect(() => {
    const current = environmentSettingsFace()
    if (current === undefined) return
    let alive = true
    setCatalog(undefined)
    setDrafts({})
    setFeedback({})
    setBusy(undefined)
    setLoadError(undefined)
    void loadEnvironmentSettings(current).then(
      (result) => {
        if (!alive) return
        if (result.mode === 'failed') {
          setLoadError(result.error)
          return
        }
        setCatalog(result.catalog)
        setDrafts(environmentSettingsDraftsOf(result.catalog))
      },
      (cause: unknown) => {
        if (alive) setLoadError(messageOf(cause))
      },
    )
    return () => {
      alive = false
    }
  }, [available])

  const model = toolchainSettingsModelOf(catalog, drafts, feedback, onlyKind)

  /**
   * 写一行的反馈（undefined = 清掉）。
   * @param scope - 落盘键。
   * @param next - 反馈。
   */
  const setFeedbackOf = (scope: string, next: ToolchainRowFeedback | undefined): void => {
    setFeedback((previous) => {
      const copy = { ...previous }
      if (next === undefined) delete copy[scope]
      else copy[scope] = next
      return copy
    })
  }

  /** 用返回的 `GlobalSettingsView` 刷新目录（kinds 不变，只换文件状态与值）。 */
  const mergeView = (view: GlobalSettingsViewLike): void => {
    setCatalog((previous) =>
      previous === undefined
        ? previous
        : {
            ...previous,
            path: view.path,
            exists: view.exists,
            values: view.values,
            legacy: view.legacy,
            diagnostics: view.diagnostics,
          },
    )
  }

  /**
   * 保存一行：**先校验、通过才写**（判定在 {@link saveToolchainValue} 里）。
   * 校验不通过时草稿留在输入框里，只多出一句可读原因。
   * @param storageKey - 落盘键。
   */
  const saveRow = (storageKey: string): void => {
    const row = model?.rows.find((item) => item.storageKey === storageKey)
    if (row === undefined || !row.canSave) return
    setBusy({ scope: storageKey, action: 'save' })
    setFeedbackOf(storageKey, undefined)
    void saveToolchainValue(environmentSettingsFace(), {
      session,
      kind: row.kind,
      title: row.title,
      type: row.type,
      storageKey,
      value: row.draft,
    }).then((outcome) => {
      setBusy(undefined)
      if (outcome.view !== undefined) {
        const view = outcome.view
        mergeView(view)
        setDrafts((previous) => ({ ...previous, [storageKey]: view.values[storageKey] ?? '' }))
      }
      setFeedbackOf(storageKey, outcome.feedback)
    })
  }

  /**
   * 清除一行：直接 reset 那个键，回到「未配置」。不校验、不二次确认。
   * @param storageKey - 落盘键。
   */
  const clearRow = (storageKey: string): void => {
    setBusy({ scope: storageKey, action: 'clear' })
    setFeedbackOf(storageKey, undefined)
    void clearToolchainValue(environmentSettingsFace(), storageKey).then((outcome) => {
      setBusy(undefined)
      if (outcome.view !== undefined) {
        const view = outcome.view
        mergeView(view)
        setDrafts((previous) => ({ ...previous, [storageKey]: view.values[storageKey] ?? '' }))
      }
      setFeedbackOf(storageKey, outcome.feedback)
    })
  }

  /**
   * 选目录：打开平台应用内目录浏览器，选中后写进草稿（仍需用户点保存才校验并落盘）。
   * @param storageKey - 落盘键。
   */
  const pickDirectory = (storageKey: string): void => {
    setFeedbackOf(storageKey, undefined)
    requestDirectoryPick({
      apply: (picked) => {
        setDrafts((previous) => ({ ...previous, [storageKey]: picked }))
      },
      onError: (message) => {
        setFeedbackOf(storageKey, { status: 'error', message: { key: 'path.pickFailed', params: { p1: message } } })
      },
    })
  }

  return {
    available,
    model,
    busy,
    loadError,
    setDraft: (storageKey, value) => {
      setDrafts((previous) => ({ ...previous, [storageKey]: value }))
      setFeedbackOf(storageKey, undefined)
    },
    pickDirectory,
    saveRow,
    clearRow,
  }
}

/** 单节面板的 props：`kind` = 只渲染这一种工具链（工具链节的唯一生产形态）。 */
export interface EnvironmentSettingsSectionProps {
  readonly kind: string
}

/**
 * 「环境与工具链」节的**面板正文**：只画这个 kind 的一行。
 *
 * 没有整页形态：旧「环境与工具链」页已按域退场（spec 迁移与退场），这个组件只
 * 作为某个工具链节的面板存在（页面的节 region 提供标题）。
 *
 * @param props - 见 {@link EnvironmentSettingsSectionProps}。
 * @returns 设置页。
 */
export function EnvironmentSettingsSection(props: EnvironmentSettingsSectionProps): ReactNode {
  const state = useEnvironmentSettings(props.kind)
  return (
    <EnvironmentSettingsView
      available={state.available}
      model={state.model}
      busy={state.busy}
      loadError={state.loadError}
      onDraftChange={state.setDraft}
      onSave={state.saveRow}
      onClear={state.clearRow}
      onPickDirectory={state.pickDirectory}
    />
  )
}
