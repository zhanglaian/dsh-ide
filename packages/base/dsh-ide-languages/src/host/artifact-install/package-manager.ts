/**
 * **包管理器安装的 argv 与校验**（安装器自己构造，声明里的字符串永远不直接进 argv）。
 *
 * 三条固定规则（从旧 install-core 原样保留）：
 * - 只支持 `npm`：`--prefix` 是 npm 的选项，pnpm/yarn/pip/uv 的等价物与目录布局都不同，
 *   在没有对应的「装完读回」实现前，假装支持它们只会装到一半才发现（可读拒绝更诚实）；
 * - `--ignore-scripts` 固定：语言服务是数据，不是要在安装期执行作者脚本的项目依赖；
 * - 精确版本固定：范围（`^6`）无法与 pin 校验，也读不回来比对。
 *
 * 包名与版本先过白名单正则再拼 argv：`file:` / `git:` / `http:` 这类依赖形式会被
 * 包管理器当成"从别处拉代码"，等于把校验档位绕过去。
 */
import type { ManagedArtifactPackageOverrides, ManagedArtifactProbeFs } from './types.js'

/** 核心支持的包管理器（argv 模板与 `node_modules/<pkg>/package.json` 读回都按 npm）。 */
export const MANAGED_ARTIFACT_CORE_PACKAGE_MANAGERS = ['npm'] as const

/** npm 包名规则（支持 `@scope/name`，不以符号开头 —— 防止包名被当成命令行选项）。 */
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/iu

/** 依赖形式前缀：这些进 argv 等于换掉整条校验链。 */
const DEPENDENCY_FORMS = ['file:', 'link:', 'git:', 'git+', 'ssh:', 'http:', 'https:', 'npm:', 'workspace:'] as const

/** 精确 semver（允许 prerelease / build 后缀；范围符号一律不认）。 */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u

/** 包管理器是否被核心支持；不支持时给可读原因。 */
export function packageManagerError(manager: string): string | undefined {
  if ((MANAGED_ARTIFACT_CORE_PACKAGE_MANAGERS as readonly string[]).includes(manager)) return undefined
  return (
    `the package manager "${manager}" is not supported by the core installer ` +
    `(supported: ${MANAGED_ARTIFACT_CORE_PACKAGE_MANAGERS.join(', ')})`
  )
}

/**
 * 校验包名。
 *
 * @param name - 声明的包名（不可信输入：会进 argv）。
 * @returns 可读原因；合法时 undefined。
 */
export function packageNameError(name: string): string | undefined {
  const trimmed = name.trim()
  if (trimmed === '') return 'the package name is empty'
  if (trimmed.length > 214) return 'the package name is too long'
  const lower = trimmed.toLowerCase()
  if (DEPENDENCY_FORMS.some((form) => lower.startsWith(form))) {
    return `the package name "${trimmed}" looks like a dependency specifier, not a registry package name`
  }
  return NPM_PACKAGE.test(trimmed)
    ? undefined
    : `the package name "${trimmed}" cannot be used in an install command`
}

/**
 * 校验精确版本。
 *
 * @param version - 声明要装的版本。
 * @returns 可读原因；精确 semver 时 undefined。
 */
export function exactVersionError(version: string): string | undefined {
  const trimmed = version.trim()
  if (trimmed === '') return 'the package version is empty'
  if (trimmed !== version) return `the package version "${version}" must not contain surrounding whitespace`
  return EXACT_VERSION.test(trimmed)
    ? undefined
    : `the package version "${version}" must be an exact version (ranges like "^1" cannot be verified)`
}

/**
 * 构造 npm 安装 argv（唯一实现）。
 *
 * @param prefix - 安装目标（本机临时目录；成功后整体 rename 到版本目录）。
 * @param target - `pkg@version`（manager 档）或本地 tarball 路径（root-sha256 档）。
 * @returns 固定模板 argv。
 */
export function packageInstallArgv(prefix: string, target: string): readonly string[] {
  return ['npm', 'install', '--prefix', prefix, '--ignore-scripts', target]
}

/**
 * 校验声明的 npm `overrides`（传递依赖的不可用来源钉到 registry 精确版本）。
 *
 * 三条硬约束：
 * - `reason` 必须非空（声明式豁免必须留下由来）；
 * - `packages` 的键必须是 npm 包名；
 * - 值必须是**精确 registry 版本**：`git:` / `ssh:` / `file:` / URL / 范围 / tag 一律拒绝。
 *
 * @param overrides - 声明（不可信输入；会写进 staging 的 `package.json`）。
 * @returns 可读原因；合法时 undefined。
 */
