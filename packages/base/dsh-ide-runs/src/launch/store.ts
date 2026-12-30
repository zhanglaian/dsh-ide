/**
 * 运行配置的持久化（按工作区一份）。
 *
 * ## 为什么**再开一个域**，不改 `devtools_run_plans_v2`
 *
 * `dsh-storage-domain` 没有数据迁移：域的 `version` 与已存版本不一致时，
 * 打开操作直接被拒（`version-mismatch`）。往旧域里塞一个形状完全不同的东西
 * = 未定义行为，而那个域里装的是用户积累的启动列表。新开域成本是零
 * （域彼此独立），旧域保持只读、迁移时一个字节都不改。
 *
 * ## 布局 `per-record`
 *
 * 一个工作区一个文档 —— 坏一条不牵连别的仓库。`single` 布局下一条坏记录
 * 会让整个域打不开（`run` 存储那边记着那次实测）。
 *
 * ## ⚠️⚠️ schema 是**过滤式**的
 *
 * zod 的 object 默认剥掉未知 key，而 `domainTable` 读出来的是**解析后**的
 * 对象。少写一个字段的后果是"磁盘上有、读回来没了"。所以给 `LaunchConfig`
 * 加字段时，{@link launchConfigSchema} 与 {@link reviveConfig} **必须同步加**
 * （`test/launch-store.test.mjs` 有回归，照抄 plan 那条）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { defineDomain, domainTable, type DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { LaunchConfig, LaunchConfigFile, LaunchStep, RunConfigOptionValue } from './contract.js'
import { migrateLegacyFallbackConfig } from './fallback.js'

/** 域名（= 后端单元名）。 */
export const LAUNCH_DOMAIN = 'devtools_launch_configs'

/** 执行策略的 schema。 */
export const launchStepSchema = z.object({
  // ★ 开放字符串（票 11）：via 由语言插件注册。存储层**不做**枚举过滤 ——
  //   否则插件没装/降级版本时，用户的配置会被静默改写成坏值。
  via: z.string().min(1),
  argv: z.array(z.string()),
  module: z.string().optional(),
  goals: z.array(z.string()).optional(),
  display: z.string(),
})

/** 锚点的 schema。 */
export const launchAnchorSchema = z.object({
  file: z.string(),
  mainClass: z.string().optional(),
  script: z.string().optional(),
  line: z.number().int().min(1).optional(),
})

/** 工具链引用的 schema。 */
export const launchToolchainSchema = z.object({
  jdk: z.string().optional(),
  maven: z.string().optional(),
  node: z.string().optional(),
  packageManager: z.enum(['npm', 'pnpm', 'yarn']).optional(),
})

/** 端口策略的 schema。 */
export const launchPortSchema = z.object({
  mode: z.enum(['auto', 'off']),
  expected: z.number().int().min(1).max(65535).optional(),
})

/** 模板专属参数值：核心只保存，不解释。 */
export const launchOptionValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
])

/**
 * 一条运行配置的 schema（**逐字段对齐** `LaunchConfig`）。
 *
 * ★ 加字段必须同步加这里，否则"磁盘上有、读回来没了"。
 */
export const launchConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  // ★ 开放字符串（票 11）：kind 由语言插件注册；旧值原样通过（兼容旧 fixture）。
  kind: z.string().min(1),
  origin: z.enum(['gutter', 'dialog', 'suggestion', 'agent', 'migration']),
  anchor: launchAnchorSchema.optional(),
  cwd: z.string(),
  run: launchStepSchema,
  programArgs: z.array(z.string()),
  vmArgs: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  options: z.record(z.string(), launchOptionValueSchema).optional(),
  toolchain: launchToolchainSchema.optional(),
  port: launchPortSchema.optional(),
  // 票 09：显式兜底模式（true = 用构建工具 run 目标）；缺省/旧配置 = java 默认。
  fallback: z.boolean().optional(),
  devStrategy: z.enum(['jbr', 'jrebel']).optional(),
  autoHotReload: z.boolean().optional(),
  // ★ ADR-0014：`capability` 是**派生视图字段**（宿主算、客户端读），刻意不进
  //   schema —— 它不该被持久化（否则会出现"存储里的能力"这第二个真相）。
  // 票 05：服务成员（跟配置走、跨会话记住）；缺省/旧配置 = 普通配置。
  serviceMember: z.boolean().optional(),
  maxInstances: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/** 一个工作区的配置文档。 */
export const launchFileSchema = z.object({
  workspaceRoot: z.string(),
  configs: z.array(launchConfigSchema),
  updatedAt: z.number(),
})

/**
 * 域声明。`per-record`：一个工作区一个文档，坏一条不牵连别的仓库。
 *
 * `invalidRecords: 'backup-and-skip'` 只是让 open 不炸；语义校验由
 * {@link reviveFile} 做（和 plan 域同一套推理）。
 */
