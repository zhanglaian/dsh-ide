/**
 * **Gradle 模型解析**（票 03）：把 init script 的标记行翻译成 `GradleModel`。
 *
 * Gradle 只负责"事实"（项目 / 任务 / configuration / 版本），**排序与归一在 TS 里做**：
 * - 面板的 IDEA 分组顺序是产品口径，不该散落在 Groovy 字符串里（没法单测、改一次要跑一次真构建）；
 * - 根项目路径统一成空串、目录统一成工作区相对路径，契约与 Maven 侧同一套写法。
 *
 * 纯函数（只读 `node:path`），不碰 fs / 进程；坏负载返回 `undefined` 由调用方给可读告警。
 */
import path from 'node:path'
import { taskPathOf } from '../../project-paths.js'
import { insideWorkspace } from '../../paths.js'
import type { GradleConfiguration, GradleModel, GradleProject, GradleTask, GradleWarning } from '../../contract.js'

/** init script 打印的模型标记行前缀。 */
export const GRADLE_MODEL_MARKER = 'DSH_GRADLE_MODEL:'
/** init script 打印的依赖标记行前缀。 */
export const GRADLE_DEPS_MARKER = 'DSH_GRADLE_DEPS:'
/** init script 打印的告警标记行前缀（一行一条）。 */
export const GRADLE_WARN_MARKER = 'DSH_GRADLE_WARN:'

/** IDEA 工具窗的分组顺序；不在表里的分组排在后面按字母。 */
export const IDEA_GROUP_ORDER: readonly string[] = [
  'application',
  'build',
  'Build Setup',
  'documentation',
  'help',
  'other',
  'verification',
]

/** init script 里一个任务的原始形状（字段全部可能缺省：不同 Gradle 版本/插件）。 */
export interface RawGradleTask {
  readonly name?: unknown
  readonly path?: unknown
  readonly projectPath?: unknown
  readonly group?: unknown
  readonly description?: unknown
}

/** init script 里一个项目的原始形状。 */
export interface RawGradleProject {
  readonly path?: unknown
  readonly name?: unknown
  /** 项目目录（init script 发绝对路径；这里换算成工作区相对目录）。 */
  readonly dir?: unknown
  /** 实际生效的构建文件（init script 发工作区相对路径；可选）。 */
  readonly buildFile?: unknown
  readonly tasks?: unknown
}

/** init script 里一个 configuration 的原始形状。 */
export interface RawGradleConfiguration {
  readonly name?: unknown
  readonly description?: unknown
  readonly resolvable?: unknown
}

/** 解码后的模型负载（已经是 JSON 对象；字段仍未校验）。 */
export interface GradleModelPayload {
  readonly gradleVersion?: string
  readonly projects: readonly RawGradleProject[]
  readonly configurations: readonly RawGradleConfiguration[]
}

/** 构造 `GradleModel` 的上下文（命令来源与时间由 host 侧给）。 */
export interface GradleModelMeta {
  readonly root: string
  readonly commandSource: 'wrapper' | 'configured' | 'installed'
  readonly commandLabel: string
  readonly fetchedAt: number
  readonly warnings: readonly GradleWarning[]
}

/** 逐行找标记：Gradle 的 stdout 里还有 BUILD SUCCESSFUL 等噪声。 */
function markerLines(text: string, marker: string): readonly string[] {
  const values: string[] = []
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.startsWith(marker)) values.push(trimmed.slice(marker.length))
  }
  return values
}

/**
 * 严格解码 base64（坏输入返回 undefined）。
 *
 * 为什么不用 `Buffer.from(value, 'base64')` 直接解：它对非法字符是**静默截断**的，
 * 错误会变成一段乱码 JSON，最后难查；这里先按 base64 字母表与长度校验。
 * @param value - 标记行后面的原文。
 * @returns 解码后的 UTF-8 文本；非法时 undefined。
 */
function decodeBase64(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(trimmed) || trimmed.length % 4 !== 0) return undefined
  try {
    return Buffer.from(trimmed, 'base64').toString('utf8')
  } catch {
    return undefined
  }
}

/**
 * 解一段标记负载的文本（第一个命中行）。
 * @param text - Gradle 的整段输出。
 * @param marker - 标记前缀。
 * @returns 解码后的文本；没有 / 非法时 undefined。
 */
export function decodeGradleText(text: string, marker: string): string | undefined {
  const payload = markerLines(text, marker)[0]
  return payload === undefined ? undefined : decodeBase64(payload)
}