export function packageOverridesError(overrides: unknown): string | undefined {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return 'the package install plan declares overrides, but they are not an object'
  }
  const declared = overrides as { readonly packages?: unknown; readonly reason?: unknown }
  if (typeof declared.reason !== 'string' || declared.reason.trim() === '') {
    return 'the package overrides must carry a non-empty reason (a declarative exemption has to say why)'
  }
  const packages = declared.packages
  if (packages === null || typeof packages !== 'object' || Array.isArray(packages)) {
    return 'the package overrides must declare a packages map (package name → exact registry version)'
  }
  const entries = Object.entries(packages as Record<string, unknown>)
  if (entries.length === 0) return 'the package overrides packages map is empty'
  for (const [name, version] of entries) {
    const nameError = packageNameError(name)
    if (nameError !== undefined) {
      return `the package overrides key "${name}" is not a registry package name`
    }
    if (typeof version !== 'string') {
      return `the package override for "${name}" must be an exact registry version string`
    }
    const lower = version.toLowerCase()
    if (DEPENDENCY_FORMS.some((form) => lower.startsWith(form))) {
      return (
        `the package override for "${name}" must be an exact registry version, ` +
        `not a dependency specifier ("${version}")`
      )
    }
    const versionError = exactVersionError(version)
    if (versionError !== undefined) {
      return `the package override for "${name}" must be an exact registry version (${versionError})`
    }
  }
  return undefined
}

/** 暂存 `package.json` 合并结果（失败给可读原因，不覆盖坏文件）。 */
export type StagedPackageJsonMerge =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string }

/**
 * 把声明的 `overrides` 合并进暂存目录的 `package.json`。
 *
 * npm 的 `overrides` **只从项目根的 package.json 读**；安装器用 `--prefix <staging>`
 * 把包装进暂存目录，所以必须先把这份最小项目文件放到那里（`private: true` 防止
 * 误发布）。已有文件保留其余字段与已有 overrides，只补/覆盖本次声明的包项；已有
 * 文件不是 JSON 对象 → 拒绝覆盖（可读原因）。
 *
 * @param existingText - 暂存目录里已有的 `package.json` 文本（读不到 = undefined）。
 * @param overrides - 已通过 {@link packageOverridesError} 的声明。
 * @returns 要写入的 JSON 文本 / 可读失败原因。
 */
export function mergeStagedPackageJsonTextOf(
  existingText: string | undefined,
  overrides: ManagedArtifactPackageOverrides,
): StagedPackageJsonMerge {
  let base: Record<string, unknown> = {}
  if (existingText !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText)
    } catch {
      return { ok: false, message: 'the staged package.json is not valid JSON; refusing to overwrite it' }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, message: 'the staged package.json is not a JSON object; refusing to overwrite it' }
    }
    base = { ...(parsed as Record<string, unknown>) }
  }
  const existingOverrides = base.overrides
  const mergedOverrides =
    existingOverrides !== null && typeof existingOverrides === 'object' && !Array.isArray(existingOverrides)
      ? { ...(existingOverrides as Record<string, unknown>), ...overrides.packages }
      : { ...overrides.packages }
  const merged = { ...base, private: true, overrides: mergedOverrides }
  return { ok: true, text: `${JSON.stringify(merged, null, 2)}\n` }
}

/**
 * 读回已安装包的版本（`<root>/node_modules/<pkg>/package.json`）。
 *
 * @param fs - 探测面（读不到返回 undefined）。
 * @param root - 安装根（版本目录或临时目录）。
 * @param packageName - 包名（`@scope/name` 会拆成两段路径）。
 * @returns `version` 字段；包没装成/没有该字段时 undefined。
 */
export async function installedPackageVersion(
  fs: ManagedArtifactProbeFs,
  root: string,
  packageName: string,
): Promise<string | undefined> {
  const segments = packageName.split('/').filter((segment) => segment !== '')
  const text = await fs.readText(`${root}/node_modules/${segments.join('/')}/package.json`)
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    const version = (parsed as { readonly version?: unknown } | null)?.version
    return typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}
