/**
 * 运行锚点注册面（宿主 `ctx.devtoolsRunAnchors` + 客户端 detector 注册表）。
 *
 * 决策：ADR-0024 第 8 条 —— 运行锚点**不属于文件语言身份**。0.8 起从
 * `LanguageRegistry` 拆到独立注册面：
 *
 * - 语言注册表只登记 `languageId` / 扩展名 / 语言服务 / 编辑器能力；
 * - 宿主侧 `RunAnchorRegistry`：gutter ▶ 的 `want` + `matches(file)` + `materialize()`；
 * - 客户端侧 `RunAnchorDetectorRegistry`：编辑器缓冲区的锚点**发现**（哪一行有 ▶、
 *   hover 文案、想走哪个 `want`）。基础编辑器只消费 detector 的结果，不再内置
 *   任何具体语言的扫描器；语言 / 运行时 / 框架插件在自己的包里扫描并注册 detector。
 * - 0.8 过渡期 `LanguageRegistration.anchors`（`./language.ts`）保留但标
 *   `@deprecated`，runs 宿主查找时**新注册面优先、旧字段兜底**；0.9 删旧字段。
 *
 * ## 与 `./registries.ts` 同一套不变量
 *
 * 1. `register()` 返回**幂等**注销闭包，而且只撤自己注册的那一份：外部先按
 *    注册键注销、同一个键又被重新注册后，旧闭包的迟到调用不能误删新 provider；
 * 2. `subscribe()` 的退订**不进** revision —— revision 只统计登记内容的变化；
 * 3. 重复注册键在**落表之前**就抛（接线错误要响亮），而不是让查找悄悄分派到
 *    两个插件。
 *
 * ## 查找语义与旧 `LanguageRegistry.anchorFor` 逐字一致
 *
 * - 按**注册顺序**找第一个 `want` 相同且 `matches(file)` 命中的 provider；
 * - 同一个 `want` 允许由多个注册者提供（注册键不同即可），先后决定优先级；
 * - 没有任何 provider 命中时返回 `undefined`，调用方给可读拒绝（不抛）。
 *
 * ## 本模块零 IO
 *
 * 不 import cordis / Node 内置模块，只 import 契约模块的类型 —— shared 会被
 * 内联进客户端 bundle，也会被语言插件在无宿主环境下单测。
 */

import type { AnchorMaterializeInput, AnchorMaterializeResult } from './launch.js'

/**
 * 编辑器 gutter 显示的一条运行锚点（由客户端 detector 贡献）。
 *
 * 这是旧的 `GutterAnchor` 的开放形状：`kind` 不再封闭为某几种语言，插件想走
 * 哪个 `want` 就填哪个；宿主按 `want` 找对应的 `RunAnchorRegistration` 重新校验并
 * materialize。`line` 是 **1-based**（画图标用），`label` 是 hover 文案，
 * `primary=false` 的锚点仍可经 API 运行，只是不在 gutter 上画 ▶。
 */
export interface RunAnchorMark {
  /** 1-based 行号（画图标用）。 */
  readonly line: number
  /** 锚点种类 —— 决定点下去走哪条路径（对应宿主的 `want`）。 */
  readonly kind: string
  /** 主类全名等插件自定义的锚点事实（由宿主 / 插件重新校验）。 */
  readonly mainClass?: string
  /** package.json：脚本名。 */
  readonly script?: string
  /** 图标 hover 的说明（`Run 'OrderServiceApplication'`）。 */
  readonly label: string
  /** 是否在 gutter 上画 ▶（见 `PackageScriptAnchor.primary` 的说明）。 */
  readonly primary: boolean
}

/** detector 的输入：当前文件的路径与编辑器缓冲区文本（可以是未保存的）。 */
export interface RunAnchorDetectInput {
  /** 工作区相对文件路径（插件按文件名 / 扩展名判断自己是否负责）。 */
  readonly file: string
  /** 当前编辑器缓冲区文本。 */
  readonly text: string
}