/**
 * 解出模型负载 JSON。
 * @param text - Gradle 的整段输出。
 * @returns 规范化后的负载；没有标记 / 坏 JSON 时 undefined。
 */
export function parseGradleModelPayload(text: string): GradleModelPayload | undefined {
  const decoded = decodeGradleText(text, GRADLE_MODEL_MARKER)
  if (decoded === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(decoded)
  } catch {
    return undefined
  }
  return payloadOf(parsed)
}

/** 任意 JSON 值 → 模型负载（缺字段按空处理，不抛）。 */
function payloadOf(value: unknown): GradleModelPayload | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const gradleVersion = typeof record.gradleVersion === 'string' && record.gradleVersion.trim() !== ''
    ? record.gradleVersion.trim()
    : undefined
  return {
    ...(gradleVersion === undefined ? {} : { gradleVersion }),
    projects: Array.isArray(record.projects) ? record.projects.filter(isRecord) : [],
    configurations: Array.isArray(record.configurations) ? record.configurations.filter(isRecord) : [],
  }
}

/** 是不是普通 JSON 对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 字符串字段（非字符串 / 空白 → 空串）。 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 项目路径归一：`:` / 空串 → 空串；`app` → `:app`。
 * @param raw - init script 给的路径。
 * @returns 契约里的项目路径。
 */
export function normalizeGradleProjectPath(raw: unknown): string {
  const value = textOf(raw).replace(/^:+|:+$/gu, '')
  return value === '' ? '' : `:${value.replaceAll('/', ':')}`
}

/**
 * 分组归一：空 / 缺省 → `other`；`Build Setup` 等原文保留。
 * @param raw - Gradle 的 `task.group`。
 * @returns 面板分组名。
 */
export function normalizeGradleGroup(raw: unknown): string {
  const value = textOf(raw)
  return value === '' ? 'other' : value
}

/** 分组在 IDEA 顺序里的位置（未知分组排最后）。 */
function groupRank(group: string): number {
  const index = IDEA_GROUP_ORDER.indexOf(group)
  return index === -1 ? IDEA_GROUP_ORDER.length : index
}

/**
 * 比较两个分组（IDEA 顺序；同序未知分组按字母）。
 * @param left - 分组。
 * @param right - 分组。
 * @returns 排序用负数 / 0 / 正数。
 */
