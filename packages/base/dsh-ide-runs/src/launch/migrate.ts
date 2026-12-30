/**
 * 旧「启动列表」→ 运行配置（**幂等**迁移）。
 *
 * ## 为什么必须幂等
 *
 * 迁移在"这个工作区还没有任何配置"时触发。但如果用户迁完之后又删光了配置，
 * 下次打开还会再迁一次 —— 那时如果 id 是随机的，用户就会看到一堆重复项。
 * 所以 id 由**旧条目的身份**哈希出来（`cfg_migrated_<fnv>`）：同一个 targetId
 * 无论迁几次都是同一条。
 *
 * ## 为什么 argv 直接用旧快照
 *
 * v2 的条目里存着当时扫出来的完整 argv（`PlanEntry.argv`），那是真实可执行
 * 的命令。重新从扫描结果算反而依赖"扫描器现在还在"—— 迁移的语义是
 * **保住用户已经有的东西**，不是重新发现一遍。
 *
 * ## 不静默丢
 *
 * `stale: 'not-found'` 的旧条目也迁（启动时会失败，但用户能看见、能删）——
 * 施工单 §6 的"绝不静默消失"在 v3 继续有效。
 */
import type { LegacyPlanMapping } from '../domain/contracts.js'
import type { LaunchConfig, LaunchConfigKind, LaunchVia } from './contract.js'
import type { LegacyPlan, LegacyPlanEntry } from './legacy-plan.js'
import { formatCommand } from '../view.js'
import { MIGRATED_ID_PREFIX } from './contract.js'
import { stableHash, uniqueName } from './materialize.js'

/**
 * 旧条目 → 配置种类。
 *
 * ★ 票 12：语言相关的判定（`mvn` 开头的条目属于哪种 Java 模板、是不是
 * Spring Boot）由**语言插件**通过 `legacyPlan` 映射器提供；核心只保留与语言
 * 无关的通用兜底（compose / package.json 脚本 / 普通命令）。
 *
 * @param entry - 旧条目。
 * @param mappings - 已安装语言插件提供的映射器（没有时走通用兜底）。
 * @returns 配置种类。
 */
export function kindOfEntry(
  entry: LegacyPlanEntry,
  mappings: readonly LegacyPlanMapping[] = [],
): LaunchConfigKind {
  const matched = mappings.find((mapping) => mapping.matches(entry))
  if (matched !== undefined) return matched.runType(entry)
  if (entry.kind === 'compose' || entry.kind === 'service' || entry.role === 'middleware') return 'compose'
  if (entry.kind === 'node' || entry.kind === 'script') return 'npm-script'
  return 'command'
}

/**
 * 旧条目 → 执行方式。
 *
 * 语言插件命中时用插件声明的 via；否则通用兜底：compose → compose，其余 → command。
 * @param entry - 旧条目。
 * @param kind - 已经算出来的种类。
 * @param mappings - 已安装语言插件提供的映射器。
 * @returns 执行方式。
 */
export function viaOfEntry(
  entry: LegacyPlanEntry,
  kind: LaunchConfigKind,
  mappings: readonly LegacyPlanMapping[] = [],
): LaunchVia {
  const matched = mappings.find((mapping) => mapping.matches(entry))
  if (matched !== undefined) return matched.via
  if (kind === 'compose') return 'compose'
  return 'command'
}

/**
 * 一条旧条目 → 运行配置。
 *
 * @param entry - 旧条目。
 * @param now - 时间戳（测试可注入）。
 * @returns 配置（`id` 已按旧身份算好）。
 */
export function configFromPlanEntry(
  entry: LegacyPlanEntry,
  now: number,
  mappings: readonly LegacyPlanMapping[] = [],
): LaunchConfig {
  const kind = kindOfEntry(entry, mappings)
  const via = viaOfEntry(entry, kind, mappings)
  const identity = entry.targetId ?? entry.key
  const stamp = new Date(now).toISOString()
  // 构建工具目标（`xxx:yyy`）只对插件声明的非 command/compose via 有意义 ——
  // 核心不再写死具体的构建工具名字。
  const goals =
    via === 'command' || via === 'compose' ? [] : entry.argv.filter((part) => /^[a-z][\w-]*:[\w-]+$/.test(part))

  return {
    id: `${MIGRATED_ID_PREFIX}${stableHash(identity)}`,
    name: entry.label,
    kind,
    origin: 'migration',
    // 旧条目的锚点信息只到"入口点"这一层，没有文件路径 —— 编不出来就不编
    ...(entry.entryPoint === undefined
      ? {}
      : { anchor: { file: '', ...(kind === 'compose' ? {} : { mainClass: entry.entryPoint }) } }),
    cwd: entry.cwd,
    run: {
      via,
      argv: [...entry.argv],
      ...(entry.module === '' ? {} : { module: entry.module }),
      ...(goals.length === 0 ? {} : { goals }),
      display: formatCommand(entry.argv),
    },
    programArgs: [],
    vmArgs: [],
    env: {},
    ...(entry.expectedPort === undefined
      ? { port: { mode: 'auto' as const } }
      : { port: { mode: 'auto' as const, expected: entry.expectedPort } }),
    maxInstances: 1,
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/**
 * 整个旧列表 → 配置数组（名字去重）。
 *
 * @param plan - 旧启动列表。
 * @param now - 时间戳。
 * @returns 配置数组（顺序与旧列表一致）。
 */
export function configsFromPlan(
  plan: LegacyPlan,
  now: number,
  mappings: readonly LegacyPlanMapping[] = [],
): LaunchConfig[] {
  const out: LaunchConfig[] = []
  for (const entry of plan.entries) {
    const config = configFromPlanEntry(entry, now, mappings)
    // `LaunchConfig` 是只读的：去重靠**新建对象**，不是就地改名
    out.push({ ...config, name: uniqueName(config.name, out.map((item) => item.name)) })
  }
  return out
}