export const launchDomain = defineDomain({
  name: LAUNCH_DOMAIN,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    configs: domainTable<string, LaunchConfigFile>(launchFileSchema as unknown as z.ZodType<LaunchConfigFile>),
  },
})

/** 存储里的一条：key（= 工作区哈希）+ 文档。 */
export interface StoredLaunchFile {
  readonly key: string
  readonly file: LaunchConfigFile
}

/** 打开后的句柄。 */
export interface LaunchStore {
  /** 读出全部工作区的文档（已过滤掉不合法的）。 */
  load(): StoredLaunchFile[]
  /** 写一份。 */
  save(key: string, file: LaunchConfigFile): Promise<void>
  /** 删一份。 */
  remove(key: string): Promise<void>
  /** 关掉（由 `ctx.effect` 调用）。 */
  close(): Promise<void>
}

/**
 * FNV-1a 32 位（纯函数、无依赖）。
 *
 * `workspaceIdOf` 用双种子的 32 位版本拼 storage key（`ws_<h1><h2>`，
 * storageDomain 的 key 必须匹配 `[a-zA-Z0-9_-]+`），这个算法从阶段 4 就在用，
 * **改了会让老用户的运行配置 / 启动列表找不到工作区** —— 所以原样搬过来，
 * 不要改算法（jdtls 的缓存目录名也用它，改了会重新索引）。
 * @param text - 输入。
 * @param seed - 初始值。
 * @returns 32 位无符号整数。
 */
function fnv1a32(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    // Math.imul 才是 32 位乘法；`hash * 0x01000193` 在 JS 里会变成浮点、丢精度
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 工作区根的存储键 / 缓存目录名：`ws_<h1><h2>`。
 *
 * 用**双种子** FNV-1a 32 位拼出来：确定性、无依赖、换机器也不会变（不像随机 id）。
 * @param root - 工作区根绝对路径。
 * @returns 形如 `ws_1a2b3c4d5e6f`。
 */
export function workspaceIdOf(root: string): string {
  return `ws_${fnv1a32(root, 0x811c9dc5).toString(36)}${fnv1a32(root, 0x01000193).toString(36)}`
}

/**
 * 二次校验一份读出来的文档。
 *
 * ⚠️ 不能省：`invalidRecords: 'backup-and-skip'` 只保证 open 不炸，
 * 不保证语义可用。这里比 run 记录宽松：**坏的配置丢掉、好的留下** ——
 * 运行配置是用户的资产，丢一整份比丢一条更糟。
 * @param value - 读出来的值。
 * @returns 可用的文档；不可用时 undefined。
 */
export function reviveFile(value: unknown): LaunchConfigFile | undefined {
  return reviveFileWithMigration(value)?.file
}

/**
 * 二次校验一份读出来的文档，并报告这次读取是否触发了**旧默认值迁移**
 * （ADR-0014 / 决策 D4；见 `fallback.ts` 的 {@link migrateLegacyFallbackConfig}）。
 *
 * 为什么要报告：迁移必须尽力落盘（否则每次启动重做、存储继续"说谎"），但写盘
 * 只能在拿到文档之后做 —— `openLaunchStore.load()` 用它决定回写哪些 key。
 * @param value - 读出来的值。
 * @returns 文档 + 是否迁移过；不可用时 undefined。
 */
export function reviveFileWithMigration(
  value: unknown,
): { readonly file: LaunchConfigFile; readonly migrated: boolean } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<LaunchConfigFile>
  if (typeof raw.workspaceRoot !== 'string' || raw.workspaceRoot === '') return undefined
  if (!Array.isArray(raw.configs)) return undefined
  if (typeof raw.updatedAt !== 'number') return undefined

  const configs: LaunchConfig[] = []
  const seen = new Set<string>()
  let migrated = false
  for (const entry of raw.configs) {
    const revived = reviveConfigWithMigration(entry)
    if (revived === undefined) continue
    if (revived.migrated) migrated = true
    const config = revived.config
    // 重复 id 会让"点一行"变成"改两行"，读的时候就去重（后来的覆盖先前的）
    if (seen.has(config.id)) {
      const index = configs.findIndex((item) => item.id === config.id)
      if (index >= 0) configs[index] = config
      continue
    }
    seen.add(config.id)
    configs.push(config)
  }
  return { file: { workspaceRoot: raw.workspaceRoot, configs, updatedAt: raw.updatedAt }, migrated }
}

/**
 * 二次校验一条配置。
 *
 * 判据只有一条硬的：**没有命令的配置不可用**（`via: 'java'` 例外，它的 argv
 * 本来就在启动时算）。其余字段缺了就用安全的默认值补 —— 少一个 `env`
 * 不该让用户的配置消失。
 * @param value - 读出来的一条。
 * @returns 可用的配置；不可用时 undefined。
 */
