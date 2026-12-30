/**
 * v2 `ArtifactInstallSpec` → 本地安装计划的转换与校验。
 *
 * 三种输入形状（按优先级）：
 * 1. `metadata.legacyInstallPlan`（Java / Python 的 v2 provider 目前带旧计划对象；
 *    保留其 `candidates` 函数或包管理器字段）；
 * 2. `kind: 'package'`：顶层 `package` / `version` / `url` / `sha256` +
 *    `metadata.manager` / `bin` / `verification` / `reason` / `overrides` / `license`；
 * 3. `kind: 'artifact'`：`metadata.candidates`（函数或数组）+ `metadata.verification`
 *    （缺省按 `'sha256'`）；没有 candidates 时也接受顶层 `version` / `url` / `sha256`
 *    （+ `metadata.archive`，缺省按 URL 扩展名推断）组成的单候选形态。
 *
 * 任何形状不合法都返回 `{ ok: false, message }`（可读失败），不抛裸 TypeError；
 * 安装器把它映射成 `install-failed`。包名 / 版本 / overrides 的安全校验与旧
 * install-core 相同，此处与执行前再各验一次。
 */
import {
  exactVersionError,
  packageManagerError,
  packageNameError,
  packageOverridesError,
} from './package-manager.js'
import type {
  ManagedArtifactArchivePlan,
  ManagedArtifactCandidate,
  ManagedArtifactInstallPlan,
  ManagedArtifactInstallProbe,
  ManagedArtifactInstallSpec,
  ManagedArtifactPackageOverrides,
  ManagedArtifactPackagePlan,
} from './types.js'

/** `artifactInstallPlanOf` 的结果（转换失败给可读 message，不抛）。 */
export type ManagedArtifactInstallPlanConversion =
  | { readonly ok: true; readonly plan: ManagedArtifactInstallPlan }
  | { readonly ok: false; readonly message: string }

/** 候选解析的结果（`candidates` 可能为空数组 = 本机没有可用候选）。 */
export type ManagedArtifactCandidateResolution =
  | { readonly ok: true; readonly candidates: readonly ManagedArtifactCandidate[] }
  | { readonly ok: false; readonly message: string }

/** 64 位 hex 的 sha256（candidate 与包根 tarball integrity 共用）。 */
const SHA256_HEX = /^[0-9a-fA-F]{64}$/u

function planOk(plan: ManagedArtifactInstallPlan): ManagedArtifactInstallPlanConversion {
  return { ok: true, plan }
}

function planFailure(message: string): ManagedArtifactInstallPlanConversion {
  return { ok: false, message }
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 候选的可执行文件路径必须是版本目录里的相对路径（不能绝对、不能带 `..`）。
 *
 * @param path - 候选声明的 `executable`（不可信输入）。
 * @returns 可读原因；合法时 undefined。
 */
export function artifactPathError(path: unknown): string | undefined {
  const escapes =
    typeof path !== 'string' ||
    path.trim() === '' ||
    path.startsWith('/') ||
    path.startsWith('\\') ||
    /^[A-Za-z]:/u.test(path) ||
    path.split(/[/\\]/u).includes('..')
  return escapes
    ? `the install candidate executable "${String(path)}" must be a relative path inside the installation directory`
    : undefined
}

/**
 * 校验一条归档候选（字段类型 + URL 协议 + sha256 形状 + 安全可执行路径）。
 *
 * @param value - 候选（不可信输入）。
 * @returns 可读原因；合法时 undefined。
 */
export function artifactCandidateError(value: unknown): string | undefined {
  const candidate = recordOf(value)
  if (candidate === undefined) return 'the candidate is not an object'
  const version = nonEmptyString(candidate['version'])
  if (version === undefined) return 'the candidate has no non-empty version'
  const url = nonEmptyString(candidate['url'])
  if (url === undefined) return `the candidate for version "${version}" has no url`
  if (!isHttpUrl(url)) {
    return `the candidate for version "${version}" has a url that is not an http(s) URL`
  }
  const sha256 = nonEmptyString(candidate['sha256'])
  if (sha256 === undefined) return `the candidate for version "${version}" has no sha256`
  if (!SHA256_HEX.test(sha256)) {
    return `the candidate for version "${version}" has a sha256 that is not 64 hex characters`
  }
  const archive = candidate['archive']
  if (archive !== 'tar.gz' && archive !== 'zip' && archive !== 'none') {
    return `the candidate for version "${version}" declares an unsupported archive (${String(archive)})`
  }
  const mirrors = candidate['mirrors']
  if (mirrors !== undefined) {
    if (!Array.isArray(mirrors)) {
      return `the candidate for version "${version}" has mirrors that are not an array`
    }
    for (const mirror of mirrors) {
      if (typeof mirror !== 'string' || !isHttpUrl(mirror)) {
        return `the candidate for version "${version}" has a mirror that is not an http(s) URL`
      }
    }
  }
  if (candidate['executable'] !== undefined) {
    const error = artifactPathError(candidate['executable'])
    if (error !== undefined) return error
  }
  if (candidate['requires'] !== undefined && typeof candidate['requires'] !== 'string') {
    return `the candidate for version "${version}" has a non-string requires reason`
  }
  if (candidate['stripComponents'] !== undefined) {
    const strip = candidate['stripComponents']
    if (typeof strip !== 'number' || !Number.isInteger(strip) || strip < 0) {
      return `the candidate for version "${version}" has a stripComponents that is not a non-negative integer`
    }
  }
  if (candidate['license'] !== undefined && typeof candidate['license'] !== 'string') {
    return `the candidate for version "${version}" has a non-string license`
  }
  if (candidate['sizeBytes'] !== undefined) {
    const size = candidate['sizeBytes']
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      return `the candidate for version "${version}" has a sizeBytes that is not a non-negative number`
    }
  }
  return undefined
}

