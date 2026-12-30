/**
 * **Gradle 依赖解析**（票 03）：init script 的依赖负载 → `GradleDependencyView`。
 *
 * 负载是一棵**树**（Gradle 的 `resolutionResult` 逐层展开），和 IDEA 的
 * Dependencies 一样：展开 `compileClasspath` 只看到第一层，往下一层层点。
 * 同一个模块在树里再次出现时标 `duplicate`（Gradle / IDEA 的 `(*)`）并且不再带
 * 子树 —— spring-boot 这种图会指数爆炸，展不开展不下去。
 *
 * 纯函数：不碰 fs / 进程。
 */
import { GRADLE_DEPS_MARKER, decodeGradleText, decodeGradleWarnings } from './model.js'
import type { GradleDependency, GradleDependencyView, GradleWarning } from '../../contract.js'

/** init script 里一个依赖树节点的原始形状。 */
export interface RawGradleDependency {
  readonly group?: unknown
  readonly name?: unknown
  readonly version?: unknown
  readonly requested?: unknown
  readonly duplicate?: unknown
  readonly unresolved?: unknown
  readonly children?: unknown
}

/** 依赖负载（`DSH_GRADLE_DEPS` 的 JSON）。 */
export interface GradleDepsPayload {
  readonly projectPath: string
  readonly configuration: string
  readonly graph: readonly RawGradleDependency[]
  readonly truncated?: boolean
}

/** 字符串字段（非字符串 / 空白 → 空串）。 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 是不是普通 JSON 对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 解出依赖负载。
 * @param text - Gradle 的整段输出。
 * @returns 负载；没有标记 / 坏 JSON 时 undefined。
 */
export function parseGradleDepsPayload(text: string): GradleDepsPayload | undefined {
  const decoded = decodeGradleText(text, GRADLE_DEPS_MARKER)
  if (decoded === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(decoded)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  return {
    projectPath: textOf(parsed.projectPath),
    configuration: textOf(parsed.configuration),
    graph: Array.isArray(parsed.graph) ? parsed.graph.filter(isRecord) : [],
    ...(parsed.truncated === true ? { truncated: true } : {}),
  }
}

/** 依赖树深度上限（防坏负载 / 病态图把解析撑爆）。 */
const DEPENDENCY_TREE_MAX_DEPTH = 32

/**
 * 原始节点 → 契约节点（递归；字段类型不对就当没有）。
 *
 * 只做**形状校验**：`children` 不是数组时按空处理，深度超限时截断（宁可不显示
 * 比整棵树解析失败好）。
 * @param raw - init script 给的原始节点。
 * @param depth - 当前深度（0 = configuration 的第一层）。
 * @returns 契约节点。
 */
function dependencyNodeOf(raw: RawGradleDependency, depth: number): GradleDependency {
  const group = textOf(raw.group)
  const name = textOf(raw.name)
  const version = textOf(raw.version)
  const requested = textOf(raw.requested)
  const children =
    depth >= DEPENDENCY_TREE_MAX_DEPTH || !Array.isArray(raw.children)
      ? []
      : raw.children.filter(isRecord).map((child) => dependencyNodeOf(child, depth + 1))
  return {
    group,
    name,
    ...(version === '' ? {} : { version }),
    ...(requested === '' ? {} : { requested }),
    ...(raw.duplicate === true ? { duplicate: true } : {}),
    ...(raw.unresolved === true ? { unresolved: true } : {}),
    children,
  }
}

/**
 * 依赖负载 → 依赖树（保持 Gradle 的遍历顺序；不排序 —— IDEA 也不按字母重排传递树，
 * 重排会让"同一个模块在不同父节点下"的位置每次都变）。
 * @param payload - 依赖负载。
 * @returns 第一层依赖节点。
 */
export function dependencyTreeOf(payload: GradleDepsPayload): GradleDependency[] {
  return payload.graph.filter((entry) => textOf(entry.name) !== '').map((entry) => dependencyNodeOf(entry, 0))
}

/** 告警去重（同一 code + message 只留一条；init script 与调用方可能各给一份）。 */
function dedupeWarnings(warnings: readonly GradleWarning[]): GradleWarning[] {
  const seen = new Set<string>()
  const out: GradleWarning[] = []
  for (const warning of warnings) {
    const key = `${warning.code}\u0000${warning.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(warning)
  }
  return out
}

/**
 * 依赖负载 → 工具窗视图。
 *
 * 解析不出负载时**不抛**：空列表 + 稳定告警，面板显示"看输出/重试"，
 * 而不是一个永远转圈的骨架。
 * @param text - Gradle 的整段输出。
 * @param meta - 请求的 configuration + 宿主侧已有的告警。
 * @returns 依赖视图。
 */
export function gradleDependencyViewOf(
  text: string,
  meta: { readonly configuration: string; readonly warnings: readonly GradleWarning[] },
): GradleDependencyView {
  const warnings = dedupeWarnings([...meta.warnings, ...decodeGradleWarnings(text)])
  const payload = parseGradleDepsPayload(text)
  if (payload === undefined) {
    return {
      configuration: meta.configuration,
      dependencies: [],
      warnings: [
        ...warnings,
        {
          code: 'gradle.no-deps-output',
          message: 'Gradle produced no dependency payload (the dshGradleDeps task may not have run)',
        },
      ],
    }
  }
  return {
    configuration: meta.configuration,
    dependencies: dependencyTreeOf(payload),
    warnings,
    ...(payload.truncated === true ? { truncated: true } : {}),
  }
}
