/**
 * 项目配置弹窗用到的 **runs 远端端点**（结构性类型，跨 bundle 不 import 对方实现）。
 *
 * workbench 不依赖 `dsh-ide-runs` 包：三个端点的形状按 03 的契约手写 ——
 * 这是仓库既有的跨 bundle 做法（对方 `./client` 只导出 bundle，拿不到内部类型）。
 * 类型键与 03 的 `ProjectConfigView` / `WorkspaceToolchainsView` / `ProjectConfig`
 * 逐字一致（`model.ts` 里有一份结构性镜像 + 注释指向唯一来源）。
 *
 * 端点没装上（runs 客户端没加载）时 `face === undefined`：菜单根本不会注册，
 * 这里只负责把"拿到了之后怎么调"收口。
 */
import type {
  MavenInstallResult,
  ProjectConfigGlobalCatalogLike,
  ProjectConfigValues,
  ProjectConfigView,
  ToolchainField,
  ToolchainInstallResult,
  WorkspaceToolchainsView,
} from './model.js'
import { globalKeyOfField } from './model.js'
import type { ToolchainDownloadOutcome, ToolchainInstaller } from './toolchain-download.js'

/** 远端成功结果（与 `RemoteResult` 的结构子集）。 */
interface RemoteOk<T> {
  readonly ok: true
  readonly value: T
}

/** 远端失败结果。 */
interface RemoteFailure {
  readonly ok: false
  readonly error: { readonly message: string }
}

/** 不 import 平台的 `RemoteResult`（bundle 里只允许种子模块），结构描述即可。 */
type RemoteResult<T> = RemoteOk<T> | RemoteFailure

/**
 * 六个端点的调用面（`ctx.remote.runs` 的结构子集）。
 *
 * - 前三个是 **session 作用域**（票 01/03/07 既有；08「去配置」仍用）；
 * - 后三个是 **workspace 作用域**（B7-04）：项目配置按工作区，不需要会话。
 *   旧版 runs 客户端没有它们 → 运行时判 undefined，给可读错误。
 */
export interface RunsProjectConfigFace {
  projectConfig(sessionId: string): Promise<RemoteResult<ProjectConfigView>>
  projectConfigSave(sessionId: string, config: ProjectConfigValues): Promise<RemoteResult<ProjectConfigView>>
  launchToolchains(sessionId: string): Promise<RemoteResult<WorkspaceToolchainsView>>
  projectConfigAt?(root: string): Promise<RemoteResult<ProjectConfigView>>
  projectConfigSaveAt?(root: string, config: ProjectConfigValues): Promise<RemoteResult<ProjectConfigView>>
  launchToolchainsAt?(root: string): Promise<RemoteResult<WorkspaceToolchainsView>>
  /**
   * 票 05：全局设置目录（项目配置弹窗的「继承全局」用）。
   *
   * 旧宿主没有该端点 → 静默不显示「继承全局」（不是错误）。
   */
  globalSettingsCatalog?(): Promise<RemoteResult<ProjectConfigGlobalCatalogLike>>
  /** 票 05：写全局设置（「设为全局默认」：`set` 里空串 = 删除）。 */
  globalSettingsApply?(patch: {
    readonly set?: Readonly<Record<string, string>>
  }): Promise<RemoteResult<unknown>>
  /** 票 06：下载 Maven（可取消）。旧宿主没有该端点（可选；新端点缺席时回退）。 */
  mavenInstall?(
    sessionId: string,
    options?: { readonly force?: boolean; readonly version?: string },
    signal?: AbortSignal,
  ): Promise<RemoteResult<MavenInstallResult>>
  /**
   * 票 01（runs）：`kind` 无关的工具链安装（Maven / Gradle 同一实现）。
   *
   * 旧宿主没有该端点 → Maven 回退 `mavenInstall`，Gradle 直接不可用（给可读降级）。
   */
  toolchainInstall?(
    sessionId: string,
    kind: string,
    options?: { readonly force?: boolean; readonly version?: string },
    signal?: AbortSignal,
  ): Promise<RemoteResult<ToolchainInstallResult>>
}