/**
 * 客户端运行锚点 detector（由语言 / 运行时 / 框架插件的客户端半注册）。
 *
 * `detect` 必须是**纯同步函数**：编辑器每次文档变化都会调用，它只根据路径和
 * 文本回答“这个文件里有哪些可运行入口”，不读盘、不发请求。宿主侧的
 * `materialize` 仍拿**磁盘**文本按同一插件包里的扫描函数重新校验 / 生成命令。
 */
export interface RunAnchorDetector {
  /** 稳定注册键（同一浏览器上下文里唯一）。 */
  readonly id: string
  /** 扫描当前文本里的运行锚点（`line` 1-based；不负责的文件返回空数组）。 */
  readonly detect: (input: RunAnchorDetectInput) => readonly RunAnchorMark[]
}

/** detector 注册表变化时通知（编辑器据此刷新 gutter 图标）。 */
export type RunAnchorDetectorListener = () => void

/**
 * 客户端运行锚点 detector 注册表（runs 客户端 `ctx.devtoolsRunAnchorDetectors` 的
 * 实现；纯类、零 IO、可被多个 bundle 内联）。
 *
 * ## 合并规则
 *
 * 所有 detector 都会收到同一个 `(file, text)`；返回的锚点按行合并：
 * - **同一个 detector 同 line 多条** → 只留第一条（旧 `anchorsOf` 的 `seen` 语义）；
 * - **后注册的 detector 在同 line 给出锚点** → 覆盖先注册的（例如内置的
 *   `npm-script` detector 先注册，Vue 插件随后把 Vue 项目的 dev 脚本行覆盖成
 *   `want: 'vue'`；其它脚本行仍保留 npm-script）。
 *
 * 合并后按行号升序返回。某个 detector 抛错只跳过它，不影响其它 detector ——
 * 编辑器不能因为一个插件的扫描 bug 失去全部 ▶。
 */
export class RunAnchorDetectorRegistry {
  private readonly detectors = new Map<string, { readonly detector: RunAnchorDetector; readonly token: object }>()
  private readonly listeners = new Set<RunAnchorDetectorListener>()
  private revision = 0

  /**
   * 登记一个 detector。
   * @param detector - detector 声明。
   * @returns 幂等的注销闭包（只撤自己登记的那一份）。
   * @throws 空 id / 重复 id 在落表前抛（接线错误要响亮）。
   */
  register(detector: RunAnchorDetector): () => void {
    const id = typeof detector.id === 'string' ? detector.id.trim() : ''
    if (id === '') throw new Error('a run anchor detector needs a non-empty "id"')
    if (typeof detector.detect !== 'function') {
      throw new Error(`run anchor detector "${id}" needs a detect function`)
    }
    if (this.detectors.has(id)) throw new Error(`run anchor detector "${id}" is already registered`)
    const entry = { detector, token: {} }
    this.detectors.set(id, entry)
    this.changed()

    let active = true
    return () => {
      if (!active) return
      active = false
      // 防重复注册竞态：同 id 已被重新注册时，旧闭包不能误删新 detector。
      if (this.detectors.get(id)?.token !== entry.token) return
      this.detectors.delete(id)
      this.changed()
    }
  }

  /**
   * 按注册键注销。
   * @param id - detector id。
   * @returns 之前是否存在（不存在返回 false，且不改变 revision）。
   */
  unregister(id: string): boolean {
    if (!this.detectors.delete(id)) return false
    this.changed()
    return true
  }

  /** @param id - detector id。 @returns detector 或 undefined。 */
  get(id: string): RunAnchorDetector | undefined {
    return this.detectors.get(id)?.detector
  }

  /** @param id - detector id。 @returns 是否存在。 */
  has(id: string): boolean {
    return this.detectors.has(id)
  }

  /** @returns 全部 detector（注册顺序的新数组）。 */
  list(): readonly RunAnchorDetector[] {
    return [...this.detectors.values()].map((entry) => entry.detector)
  }

  /** @returns 没有任何 detector 时为 true。 */
  isEmpty(): boolean {
    return this.detectors.size === 0
  }

