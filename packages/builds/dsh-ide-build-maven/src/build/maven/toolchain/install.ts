/**
 * **Maven 下载编排**（票 06 / ADR-0008）。
 *
 * 一条链路：`计划（幂等/修复/覆盖） → 按镜像顺序下载 → SHA-512 校验 →
 * 解压到临时目录 → 用选定 JDK 跑 mvn -version 自检 → 原子换入正式目录`。
 *
 * ## 为什么 IO 全在注入边界后面
 *
 * 单测**不允许碰网络**（仓库里没有任何网络测试）。所以 `fetchBytes` /
 * `fetchText` / `extract` / `selfCheck` / fs 全部经 `MavenInstallDeps` 注入：
 * 测试给假实现就能钉住"镜像回退顺序、校验失败、自检失败、取消清理、幂等"，
 * 生产适配器在 service 里（`mavenInstallDeps()`）。
 *
 * ## 为什么不直接解压到正式目录
 *
 * 半成品目录是真实故障源：下载中断 / 解压报错 / 自检失败都会留下一个
 * "看起来装了但起不来"的目录，下次打开又会被当成已装。这里解压到
 * `<toolchainRoot>/maven/.install-<version>-<时间戳>/`，**只有自检通过才
 * rename 换入** `<toolchainRoot>/maven/<version>/`；任何失败/取消都在 finally
 * 里删掉临时目录。rename 在同一文件系统内是原子的。
 */
import type { MavenInstallOptions, MavenInstallResult, MavenInstallStage } from './contract.js'
import {
  describeMavenFailure,
  mavenExecutableOfHome,
  mavenHomeOf,
  mavenSelfCheckDetail,
  parseSha512Checksum,
  planMavenInstall,
  sha512Of,
  verifySha512,
  type InstalledMaven,
  type MavenInstallFailure,
  type MavenInstallPlan,
} from './maven.js'
import { locateDownloadedMavens, type CandidateProbe } from './candidates.js'

/** 解压一次的结果。 */
export interface MavenExtractOutcome {
  readonly ok: boolean
  /** 失败细节（tar 的 stderr 尾巴）。 */
  readonly detail?: string
}

/** `mvn -version` 自检的结果。 */
export interface MavenSelfCheckOutcome {
  readonly ok: boolean
  /** 输出里解析到的版本。 */
  readonly version?: string
  /** 失败细节（退出码 + 输出尾巴）。 */
  readonly detail?: string
}

/** 安装链路需要的 IO 能力（注入点）。 */
export interface MavenInstallDeps {
  /** 下载字节（非 2xx 必须抛错；`signal` 要能中断）。 */
  fetchBytes(url: string, signal?: AbortSignal): Promise<Uint8Array>
  /** 下载校验文件文本（非 2xx 必须抛错）。 */
  fetchText(url: string, signal?: AbortSignal): Promise<string>
  readonly fs: {
    exists(absolutePath: string): Promise<boolean>
    listDir(absolutePath: string): Promise<readonly string[]>
    mkdir(absolutePath: string): Promise<void>
    writeFile(absolutePath: string, bytes: Uint8Array): Promise<void>
    remove(absolutePath: string): Promise<void>
    rename(from: string, to: string): Promise<void>
  }
  /** 解压发行包（生产：`ctx.subprocess` 跑系统 tar）。 */
  extract(input: { readonly archive: string; readonly destination: string; readonly signal?: AbortSignal }): Promise<MavenExtractOutcome>
  /** 用选定 JDK 跑一次 `mvn -version`（生产：`ctx.subprocess`）。 */
  selfCheck(input: {
    readonly executable: string
    readonly home: string
    readonly env: Readonly<Record<string, string>>
    readonly signal?: AbortSignal
  }): Promise<MavenSelfCheckOutcome>
  /** 当前时间（临时目录后缀；测试可固定）。 */
  now(): number
}

/** 安装请求。 */
export interface MavenInstallRequest {
  /** 全局工具链目录（`~/.dsh/dshIDE/toolchains` 或配置值）。 */
  readonly toolchainRoot: string
  readonly platform: string
  /** 自检要用的环境变量（已含选定 JDK 的 `JAVA_HOME` / `PATH`）。 */
  readonly env: Readonly<Record<string, string>>
  readonly options?: MavenInstallOptions
  readonly signal?: AbortSignal
}

/** 探测能力视图（`locateDownloadedMavens` 也要）。 */
function probeOf(deps: MavenInstallDeps): CandidateProbe {
  return { exists: deps.fs.exists, listDir: deps.fs.listDir }
}

