/**
 * 项目配置弹窗（票 07）的**纯逻辑**：draft 模型、环境变量解析、校验、
 * workspace → session 解析、焦点陷阱下标。
 *
 * 这些逻辑单独成文件是为了能在 node 里直接跑（仓库没有 jsdom/react-test-renderer，
 * 事件级测试没有通道）。组件只负责"把 draft 画出来 + 把点击转成 draft 变更"。
 *
 * ## 数据形状（唯一来源是 03 的 `runs/src/launch/contract.ts`）
 *
 * 客户端跨 bundle 拿不到 runs 包的类型（包的 `exports` 只暴露入口），所以这里用
 * **结构性镜像**：字段名与 03 的 `ProjectConfig` / `ProjectConfigView` 逐字一致，
 * 走 JSON 远端传输。这是仓库里既有的跨 bundle 做法（不复制对方的实现，只描述
 * 真正用到的传输形状）。
 *
 * ## 语言分组字段来自 shared 契约
 *
 * 分组 schema（`ProjectConfigGroup`）的类型**从 `@zhangzhian/dsh-ide-shared/language`
 * import type**（D-B3-4）：shared 的 type-only import 零运行时、且内联进每个
 * bundle —— 手抄第二份 interface 会漂移。
 */
import type { ProjectConfigGroup } from './types.js'
import { t } from '../locale/index.js'

/** 工具链字段（开放联合；语言插件可以声明 python 等）。 */
export type ToolchainField = 'jdk' | 'maven' | 'node' | (string & {})

/** 项目配置里 `run.port` 的形状（= 03 的 `LaunchPortPolicy`）。 */
export interface ProjectPortPolicy {
  readonly mode: 'auto' | 'off'
  readonly expected?: number
}

/** 项目级运行默认值（= 03 的 `ProjectRunDefaults`）。 */
export interface ProjectRunDefaultsValues {
  readonly cwd?: string
  readonly jvmArgs?: readonly string[]
  readonly programArgs?: readonly string[]
  readonly port?: ProjectPortPolicy
}

/** `.dshremote/project.json` 的内容（= 03 的 `ProjectConfig`）。 */
export interface ProjectConfigValues {
  readonly toolchain?: Readonly<Partial<Record<ToolchainField, string>>>
  readonly env?: Readonly<Record<string, string>>
  readonly run?: ProjectRunDefaultsValues
}

/** 一条项目配置读诊断（= 03 的 `ProjectConfigDiagnostic`）。 */
export interface ProjectConfigDiagnostic {
  readonly code: string
  readonly message: string
}

/** `runs/projectConfig` / `runs/projectConfigSave` 的返回体（= `ProjectConfigView`）。 */
export interface ProjectConfigView {
  readonly path: string
  readonly exists: boolean
  readonly config: ProjectConfigValues
  readonly diagnostics: readonly ProjectConfigDiagnostic[]
}

/** 一个可选的工具链条目（= `runs/launchToolchains` 的 entries 项）。 */
export interface WorkspaceToolchainEntry {
  readonly id: string
  readonly kind: 'jdk' | 'maven' | 'node'
  readonly path: string
  readonly source: 'detected' | 'manual'
  readonly label?: string
  /** 探测到的版本（B7-03：runs 系统发现给出；`21.0.12` / `3.9.9`）。 */
  readonly version?: string
  /** 工作区自带的可执行入口（`mvnw` / `gradlew`）。 */
  readonly wrapper?: boolean
}

/** `runs/launchToolchains` 的返回体。 */
export interface WorkspaceToolchainsView {
  readonly resolved: Readonly<Record<string, string | undefined>>
  readonly entries: readonly WorkspaceToolchainEntry[]
  readonly line: string
  readonly diagnostics: readonly string[]
}

/** 编辑中的表单状态（全是字符串：文本框原样存，保存时才解析）。 */
export interface ProjectConfigDraft {
  /** 工具链路径（只有 provider 声明了的字段才会显示/写回）。 */
  readonly toolchain: Readonly<Record<string, string>>
  /** `KEY=value`，一行一个。 */
  readonly env: string
  readonly cwd: string
  /** 一行一个。 */
  readonly jvmArgs: string
  /** 一行一个。 */
  readonly programArgs: string
  readonly portMode: 'auto' | 'off'
  readonly portExpected: string
}

/** 保存结果：配置或**第一条**可读错误。 */
export type DraftResult =
  | { readonly ok: true; readonly values: ProjectConfigValues }
  | { readonly ok: false; readonly error: string }

/** 环境变量名（与 03 host 侧同一规则）。 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

/** 参数/环境变量值里不允许的字符（换行会把一个值拆成两个）。 */
const FORBIDDEN_TEXT = /[\r\n\u0000]/u