  /**
   * 收集一个文件在当前文本下的全部运行锚点（已按行合并 / 排序）。
   * @param input - 文件路径 + 编辑器文本。
   * @returns 锚点（按行号升序）。
   */
  detect(input: RunAnchorDetectInput): readonly RunAnchorMark[] {
    const byLine = new Map<number, RunAnchorMark>()
    for (const entry of this.detectors.values()) {
      /*
       * 整个插件调用 / 返回值遍历 / 字段校验都包在 try 里：detector 是第三方
       * 同步函数，返回 Promise、在迭代中抛错或混进坏条目都不能拖垮别的 detector。
       * 先在局部表里攒，成功跑完才合并 —— 中途抛错不会留下半批锚点。
       */
      const local = new Map<number, RunAnchorMark>()
      try {
        const marks: unknown = entry.detector.detect(input)
        if (!Array.isArray(marks)) continue
        for (const raw of marks) {
          if (typeof raw !== 'object' || raw === null) continue
          const mark = raw as RunAnchorMark
          if (!Number.isInteger(mark.line) || mark.line < 1) continue
          if (typeof mark.kind !== 'string' || typeof mark.label !== 'string' || typeof mark.primary !== 'boolean') {
            continue
          }
          if (local.has(mark.line)) continue
          local.set(mark.line, mark)
        }
      } catch {
        // 一个插件扫描失败不能拖垮整列图标（见类注释的合并规则）。
        continue
      }
      for (const [line, mark] of local) byLine.set(line, mark)
    }
    return [...byLine.values()].sort((left, right) => left.line - right.line)
  }