/** 候选数组（含每一条）的校验；非数组也给可读原因。 */
function candidateListError(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'the artifact candidates must be an array'
  for (const [index, entry] of value.entries()) {
    const error = artifactCandidateError(entry)
    if (error !== undefined) return `candidate ${String(index + 1)} is invalid: ${error}`
  }
  return undefined
}

/** 候选数组或函数 → 旧形状的 `candidates` 函数（数组时返回同一份冻结清单）。 */
function normalizeCandidates(value: unknown, what: string): ManagedArtifactInstallPlanConversion {
  if (typeof value === 'function') {
    return planOk({
      kind: 'artifact',
      verification: 'sha256',
      candidates: value as ManagedArtifactArchivePlan['candidates'],
    })
  }
  if (!Array.isArray(value)) {
    return planFailure(`${what} must declare candidates as a function or an array`)
  }
  const error = candidateListError(value)
  if (error !== undefined) return planFailure(`${what} is invalid: ${error}`)
  const list = [...(value as readonly ManagedArtifactCandidate[])]
  return planOk({
    kind: 'artifact',
    verification: 'sha256',
    candidates: async () => list,
  })
}

/** 包名缺省 bin：取 npm 包名的最后一段（`@scope/name` → `name`）。 */
function defaultBinOf(packageName: string): string {
  const segments = packageName.split('/').filter((segment) => segment !== '')
  return segments.at(-1) ?? packageName
}

/**
 * 校验并归一化一条旧形状的包安装计划。
 *
 * @param fields - 候选字段（`manager` 缺省 npm；其余按旧计划校验）。
 * @param what - 错误消息里的主语（`the demo install spec`）。
 * @returns 归一后的计划或可读失败。
 */
function normalizePackagePlan(
  fields: Readonly<Record<string, unknown>>,
  what: string,
): ManagedArtifactInstallPlanConversion {
  const manager = fields['manager'] === undefined ? 'npm' : fields['manager']
  if (typeof manager !== 'string') return planFailure(`${what} has no valid package manager`)
  const managerError = packageManagerError(manager)
  if (managerError !== undefined) return planFailure(`${what}: ${managerError}`)
  const packageName = nonEmptyString(fields['package'])
  if (packageName === undefined) return planFailure(`${what} has no package name`)
  const nameError = packageNameError(packageName)
  if (nameError !== undefined) return planFailure(`${what}: ${nameError}`)
  const version = nonEmptyString(fields['version'])
  if (version === undefined) return planFailure(`${what} has no version`)
  const versionError = exactVersionError(version)
  if (versionError !== undefined) return planFailure(`${what}: ${versionError}`)
  const binValue = fields['bin']
  if (binValue !== undefined && typeof binValue !== 'string') {
    return planFailure(`${what} has a non-string bin`)
  }
  const bin = nonEmptyString(binValue) ?? defaultBinOf(packageName)
  const overrides = fields['overrides']
  if (overrides !== undefined) {
    const overridesError = packageOverridesError(overrides)
    if (overridesError !== undefined) return planFailure(`${what}: ${overridesError}`)
  }
  const license = fields['license']
  if (license !== undefined && typeof license !== 'string') {
    return planFailure(`${what} has a non-string license`)
  }
  const sizeBytes = fields['sizeBytes']
  if (
    sizeBytes !== undefined &&
    (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0)
  ) {
    return planFailure(`${what} has a sizeBytes that is not a non-negative number`)
  }
  const common = {
    kind: 'package' as const,
    manager,
    package: packageName,
    version,
    bin,
    ...(license === undefined ? {} : { license }),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(overrides === undefined
      ? {}
      : { overrides: overrides as ManagedArtifactPackageOverrides }),
  }
  const verification = fields['verification']
  if (verification === 'root-sha256') {
    const integrity = recordOf(fields['integrity'])
    const url = nonEmptyString(integrity?.['url'])
    if (url === undefined) {
      return planFailure(`${what} uses verification "root-sha256" without an integrity url`)
    }
    if (!isHttpUrl(url)) {
      return planFailure(`${what} has an integrity url that is not an http(s) URL`)
    }
    const sha256 = nonEmptyString(integrity?.['sha256'])
    if (sha256 === undefined) {
      return planFailure(`${what} uses verification "root-sha256" without an integrity sha256`)
    }
    if (!SHA256_HEX.test(sha256)) {
      return planFailure(`${what} has an integrity sha256 that is not 64 hex characters`)
    }
    const plan: ManagedArtifactPackagePlan = {
      ...common,
      verification: 'root-sha256',
      integrity: { url, sha256 },
    }
    return planOk(plan)
  }
  if (verification === 'manager') {
    if (fields['integrity'] !== undefined) {
      return planFailure(
        `${what} declares verification "manager" and an integrity block; they are mutually exclusive`,
      )
    }
    const reason = nonEmptyString(fields['reason'])
    if (reason === undefined) {
      return planFailure(`${what} uses verification "manager" without a non-empty reason`)
    }
    const plan: ManagedArtifactPackagePlan = { ...common, verification: 'manager', reason }
    return planOk(plan)
  }
  return planFailure(`${what} declares an unsupported verification "${String(verification)}"`)
}