/** 一个环境变量名/值是否合法（表格输入行内校验用）。 */
export function validEnvName(name: string): boolean {
  return ENV_NAME.test(name)
}

// ────────────────────────── Maven 下载的契约镜像 ──────────────────────────
//
// 与 runs 的 `launch/toolchain-contract.ts` 逐字对齐（跨 bundle 只能声明结构，不能
// import 对方实现）。
//
// ★ toolchain-explicit 票 05/06：候选视图（`ToolchainCandidatesView` / 候选行 /
//   提示 / wrapper 信息）整条删除 —— 解析只剩显式三层，弹窗不再列候选。

/** `mavenInstall` 的返回体（= runs 的 `MavenInstallResult`；只声明 UI 消费的字段）。 */
export interface MavenInstallResult {
  readonly ok: boolean
  readonly plan?: 'installed' | 'download' | 'error'
  readonly root?: string
  readonly version?: string
  readonly skipped?: boolean
  readonly reason?: string
  readonly hint?: string
  readonly cancelled?: boolean
}

/**
 * `toolchainInstall` 的返回体（= shared 的 `ToolchainInstallResult`；只声明 UI 消费的字段）。
 *
 * 写成扁平结构而不是判别联合：这是跨 bundle 的 JSON 形状，客户端只关心
 * 「成功/失败 + 版本 + 安装目录（`value`）+ 可读原因」；`value` 与旧端点
 * `mavenInstall` 的 `root` 在 `remote.ts` 归一成同一个 UI 字段。
 */
export interface ToolchainInstallResult {
  readonly ok: boolean
  /** 安装目录（新通用端点用这个键）。 */
  readonly value?: string
  readonly version?: string
  readonly reason?: string
  readonly hint?: string
  readonly stage?: string
  readonly cancelled?: boolean
  readonly details?: Readonly<Record<string, unknown>>
}

/** 一张环境变量表格行（draft.env 是 `KEY=value` 文本；表格是它的可编辑投影）。 */
export interface EnvRow {
  readonly key: string
  readonly value: string
  /** 行内可读错误（空 key / 非法名 / 重复 / 值里带换行）；undefined = 这行没问题。 */
  readonly error?: string
}

/** `draft.env` → 表格行 + 逐条错误。 */
export interface EnvTable {
  readonly rows: readonly EnvRow[]
  /** 逐条可读错误（`line N: …`；保存失败时显示在状态行）。 */
  readonly errors: readonly string[]
}

/** 空 draft（工具链三个键都空）。 */
export function emptyDraft(): ProjectConfigDraft {
  return {
    toolchain: { jdk: '', maven: '', node: '' },
    env: '',
    cwd: '',
    jvmArgs: '',
    programArgs: '',
    portMode: 'auto',
    portExpected: '',
  }
}

/**
 * 已保存配置 → 表单初值（**恢复层**）。
 *
 * 缺省字段映射成空串/空列表；保存时再按"空 = 不写"落盘 —— 打开一次弹窗不会
 * 让旧配置多出空字段（和票 01 的对话框同一取舍）。
 * @param values - 已保存配置。
 * @returns 表单状态。
 */
