/**
 * Gradle 项目的 Lombok 发现（best-effort，只给语言服务挂 javaagent）。
 *
 * 语言插件不认识 Gradle 构建脚本与缓存布局，所以由这里回答两件事实：
 * 1. 工作区（含 include 模块与 version catalog）是否声明了 Lombok；
 * 2. Gradle 缓存里与项目版本对应（或可用的最高版本）的 lombok jar 在哪。
 *
 * 只读文件系统，不跑 Gradle、不联网；找不到就返回 undefined，让语言服务退回
 * 无 agent 启动（与改造前行为一致）。
 */
import os from 'node:os'
import path from 'node:path'
import type { BuildUnit } from './contracts.js'
import { readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'

/**
 * Gradle 用户主目录（缓存所在处）。
 * @param env - 进程环境（与传给 Gradle 的一致）。
 * @returns 绝对路径；没设环境变量时用 `~/.gradle`。
 */
export function gradleUserHomeOf(env: Readonly<Record<string, string | undefined>>): string {
  const configured = (env.GRADLE_USER_HOME ?? '').trim()
  if (configured !== '') return configured
  return path.join(env.HOME ?? env.USERPROFILE ?? os.homedir(), '.gradle')
}

/** 用文件系统能力列目录；不存在 / 失败返回空数组。 */
async function listDirEntries(
  fs: FsLike<unknown>,
  dir: string,
  signal?: AbortSignal,
): Promise<readonly { readonly name: string; readonly type: string }[]> {
  try {
    const target = await fs.resolve(dir, { cwd: dir, ...(signal === undefined ? {} : { signal }) })
    return await fs.listDir(target, signal)
  } catch {
    return []
  }
}

/** 项目脚本 / catalog 文本里能读出的 Lombok 版本（支持 `${lombokVersion}` 之外的字面量）。 */
function lombokVersionOf(texts: readonly string[]): string | undefined {
  for (const text of texts) {
    const direct = /org\.projectlombok:lombok:([0-9][\w.+-]*)/u.exec(text)?.[1]
    if (direct !== undefined) return direct
    const property = /\blombok(?:Version)?\s*=\s*["']([0-9][\w.+-]*)["']/u.exec(text)?.[1]
    if (property !== undefined) return property
  }
  return undefined
}

/**
 * 在工作区里找 Lombok jar。
 *
 * 先检查根 / 各模块 build 脚本与 `gradle/libs.versions.toml` 是否提到 Lombok；
 * 再看 `<GRADLE_USER_HOME>/caches/modules-2/files-2.1/org.projectlombok/lombok/`
 * 下对应的版本目录。版本优先用脚本里声明的版本，否则用缓存里最高的版本。
 * @param fs - 插件文件系统。
 * @param root - 工作区根。
 * @param units - 项目模型的构建单元（模块目录来自它）。
 * @param env - 进程环境（读 GRADLE_USER_HOME）。
 * @param signal - 取消信号。
 * @returns lombok jar 绝对路径；没有时 undefined。
 */
export async function discoverLombokJar(
  fs: FsLike<unknown>,
  root: string,
  units: readonly BuildUnit[],
  env: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const texts: string[] = []
  const dirs = new Set<string>([''])
  for (const unit of units) if (unit.dir !== '') dirs.add(unit.dir)
  for (const dir of dirs) {
    for (const file of ['build.gradle', 'build.gradle.kts']) {
      const text = await readFileIfPresent(fs, root, dir === '' ? file : `${dir}/${file}`, signal)
      if (text !== undefined && /\blombok\b/iu.test(text)) texts.push(text)
    }
  }
  const catalog = await readFileIfPresent(fs, root, 'gradle/libs.versions.toml', signal)
  if (catalog !== undefined && /\blombok\b/iu.test(catalog)) texts.push(catalog)
  if (texts.length === 0) return undefined

  const cacheRoot = path.join(
    gradleUserHomeOf(env),
    'caches',
    'modules-2',
    'files-2.1',
    'org.projectlombok',
    'lombok',
  )
  const versions = (await listDirEntries(fs, cacheRoot, signal))
    .filter((entry) => entry.type === 'directory' && /^\d+\.\d+/u.test(entry.name))
    .map((entry) => entry.name)
  if (versions.length === 0) return undefined
  const newest = [...versions].sort((left, right) =>
    right.localeCompare(left, undefined, { numeric: true }),
  )
  const preferred = lombokVersionOf(texts)
  const ordered =
    preferred === undefined
      ? newest
      : [
          ...(newest.includes(preferred) ? [preferred] : []),
          ...newest.filter((version) => version !== preferred),
        ]
  for (const version of ordered) {
    const versionDir = path.join(cacheRoot, version)
    for (const hash of await listDirEntries(fs, versionDir, signal)) {
      if (hash.type !== 'directory') continue
      const hashDir = path.join(versionDir, hash.name)
      const names = (await listDirEntries(fs, hashDir, signal))
        .filter((entry) => entry.type === 'file')
        .map((entry) => entry.name)
        .filter((name) => /^lombok-.+\.jar$/u.test(name) && !/sources|javadoc/iu.test(name))
      const jar = names.find((name) => name === `lombok-${version}.jar`) ?? names[0]
      if (jar !== undefined) return path.join(hashDir, jar)
    }
  }
  return undefined
}
