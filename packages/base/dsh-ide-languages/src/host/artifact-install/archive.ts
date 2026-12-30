/**
 * **解包**：`tar.gz` 交给平台自带的 `tar`（三平台都有，走安装器注入的子进程端口）；
 * `zip` 用内置实现（`node:zlib` + 中央目录解析，见 `zip.ts`）—— Windows 没有
 * `unzip`，Linux 的 GNU tar 不认 zip，外置工具没有三平台通吃的选择。
 *
 * `stripComponents`：发布包常打头一层目录；表示解包后剥掉 N 层顶层目录再落位。
 * 规则是「不猜」：每一层必须**恰好只有一个目录项**，否则判失败并给可读原因；
 * 剥完为空也算失败。缺省 0。
 *
 * `archive: 'none'` 不经过这里：URL 本身就是产物。
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { runInstallProcess } from './subprocess.js'
import { extractZipArchive, InstallArchiveError } from './zip.js'
import type {
  ManagedArtifactEnv,
  ManagedArtifactInstallSubprocessPort,
} from './types.js'

export { InstallArchiveError } from './zip.js'

/** 解包参数。 */
export interface ExtractArchiveOptions {
  readonly subprocess: ManagedArtifactInstallSubprocessPort
  readonly archive: 'tar.gz' | 'zip'
  /** 已经下载并校验过的归档文件。 */
  readonly file: string
  /** 解包目标（暂存目录；成功后整体 rename 成版本目录）。 */
  readonly destination: string
  /** 解包后剥掉顶层目录的层数（缺省 0）。 */
  readonly stripComponents?: number
  /** 内置 zip 的解压体积上限（防炸弹；tar.gz 不经过这里）。 */
  readonly maxUncompressedBytes?: number
  readonly env: ManagedArtifactEnv
  readonly signal?: AbortSignal
}

/** 解包器 argv：平台 tar 只认 tar.gz；zip 走内置实现。 */
function tarArgv(file: string, destination: string): readonly string[] {
  return ['tar', '-xzf', file, '-C', destination]
}

/** 原始解包（不剥目录）。 */
async function extractRaw(options: ExtractArchiveOptions, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true })
  if (options.archive === 'zip') {
    await extractZipArchive({
      file: options.file,
      destination,
      ...(options.maxUncompressedBytes === undefined ? {} : { maxUncompressedBytes: options.maxUncompressedBytes }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    return
  }
  await runInstallProcess({
    subprocess: options.subprocess,
    argv: tarArgv(options.file, destination),
    cwd: destination,
    label: `extracting ${basename(options.file)}`,
    env: options.env,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
}

/**
 * 剥掉 N 层顶层目录，把最终内容搬进目标目录。
 *
 * @param rawDir - 原始解包目录。
 * @param destination - 最终落位目录（暂存目录；调用方随后整体 rename）。
 * @param levels - 要剥掉的层数（>= 1）。
 * @throws {@link InstallArchiveError} 每层不是恰一个目录 / 剥完为空。
 */
async function stripTopLevel(rawDir: string, destination: string, levels: number): Promise<void> {
  let current = rawDir
  for (let level = 1; level <= levels; level += 1) {
    const entries = await readdir(current)
    if (entries.length !== 1) {
      throw new InstallArchiveError(
        `the archive does not have a single top-level directory to strip (level ${String(level)} has ` +
          `${String(entries.length)} entries); refusing to guess the archive layout`,
      )
    }
    const only = entries[0] ?? ''
    const child = join(current, only)
    const info = await stat(child)
    if (!info.isDirectory()) {
      throw new InstallArchiveError(
        `the archive top-level entry "${only}" is not a directory, so stripComponents cannot be applied`,
      )
    }
    current = child
  }
  const entries = await readdir(current)
  if (entries.length === 0) {
    throw new InstallArchiveError('the archive is empty after stripping the declared top-level directories')
  }
  await mkdir(destination, { recursive: true })
  for (const name of entries) {
    await rename(join(current, name), join(destination, name))
  }
}

/**
 * 把归档解到目标目录（按声明剥顶层目录）。
 *
 * @param options - 端口、格式、文件、目标、剥层数、取消。
 * @throws {@link InstallArchiveError} 归档损坏 / 不安全条目 / 布局不支持。
 * @throws InstallProcessError 解包器起不来/非零退出/超时。
 * @throws InstallCancelledError 被取消。
 */
export async function extractArchive(options: ExtractArchiveOptions): Promise<void> {
  const stripComponents = options.stripComponents ?? 0
  if (!Number.isInteger(stripComponents) || stripComponents < 0) {
    throw new InstallArchiveError(
      `the declared stripComponents ${String(options.stripComponents)} is not a non-negative integer`,
    )
  }
  if (stripComponents === 0) {
    await extractRaw(options, options.destination)
    return
  }
  // 带剥层时先解到暂存目录里的私有子目录，剥完再搬进目标目录：失败只清这两层。
  const rawDir = join(options.destination, '.dsh-unpack')
  try {
    await extractRaw(options, rawDir)
    await stripTopLevel(rawDir, options.destination, stripComponents)
  } finally {
    await rm(rawDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