/** 旧形状的 `legacyInstallPlan`（v1 计划对象）→ 本地计划。 */
function normalizeLegacyPlan(value: unknown, what: string): ManagedArtifactInstallPlanConversion {
  const plan = recordOf(value)
  if (plan === undefined) return planFailure(`${what} is not an object`)
  const kind = plan['kind']
  if (kind === 'artifact') {
    const verification = plan['verification']
    if (verification !== undefined && verification !== 'sha256') {
      return planFailure(`${what} declares an unsupported verification "${String(verification)}"`)
    }
    return normalizeCandidates(plan['candidates'], what)
  }
  if (kind === 'package') return normalizePackagePlan(plan, what)
  return planFailure(`${what} has an unsupported kind "${String(kind)}"`)
}

/** v2 `kind: 'package'` 规格 → 本地包安装计划。 */
function packagePlanFromSpec(
  record: Readonly<Record<string, unknown>>,
  metadata: Readonly<Record<string, unknown>>,
  what: string,
): ManagedArtifactInstallPlanConversion {
  const verification = metadata['verification']
  const hasIntegrity = record['url'] !== undefined || record['sha256'] !== undefined
  let normalizedVerification: unknown
  if (verification === 'manager') {
    if (hasIntegrity) {
      return planFailure(
        `${what} declares verification "manager" but also provides url/sha256; ` +
          'use verification "root-sha256" or omit the integrity fields',
      )
    }
    normalizedVerification = 'manager'
  } else if (verification === 'root-sha256' || verification === undefined) {
    if (!hasIntegrity) {
      return planFailure(
        `${what} must declare url and sha256 (root-sha256), or metadata.verification "manager" with a reason`,
      )
    }
    normalizedVerification = 'root-sha256'
  } else {
    return planFailure(`${what} declares an unsupported verification "${String(verification)}"`)
  }
  return normalizePackagePlan(
    {
      manager: metadata['manager'],
      package: record['package'],
      version: record['version'],
      bin: metadata['bin'],
      verification: normalizedVerification,
      ...(normalizedVerification === 'root-sha256'
        ? { integrity: { url: record['url'], sha256: record['sha256'] } }
        : {}),
      reason: metadata['reason'],
      overrides: metadata['overrides'],
      license: metadata['license'],
      sizeBytes: metadata['sizeBytes'],
    },
    what,
  )
}

