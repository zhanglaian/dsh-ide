/**
 * **Java dev loop：模块级源码监听**（票 13b 从 core 迁入插件）。
 *
 * 核心只提供通用的**目录监听**（`DevRuntimeHost.watch`：递归挂目录、防抖、
 * 句柄上限）；"哪些目录算源码"（`src/main/java` / `resources` / `kotlin`）、
 * "哪些后缀触发编译"、"变化属于哪个构建单元"全是 Java 词汇，所以在这里。
 *
 * 与 hot-reload 的边界：普通 Play 不创建 watcher；`watch:false`（测试/手动模式）
 * 也只起进程不监听。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { DevRuntimeHost } from '../contracts.js'

/** 启动监听需要的参数。 */
export interface StartWatcherOptions {
  /** 核心的通用能力面（提供目录监听）。 */
  readonly host: DevRuntimeHost
  readonly root: string
  /** 要监听的模块（工作区相对）。 */
  readonly modules: readonly string[]
  readonly debounceMs: number
  /** 有文件变化（已防抖；一个模块只回调一次）。 */
  readonly onChange: (module: string) => void
  /** 非致命问题（目录太多等）。 */
  readonly onWarning?: (message: string) => void
}

/** 监听句柄。 */
export interface WatcherHandle {
  /** 实际挂上监听的模块。 */
  readonly watchedModules: readonly string[]
  close(): void
}

/** 源码目录（按优先级）。 */
const SOURCE_DIRS = ['src/main/java', 'src/main/resources', 'src/main/kotlin'] as const

/** 触发编译的文件后缀。 */
const RELEVANT = /\.(java|kt|kts|xml|yml|yaml|properties)$/iu

/**
 * 启动监听。
 * @param options - 见 {@link StartWatcherOptions}。
 * @returns 监听句柄。
 */
export async function startWatcher(options: StartWatcherOptions): Promise<WatcherHandle> {
  const roots: { module: string; dir: string }[] = []
  const watchedModules = new Set<string>()
  for (const module of options.modules) {
    const moduleAbs = module === '' ? options.root : path.resolve(options.root, module)
    for (const source of SOURCE_DIRS) {
      const dir = path.join(moduleAbs, source)
      try {
        const stat = await fs.stat(dir)
        if (!stat.isDirectory()) continue
      } catch {
        continue
      }
      roots.push({ module, dir })
      watchedModules.add(module)
    }
  }
  if (roots.length === 0) {
    return { watchedModules: [], close: () => undefined }
  }

  /** 把绝对路径归到一个模块（取最长匹配的源码根）。 */
  const moduleOf = (file: string): string | undefined => {
    let best: { module: string; dir: string } | undefined
    for (const candidate of roots) {
      const relative = path.relative(candidate.dir, file)
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue
      if (best === undefined || candidate.dir.length > best.dir.length) best = candidate
    }
    return best?.module
  }

  const handle = await options.host.watch({
    paths: roots.map((entry) => entry.dir),
    debounceMs: options.debounceMs,
    onChange: (paths) => {
      const modules = new Set<string>()
      for (const file of paths) {
        if (!RELEVANT.test(path.basename(file))) continue
        const module = moduleOf(file)
        if (module !== undefined) modules.add(module)
      }
      for (const module of modules) options.onChange(module)
    },
    ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
  })
  return { watchedModules: [...watchedModules], close: () => handle.close() }
}