/** 读/写项目配置的**作用域**（session 模式或 workspace 模式）。 */
export interface ProjectConfigScope {
  readonly sessionId?: string
  /** 工作区绝对根（workspace 模式必填）。 */
  readonly workspacePath: string
}

/** 缺 workspace 端点时的可读原因。 */
const NO_WORKSPACE_SCOPE =
  'This runs host does not support workspace-scoped project configuration (upgrade the runs plugin).'

let face: RunsProjectConfigFace | undefined

/**
 * 挂上调用面（workbench `apply()` 在 `remote.runs` 就绪后调用）。
 * @param next - 调用面；undefined = 卸载。
 */
export function installProjectConfigRemote(next: RunsProjectConfigFace | undefined): void {
  face = next
}

/** 一次读取结果：配置视图 + 可选的工具链解析行（给"当前生效"提示用）。 */
export interface LoadedProjectConfig {
  readonly view: ProjectConfigView
  readonly toolchains?: WorkspaceToolchainsView
}

/**
 * 读一个工作区（或会话所属工作区）的项目配置与工具链解析。
 *
 * - `scope.sessionId` 有 → session 作用域端点（08「去配置」的既有路径）；
 * - 没有 → workspace 作用域端点（B7-04：工作区右键菜单，无会话也能打开）。
 * @param scope - 作用域（sessionId 可选 + workspacePath）。
 * @returns 结果或可读错误。
 */