export function reviveConfig(value: unknown): LaunchConfig | undefined {
  return reviveConfigWithMigration(value)?.config
}

/**
 * 二次校验一条配置，并报告是否触发了**旧默认值迁移**（ADR-0014 / 决策 D4）。
 *
 * 迁移只改写「启动方式」那一段（`run.via` / `argv` / `goals` / `display`），
 * 幂等：迁移过的配置再读一次返回同一个形状、`migrated: false`。
 * @param value - 读出来的一条。
 * @returns 可用的配置 + 是否迁移过；不可用时 undefined。
 */
export function reviveConfigWithMigration(
  value: unknown,
): { readonly config: LaunchConfig; readonly migrated: boolean } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<LaunchConfig>
  if (typeof raw.id !== 'string' || raw.id === '') return undefined
  if (typeof raw.name !== 'string') return undefined
  if (raw.run === undefined) return undefined
  const step = reviveStep(raw.run)
  if (step === undefined) return undefined
  // ★ 票 12：不再写死 `via === 'java'` —— dev 类 via 由语言插件注册（argv 启动时算）。
  //   空 argv 的配置照常 revive；能不能跑由启动管线按注册表的 via mode 判断并给出
  //   可读原因（"the command is empty" / "no dev loop"），读的时候不静默丢配置。

  const kind = raw.kind
  const origin = raw.origin
  const config: LaunchConfig = {
    id: raw.id,
    name: raw.name,
    // ★ 不能把不认识的 kind 改写成 'command'（票 11 之前的行为）：kind 现在由
    //   语言插件注册，改写成 command 会**静默改坏**用户的配置（换台机器/装回
    //   插件后就跑错命令）。空值才兜底。
    kind: typeof kind === 'string' && kind !== '' ? kind : 'command',
    origin:
      origin === 'gutter' || origin === 'dialog' || origin === 'suggestion' || origin === 'agent' || origin === 'migration'
        ? origin
        : 'dialog',
    ...(raw.anchor === undefined
      ? {}
      : {
          anchor: {
            file: String(raw.anchor.file ?? ''),
            ...(typeof raw.anchor.mainClass === 'string' ? { mainClass: raw.anchor.mainClass } : {}),
            ...(typeof raw.anchor.script === 'string' ? { script: raw.anchor.script } : {}),
            ...(typeof raw.anchor.line === 'number' ? { line: raw.anchor.line } : {}),
          },
        }),
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    run: step,
    programArgs: Array.isArray(raw.programArgs)
      ? raw.programArgs.filter((item): item is string => typeof item === 'string')
      : [],
    vmArgs: Array.isArray(raw.vmArgs) ? raw.vmArgs.filter((item): item is string => typeof item === 'string') : [],
    env: reviveEnv(raw.env),
    ...(raw.options === undefined ? {} : { options: reviveOptions(raw.options) }),
    ...(raw.toolchain === undefined
      ? {}
      : {
          toolchain: {
            ...(typeof raw.toolchain.jdk === 'string' ? { jdk: raw.toolchain.jdk } : {}),
            ...(typeof raw.toolchain.maven === 'string' ? { maven: raw.toolchain.maven } : {}),
            ...(typeof raw.toolchain.gradle === 'string' ? { gradle: raw.toolchain.gradle } : {}),
            ...(typeof raw.toolchain.node === 'string' ? { node: raw.toolchain.node } : {}),
            ...(raw.toolchain.packageManager === 'npm' ||
            raw.toolchain.packageManager === 'pnpm' ||
            raw.toolchain.packageManager === 'yarn'
              ? { packageManager: raw.toolchain.packageManager }
              : {}),
          },
        }),
    ...(raw.port === undefined
      ? {}
      : {
          port: {
            mode: raw.port.mode === 'off' ? 'off' : 'auto',
            ...(typeof raw.port.expected === 'number' ? { expected: raw.port.expected } : {}),
          },
        }),
    ...(raw.fallback === true ? { fallback: true } : {}),
    ...(raw.devStrategy === 'jbr' || raw.devStrategy === 'jrebel' ? { devStrategy: raw.devStrategy } : {}),
    ...(raw.autoHotReload === true ? { autoHotReload: true } : {}),
    // 票 05：服务成员。只收 `true`：false / 缺省都表示普通配置（旧配置不变）。
    ...(raw.serviceMember === true ? { serviceMember: true } : {}),
    maxInstances: typeof raw.maxInstances === 'number' && raw.maxInstances >= 1 ? Math.floor(raw.maxInstances) : 1,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  }
  // ★ ADR-0014 / D4：读的时候顺手把旧默认值（spring-boot + via maven + 无 fallback）
  //   改写成宿主真正执行的 java 形状。幂等；迁移函数对坏数据原样返回（这里已经
  //   通过了结构校验，坏数据在更早的分支被丢弃）。
  const migrated = migrateLegacyFallbackConfig(config)
  return migrated === config ? { config, migrated: false } : { config: migrated, migrated: true }
}