/** 从 URL 的扩展名推断归档格式（仅在没有 `metadata.archive` 且没有 candidates 时用）。 */
function inferArchiveOf(url: string): 'tar.gz' | 'zip' | 'none' {
  let pathname: string
  try {
    pathname = new URL(url).pathname.toLowerCase()
  } catch {
    pathname = (url.split(/[?#]/u)[0] ?? '').toLowerCase()
  }
  if (pathname.endsWith('.zip')) return 'zip'
  if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) return 'tar.gz'
  return 'none'
}

/** v2 `kind: 'artifact'` 规格 → 本地归档安装计划。 */
function artifactPlanFromSpec(
  record: Readonly<Record<string, unknown>>,
  metadata: Readonly<Record<string, unknown>>,
  what: string,
): ManagedArtifactInstallPlanConversion {
  const verification = metadata['verification']
  if (verification !== undefined && verification !== 'sha256') {
    return planFailure(`${what} declares an unsupported verification "${String(verification)}"`)
  }
  const candidates = metadata['candidates']
  if (candidates !== undefined) return normalizeCandidates(candidates, what)

  // 没有 candidates 时：顶层 version/url/sha256 组成单候选（archive 可显式给，缺省推断）。
  const version = nonEmptyString(record['version'])
  const url = nonEmptyString(record['url'])
  const sha256 = nonEmptyString(record['sha256'])
  if (version === undefined && url === undefined && sha256 === undefined) {
    return planFailure(`${what} does not declare metadata.candidates or top-level version/url/sha256`)
  }
  if (version === undefined || url === undefined || sha256 === undefined) {
    return planFailure(
      `${what} must declare version, url and sha256 when metadata.candidates is absent`,
    )
  }
  const candidate: Record<string, unknown> = {
    version,
    url,
    sha256,
    archive: metadata['archive'] ?? inferArchiveOf(url),
  }
  for (const key of [
    'mirrors',
    'executable',
    'requires',
    'sizeBytes',
    'stripComponents',
    'license',
  ] as const) {
    if (metadata[key] !== undefined) candidate[key] = metadata[key]
  }
  const error = artifactCandidateError(candidate)
  if (error !== undefined) return planFailure(`${what} is invalid: ${error}`)
  const single = candidate as unknown as ManagedArtifactCandidate
  return planOk({
    kind: 'artifact',
    verification: 'sha256',
    candidates: async () => [single],
  })
}

/**
 * 把 v2 `ArtifactInstallSpec` 转换成安装器可执行的本地计划。
 *
 * @param install - v2 产物声明（`metadata.legacyInstallPlan` 优先）。
 * @param label - 可选的产物名（只用于可读错误消息）。
 * @returns `{ ok: true, plan }` 或 `{ ok: false, message }`；不抛。
 */
export function artifactInstallPlanOf(
  install: ManagedArtifactInstallSpec,
  label?: string,
): ManagedArtifactInstallPlanConversion {
  const what =
    label === undefined || label.trim() === ''
      ? 'the install spec'
      : `the ${label.trim()} install spec`
  const record = recordOf(install)
  if (record === undefined) return planFailure(`${what} is not an object`)
  let metadata: Readonly<Record<string, unknown>> = {}
  if (record['metadata'] !== undefined) {
    const parsed = recordOf(record['metadata'])
    if (parsed === undefined) return planFailure(`${what} has metadata that is not an object`)
    metadata = parsed
  }
  if (metadata['legacyInstallPlan'] !== undefined) {
    return normalizeLegacyPlan(
      metadata['legacyInstallPlan'],
      `the legacy install plan in ${what}`,
    )
  }
  if (record['kind'] === 'package') return packagePlanFromSpec(record, metadata, what)
  if (record['kind'] === 'artifact') return artifactPlanFromSpec(record, metadata, what)
  return planFailure(`${what} has an unsupported kind "${String(record['kind'])}"`)
}

/**
 * 运行候选函数并校验返回的候选数组（形状错误 → 可读失败，不抛）。
 *
 * @param plan - 归档安装计划。
 * @param probe - 工作区根 / env / 平台 / 架构。
 * @returns 校验过的候选或可读失败。
 */
export async function resolveManagedArtifactCandidates(
  plan: ManagedArtifactArchivePlan,
  probe: ManagedArtifactInstallProbe,
): Promise<ManagedArtifactCandidateResolution> {
  let raw: unknown
  try {
    raw = await plan.candidates(probe)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return { ok: false, message: `could not resolve the artifact install candidates: ${message}` }
  }
  const error = candidateListError(raw)
  if (error !== undefined) return { ok: false, message: error }
  return { ok: true, candidates: raw as readonly ManagedArtifactCandidate[] }
}

/**
 * 从候选里挑第一个**可用**项（旧规则：带 `requires` 的候选跳过）。
 *
 * @param candidates - 按优先级排列的候选。
 * @returns 选中的候选；全被跳过时给第一条候选的理由（没有候选时为空串）。
 */
export function usableArtifactCandidateOf(
  candidates: readonly ManagedArtifactCandidate[],
):
  | { readonly ok: true; readonly candidate: ManagedArtifactCandidate }
  | { readonly ok: false; readonly reason: string } {
  const candidate = candidates.find((entry) => entry.requires === undefined)
  if (candidate !== undefined) return { ok: true, candidate }
  return { ok: false, reason: candidates[0]?.requires ?? '' }
}
