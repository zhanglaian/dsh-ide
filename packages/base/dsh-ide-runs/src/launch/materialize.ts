/**
 * 锚点 → 运行配置（**宿主侧**，命令在这里才第一次出现）。
 *
 * ## 这一层守的是"浏览器不许拼命令"
 *
 * 客户端只说"我点了哪个文件的哪一处运行锚点"。到这里：
 * 1. 重新读**磁盘上的**文件（不是编辑器缓冲区）；
 * 2. 语言 / 运行时插件拿自己包里的扫描函数再认一次锚点；
 * 3. 按插件自己的项目事实（构建单元 / 包管理器 / 运行器）算 argv。
 *
 * 所以"看起来对、其实跑不起来"的命令结构性地写不进配置 —— 和 v2 的
 * `entriesFromTargetIds` 是同一条原则，只是输入从 targetId 换成了锚点。
 *
 * ## 纯函数
 *
 * 不碰 fs、不碰 cordis：调用方把"读到的文件文本 + 模块索引 + wrapper 事实"
 * 准备好传进来。这样整层可以单测（`test/launch-materialize.test.mjs`）。
 */
import type { LaunchConfig, LaunchAnchorRequest, LaunchToolchainRef } from './contract.js'
import { isPrimaryScript, packageScriptAnchors } from './detect-anchors.js'
import type { PackageManager } from './package-manager.js'

/** 造配置需要的外部事实（都由调用方从 fs 里读好）。 */
export interface AnchorFacts {
  /** 锚点所在文件的文本（宿主自己读的磁盘版本）。 */
  readonly text: string
  /** package.json 锚点用：按 lockfile 推断出的包管理器。 */
  readonly packageManager: PackageManager
  /** package.json 里的 `name`（没有就用目录名）。 */
  readonly packageName?: string
  /** 时间戳（测试可注入）。 */
  readonly now: number
}

/** 一次 materialize 的结果。 */
export type MaterializeResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }

/** `cfg_` 前缀 + base36 随机/序列（storageDomain 的 key 只认 `[a-zA-Z0-9_-]+`）。 */
export function makeConfigId(now: number, salt: number = Math.floor(Math.random() * 36 ** 4)): string {
  return `cfg_${now.toString(36)}_${salt.toString(36)}`
}

/**
 * 稳定哈希（FNV-1a 32 位 → base36）。
 *
 * 迁移用：同一个旧条目无论迁几次都要落在同一个 id 上，所以**不能**用随机 id。
 * @param value - 输入串。
 * @returns 8 字符以内的 base36。
 */