export function compareGradleGroups(left: string, right: string): number {
  const diff = groupRank(left) - groupRank(right)
  if (diff !== 0) return diff
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 分组排序（去重、IDEA 顺序、未知分组按字母）。
 * @param groups - 分组名。
 * @returns 排序后的分组。
 */
export function sortGradleGroups(groups: readonly string[]): string[] {
  return [...new Set(groups)].sort(compareGradleGroups)
}

/** 项目目录 → 工作区相对目录（根 = 空串；工作区外保留原文）。 */
function relativeDirOf(root: string, raw: string): string {
  if (raw === '') return ''
  const normalized = raw.replaceAll('\\', '/')
  // init script 已经用 Gradle 自己的 rootDir 算过相对路径（符号链接也成立）：
  // 相对值原样收下，只有绝对路径才需要在宿主侧再试一次前缀。
  if (!path.isAbsolute(normalized)) {
    const trimmed = normalized.replace(/^\.\//u, '').replace(/\/+$/u, '')
    return trimmed === '.' ? '' : trimmed
  }
  const absolute = path.normalize(normalized)
  if (!insideWorkspace(root, absolute)) return raw
  const relative = path.relative(root, absolute).replaceAll('\\', '/')
  return relative === '.' ? '' : relative
}

/**
 * 构建文件的原始值 → 工作区相对路径（空 / 工作区外 → undefined）。
 *
 * init script 已经用 Gradle 的 rootDir 算过相对路径；这里只拒绝绝对路径和
 * "."（那是目录，不是文件），剩下的原样收下。
 * @param root - 工作区根。
 * @param raw - init script 给的路径。
 * @returns 工作区相对的构建文件路径；不可用时 undefined。
 */
function relativeBuildFileOf(root: string, raw: string): string | undefined {
  if (raw === '') return undefined
  const relative = relativeDirOf(root, raw)
  if (relative === '' || path.isAbsolute(relative)) return undefined
  return relative
}

/**
 * 负载 → `GradleModel`（排序、归一、去重都在这里）。
 * @param payload - `parseGradleModelPayload` 的结果。
 * @param meta - 命令来源 / 时间 / 额外告警。
 * @returns 可直接回给客户端的模型。
 */
export function gradleModelOf(payload: GradleModelPayload, meta: GradleModelMeta): GradleModel {
  const projects: GradleProject[] = payload.projects.map((raw) => {
    const projectPath = normalizeGradleProjectPath(raw.path)
    const tasks: GradleTask[] = (Array.isArray(raw.tasks) ? raw.tasks : [])
      .filter(isRecord)
      .map((task) => taskOf(task, projectPath))
      .filter((task): task is GradleTask => task !== undefined)
      .sort((left, right) => {
        const byGroup = compareGradleGroups(left.group, right.group)
        return byGroup !== 0 ? byGroup : left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      })
    const buildFile = relativeBuildFileOf(meta.root, textOf(raw.buildFile))
    return {
      path: projectPath,
      name: textOf(raw.name) === '' ? (projectPath === '' ? '' : projectPath.slice(1)) : textOf(raw.name),
      dir: relativeDirOf(meta.root, textOf(raw.dir)),
      ...(buildFile === undefined ? {} : { buildFile }),
      tasks,
    }
  })
  // 根项目永远第一，其余按项目路径（`:` 前缀的自然顺序）。
  projects.sort((left, right) => (left.path === '' ? -1 : right.path === '' ? 1 : left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  const configurations = configurationsOf(payload.configurations)
  return {
    projects,
    configurations,
    ...(payload.gradleVersion === undefined ? {} : { gradleVersion: payload.gradleVersion }),
    commandSource: meta.commandSource,
    commandLabel: meta.commandLabel,
    warnings: meta.warnings,
    fetchedAt: meta.fetchedAt,
  }
}

/** 一个原始任务 → 契约任务（没有名字的项丢掉）。 */
function taskOf(raw: Record<string, unknown>, projectPath: string): GradleTask | undefined {
  const name = textOf(raw.name)
  if (name === '') return undefined
  const taskProject = normalizeGradleProjectPath(raw.projectPath ?? projectPath)
  const description = textOf(raw.description)
  return {
    name,
    path: textOf(raw.path) === '' ? taskPathOf(taskProject, name) : textOf(raw.path),
    projectPath: taskProject,
    group: normalizeGradleGroup(raw.group),
    ...(description === '' ? {} : { description }),
  }
}

/** configuration 去重（同名取并集：可解析性取或、描述取第一个非空）并排序。 */
function configurationsOf(raw: readonly RawGradleConfiguration[]): GradleConfiguration[] {
  const byName = new Map<string, GradleConfiguration>()
  for (const entry of raw) {
    const name = textOf(entry.name)
    if (name === '') continue
    const description = textOf(entry.description)
    const resolvable = entry.resolvable === true
    const previous = byName.get(name)
    if (previous === undefined) {
      byName.set(name, {
        name,
        resolvable,
        ...(description === '' ? {} : { description }),
      })
      continue
    }
    const mergedDescription = previous.description ?? description
    byName.set(name, {
      name,
      resolvable: previous.resolvable || resolvable,
      ...(mergedDescription === '' ? {} : { description: mergedDescription }),
    })
  }
  return [...byName.values()].sort((left, right) =>
    left.name.toLowerCase() < right.name.toLowerCase()
      ? -1
      : left.name.toLowerCase() > right.name.toLowerCase()
        ? 1
        : 0,
  )
}

/**
 * 解出 init script 打印的告警行。
 *
 * 每行是一个 base64：JSON 对象（`{code,message}`）按原样认；纯文本给稳定兜底 code；
 * 坏 base64 把原文当 message（告警不该因为编码坏掉而消失）。
 * @param text - Gradle 的整段输出。
 * @returns 告警列表。
 */
export function decodeGradleWarnings(text: string): GradleWarning[] {
  const warnings: GradleWarning[] = []
  for (const encoded of markerLines(text, GRADLE_WARN_MARKER)) {
    const decoded = decodeBase64(encoded)
    if (decoded === undefined) {
      warnings.push({ code: 'gradle.warning', message: encoded })
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch {
      parsed = undefined
    }
    if (isRecord(parsed)) {
      const code = textOf(parsed.code)
      const message = textOf(parsed.message)
      if (message !== '') warnings.push({ code: code === '' ? 'gradle.warning' : code, message })
      continue
    }
    if (decoded.trim() !== '') warnings.push({ code: 'gradle.warning', message: decoded.trim() })
  }
  return warnings
}
