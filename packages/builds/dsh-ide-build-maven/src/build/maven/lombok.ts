/**
 * 项目 Lombok 依赖与本地仓库 jar 的发现（best-effort，只给语言服务挂 javaagent）。
 *
 * Lombok 的 getter / @Data 由 JDT 的注解处理器在编译期生成；jdtls 自己不带
 * Lombok agent，必须在 jdtls 的 JVM 启动参数里加 `-javaagent:<lombok.jar>`。
 * 语言插件不认识构建文件，所以由构建工具从工作区 pom 与本地仓库找出**这个项目
 * 自己依赖的** Lombok jar，再经 `lspSettings.lombokJar` 交给它。
 *
 * 这里只做「有没有 lombok 依赖 + 本地仓库里对应版本的 jar 在哪」两件事实；
 * 不联网、不跑 Maven，找不到就返回 undefined（语言服务静默退回不带 agent 启动）。
 */
import path from 'node:path'
import { readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { readMavenModules } from '@zhangzhian/dsh-ide-shared/maven'
import { canonicalModuleDir, directDependenciesOf, parentChainOf, type PomSource } from './deps.js'
import { parsePom } from './model.js'

const LOMBOK_GROUP_ID = 'org.projectlombok'
const LOMBOK_ARTIFACT_ID = 'lombok'

/** 工作区里是否声明了 Lombok，以及能解析出的版本。 */
export interface LombokDependencyFact {
  readonly declared: boolean
  readonly version?: string
}

/**
 * 读工作区全部模块的 pom 链，找 `org.projectlombok:lombok` 的直接依赖。
 *
 * 父链里的 `<dependencyManagement>` 会补齐版本；版本是未展开的 `${...}` 属性时
 * 当作「不知道版本」，由调用方退回本地仓库里可用的最高版本。
 * @param fs - 插件文件系统。
 * @param root - 工作区根。
 * @param signal - 取消信号。
 * @returns 是否声明 + 已知版本。
 */
export async function readProjectLombok(
  fs: FsLike<unknown>,
  root: string,
  signal?: AbortSignal,
): Promise<LombokDependencyFact> {
  let modules
  try {
    modules = await readMavenModules(fs, root, '', signal)
  } catch {
    return { declared: false }
  }
  const poms = new Map<string, PomSource>()
  for (const module of modules) {
    const dir = canonicalModuleDir(module.dir)
    if (dir === undefined) continue
    const text = await readFileIfPresent(fs, root, dir === '' ? 'pom.xml' : `${dir}/pom.xml`, signal)
    if (text === undefined) continue
    poms.set(dir, { dir, text, pom: parsePom(text) })
  }
  for (const dir of poms.keys()) {
    for (const dependency of directDependenciesOf(parentChainOf(dir, poms))) {
      if (dependency.groupId !== LOMBOK_GROUP_ID || dependency.artifactId !== LOMBOK_ARTIFACT_ID) continue
      const version =
        dependency.version !== undefined && dependency.version !== '' && !dependency.version.includes('${')
          ? dependency.version
          : undefined
      return { declared: true, ...(version === undefined ? {} : { version }) }
    }
  }
  return { declared: false }
}

/** 列目录名（绝对路径）；不存在 / 读失败返回空数组。 */
async function listNames(
  fs: FsLike<unknown>,
  dir: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  try {
    const target = await fs.resolve(dir, { cwd: dir, ...(signal === undefined ? {} : { signal }) })
    const entries = await fs.listDir(target, signal)
    return entries.filter((entry) => entry.type === 'directory').map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 一个版本目录里的 Lombok jar 名（优先标准名，不取 sources / javadoc）。 */
async function lombokJarNameIn(
  fs: FsLike<unknown>,
  dir: string,
  version: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const target = await fs.resolve(dir, { cwd: dir, ...(signal === undefined ? {} : { signal }) })
    const names = (await fs.listDir(target, signal))
      .filter((entry) => entry.type === 'file')
      .map((entry) => entry.name)
      .filter((name) => /^lombok-.+\.jar$/u.test(name) && !/sources|javadoc/iu.test(name))
    return names.find((name) => name === `lombok-${version}.jar`) ?? names[0]
  } catch {
    return undefined
  }
}

/**
 * 在本地仓库列表里找 Lombok jar。
 *
 * 版本优先精确匹配项目声明的版本；声明版本在仓库里不存在（或项目没写版本）时
 * 退回仓库里可用的最高版本。仓库按传入顺序去重，第一个有 jar 的胜出。
 * @param fs - 插件文件系统。
 * @param repositories - 本地仓库根目录（按优先级）。
 * @param preferredVersion - 项目声明的版本（可空）。
 * @param signal - 取消信号。
 * @returns jar 绝对路径；没有时 undefined。
 */
export async function findLombokJar(
  fs: FsLike<unknown>,
  repositories: readonly string[],
  preferredVersion?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const seen = new Set<string>()
  for (const repository of repositories) {
    const root = path.normalize(repository)
    const key = root.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const base = path.join(root, 'org', 'projectlombok', 'lombok')
    const versions = (await listNames(fs, base, signal)).filter((version) => /^\d+\.\d+/u.test(version))
    if (versions.length === 0) continue
    const newest = [...versions].sort((left, right) =>
      right.localeCompare(left, undefined, { numeric: true }),
    )
    const ordered =
      preferredVersion === undefined
        ? newest
        : [
            ...(newest.includes(preferredVersion) ? [preferredVersion] : []),
            ...newest.filter((version) => version !== preferredVersion),
          ]
    for (const version of ordered) {
      const dir = path.join(base, version)
      const jar = await lombokJarNameIn(fs, dir, version, signal)
      if (jar !== undefined) return path.join(dir, jar)
    }
  }
  return undefined
}