/**
 * 执行策略的二次校验。
 * @param value - 读出来的 `run`。
 * @returns 可用时返回；不可用时 undefined。
 */
function reviveStep(value: unknown): LaunchStep | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<LaunchStep>
  const via = raw.via
  // ★ 开放字符串（票 11）：via 由语言插件注册，存储层只要求非空。
  if (typeof via !== 'string' || via === '') return undefined
  const argv = Array.isArray(raw.argv) ? raw.argv.filter((item): item is string => typeof item === 'string') : []
  return {
    via,
    argv,
    ...(typeof raw.module === 'string' ? { module: raw.module } : {}),
    ...(Array.isArray(raw.goals) ? { goals: raw.goals.filter((item): item is string => typeof item === 'string') } : {}),
    display: typeof raw.display === 'string' ? raw.display : argv.join(' '),
  }
}

/**
 * 环境变量表的二次校验（只收字符串值）。
 * @param value - 读出来的 env。
 * @returns 干净的 env。
 */
function reviveEnv(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/**
 * 模板专属参数的二次校验。核心不认识 key，只保留 JSON 标量与字符串数组。
 * @param value - 读出来的 options。
 * @returns 干净的 options。
 */
function reviveOptions(value: unknown): Record<string, RunConfigOptionValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, RunConfigOptionValue> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' || typeof item === 'boolean') out[key] = item
    else if (typeof item === 'number' && Number.isFinite(item)) out[key] = item
    else if (Array.isArray(item) && item.every((part): part is string => typeof part === 'string')) out[key] = [...item]
  }
  return out
}

/**
 * 打开存储域。
 *
 * 返回 undefined 表示存储不可用 —— 调用方要能在**纯内存**模式下工作
 * （和 run 历史 / 启动列表同一策略：存储挂了不能整个插件不能用）。
 * @param ctx - 带 storageDomain 的上下文。
 * @returns 存储句柄，或 undefined。
 */
export async function openLaunchStore(ctx: Context): Promise<LaunchStore | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  let domain
  try {
    domain = await facility.open(launchDomain)
  } catch (cause) {
    ctx.logger.warn(
      `devtools: opening ${LAUNCH_DOMAIN} failed; run configurations stay in memory only: ${String(cause)}`,
    )
    return undefined
  }
  const table = domain.table('configs')
  /*
   * 旧默认值迁移的**回写**（ADR-0014 / D4）。
   *
   * ⚠️ 不能只在内存里改：那样每次启动都要重做一次迁移，而且存储继续说着
   *    "via: maven" 的谎话。所以 load 时把改写过的文档尽力写回，失败打 warn
   *    （用户/排查者能看见；不能静默降级成 memory-only）。
   *
   * ⚠️ 这些写是 fire-and-forget（`load()` 是同步接口），所以用 `pending` 兜住：
   *    后续 save/remove 先等它们落定，避免迁移写把用户更晚的编辑覆盖回去。
   *    同一个 key 在一次句柄生命周期内只回写一次（幂等，避免每次读都写盘）。
   */
  const pendingMigrations: Promise<void>[] = []
  const scheduledMigrations = new Set<string>()
  const settleMigrations = async (): Promise<void> => {
    if (pendingMigrations.length === 0) return
    await Promise.all(pendingMigrations)
    pendingMigrations.length = 0
  }
  return {
    load: () => {
      const out: StoredLaunchFile[] = []
      for (const [key, value] of table.entries()) {
        const revived = reviveFileWithMigration(value)
        if (revived === undefined) continue
        out.push({ key, file: revived.file })
        if (!revived.migrated || scheduledMigrations.has(key)) continue
        scheduledMigrations.add(key)
        const write = table.put(key, revived.file).catch((cause: unknown) => {
          ctx.logger.warn(
            `devtools: migrating the run configurations in ${LAUNCH_DOMAIN} failed for ${key}; ` +
              `the rewrite is in memory only: ${String(cause)}`,
          )
        })
        pendingMigrations.push(write)
      }
      return out
    },
    save: async (key, file) => {
      await settleMigrations()
      await table.put(key, file)
    },
    remove: async (key) => {
      await settleMigrations()
      await table.delete(key)
    },
    close: () => domain.close(),
  }
}

/** 供测试与迁移复用的类型出口（`DomainFacility` 只在打开时用）。 */
export type { DomainFacility }