export function stableHash(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/**
 * 文件所在目录（工作区相对；根目录是空串）。
 * @param file - 工作区相对文件路径。
 * @returns 目录路径。
 */
export function dirOf(file: string): string {
  const normalized = file.replaceAll('\\', '/').replace(/^\/+/, '')
  const cut = normalized.lastIndexOf('/')
  return cut < 0 ? '' : normalized.slice(0, cut)
}

/**
 * 人看的一行命令（和执行用的 argv 一致）。
 * @param argv - 命令。
 * @returns 拼起来的展示串。
 */
function displayOf(argv: readonly string[]): string {
  return argv.map((part) => (/[\s'"]/.test(part) ? `"${part}"` : part)).join(' ')
}

/**
 * package.json 脚本 → 配置。
 * @param request - 客户端请求。
 * @param facts - 外部事实。
 * @returns 结果。
 */
function npmConfig(request: LaunchAnchorRequest, facts: AnchorFacts): MaterializeResult {
  const script = request.script
  if (script === undefined || script === '') {
    return { ok: false, reason: 'the request does not name a package.json script' }
  }
  const anchors = packageScriptAnchors(request.file, facts.text)
  const anchor = anchors.find((item) => item.script === script)
  if (anchor === undefined) {
    return { ok: false, reason: `package.json has no script named "${script}"` }
  }
  if (!isPrimaryScript(script)) {
    // 只提示不拒绝：用户主动点"运行这个脚本"是合法需求，拒绝反而挡路。
    // 但 gutter 上不出图标（见 detect-anchors 的 primary）。
  }

  const dir = dirOf(request.file)
  const name = facts.packageName ?? (dir === '' ? '' : dir.split('/').pop() ?? dir)
  const argv = [facts.packageManager, 'run', script]
  const stamp = new Date(facts.now).toISOString()

  return {
    ok: true,
    config: {
      id: '',
      name: name === '' ? script : `${name}: ${script}`,
      kind: 'npm-script',
      origin: 'gutter',
      anchor: {
        file: request.file.replaceAll('\\', '/'),
        script,
        line: anchor.line,
      },
      cwd: dir,
      run: {
        via: 'command',
        argv,
        display: displayOf(argv),
      },
      programArgs: [],
      vmArgs: [],
      env: {},
      port: { mode: 'auto' },
      maxInstances: 1,
      createdAt: stamp,
      updatedAt: stamp,
    },
  }
}

/**
 * 一个锚点请求 → 运行配置（未落盘，`id` 为空由注册表填）。
 * @param request - 客户端请求。
 * @param facts - 外部事实。
 * @returns 结果。
 */
export function materializeAnchor(request: LaunchAnchorRequest, facts: AnchorFacts): MaterializeResult {
  if (request.file.trim() === '') return { ok: false, reason: 'the request does not name a file' }
  // ★ 票 12：Java 锚点由语言插件（`dsh-ide-lang-java`）通过注册表的 provider
  //   生成；core 只保留与语言无关的 package.json 脚本这一条。
  if (request.want === 'npm-script') return npmConfig(request, facts)
  return { ok: false, reason: `"${request.want}" anchors are provided by a language plugin, not by core` }
}

/**
 * 一条配置的锚点身份（判重用）。
 *
 * ★ 同锚点不重复建配置：用户点了两次 gutter 应该得到**同一个**配置，
 * 而不是一堆 `OrderServiceApplication` / `OrderServiceApplication (2)`。
 * @param config - 配置。
 * @returns 身份串；没有锚点时 undefined。
 */
export function anchorIdentity(config: LaunchConfig): string | undefined {
  const anchor = config.anchor
  if (anchor === undefined) return undefined
  return [anchor.file, anchor.mainClass ?? '', anchor.script ?? ''].join('#')
}

/**
 * 一条新配置（对话框手建）的默认值。
 *
 * 只负责把"用户填的 + 缺省"合成一个结构完整的对象；校验（argv 非空、
 * cwd 工作区相对）在注册表里做。
 * @param draft - 用户填的部分字段。
 * @param now - 时间戳。
 * @returns 完整配置（`id` 为空）。
 */
export function configFromDraft(draft: Partial<LaunchConfig>, now: number): LaunchConfig {
  const stamp = new Date(now).toISOString()
  const argv = draft.run?.argv ?? []
  return {
    id: '',
    name: draft.name ?? 'New Configuration',
    kind: draft.kind ?? 'command',
    origin: draft.origin ?? 'dialog',
    ...(draft.anchor === undefined ? {} : { anchor: draft.anchor }),
    cwd: draft.cwd ?? '',
    run: {
      via: draft.run?.via ?? 'command',
      argv: [...argv],
      ...(draft.run?.module === undefined ? {} : { module: draft.run.module }),
      ...(draft.run?.goals === undefined ? {} : { goals: [...draft.run.goals] }),
      display: draft.run?.display ?? displayOf(argv),
    },
    programArgs: [...(draft.programArgs ?? [])],
    vmArgs: [...(draft.vmArgs ?? [])],
    env: { ...(draft.env ?? {}) },
    ...(draft.options === undefined
      ? {}
      : {
          options: Object.fromEntries(
            Object.entries(draft.options).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]),
          ),
        }),
    ...(draft.toolchain === undefined ? {} : { toolchain: draft.toolchain }),
    ...(draft.devStrategy === undefined ? {} : { devStrategy: draft.devStrategy }),
    ...(draft.autoHotReload === true ? { autoHotReload: true } : {}),
    ...(draft.port === undefined ? {} : { port: draft.port }),
    // 票 05：服务成员是配置级标记，**保存时必须原样带上** —— 这个函数会重建
    // 整个配置对象，漏一个字段就是「一次编辑就把配置从服务窗口踢出去」。
    ...(draft.serviceMember === true ? { serviceMember: true } : {}),
    maxInstances: draft.maxInstances ?? 1,
    createdAt: draft.createdAt ?? stamp,
    updatedAt: stamp,
  }
}

/**
 * 名字去重：同名的加 `(2)`、`(3)`。
 * @param name - 想要的 name。
 * @param taken - 已占用的名字。
 * @returns 可用的名字。
 */
export function uniqueName(name: string, taken: readonly string[]): string {
  const set = new Set(taken)
  if (!set.has(name)) return name
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${name} (${String(index)})`
    if (!set.has(candidate)) return candidate
  }
  return `${name} (${String(Date.now())})`
}

/**
 * 工具链引用是否为空。
 * @param ref - 引用。
 * @returns 没有任何字段时为 true。
 */
export function isEmptyToolchain(ref: LaunchToolchainRef | undefined): boolean {
  if (ref === undefined) return true
  return (
    ref.jdk === undefined &&
    ref.maven === undefined &&
    ref.gradle === undefined &&
    ref.node === undefined &&
    ref.packageManager === undefined
  )
}