export function draftOf(values: ProjectConfigValues): ProjectConfigDraft {
  const base = emptyDraft()
  const toolchain: Record<string, string> = {}
  for (const [field, value] of Object.entries(values.toolchain ?? {})) toolchain[field] = value ?? ''
  for (const field of ['jdk', 'maven', 'node']) toolchain[field] ??= ''
  return {
    toolchain,
    env: Object.entries(values.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    cwd: values.run?.cwd ?? '',
    jvmArgs: (values.run?.jvmArgs ?? []).join('\n'),
    programArgs: (values.run?.programArgs ?? []).join('\n'),
    portMode: values.run?.port?.mode === 'off' ? 'off' : base.portMode,
    portExpected: values.run?.port?.expected === undefined ? '' : String(values.run.port.expected),
  }
}

/**
 * 下载成功后把安装目录写进对应工具链字段（纯函数；Maven / Gradle 同一条路径）。
 *
 * 安装结果里的 `root` 就是用户要填的路径 —— 让他自己再抄一遍既多余又容易抄错。
 * 空值不覆盖（宿主没报告目录时保留用户已有输入）。
 * @param draft - 当前表单。
 * @param field - 工具链字段。
 * @param root - 安装目录。
 * @returns 新表单（没有可写值时原样返回）。
 */
export function withToolchainPath(draft: ProjectConfigDraft, field: ToolchainField, root: string): ProjectConfigDraft {
  const value = root.trim()
  if (value === '') return draft
  return { ...draft, toolchain: { ...draft.toolchain, [field]: value } }
}

/** 多行文本 → 数组（去空行、去首尾空白）。 */
export function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * `KEY=value` 多行 → 对象；坏行**逐条报错**，不静默丢。
 *
 * 票 07 起加了**重复 key** 检测（表格里两行同名会静默丢掉后一行，用户看不出来）。
 * @param text - 多行文本。
 * @returns 环境变量表 + 错误。
 */
export function parseEnvLines(text: string): { env: Record<string, string>; errors: string[] } {
  const table = envRowsOf(text)
  const env: Record<string, string> = {}
  for (const row of table.rows) {
    if (row.error !== undefined) continue
    env[row.key] = row.value
  }
  return { env, errors: [...table.errors] }
}

/**
 * `draft.env`（`KEY=value` 文本）→ 表格投影（**纯函数**，弹窗与测试共用）。
 *
 * 规则：
 * - 空行忽略；行内 `=` 右边全部是值（值里允许 `=`）；
 * - 没有 `=` 的行保留成"只有 key"的行（错误就地显示，不静默丢）；
 * - 同名 key 的**后出现行**报重复错误（第一行赢，与 `parseEnvLines` 一致）。
 * @param text - 多行文本。
 * @returns 表格行 + 逐条错误。
 */
export function envRowsOf(text: string): EnvTable {
  const rows: EnvRow[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (line === '') continue
    const lineNumber = index + 1
    const cut = line.indexOf('=')
    const key = (cut < 0 ? line : line.slice(0, cut)).trim()
    const value = cut < 0 ? '' : line.slice(cut + 1)
    let error: string | undefined
    if (cut < 0) {
      error = `line ${String(lineNumber)}: expected KEY=value, got ${JSON.stringify(line)}`
    } else if (key === '') {
      error = `line ${String(lineNumber)}: the environment variable name must not be empty`
    } else if (!ENV_NAME.test(key)) {
      error = `line ${String(lineNumber)}: "${key}" is not a valid environment variable name`
    } else if (seen.has(key)) {
      error = `line ${String(lineNumber)}: duplicate environment variable "${key}"`
    } else if (FORBIDDEN_TEXT.test(value)) {
      error = `line ${String(lineNumber)}: value must not contain line breaks`
    }
    if (error === undefined) seen.add(key)
    if (error !== undefined) errors.push(error)
    rows.push({ key, value, ...(error === undefined ? {} : { error }) })
  }
  return { rows, errors }
}

/**
 * 表格行 → `draft.env` 文本（行的空 `key` 也保留，用户还能改回来）。
 * @param rows - 表格行（只取 key/value）。
 * @returns 多行文本。
 */
export function envTextOf(rows: readonly Pick<EnvRow, 'key' | 'value'>[]): string {
  return rows.map((row) => `${row.key}=${row.value}`).join('\n')
}

/**
 * 改表格里的一行（**纯函数**：文本进、文本出）。
 * @param text - 当前 `draft.env`。
 * @param index - 行下标。
 * @param patch - 要改的字段。
 * @returns 新文本；下标越界时原样返回。
 */
export function patchEnvRow(
  text: string,
  index: number,
  patch: Partial<Pick<EnvRow, 'key' | 'value'>>,
): string {
  const rows = envRowsOf(text).rows.map((row) => ({ key: row.key, value: row.value }))
  const current = rows[index]
  if (current === undefined) return text
  rows[index] = { ...current, ...patch }
  return envTextOf(rows)
}

/**
 * 追加一行空变量（`NEW_VAR=`）。
 * @param text - 当前 `draft.env`。
 * @returns 新文本。
 */
export function addEnvRow(text: string): string {
  const rows = envRowsOf(text).rows.map((row) => ({ key: row.key, value: row.value }))
  rows.push({ key: '', value: '' })
  return envTextOf(rows)
}

/**
 * 删除一行。
 * @param text - 当前 `draft.env`。
 * @param index - 行下标。
 * @returns 新文本；下标越界时原样返回。
 */
export function removeEnvRow(text: string, index: number): string {
  const rows = envRowsOf(text).rows
  if (rows[index] === undefined) return text
  return envTextOf(rows.filter((_row, current) => current !== index).map((row) => ({ key: row.key, value: row.value })))
}

/**
 * 弹窗关闭意图（**纯函数**：脏检查 / 保存中）。
 *
 * - `busy` → `blocked`（保存中不许关，避免用户以为改动丢了）；
 * - `dirty` → `confirm`（先弹未保存确认；Esc / 取消 / 点遮罩同一个入口）；
 * - 否则 → `close`。
 *
 * 「已经点过放弃改动」由容器的确认动作直接关闭（`onConfirmDiscard`），不再进
 * 这个函数 —— 所以确认条出现时再按 Esc 是**取消确认继续编辑**，不是丢改动。
 * @param input - 弹窗状态。
 * @returns 关窗结论。
 */
export function closeDecision(input: {
  readonly dirty: boolean
  readonly busy: boolean
}): 'close' | 'confirm' | 'blocked' {
  if (input.busy) return 'blocked'
  if (input.dirty) return 'confirm'
  return 'close'
}

/**
 * 项目级工作目录是否安全（工作区相对、不许绝对路径 / `..`）。
 * @param cwd - 候选路径。
 * @returns 不安全时的可读原因。
 */
export function unsafeRunCwdReason(cwd: string): string | undefined {
  if (cwd === '') return undefined
  const normalized = cwd.replaceAll('\\', '/')
  if (normalized.startsWith('/')) return 'the working directory must be workspace-relative, not absolute'
  if (/^[a-zA-Z]:\//.test(normalized)) return 'the working directory must be workspace-relative, not absolute'
  if (normalized.split('/').includes('..')) return 'the working directory must not climb out of the workspace with ".."'
  return undefined
}

/**
 * 表单 → 可保存的配置（**保存层**）。
 *
 * 规则：空工具链 = 不写；空 env/run 段 = 不写；端口留空 = 不设 expected；
 * 校验错误逐条说清楚（错误消息给弹窗直接显示）。
 * @param draft - 表单状态。
 * @param declared - 当前 provider 声明的工具链字段（只写这些键）。
 * @returns 配置或可读错误。
 */
export function draftToValues(
  draft: ProjectConfigDraft,
  declared: readonly ToolchainField[],
  base?: ProjectConfigValues,
): DraftResult {
  const parsedEnv = parseEnvLines(draft.env)
  if (parsedEnv.errors.length > 0) {
    return { ok: false, error: `Invalid environment variables — ${parsedEnv.errors.join('; ')}` }
  }

  /*
   * 先保留磁盘上已有的未知工具链键（其它语言插件写的 python/node 等），再按
   * 本次声明字段覆盖/清除。否则「打开弹窗保存一次」会把别的语言的配置洗掉。
   */
  const toolchain: Record<string, string> = {}
  for (const [field, value] of Object.entries(base?.toolchain ?? {})) {
    if (typeof value === 'string' && value !== '') toolchain[field] = value
  }
  for (const field of declared) {
    const value = (draft.toolchain[field] ?? '').trim()
    if (value !== '') toolchain[field] = value
    else delete toolchain[field]
  }

  const jvmArgs = linesOf(draft.jvmArgs)
  for (const value of jvmArgs) {
    if (FORBIDDEN_TEXT.test(value)) return { ok: false, error: 'JVM arguments must not contain line breaks' }
  }
  const programArgs = linesOf(draft.programArgs)
  for (const value of programArgs) {
    if (FORBIDDEN_TEXT.test(value)) return { ok: false, error: 'Program arguments must not contain line breaks' }
  }

  const badCwd = unsafeRunCwdReason(draft.cwd.trim())
  if (badCwd !== undefined) return { ok: false, error: badCwd }

  const port = portOf(draft)
  if (!port.ok) return { ok: false, error: port.error }

  const run: {
    cwd?: string
    jvmArgs?: string[]
    programArgs?: string[]
    port?: ProjectPortPolicy
  } = {}
  if (draft.cwd.trim() !== '') run.cwd = draft.cwd.trim()
  if (jvmArgs.length > 0) run.jvmArgs = jvmArgs
  if (programArgs.length > 0) run.programArgs = programArgs
  if (port.value !== undefined) run.port = port.value

  const values: ProjectConfigValues = {
    ...(Object.keys(toolchain).length === 0 ? {} : { toolchain }),
    ...(Object.keys(parsedEnv.env).length === 0 ? {} : { env: parsedEnv.env }),
    ...(Object.keys(run).length === 0 ? {} : { run }),
  }
  return { ok: true, values }
}

/**
 * 端口输入框 → 端口策略。
 * @param draft - 表单状态。
 * @returns 策略或可读错误。
 */
function portOf(
  draft: ProjectConfigDraft,
): { ok: true; value: ProjectPortPolicy | undefined } | { ok: false; error: string } {
  const raw = draft.portExpected.trim()
  if (raw === '') {
    return draft.portMode === 'off' ? { ok: true, value: { mode: 'off' } } : { ok: true, value: undefined }
  }
  if (!/^\d+$/u.test(raw)) {
    return { ok: false, error: `The expected port must be a number between 1 and 65535 (got ${JSON.stringify(raw)})` }
  }
  const expected = Number(raw)
  if (!Number.isInteger(expected) || expected < 1 || expected > 65_535) {
    return { ok: false, error: `The expected port must be between 1 and 65535 (got ${raw})` }
  }
  return { ok: true, value: { mode: draft.portMode, expected } }
}

/**
 * 当前 provider 声明的工具链字段（按 jdk → maven → node 的固定顺序去重）。
 *
 * 决定弹窗「工具链」分组渲染哪几个输入框；没 provider 时返回空数组（降级）。
 * @param groups - 已注册的语言分组。
 * @returns 字段列表。
 */
export function toolchainFieldsOf(groups: readonly ProjectConfigGroup[]): ToolchainField[] {
  const order: readonly string[] = ['jdk', 'maven', 'node']
  const declared = new Set<ToolchainField>()
  for (const group of groups) for (const field of group.toolchains) declared.add(field)
  const known = order.filter((field) => declared.has(field))
  const extra = [...declared].filter((field) => !order.includes(field)).sort()
  return [...known, ...extra]
}

/** 一次「表单 → 配置」的比较键（dirty 判定用；顺序稳定）。 */
export function draftSignature(draft: ProjectConfigDraft): string {
  return JSON.stringify({
    toolchain: draft.toolchain,
    env: draft.env,
    cwd: draft.cwd,
    jvmArgs: draft.jvmArgs,
    programArgs: draft.programArgs,
    portMode: draft.portMode,
    portExpected: draft.portExpected,
  })
}

// ────────────────────── 票 05：项目配置 × 全局设置（继承 / 设为全局默认） ──────────────────────
//
// 全局设置目录的形状（`remote.runs.globalSettingsCatalog()` 的返回）只镜像**用到的
// 部分**：kinds → fields（key/value）。跨 bundle 不 import runs 包，与上面的候选
// 契约镜像同一做法；端点缺失时 `loadProjectConfigGlobals()` 返回 undefined，弹窗
// 静默不显示「继承全局」，不影响项目配置本身。

/** 全局设置里的一个字段（结构子集）。 */
export interface ProjectConfigGlobalFieldLike {
  /** 字段键（相对 kind；落盘为 `<kind>.<key>`）。 */
  readonly key: string
  /** 当前值（空串 = 未设置）。 */
  readonly value: string
}

/** 全局设置里的一个工具链 kind（结构子集）。 */
export interface ProjectConfigGlobalKindLike {
  readonly kind: string
  readonly label?: string
  /** IDE 配置的域声明（工具链行按语言域分组用；旧宿主可省略）。 */
  readonly domain?: { readonly id: string }
  readonly fields: readonly ProjectConfigGlobalFieldLike[]
}

/** `globalSettingsCatalog()` 响应里「继承全局」用得到的结构子集。 */
export interface ProjectConfigGlobalCatalogLike {
  readonly kinds: readonly ProjectConfigGlobalKindLike[]
}

/**
 * 工具链字段 → 全局设置键（**由 catalog 决定**，外壳不写死语言映射）。
 *
 * 字段 id 与工具链 kind 同名；取该 kind 的第一条字段（jdk→path、maven→command…）。
 * catalog 里没有这个 kind 时退回 `<field>.path`（未知键由宿主原样保留）。
 * @param field - 工具链字段 id。
 * @param catalog - 全局设置目录（可省略）。
 * @returns 全局键。
 */
export function globalKeyOfField(
  field: ToolchainField,
  catalog?: ProjectConfigGlobalCatalogLike,
): string {
  const kind = catalog?.kinds.find((item) => item.kind === field)
  const key = kind?.fields[0]?.key ?? 'path'
  return `${field}.${key}`
}

/** 一个工具链字段的「全局默认」行（视图只吃这份数据）。 */
export interface ProjectConfigGlobalRow {
  readonly field: ToolchainField
  /** 全局设置键（`globalKeyOfField`；catalog 认识时用 catalog 的 kind/field 拼）。 */
  readonly globalKey: string
  /** 全局值；未设置 / catalog 里没有这个字段时 undefined。 */
  readonly globalValue: string | undefined
  /** 项目里的当前值（草稿；空串 = 未覆盖）。 */
  readonly projectValue: string
  /** 项目没填、全局有值 → 显示「继承全局：<值>」。 */
  readonly inherited: boolean
  /** 项目有值且与全局值不同 → 可「设为全局默认」。 */
  readonly canSetGlobal: boolean
}

/**
 * 草稿 + 全局目录 → 每个工具链字段的「继承 / 设为全局」行。
 *
 * `catalog === undefined`（旧宿主 / 端点没装）→ 空数组：视图静默不显示。
 * `projectValues` 省略时按「项目没填」处理（只看全局值）。
 * @param catalog - 全局设置目录（结构子集）。
 * @param toolchainFields - 弹窗要渲染的工具链字段。
 * @param projectValues - 草稿里的项目值（`draft.toolchain`）。
 * @returns 行（保持字段顺序）。
 */
export function projectConfigGlobalRowsOf(
  catalog: ProjectConfigGlobalCatalogLike | undefined,
  toolchainFields: readonly ToolchainField[],
  projectValues: Readonly<Partial<Record<ToolchainField, string>>> = {},
): ProjectConfigGlobalRow[] {
  if (catalog === undefined) return []
  return toolchainFields.map((field) => {
    const kind = catalog.kinds.find((item) => item.kind === field)
    const catalogField = kind?.fields[0]
    const mappedKey = globalKeyOfField(field, catalog)
    const kindName = field
    const trimmedGlobal = catalogField?.value.trim() ?? ''
    const globalValue = trimmedGlobal === '' ? undefined : catalogField?.value
    const projectValue = projectValues[field] ?? ''
    return {
      field,
      globalKey: catalogField === undefined ? mappedKey : `${kindName}.${catalogField.key}`,
      globalValue,
      projectValue,
      inherited: globalValue !== undefined && projectValue.trim() === '',
      canSetGlobal:
        projectValue.trim() !== '' &&
        (globalValue === undefined || globalValue.trim() !== projectValue.trim()),
    }
  })
}

// ───────────────────── 项目工具链状态（弹窗的展示真相） ─────────────────────

/**
 * 一个工具链字段对**这个项目**到底意味着什么。
 *
 * - `project`：项目配置显式覆盖（草稿里非空；是否已保存看 `dirty`）；
 * - `inherited`：项目未覆盖，工作区默认解析到全局默认/机器级有效值；
 * - `workspace`：项目自带 wrapper（工作区事实，不是用户选的全局值）；
 * - `missing`：项目未覆盖，工作区也没有解析出可用工具。
 */
export type ProjectToolchainOrigin = 'project' | 'inherited' | 'workspace' | 'missing'

/** 工具链页一行所需的事实（纯数据，不拼人话）。 */
export interface ProjectToolchainRowModel {
  readonly field: ToolchainField
  readonly origin: ProjectToolchainOrigin
  /** 草稿里的项目值（空串 = 没有覆盖）。 */
  readonly projectValue: string
  /** 真实生效的路径/命令（继承、wrapper 或已保存的项目覆盖可用时才有）。 */
  readonly effectivePath?: string
  readonly version?: string
  /** 项目草稿与已保存值不同（项目覆盖尚未保存）。 */
  readonly dirty: boolean
  /** 已保存过项目覆盖，草稿清空了它，但还没点应用/确定。 */
  readonly pendingRemoval: boolean
  /** 磁盘上已保存的项目值（待清除时用于「撤销清除」）。 */
  readonly savedProjectValue?: string
  /** 已保存的显式项目覆盖被宿主判定为不可用（例如路径不存在）。 */
  readonly invalid: boolean
  /** 全局设置里该 kind 的主字段值（配置缺失提示用；未设置为 undefined）。 */
  readonly globalValue?: string
  /** 全局目录声明的 IDE 配置域（“在全局配置中设置”要落到哪里）。 */
  readonly domainId?: string
}

/**
 * 找出某个 kind 的生效条目。
 *
 * 核心的 `resolved` 只列几个传统 kind；其它插件 kind（例如 python）只有一条
 * 规格解析结果，按 `kind` 找同一条即可。优先用 id 命中，确保 Node 等项目/全局
 * 同时存在的条目不会拿错。
 * @param effective - `launchToolchains*` 的视图。
 * @param field - 工具链字段 id。
 * @returns 生效条目或 undefined。
 */
function effectiveToolchainEntryOf(
  effective: WorkspaceToolchainsView | undefined,
  field: ToolchainField,
): WorkspaceToolchainEntry | undefined {
  if (effective === undefined) return undefined
  const resolvedId = effective.resolved[field]
  if (resolvedId !== undefined) {
    const byId = effective.entries.find((entry) => entry.id === resolvedId)
    if (byId !== undefined) return byId
  }
  return effective.entries.find((entry) => entry.kind === field)
}

/**
 * 项目草稿 + 全局目录 + 工作区真实解析 → 每个工具链字段的状态行。
 *
 * 不再用「输入框空不空」猜继承，也不再把已配置但解析不出的全局值当成可用：
 * 继承与项目自带都来自工作区解析器（wrapper 标记/实际条目）；项目显式覆盖始终
 * 优先，即使草稿还没保存或已保存但无效。无效状态由宿主诊断映射得到，不由前端
 * 猜测路径是否存在。
 * @param fields - 当前插件声明要展示的字段（保持顺序）。
 * @param draftValues - 草稿里的项目工具链值。
 * @param savedValues - 磁盘上已保存的项目工具链值。
 * @param catalog - 全局设置目录（可省略；只影响提示，不影响来源判断）。
 * @param effective - 工作区工具链视图（可省略 = 旧宿主/读取失败）。
 * @param invalidFields - 宿主诊断判定为无效的项目字段 id。
 * @returns 状态行。
 */
export function projectToolchainRowsOf(
  fields: readonly ToolchainField[],
  draftValues: Readonly<Record<string, string | undefined>>,
  savedValues: Readonly<Record<string, string | undefined>> = {},
  catalog?: ProjectConfigGlobalCatalogLike,
  effective?: WorkspaceToolchainsView,
  invalidFields: readonly string[] = [],
): ProjectToolchainRowModel[] {
  const invalid = new Set(invalidFields)
  return fields.map((field) => {
    const rawProject = draftValues[field] ?? ''
    const projectValue = rawProject.trim()
    const savedValue = (savedValues[field] ?? '').trim()
    const kind = catalog?.kinds.find((item) => item.kind === field)
    const globalRaw = kind?.fields[0]?.value?.trim() ?? ''
    const globalValue = globalRaw === '' ? undefined : globalRaw
    const domainId = kind?.domain?.id
    const dirty = projectValue !== savedValue
    const entry = effectiveToolchainEntryOf(effective, field)
    if (projectValue !== '' || savedValue !== '') {
      /*
       * 草稿清空覆盖但还没保存时，磁盘上的项目覆盖仍在生效（解析结果也是它）。
       * 仍按 project 展示并标 pendingRemoval，保存后重读解析才会真正变成继承。
       */
      const pendingRemoval = projectValue === ''
      const invalidRow = invalid.has(field)
      const showResolved = !dirty && !invalidRow
      return {
        field,
        origin: 'project',
        projectValue: rawProject,
        dirty,
        pendingRemoval,
        ...(savedValue === '' ? {} : { savedProjectValue: savedValue }),
        invalid: invalidRow,
        ...(showResolved && entry !== undefined && entry.path !== undefined ? { effectivePath: entry.path } : {}),
        ...(showResolved && entry?.version !== undefined ? { version: entry.version } : {}),
        ...(pendingRemoval && !invalidRow && entry?.version !== undefined ? { version: entry.version } : {}),
        ...(pendingRemoval && !invalidRow && entry?.path !== undefined ? { effectivePath: entry.path } : {}),
        ...(globalValue === undefined ? {} : { globalValue }),
        ...(domainId === undefined ? {} : { domainId }),
      }
    }
    if (entry !== undefined) {
      const workspaceOwned = entry.wrapper === true || entry.label === 'project wrapper'
      return {
        field,
        origin: workspaceOwned ? 'workspace' : 'inherited',
        projectValue: rawProject,
        effectivePath: entry.path,
        ...(entry.version === undefined ? {} : { version: entry.version }),
        dirty: false,
        pendingRemoval: false,
        invalid: false,
        ...(globalValue === undefined ? {} : { globalValue }),
        ...(domainId === undefined ? {} : { domainId }),
      }
    }
    // 旧宿主拿不到解析视图时，只能把全局目录的显式值当作可继承的默认值；
    // 有解析视图但解析不出条目 = 当前不可用，不能伪装成继承成功。
    if (effective === undefined && globalValue !== undefined) {
      return {
        field,
        origin: 'inherited',
        projectValue: rawProject,
        effectivePath: globalValue,
        dirty: false,
        pendingRemoval: false,
        invalid: false,
        globalValue,
        ...(domainId === undefined ? {} : { domainId }),
      }
    }
    return {
      field,
      origin: 'missing',
      projectValue: rawProject,
      dirty: false,
      pendingRemoval: false,
      invalid: false,
      ...(globalValue === undefined ? {} : { globalValue }),
      ...(domainId === undefined ? {} : { domainId }),
    }
  })
}

/**
 * 从宿主诊断里找出**保留在配置里、但路径不可用**的项目工具链字段。
 *
 * 只看 `missing-path`：`invalid-field`（例如值不是字符串）已被读配置层丢掉，
 * 它不是项目覆盖，留在整页问题区提示，不能挂到一行继承全局的工具上。
 * @param diagnostics - 项目配置诊断（`code` + `message`）。
 * @returns 去重后的字段 id。
 */
export function invalidToolchainFieldsOf(
  diagnostics: readonly ProjectConfigDiagnostic[],
): ToolchainField[] {
  const fields: string[] = []
  for (const item of diagnostics) {
    if (item.code !== 'missing-path') continue
    const match = /toolchain\.([a-z][a-zA-Z0-9_-]*)/u.exec(item.message)
    const field = match?.[1]
    if (field !== undefined && !fields.includes(field)) fields.push(field)
  }
  return fields
}

/** 一份会话列表项里弹窗解析工作区要用的字段。 */
export interface SessionListEntryLike {
  readonly sessionId: string
  readonly cwd?: string | undefined
}

/**
 * workspace 路径 → 该工作区的一个 sessionId（D-B3-5）。
 *
 * `runs` 的项目配置端点是 **session 作用域**（lookup `workspaceFileScope`），
 * 而 workspace 右键菜单 target 只有 `{workspaceId, path}`。所以用客户端
 * `ctx.sessions.list` 的 `SessionListEntry.cwd` 反查：**精确匹配优先，其次最长
 * 前缀**（会话 cwd 可能落在工作区子目录）。找不到就返回 undefined —— 上层给一条
 * 可读提示、不弹窗，不自己造 host 端点。
 * @param workspacePath - 工作区根（绝对路径，target.path）。
 * @param entries - 会话列表快照的 items。
 * @returns sessionId；没有匹配时 undefined。
 */
export function resolveSessionForWorkspace(
  workspacePath: string,
  entries: readonly SessionListEntryLike[],
): string | undefined {
  const wants = normalizePath(workspacePath)
  if (wants === '') return undefined
  let best: { readonly sessionId: string; readonly length: number } | undefined
  for (const entry of entries) {
    if (typeof entry.cwd !== 'string' || entry.cwd === '') continue
    const cwd = normalizePath(entry.cwd)
    if (cwd === wants) return entry.sessionId
    // 前缀必须是目录边界（`/work/shop` 不能匹配 `/work/shop2`）
    if (cwd.startsWith(`${wants}/`)) {
      const length = cwd.length
      if (best === undefined || length > best.length) best = { sessionId: entry.sessionId, length }
    }
  }
  return best?.sessionId
}

/** 路径归一：统一分隔符、去尾斜杠、Windows 盘符转小写比较。 */
function normalizePath(value: string): string {
  const normalized = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  return /^[a-zA-Z]:\//u.test(normalized) ? normalized.toLowerCase() : normalized
}

/**
 * Tab / Shift+Tab 在焦点环里的下一个下标（焦点陷阱的纯逻辑部分）。
 *
 * DOM 查询与 `focus()` 留给组件；这里只算"该落到第几个可聚焦元素"，才能单测。
 * @param current - 当前下标。
 * @param count - 可聚焦元素个数。
 * @param backwards - Shift+Tab。
 * @returns 新下标；没有可聚焦元素时为 undefined。
 */
export function trapTabIndex(current: number, count: number, backwards: boolean): number | undefined {
  if (count <= 0) return undefined
  const index = current >= 0 && current < count ? current : 0
  return (index + (backwards ? -1 : 1) + count) % count
}

/**
 * 弹窗标题栏 / 分组导航的键盘模型：↑/↓ 在分组间循环（Home/End 跳首尾）。
 * @param key - 按键 `key`。
 * @param current - 当前分组下标。
 * @param count - 分组个数。
 * @returns 新下标；不处理的键返回 undefined。
 */
export function nextGroupIndex(key: string, current: number, count: number): number | undefined {
  if (count <= 0) return undefined
  const index = current >= 0 && current < count ? current : 0
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === 'ArrowDown' || key === 'ArrowRight') return (index + 1) % count
  if (key === 'ArrowUp' || key === 'ArrowLeft') return (index - 1 + count) % count
  return undefined
}

/** 弹窗左侧分组 id（`toolchain` 保留为深链/存储兼容 id，界面显示「运行环境」）。 */
export type ConfigGroupId = 'toolchain' | 'env'

/**
 * 左侧分组列表（**纯函数**，决定渲染顺序与降级）。
 *
 * 「运行环境」只在某个语言/构建插件声明了运行工具字段时出现（没 provider 时
 * 没有可编辑内容，不塞空表单）；环境变量是项目实际消费的通用段，永远可编辑。
 * 语言服务在全局 IDE 配置维护，项目弹窗不再重复一套设置；运行默认当前没有
 * 创建运行配置时读取它的消费者，也不在这里展示。
 * @param hasToolchainFields - provider 是否声明了工具链字段。
 * @returns 分组 id 列表。
 */
export function configGroupIds(hasToolchainFields: boolean): ConfigGroupId[] {
  return hasToolchainFields ? ['toolchain', 'env'] : ['env']
}
