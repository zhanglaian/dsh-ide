/**
 * **模块级 `.class` / 资源快照**（票 37 随 Maven 适配器迁入构建工具包）。
 *
 * ## 为什么在这里
 *
 * 热更新的核心判据是「这次保存到底改了什么」，而它只依赖两个工作区相对约定：
 * 构建单元的输出目录（`.class`）与资源目录。这些约定由**构建端口**给出
 * （`BuildUnit.outputDirs` / `resourceDirs`），与具体构建工具无关；所以这部分
 * 代码必须能被 `dev/**` 直接使用（`dev/**` 不再 import 构建适配器）。
 *
 * 快照 fingerprints 是 mtime + size —— 各种构建工具 / javac 都会保留这两个事实，
 * 因此不需要解析任何构建工具输出。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
/** 一个 `.class` 文件（构建工具包自己用；与语言插件 dev 侧同形，结构类型）。 */
export interface ClassFile {
  /** 二进制类名（`com.foo.Bar` / `com.foo.Bar$Inner`）。 */
  readonly name: string
  /** `.class` 绝对路径。 */
  readonly file: string
}

/** 递归快照里一个文件（`.class` 或资源）的轻量指纹。 */
export interface FileFingerprint {
  readonly mtimeMs: number
  readonly size: number
}

/** 一个 class 文件的轻量指纹。 */
export type ClassFingerprint = FileFingerprint

/** 一个资源文件的轻量指纹（与类指纹同形，便于同一套 diff 规则）。 */
export type ResourceFingerprint = FileFingerprint

/** 模块的 `target/classes` 目录（绝对）。默认输出目录的兜底（构建端口不给时用）。 */
export function classesDir(root: string, module: string): string {
  return path.join(root, module === '' || module === '.' ? '' : module, 'target', 'classes')
}

/** 模块的 `src/main/resources` 目录（绝对）。默认资源目录的兜底。 */
export function resourcesDir(root: string, module: string): string {
  return path.join(root, module === '' || module === '.' ? '' : module, 'src', 'main', 'resources')
}

/** `hasClassFile` 的扫描预算：最多看多少个目录 / 目录项（防止资源目录拖慢启动）。 */
const CLASS_SCAN_MAX_DIRS = 64
const CLASS_SCAN_MAX_ENTRIES = 5_000
const CLASS_SCAN_MAX_DEPTH = 12

/**
 * 目录里有没有至少一个 `.class`。
 *
 * ★ 不能只看"有没有子目录"：`target/classes` 只复制了资源时会有 `META-INF/`
 * （auto-configuration imports）、`static/` 之类的目录，却一个 class 都没有。
 * 那种半成品目录被当成"编译过"塞进 classpath，模块自己的仓库 jar 又被按
 * reactor jar 剔掉，启动就会
 * `FileNotFoundException: class path resource [...SpringDocConfig.class] cannot be opened`
 * （实测踩过：`ruoyi-common-doc` 只剩 `META-INF/...imports`）。
 *
 * 所以必须真的找到 `.class` 才算数。为避免 45 个模块全量递归拖慢启动，加了
 * 预算：命中即返回，最多看 64 个目录 / 5000 个目录项 / 12 层。
 *
 * 票 01 起 `compiler.ts` 也用它判断「这一发编译有没有产出」——没有产出的
 * 失败才值得换 `-f` 再试一次。
 * @param dir - 目录。
 * @returns 有 class 文件时为 true。
 */
export async function hasClassFile(dir: string): Promise<boolean> {
  const budget = { dirs: CLASS_SCAN_MAX_DIRS, entries: CLASS_SCAN_MAX_ENTRIES }
  return scanForClassFile(dir, 0, budget)
}

/**
 * `hasClassFile` 的递归扫描（命中即返回）。
 * @param dir - 当前目录。
 * @param depth - 当前深度。
 * @param budget - 共享预算（跨层递减）。
 * @returns 找到 `.class` 时为 true。
 */
