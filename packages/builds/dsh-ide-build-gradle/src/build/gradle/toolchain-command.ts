/**
 * **Gradle 工具链解析 → 工具窗命令**（票 03）。
 *
 * 工具链规格（票 01）已经知道四层解析（项目配置 → wrapper → 全局设置 → 产品自装目录），
 * 这里只把结果投影成工具窗要的三个字段：
 * - `command`：真正要执行的路径（wrapper 是绝对路径）；
 * - `source`：`wrapper | configured | installed`（面板顶部的 `Gradle 8.9 · wrapper`）；
 * - `label`：给人看的命令（`./gradlew` / `/abs/path/gradle`）。
 *
 * 为什么 `installed` 要靠路径判定：规格的 `source` 只有 `project | global` 两层，
 * 而「全局设置里填的」和「产品自装目录里的」对 UI 是两件事（后者可以安全覆盖）。
 */
import type { ToolchainResolvedPath, ToolchainSpec } from '../../contracts.js'

/** 工具窗认的命令来源。 */
export type GradleCommandSource = 'wrapper' | 'configured' | 'installed'

/** 解析后的命令。 */
export interface GradleResolvedCommand {
  readonly command: string
  readonly source: GradleCommandSource
  readonly label: string
}

/** 解析输入（工具链规格 + 核心已经读好的上下文）。 */
export interface ResolveGradleCommandInput {
  readonly spec: ToolchainSpec
  readonly root: string
  readonly platform: string
  readonly projectToolchain: Readonly<Record<string, string>>
  readonly settings?: Readonly<Record<string, string>>
  readonly toolchainRoot: string
}

/** 去尾分隔符。 */
function trimTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 路径归一（比较前缀用；Windows 大小写不敏感）。 */
function comparablePath(value: string, platform: string): string {
  const normalized = trimTrailingSeparators(value.replaceAll('\\', '/'))
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * 这个解析结果来自哪一层。
 * @param resolved - 规格的解析结果。
 * @param toolchainRoot - 全局工具链目录。
 * @param platform - 平台。
 * @returns `wrapper` / `installed` / `configured`。
 */
export function gradleCommandSourceOf(
  resolved: Pick<ToolchainResolvedPath, 'path' | 'wrapper'>,
  toolchainRoot: string,
  platform: string,
): GradleCommandSource {
  if (resolved.wrapper === true) return 'wrapper'
  const path = comparablePath(resolved.path, platform)
  const installedRoot = comparablePath(`${trimTrailingSeparators(toolchainRoot)}/gradle`, platform)
  if (path === installedRoot || path.startsWith(`${installedRoot}/`)) return 'installed'
  return 'configured'
}

/**
 * 给人看的命令标签。
 * @param resolved - 规格的解析结果。
 * @param platform - 平台。
 * @returns `./gradlew` / `gradlew.bat` / 原路径。
 */
export function gradleCommandLabelOf(
  resolved: Pick<ToolchainResolvedPath, 'path' | 'wrapper'>,
  platform: string,
): string {
  if (resolved.wrapper === true) return platform === 'win32' ? 'gradlew.bat' : './gradlew'
  return resolved.path.trim()
}

/**
 * 解析这个工作区该用的 Gradle 命令（工具窗用）。
 * @param input - 规格 / 工作区 / 已解析的项目与全局设置。
 * @returns 命令、来源与标签；解析不出时 undefined。
 */
export async function resolveGradleToolchainCommand(
  input: ResolveGradleCommandInput,
): Promise<GradleResolvedCommand | undefined> {
  let resolved: ToolchainResolvedPath | undefined
  try {
    resolved = await input.spec.resolve({
      root: input.root,
      platform: input.platform,
      projectToolchain: input.projectToolchain,
      ...(input.settings === undefined ? {} : { settings: input.settings }),
    })
  } catch {
    // 规格解析失败（坏项目配置 / 规格没注册）等价于"没有命令"，由调用方给可读降级。
    return undefined
  }
  if (resolved === undefined || resolved.path.trim() === '') return undefined
  return {
    command: resolved.path.trim(),
    source: gradleCommandSourceOf(resolved, input.toolchainRoot, input.platform),
    label: gradleCommandLabelOf(resolved, input.platform),
  }
}
