/**
 * 受管产物安装根下的路径布局（唯一写者：本安装器）。
 *
 * 新 IDE 数据根默认 `<home>/.dsh/dshIDE`（`DSH_IDE_HOME` 可覆盖，由 shared 的
 * `ideHomeDirOf` 统一解析）；旧的 `~/.dsh/devtools` 字面默认**不再使用**。
 *
 * 两个槽位：
 * - 服务本体：`<ideHome>/language-servers/<serviceId>/<version>/`；
 * - 运行环境：`<ideHome>/runtimes/<artifactId>/<version>/`。
 *
 * 临时目录在各自根下的 `.tmp/`（与版本目录同一文件系统，`rename` 天然原子），
 * 锁在各自根下的 `locks/`；统一台账 `<ideHome>/registry.json`。
 */
import { join } from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { ManagedArtifactEnv, ManagedArtifactSlot } from './types.js'

/** 由注入的 home 与环境求 IDE 数据根（`DSH_IDE_HOME` 非空优先，否则 `<home>/.dsh/dshIDE`）。 */
export function managedArtifactIdeHomeOf(homeDir: string, env: ManagedArtifactEnv): string {
  return ideHomeDirOf(homeDir, env)
}

/** 服务本体的全局安装根（`<ideHome>/language-servers`）。 */
export function managedLanguageServersRootOf(ideHome: string): string {
  return join(ideHome, 'language-servers')
}

/** 托管运行环境的全局安装根（`<ideHome>/runtimes`）。 */
export function managedRuntimesRootOf(ideHome: string): string {
  return join(ideHome, 'runtimes')
}

/** 一个槽位对应的安装根（server → language-servers / runtime → runtimes）。 */
export function managedGlobalRootOf(ideHome: string, slot: ManagedArtifactSlot): string {
  return slot.scope === 'server' ? managedLanguageServersRootOf(ideHome) : managedRuntimesRootOf(ideHome)
}

/** 一个槽位的一个版本目录（装完就是它，atomic rename 的终点）。 */
export function managedArtifactVersionDirOf(globalRoot: string, ownerId: string, version: string): string {
  return join(globalRoot, ownerId, version)
}

/** 跨进程锁目录（每个槽位根下一份）。 */
export function managedArtifactLocksDirOf(globalRoot: string): string {
  return join(globalRoot, 'locks')
}

/** 临时目录根（安装过程中的半成品只允许出现在这里）。 */
export function managedArtifactTmpRootOf(globalRoot: string): string {
  return join(globalRoot, '.tmp')
}

/** 统一安装台账路径（`<ideHome>/registry.json`）。 */
export function managedArtifactRegistryPathOf(ideHome: string): string {
  return join(ideHome, 'registry.json')
}

/** 旧台账只读兼容路径（`<ideHome>/language-servers/registry.json`）。 */
export function legacyManagedArtifactRegistryPathOf(ideHome: string): string {
  return join(ideHome, 'language-servers', 'registry.json')
}

/** 路径/锁名里只保留一段安全字符（owner id / 版本会进路径）。 */
export function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, '_')
}

/** 进程内唯一序号（同一毫秒内两次安装也不能撞临时目录）。 */
let tmpCounter = 0

/** 为一次安装分配一个临时目录（调用方负责创建与清理）。 */
export function createManagedArtifactTmpDirOf(globalRoot: string, ownerId: string, version: string): string {
  tmpCounter += 1
  return join(
    managedArtifactTmpRootOf(globalRoot),
    `${safePathSegment(ownerId)}-${safePathSegment(version)}-${String(process.pid)}-${String(tmpCounter)}`,
  )
}