async function scanForClassFile(
  dir: string,
  depth: number,
  budget: { dirs: number; entries: number },
): Promise<boolean> {
  if (depth > CLASS_SCAN_MAX_DEPTH || budget.dirs <= 0) return false
  budget.dirs -= 1
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined)
  if (entries === undefined) return false
  for (const entry of entries) {
    if (budget.entries <= 0) return false
    budget.entries -= 1
    if (entry.isFile()) {
      if (entry.name.endsWith('.class')) return true
      continue
    }
    if (entry.isDirectory() && (await scanForClassFile(path.join(dir, entry.name), depth + 1, budget))) {
      return true
    }
  }
  return false
}

/**
 * 递归拍一张目录快照（`accept` 决定哪些文件进快照）。
 *
 * 目录不存在时返回空 Map（第一次启动 / 模块没有该目录）。
 * @param dir - 要扫的目录。
 * @param accept - 文件名过滤器。
 * @returns 绝对路径 → 指纹。
 */
async function snapshotTree(
  dir: string,
  accept: (name: string) => boolean,
): Promise<Map<string, FileFingerprint>> {
  const out = new Map<string, FileFingerprint>()
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 32) return
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !accept(entry.name)) continue
      try {
        const stat = await fs.stat(full)
        out.set(full, { mtimeMs: stat.mtimeMs, size: stat.size })
      } catch {
        // 编译过程中文件可能被替换；下一轮会看到最终状态
      }
    }
  }
  await walk(dir, 0)
  return out
}

/**
 * 递归拍一张 `.class` 快照。
 *
 * 目录不存在时返回空 Map（第一次启动、还没编译过）。
 * @param dir - classes 目录。
 * @returns 绝对路径 → 指纹。
 */
export async function snapshotClasses(dir: string): Promise<Map<string, ClassFingerprint>> {
  return snapshotTree(dir, (name) => name.endsWith('.class'))
}

/**
 * 递归拍一张资源快照（资源目录下的全部文件）。
 *
 * 与类快照同一时刻、同一套指纹，用来区分「只改了 yml/xml」和「什么都没变」。
 * @param dir - 资源目录。
 * @returns 绝对路径 → 指纹。
 */
export async function snapshotResources(dir: string): Promise<Map<string, ResourceFingerprint>> {
  return snapshotTree(dir, () => true)
}

/**
 * 从快照差异里算出「变化了的类」。
 * @param before - 编译前。
 * @param after - 编译后。
 * @param classesDirectory - 输出目录（绝对）。
 * @returns 要交给 JDI 的类。
 */
export function changedClasses(
  before: ReadonlyMap<string, ClassFingerprint>,
  after: ReadonlyMap<string, ClassFingerprint>,
  classesDirectory: string,
): ClassFile[] {
  const out: ClassFile[] = []
  for (const [file, fingerprint] of after) {
    const previous = before.get(file)
    if (previous !== undefined && previous.mtimeMs === fingerprint.mtimeMs && previous.size === fingerprint.size) continue
    const relative = path.relative(classesDirectory, file).replaceAll('\\', '/')
    if (!relative.endsWith('.class')) continue
    const name = relative.slice(0, -'.class'.length).replaceAll('/', '.')
    out.push({ name, file })
  }
  return out
}

/**
 * 从快照差异里算出「变化了的资源」。
 *
 * 与 {@link changedClasses} 同一套判据；返回相对资源目录的路径（正斜杠），只给
 * 调用方判断"这次保存有没有资源变化 / 变了几个"，不参与热替换。
 * @param before - 编译前。
 * @param after - 编译后。
 * @param resourcesDirectory - 资源目录（绝对）。
 * @returns 变化了的资源（相对路径）。
 */
export function changedResources(
  before: ReadonlyMap<string, ResourceFingerprint>,
  after: ReadonlyMap<string, ResourceFingerprint>,
  resourcesDirectory: string,
): string[] {
  const out: string[] = []
  for (const [file, fingerprint] of after) {
    const previous = before.get(file)
    if (previous !== undefined && previous.mtimeMs === fingerprint.mtimeMs && previous.size === fingerprint.size) continue
    out.push(path.relative(resourcesDirectory, file).replaceAll('\\', '/'))
  }
  return out
}
