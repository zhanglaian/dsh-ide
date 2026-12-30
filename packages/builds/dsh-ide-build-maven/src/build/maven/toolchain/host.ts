/**
 * **Maven 工具链适配器的生产 IO 边界**（票 14 从核心 `service.mavenInstallDeps`
 * 搬来；自动发现链路已随 `toolchain-explicit` 删除）。
 *
 * 适配器住在 `build/maven/` 里、不拿 cordis 上下文（ADR-0018 第 6/7 条）：插件入口
 * 把 `ctx.fs` / `ctx.subprocess` 的结构化子集交进来，这里把运行时的宿主能力翻译成
 * 安装 / 版本探测链路要的注入点。单测注入内存实现，不碰网络与子进程。
 *
 * ## 为什么读写分开
 *
 * 旧的安装链路就是分开的：`exists` / `listDir` 走宿主 `ctx.fs`（远程/虚拟文件系统
 * 也一致），而 `mkdir` / `writeFile` / `rename` / `remove` 是**本机**工具链目录的
 * 落盘（`~/.dsh/dshIDE/toolchains`），用 `node:fs/promises` 直接做。保持同一口径，
 * 行为不因搬家而变。
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import type { BuildSubprocess } from '../subprocess.js'
import type { MavenVersionExec } from './candidates.js'
import type { MavenExtractOutcome, MavenInstallDeps, MavenSelfCheckOutcome } from './install.js'
import { mavenExtractArgv, mavenSelfCheckDetail, mavenVersionFromOutput } from './maven.js'

/** 版本探测超时（发现 / 自检都够用；探测失败不让发现失败）。 */
const VERSION_TIMEOUT_MS = 3_000

/**
 * 全局工具链目录（产品下载的 Maven 装在这里；**跨工作区共享**）。
 *
 * 默认 `~/.dsh/dshIDE/toolchains`；`DSH_DEVTOOLS_TOOLCHAINS` 可改成别的可写目录
 * （离线机器 / 多盘机器）。缺省值不写进配置：这是**安装位置**不是运行行为。
 * @param env - 环境变量快照。
 * @param home - 用户主目录。
 * @returns 工具链根目录（绝对路径）。
 */
export function mavenToolchainRootOf(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const configured = env.DSH_DEVTOOLS_TOOLCHAINS?.trim() ?? ''
  return configured === '' ? join(ideHomeDirOf(home), 'toolchains') : configured
}

/**
 * `ctx.subprocess` → 版本探测用 exec（短超时、收集输出、失败不抛）。
 * @param subprocess - 宿主子进程能力。
 * @param platform - 目标平台（Windows 上 `mvn.cmd` 要经 cmd 壳）。
 * @param home - 工作目录兜底。
 * @returns 注入用 exec；没有子进程能力时 undefined。
 */
export function mavenProbeExecOf(
  subprocess: BuildSubprocess | undefined,
  platform: string,
  home: string,
): MavenVersionExec | undefined {
  if (subprocess === undefined) return undefined
  return {
    async run(argv, options) {
      let handle
      try {
        handle = subprocess.spawn({
          argv: windowsCommandArgv(argv, platform),
          cwd: options.cwd ?? home,
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: 256 * 1024 },
            stderr: { maxBytes: 256 * 1024 },
          },
          graceMs: 1_000,
        })
      } catch (cause) {
        return { code: null, out: '', err: cause instanceof Error ? cause.message : String(cause) }
      }
      const timer = setTimeout(() => handle.terminate(), options.timeoutMs ?? VERSION_TIMEOUT_MS)
      let code: number | null = null
      try {
        code = (await handle.done).exitCode
      } catch {
        code = null
      } finally {
        clearTimeout(timer)
      }
      await handle.waitForExit().catch(() => false)
      return {
        code,
        out: handle.collected.stdout?.readFrom(0).text ?? '',
        err: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    },
  }
}

/** 宿主 env 里值为字符串的项。 */
function inheritedEnv(): Record<string, string> {
  const entries = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )
  return Object.fromEntries(entries)
}

/** 安装 IO 的生产依赖。 */
export interface MavenInstallHostDeps {
  readonly fs: () => FsLike<unknown> | undefined
  readonly subprocess: () => BuildSubprocess | undefined
  readonly platform: string
  readonly home: string
  readonly now?: () => number
}

/**
 * 产出安装链路的生产 IO 适配（与搬走前的 `service.mavenInstallDeps()` 同一套实现）。
 * @param deps - 宿主能力 + 平台 / 主目录 / 时钟。
 * @returns 注入给 `installMaven` 的 IO 边界。
 */