/** 取消信号是否已 abort（用函数读，避免 TS 控制流把可变的 signal 收窄成常量）。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 是不是取消异常。 */
function isAbortError(cause: unknown): boolean {
  if (cause instanceof Error) return cause.name === 'AbortError' || /abort/iu.test(cause.message)
  return /\babort/iu.test(String(cause))
}

/** 取消结果（No exceptions）：取消不是"报错"，是可预期的一次尝试结束。 */
function cancelledResult(stage: MavenInstallStage): MavenInstallResult {
  return {
    ok: false,
    plan: 'download',
    cancelled: true,
    stage,
    reason: 'The Maven download was cancelled.',
    hint: 'Nothing was installed. Start the download again when you are ready; half-downloaded files are always cleaned up.',
  }
}

/**
 * 失败结果（统一的字段拼装，避免 `exactOptionalPropertyTypes` 下到处写空值）。
 * @param stage - 失败阶段。
 * @param failure - 可读原因 + 下一步。
 * @param extra - 额外字段（计划、镜像 id）。
 * @returns 结果。
 */
function failureResult(
  stage: MavenInstallStage,
  failure: MavenInstallFailure,
  extra?: { readonly plan?: MavenInstallResult['plan']; readonly source?: string },
): MavenInstallResult {
  return {
    ok: false,
    plan: extra?.plan ?? 'download',
    stage,
    reason: failure.reason,
    hint: failure.hint,
    ...(extra?.source === undefined ? {} : { source: extra.source }),
  }
}

/**
 * 在解压目录里找 Maven home。
 *
 * `--strip-components=1` 之后解压目录本身就是 home；如果某个 tar 实现没 strip
 * （或者发行包布局变了），再往下找一层 `apache-maven-*`。判据是
 * `bin/mvn` / `bin/mvn.cmd` 在**这个目录**里。
 * @param staged - 解压目录。
 * @param platform - 平台。
 * @param fs - fs 能力。
 * @returns home 路径；找不到时 undefined。
 */
async function findMavenHomeIn(
  staged: string,
  platform: string,
  fs: MavenInstallDeps['fs'],
): Promise<string | undefined> {
  const executableIn = (home: string): string => `${home.replace(/[/\\]+$/u, '')}/bin/${platform === 'win32' ? 'mvn.cmd' : 'mvn'}`
  if (await fs.exists(executableIn(staged))) return staged
  for (const name of await fs.listDir(staged)) {
    const candidate = `${staged.replace(/[/\\]+$/u, '')}/${name}`
    if (await fs.exists(executableIn(candidate))) return candidate
  }
  return undefined
}

/**
 * 执行一次 Maven 获取（幂等：已装直接返回，不重新下载）。
 * @param request - 工具链目录、平台、自检环境、选项、取消信号。
 * @param deps - 注入的 IO 边界。
 * @returns 结果（失败时带阶段 + 原因 + 下一步）。
 */