  /**
   * 订阅注册表变化。
   * @param listener - 回调。
   * @returns 退订闭包（不改 revision、不通知）。
   */
  subscribe(listener: RunAnchorDetectorListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** @returns 当前 revision（每次内容变化 +1；订阅不计）。 */
  getRevision(): number {
    return this.revision
  }

  /** 记一次内容变化并通知（先 +revision，再遍历快照）。 */
  private changed(): void {
    this.revision += 1
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * gutter 锚点 → 运行配置的 provider（运行插件/语言插件提供）。
 *
 * 客户端点 ▶ 时只发「文件 + 想要的种类」；核心读磁盘文本后按 `want`/`matches`
 * 找到负责的插件，把文本交给它 `materialize`。这样核心不再知道 Java/Maven 的
 * 主类识别、模块解析与命令拼法。
 */
export interface RunAnchorRegistration {
  /**
   * 注册键（同一插件/包内唯一；`want` 之外再要一个键，是因为同一个 `want`
   * 可以由多个 provider 按文件类型分工）。
   *
   * 省略时退回 `want`（0.8 迁移期的便利：旧 provider 改挂新注册面时查找语义
   * 不变）；省略且 `want` 重复时，第二个注册会被当成重复键响亮抛错。
   */
  readonly id?: string
  /** 客户端请求里的 `want` 值（`java`）。 */
  readonly want: string
  /**
   * 这个文件是不是由本 provider 负责（只看路径/扩展名，不读内容）。
   * @param file - 工作区相对路径。
   * @returns 负责时 true。
   */
  readonly matches: (file: string) => boolean
  /**
   * 生成运行配置（`id` 由核心填）。
   *
   * ★ 允许异步：Java 要读 pom 的模块清单（fs 是异步的）；核心 await 它。
   * @param input - 宿主读好的磁盘文本 + 锚点请求事实。
   * @returns 配置或可读失败原因。
   */
  readonly materialize: (input: AnchorMaterializeInput) => Promise<AnchorMaterializeResult>
}

/** 运行锚点注册表变化时通知（核心据此失效入口可见性缓存）。 */
export type RunAnchorRegistryListener = () => void

/**
 * 运行锚点注册表（`ctx.devtoolsRunAnchors` 背后的纯登记簿）。
 *
 * 使用方：语言插件/运行时插件在 `apply()` 里
 * `ctx.effect(() => ctx.devtoolsRunAnchors.register(provider))`；runs 宿主的
 * `LanguageHost.anchorFor()` 查这里（miss 再兜底旧语言注册字段）。
 */
export class RunAnchorRegistry {
  private readonly registrations = new Map<string, { readonly registration: RunAnchorRegistration; readonly token: object }>()
  private readonly listeners = new Set<RunAnchorRegistryListener>()
  private revision = 0

  /**
   * 登记一个运行锚点 provider。
   *
   * @param registration - provider 声明（注册键 = `id ?? want`）。
   * @returns 幂等的注销闭包；只在表里那条仍是本次注册的那一份时才真正删除。
   * @throws 注册键为空 / 重复，或 `want` 为空时抛（接线错误要响亮）。
   */
  register(registration: RunAnchorRegistration): () => void {
    const key = registrationKeyOf(registration)
    if (this.registrations.has(key)) throw new Error(`run anchor "${key}" is already registered`)
    const entry = { registration, token: {} }
    this.registrations.set(key, entry)
    this.changed()

    let active = true
    return () => {
      if (!active) return
      active = false
      // 防重复注册竞态：外部可能已按 key 注销过，同一个 key 又被别的插件注册。
      if (this.registrations.get(key)?.token !== entry.token) return
      this.unregister(key)
    }
  }

  /**
   * 按注册键注销一个运行锚点 provider。
   *
   * @param key - 注册键（`id ?? want`）。
   * @returns 之前是否存在（不存在返回 false，且不改变 revision）。
   */
  unregister(key: string): boolean {
    if (!this.registrations.delete(key)) return false
    this.changed()
    return true
  }

  /**
   * 按注册键取一个运行锚点 provider。
   *
   * @param key - 注册键（`id ?? want`）。
   * @returns provider；未注册时 undefined（调用方据此降级，不抛）。
   */
  get(key: string): RunAnchorRegistration | undefined {
    return this.registrations.get(key)?.registration
  }

  /**
   * 某个注册键是否已有 provider。
   *
   * @param key - 注册键（`id ?? want`）。
   * @returns 已注册为 true。
   */
  has(key: string): boolean {
    return this.registrations.has(key)
  }

  /**
   * 全部运行锚点 provider（**注册顺序**）。
   *
   * @returns 新数组（调用方改不到登记簿内部）。
   */
  listAnchorProviders(): readonly RunAnchorRegistration[] {
    return [...this.registrations.values()].map((entry) => entry.registration)
  }

  /**
   * 找负责某个锚点的 provider（按 `want` + `matches(file)`，注册顺序优先）。
   *
   * @param file - 工作区相对路径。
   * @param want - 客户端请求里的种类（`java` / `typescript`）。
   * @returns 第一个匹配的 provider；没有时 undefined。
   */
  anchorFor(file: string, want: string): RunAnchorRegistration | undefined {
    for (const { registration: anchor } of this.registrations.values()) {
      if (anchor.want !== want) continue
      if (!anchor.matches(file)) continue
      return anchor
    }
    return undefined
  }

  /**
   * 订阅注册表变化。
   *
   * @param listener - 注册/注销时调用（不含订阅本身）。
   * @returns 退订闭包；退订不改变 revision、不通知任何监听者。
   */
  subscribe(listener: RunAnchorRegistryListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 变化版本号（缓存失效用）。
   *
   * 从 0 起；每次**真正改变登记内容**的注册/注销 +1；订阅/退订不计。
   *
   * @returns 当前 revision。
   */
  getRevision(): number {
    return this.revision
  }

  /**
   * 表是否为空。
   *
   * @returns 没有任何 provider 时为 true（核心照常启动，gutter 入口隐藏）。
   */
  isEmpty(): boolean {
    return this.registrations.size === 0
  }

  /**
   * 记一次内容变化并通知订阅者。
   *
   * 先递增 revision 再通知：监听者在回调里读到的 revision 已经包含本次变化。
   * 遍历监听者快照，允许监听者在回调里退订/再订阅。
   */
  private changed(): void {
    this.revision += 1
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * 算出注册键并做注册前校验（空键要在落表前抛）。
 *
 * @param registration - provider 声明。
 * @returns 规范化后的注册键。
 */
function registrationKeyOf(registration: RunAnchorRegistration): string {
  if (typeof registration.want !== 'string' || registration.want.trim() === '') {
    throw new Error('run anchor registration needs a non-empty "want"')
  }
  const id = registration.id
  if (id !== undefined && (typeof id !== 'string' || id.trim() === '')) {
    throw new Error('run anchor registration needs a non-empty "id" (omit it to fall back to "want")')
  }
  return (id ?? registration.want).trim()
}