export function mavenInstallDepsOf(deps: MavenInstallHostDeps): MavenInstallDeps {
  const fsLike = deps.fs()
  const subprocess = deps.subprocess()
  const home = deps.home
  const platform = deps.platform
  const resolve = async (target: string): Promise<unknown> =>
    fsLike === undefined ? target : fsLike.resolve(target, { cwd: home })

  /** 宿主的 fs 探测：没有 ctx.fs 时退回本机 node fs（安装目录总在本机）。 */
  const exists = async (absolutePath: string): Promise<boolean> => {
    if (fsLike === undefined) {
      try {
        const { stat } = await import('node:fs/promises')
        return (await stat(absolutePath).catch(() => undefined)) !== undefined
      } catch {
        return false
      }
    }
    try {
      return (await fsLike.stat(await resolve(absolutePath))) !== undefined
    } catch {
      return false
    }
  }
  const listDir = async (absolutePath: string): Promise<readonly string[]> => {
    if (fsLike === undefined) {
      try {
        const { readdir } = await import('node:fs/promises')
        return await readdir(absolutePath).catch(() => [])
      } catch {
        return []
      }
    }
    try {
      return (await fsLike.listDir(await resolve(absolutePath))).map((entry) => entry.name)
    } catch {
      return []
    }
  }

  return {
    async fetchBytes(url, signal) {
      const response = await fetch(url, signal === undefined ? {} : { signal })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} ${response.statusText} for ${url}`)
      return new Uint8Array(await response.arrayBuffer())
    },
    async fetchText(url, signal) {
      const response = await fetch(url, signal === undefined ? {} : { signal })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} ${response.statusText} for ${url}`)
      return await response.text()
    },
    fs: {
      exists,
      listDir,
      mkdir: async (absolutePath) => {
        await mkdir(absolutePath, { recursive: true })
      },
      writeFile: async (absolutePath, bytes) => {
        await writeFile(absolutePath, bytes)
      },
      remove: async (absolutePath) => {
        await rm(absolutePath, { recursive: true, force: true })
      },
      rename: async (from, to) => {
        await rename(from, to)
      },
    },
    async extract(input): Promise<MavenExtractOutcome> {
      if (subprocess === undefined) return { ok: false, detail: 'the host subprocess service is unavailable' }
      let handle
      try {
        handle = subprocess.spawn({
          argv: mavenExtractArgv(input.archive, input.destination),
          cwd: input.archive.replace(/[/\\][^/\\]+$/u, '') || home,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
          graceMs: 5_000,
        })
      } catch (cause) {
        return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) }
      }
      const outcome = await handle.done
      if ((outcome.exitCode ?? -1) !== 0) {
        const tail = (handle.collected.stderr?.readFrom(0).text ?? '').trim().split('\n').slice(-4).join('\n')
        return { ok: false, detail: `tar exited ${String(outcome.exitCode ?? '?')}: ${tail}` }
      }
      return { ok: true }
    },
    async selfCheck(input): Promise<MavenSelfCheckOutcome> {
      if (subprocess === undefined) return { ok: false, detail: 'the host subprocess service is unavailable' }
      /*
       * 用**选定 JDK** 跑 `mvn -version`：调用方给的环境里已经换好 JAVA_HOME / PATH。
       * Windows 上 `mvn.cmd` 不能直接 CreateProcess，得包一层 cmd.exe ——
       * `windowsCommandArgv` 与 dev host / 构建命令同一条口径。
       */
      let handle
      try {
        handle = subprocess.spawn({
          argv: windowsCommandArgv([input.executable, '-version'], platform),
          cwd: input.home,
          env: { ...inheritedEnv(), ...input.env },
          stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
          graceMs: 5_000,
        })
      } catch (cause) {
        return { ok: false, detail: mavenSelfCheckDetail(null, cause instanceof Error ? cause.message : String(cause)) }
      }
      let code: number | null = null
      try {
        code = (await handle.done).exitCode
      } catch {
        code = null
      }
      await handle.waitForExit().catch(() => false)
      const output = `${handle.collected.stdout?.readFrom(0).text ?? ''}\n${handle.collected.stderr?.readFrom(0).text ?? ''}`
      const version = mavenVersionFromOutput(output)
      if (code !== 0) return { ok: false, detail: mavenSelfCheckDetail(code, output) }
      if (version === undefined) {
        return {
          ok: false,
          detail: mavenSelfCheckDetail(code, `could not parse the Maven version from: ${output.trim().slice(-200)}`),
        }
      }
      return { ok: true, version }
    },
    now: deps.now ?? (() => Date.now()),
  }
}
