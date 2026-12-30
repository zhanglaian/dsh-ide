/**
 * 安装器自己的**只读探测面**（与语言插件的 `ProbeFs` 形状兼容，但不反向依赖它们）。
 *
 * 写操作不走这里：落盘是安装器自己的实现，注入面只负责「装完复核」（版本目录、
 * 可执行文件、包 `package.json`）。
 */
import { readFile, stat } from 'node:fs/promises'
import type { ManagedArtifactProbeFs } from './types.js'

export type { ManagedArtifactProbeFs as ProbeFs } from './types.js'

/** 默认实现：真实文件系统。 */
export function nodeProbeFs(): ManagedArtifactProbeFs {
  return {
    async exists(path: string): Promise<boolean> {
      try {
        await stat(path)
        return true
      } catch {
        return false
      }
    },
    async readText(path: string): Promise<string | undefined> {
      try {
        return await readFile(path, 'utf8')
      } catch {
        return undefined
      }
    },
  }
}