export async function installMaven(request: MavenInstallRequest, deps: MavenInstallDeps): Promise<MavenInstallResult> {
  const requestOptions = request.options ?? {}
  const installed: InstalledMaven[] = await locateDownloadedMavens({
    toolchainRoot: request.toolchainRoot,
    platform: request.platform,
    probe: probeOf(deps),
  })
  const plan: MavenInstallPlan = planMavenInstall({
    toolchainRoot: request.toolchainRoot,
    platform: request.platform,
    installed,
    force: requestOptions.force === true,
    ...(requestOptions.version === undefined ? {} : { version: requestOptions.version }),
  })
  if (plan.kind === 'error') {
    return { ok: false, plan: 'error', stage: 'plan', reason: plan.reason, hint: plan.hint }
  }
  if (plan.kind === 'installed') {
    return {
      ok: true,
      plan: 'installed',
      skipped: true,
      root: plan.home,
      version: plan.version,
      executable: plan.executable,
      hint: plan.hint,
    }
  }

  // 清理上一次异常中断（宿主崩溃 / 断电）留下的半成品目录：它们不会被当成已装
  // （`locateDownloadedMavens` 只认 3.9.x 版本目录），但会一直占磁盘。
  const mavenRoot = `${request.toolchainRoot.replace(/[/\\]+$/u, '')}/maven`
  if (await deps.fs.exists(mavenRoot)) {
    for (const name of await deps.fs.listDir(mavenRoot)) {
      if (name.startsWith('.install-')) await deps.fs.remove(`${mavenRoot}/${name}`).catch(() => undefined)
    }
  }

  const stamp = deps.now()
  const base = `${request.toolchainRoot.replace(/[/\\]+$/u, '')}/maven/.install-${plan.version}-${String(stamp)}`
  const archive = `${base}/${plan.archiveName}`
  const staged = `${base}/home`
  let lastFailure: MavenInstallResult | undefined

  try {
    if (isAborted(request.signal)) return cancelledResult('http')
    await deps.fs.mkdir(staged)

    for (const mirror of plan.mirrors) {
      if (isAborted(request.signal)) return cancelledResult('http')

      // ① 发行包
      let bytes: Uint8Array
      try {
        bytes = await deps.fetchBytes(mirror.archiveUrl, request.signal)
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('http')
        lastFailure = failureResult('http', describeMavenFailure('http', `${String(cause)} (source: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ② 发布方校验和（必须拿到才可信；拿不到就换下一个源）
      let expected: string
      try {
        expected = parseSha512Checksum(await deps.fetchText(mirror.checksumUrl, request.signal)) ?? ''
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('http')
        lastFailure = failureResult('http', describeMavenFailure('http', `${String(cause)} (checksum: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ③ SHA-512：不通过就换镜像（可能只是这个源/这条链路坏了）
      const actual = sha512Of(bytes)
      const mismatch = verifySha512(expected, actual)
      if (mismatch !== undefined) {
        lastFailure = failureResult('checksum', describeMavenFailure('checksum', `${mismatch} (source: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ④ 落盘 + 解压（本地错误不换源：换一个源也是同一台机器同一个 tar）
      try {
        await deps.fs.writeFile(archive, bytes)
      } catch (cause) {
        return failureResult('write', describeMavenFailure('write', cause), { source: mirror.id })
      }
      let extracted: MavenExtractOutcome
      try {
        extracted = await deps.extract({
          archive,
          destination: staged,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('extract')
        return failureResult('extract', describeMavenFailure('extract', cause), { source: mirror.id })
      }
      if (!extracted.ok) {
        return failureResult('extract', describeMavenFailure('extract', extracted.detail ?? 'tar failed'), { source: mirror.id })
      }

      // ⑤ 自检：用**选定 JDK** 跑 `mvn -version`。不通过就删掉，不留半成品。
      const stagedHome = await findMavenHomeIn(staged, request.platform, deps.fs)
      if (stagedHome === undefined) {
        return failureResult(
          'extract',
          describeMavenFailure('extract', 'the archive did not contain a Maven home with bin/mvn'),
          { source: mirror.id },
        )
      }
      const stagedExecutable = mavenExecutableOfHome(stagedHome, request.platform)
      let checked: MavenSelfCheckOutcome
      try {
        checked = await deps.selfCheck({
          executable: stagedExecutable,
          home: stagedHome,
          env: request.env,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('self-check')
        return failureResult('self-check', describeMavenFailure('self-check', cause), { source: mirror.id })
      }
      if (!checked.ok) {
        return failureResult(
          'self-check',
          describeMavenFailure('self-check', checked.detail ?? mavenSelfCheckDetail(null, '')),
          { source: mirror.id },
        )
      }

      // ⑥ 通过：原子换入正式目录（先清旧目录；force 覆盖也走这里）
      const finalHome = mavenHomeOf(request.toolchainRoot, plan.version)
      try {
        await deps.fs.remove(finalHome)
        await deps.fs.rename(stagedHome, finalHome)
      } catch (cause) {
        return failureResult('write', describeMavenFailure('write', cause), { source: mirror.id })
      }
      const version = checked.version ?? plan.version
      return {
        ok: true,
        plan: 'download',
        root: finalHome,
        version,
        executable: mavenExecutableOfHome(finalHome, request.platform),
        source: mirror.id,
        sha512: actual,
      }
    }

    // 所有镜像都失败：把最后一个镜像的失败原样返回（带"试过哪些源"）
    if (lastFailure !== undefined) {
      const tried = plan.mirrors.map((mirror) => mirror.label).join(' → ')
      return {
        ...lastFailure,
        reason: `${lastFailure.reason ?? 'Could not download Maven.'} (tried ${tried})`,
      }
    }
    return failureResult('http', describeMavenFailure('http', 'all mirrors failed'))
  } finally {
    // 无论成功/失败/取消：临时目录（发行包 + 解压残留）都删掉。
    await deps.fs.remove(base).catch(() => undefined)
  }
}