export async function loadProjectConfig(
  scope: ProjectConfigScope,
): Promise<{ ok: true; value: LoadedProjectConfig } | { ok: false; error: string }> {
  if (face === undefined) return { ok: false, error: 'The runs client is not available in this environment.' }
  try {
    const config =
      scope.sessionId !== undefined
        ? await face.projectConfig(scope.sessionId)
        : face.projectConfigAt === undefined
          ? { ok: false as const, error: { message: NO_WORKSPACE_SCOPE } }
          : await face.projectConfigAt(scope.workspacePath)
    if (!config.ok) return { ok: false, error: config.error.message }
    // 工具链解析行是加分项：拿不到不影响编辑与保存。
    let toolchains: WorkspaceToolchainsView | undefined
    const resolved =
      scope.sessionId !== undefined
        ? await face.launchToolchains(scope.sessionId)
        : face.launchToolchainsAt === undefined
          ? undefined
          : await face.launchToolchainsAt(scope.workspacePath)
    if (resolved !== undefined && resolved.ok) toolchains = resolved.value
    return { ok: true, value: { view: config.value, ...(toolchains === undefined ? {} : { toolchains }) } }
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 保存项目配置（弹窗「应用 / 确定」）。
 *
 * 作用域选择同 {@link loadProjectConfig}：有 sessionId 走 session 端点，
 * 否则走 workspace 端点（B7-04）。
 * @param scope - 作用域（sessionId 可选 + workspacePath）。
 * @param values - 表单解析出的配置。
 * @returns 磁盘上生效的那份，或可读错误。
 */
export async function saveProjectConfig(
  scope: ProjectConfigScope,
  values: ProjectConfigValues,
): Promise<{ ok: true; value: ProjectConfigView } | { ok: false; error: string }> {
  if (face === undefined) return { ok: false, error: 'The runs client is not available in this environment.' }
  try {
    const saved =
      scope.sessionId !== undefined
        ? await face.projectConfigSave(scope.sessionId, values)
        : face.projectConfigSaveAt === undefined
          ? { ok: false as const, error: { message: NO_WORKSPACE_SCOPE } }
          : await face.projectConfigSaveAt(scope.workspacePath, values)
    if (!saved.ok) return { ok: false, error: saved.error.message }
    return { ok: true, value: saved.value }
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 造一个工具链 installer（给共享下载状态机用）。
 *
 * 端点只有 **session 作用域**：workspace 模式（无会话）的弹窗不能下载 —— 返回
 * `undefined`，UI 给可读降级，而不是点一下报 TypeError。
 *
 * 优先用通用的 `toolchainInstall`；旧宿主只有 `mavenInstall`，且只有 Maven 能回退
 * （Gradle 没有旧端点可退，返回 undefined 让 UI 说清楚）。
 * @param scope - 作用域。
 * @param kind - 工具链 kind（`maven` / `gradle`）。
 * @param options - 版本 / 强制覆盖（由规格解释）。
 * @returns installer；不可用时 undefined。
 */
export function toolchainInstaller(
  scope: ProjectConfigScope,
  kind: string,
  options?: { readonly version?: string; readonly force?: boolean },
): ToolchainInstaller | undefined {
  if (face === undefined || scope.sessionId === undefined) return undefined
  const generic = face.toolchainInstall
  const legacy = generic === undefined && kind === 'maven' ? face.mavenInstall : undefined
  if (generic === undefined && legacy === undefined) return undefined
  const sessionId = scope.sessionId
  return async (signal) => {
    try {
      const result =
        generic !== undefined
          ? await generic(sessionId, kind, options, signal)
          : legacy === undefined
            ? { ok: false as const, error: { message: 'This runs host has no toolchain install endpoint.' } }
            : await legacy(sessionId, undefined, signal)
      if (!result.ok) return { ok: false, error: { message: result.error.message } }
      return { ok: true, value: installOutcomeOf(result.value) }
    } catch (cause) {
      return { ok: false, error: { message: cause instanceof Error ? cause.message : String(cause) } }
    }
  }
}

/** 旧 `mavenInstall` 的返回体必带 `plan`，新通用端点没有 —— 用它区分 root/value。 */
function isMavenInstallResult(result: MavenInstallResult | ToolchainInstallResult): result is MavenInstallResult {
  return 'plan' in result
}

/**
 * 两个安装端点的返回体 → 状态机唯一的归一结果。
 *
 * 新端点把安装目录放在 `value`，旧 `mavenInstall` 放在 `root`；UI 只认 `root`。
 * @param result - 新端点或旧端点的成功体。
 * @returns 归一结果。
 */
function installOutcomeOf(result: MavenInstallResult | ToolchainInstallResult): ToolchainDownloadOutcome {
  const root = isMavenInstallResult(result) ? result.root : result.value
  return {
    ok: result.ok,
    ...(result.version === undefined ? {} : { version: result.version }),
    ...(root === undefined ? {} : { root }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.hint === undefined ? {} : { hint: result.hint }),
    ...(result.cancelled === undefined ? {} : { cancelled: result.cancelled }),
  }
}

// ────────────────────── 票 05：项目配置 × 全局设置（继承 / 设为全局默认） ──────────────────────

/** 「宿主没有全局设置端点」的可读原因（「设为全局默认」失败时用）。 */
const NO_GLOBAL_SETTINGS =
  'This runs host does not expose global settings (upgrade the runs plugin), so a project value cannot be saved as the global default.'

/**
 * 读全局设置目录（项目配置弹窗的「继承全局」用）。
 *
 * 端点缺失 / 调用失败 **一律返回 undefined**：继承提示是加分项，静默不显示即可
 * （不像项目配置读取那样影响编辑本身）。永不抛。
 * @returns 目录；不可用时 undefined。
 */
export async function loadProjectConfigGlobals(): Promise<ProjectConfigGlobalCatalogLike | undefined> {
  if (face === undefined || face.globalSettingsCatalog === undefined) return undefined
  try {
    const result = await face.globalSettingsCatalog()
    return result.ok ? result.value : undefined
  } catch {
    return undefined
  }
}

/**
 * 把某个工具链字段的当前项目值写成**全局默认**。
 *
 * 键用固定映射 {@link globalKeyOfField}（`jdk.path` / `maven.command` / …）；宿主按
 * `<kind>.<key>` 落盘，未知键原样保留。空值不写（视图只在有项目值时给按钮）。
 * @param field - 工具链字段。
 * @param value - 要写入的全局值。
 * @returns 成功 / 可读失败原因（永不抛）。
 */
export async function saveGlobalToolchainDefault(
  globalKey: string,
  value: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const trimmed = value.trim()
  if (trimmed === '') return { ok: false, error: 'the project value is empty' }
  if (face === undefined || face.globalSettingsApply === undefined) {
    return { ok: false, error: NO_GLOBAL_SETTINGS }
  }
  try {
    const result = await face.globalSettingsApply({ set: { [globalKey]: trimmed } })
    return result.ok ? { ok: true } : { ok: false, error: result.error.message }
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
  }
}
