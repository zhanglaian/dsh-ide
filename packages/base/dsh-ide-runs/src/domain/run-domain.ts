/**
 * 运行领域注册表（`ctx.devtoolsRunDomain`）。
 *
 * v2 `RunProvider` 已承载运行模板 / 启动前准备 / argv 解析；但 v2 冻结契约没有
 * 执行策略模式（`spawn` / `dev`）、兜底 argv、`recordKind`、参数合并钩子与
 * dev loop 的位置。本模块是 runs 自己的**领域**注册面（不是 v1 语言面）：
 *
 * - 运行类型 / 执行策略元数据（v2 模板缺的字段由这里补齐；同 id 时可覆盖缺失项）；
 * - dev loop 登记（`DevLoopRegistration`，由语言插件创建实现，核心只调度）。
 *
 * core 自己播种通用模板与策略（`npm-script` / `compose` / `command` 与
 * `command` / `compose` / `source`），不依赖任何语言插件。
 */
import type {
  DevLoopRegistration,
  LaunchViaRegistration,
  RunTypeRegistration,
} from './contracts.js'

/** 一次领域注册（语言 / 运行时 / 构建包可拆成多份贡献）。 */
export interface RunDomainContribution {
  /** 贡献者 id（稳定；日志 / 冲突提示用）。 */
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
  readonly devLoops?: readonly DevLoopRegistration[]
}

interface Owned<T> {
  readonly owner: string
  readonly token: object
  readonly entry: T
}

/** core 的通用运行配置模板（不依赖任何语言插件）。 */
export const CORE_RUN_TYPES: readonly RunTypeRegistration[] = Object.freeze([
  {
    id: 'npm-script',
    label: 'npm script',
    via: 'command',
    toolchainKind: 'node',
    recordKind: 'node',
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'command',
          label: { zh: '脚本命令', en: 'Script command' },
          placeholder: { zh: '例如 pnpm run dev', en: 'For example: pnpm run dev' },
        },
        {
          id: 'programArgs',
          label: { zh: '脚本参数', en: 'Script arguments' },
          placeholder: { zh: '例如 --watch', en: 'For example: --watch' },
        },
        { id: 'port' },
      ],
    },
  },
  {
    id: 'compose',
    label: 'Docker Compose service',
    via: 'compose',
    recordKind: 'compose',
    configEditor: {
      version: 1,
      fields: [
        { id: 'command', placeholder: { zh: '例如 docker compose up', en: 'For example: docker compose up' } },
        { id: 'port' },
      ],
    },
  },
  {
    id: 'command',
    label: 'Command',
    via: 'command',
    recordKind: 'custom',
    configEditor: {
      version: 1,
      fields: [{ id: 'command' }, { id: 'programArgs' }, { id: 'port' }],
    },
  },
])

/** core 的通用执行策略。 */
export const CORE_VIAS: readonly LaunchViaRegistration[] = Object.freeze([
  { id: 'command', label: 'Run a command', mode: 'spawn' },
  { id: 'compose', label: 'docker compose', mode: 'spawn' },
  { id: 'source', label: 'Run a source file directly', mode: 'spawn', argvAtLaunch: true },
])

/** core 贡献（模板 + 策略）。 */
export function createCoreRunDomainContribution(): RunDomainContribution {
  return {
    id: 'core',
    runTypes: CORE_RUN_TYPES,
    vias: CORE_VIAS,
  }
}

/**
 * 运行领域注册表。
 *
 * 注册语义：重复 id 在落表前抛（接线错误要响亮）；注销闭包幂等，只撤自己那份。
 * 查询返回注册顺序。
 */
export class RunDomainRegistry {
  private readonly runTypes = new Map<string, Owned<RunTypeRegistration>>()
  private readonly vias = new Map<string, Owned<LaunchViaRegistration>>()
  private readonly devLoops = new Map<string, Owned<DevLoopRegistration>>()
  private revision = 0

  constructor(seedCore = true) {
    if (seedCore) this.register(createCoreRunDomainContribution())
  }

  /**
   * 登记一份运行领域贡献。
   * @param contribution - 运行类型 / 执行策略 / dev loop。
   * @returns 幂等注销闭包。
   */
  register(contribution: RunDomainContribution): () => void {
    const owner = typeof contribution.id === 'string' && contribution.id.trim() !== '' ? contribution.id : 'unknown'
    const undo: (() => void)[] = []
    try {
      for (const runType of contribution.runTypes ?? []) {
        this.assertFree(this.runTypes, 'run type', runType.id, owner)
        const owned: Owned<RunTypeRegistration> = { owner, token: {}, entry: runType }
        this.runTypes.set(runType.id, owned)
        undo.push(() => {
          if (this.runTypes.get(runType.id) === owned) this.runTypes.delete(runType.id)
        })
      }
      for (const via of contribution.vias ?? []) {
        this.assertFree(this.vias, 'launch strategy', via.id, owner)
        const owned: Owned<LaunchViaRegistration> = { owner, token: {}, entry: via }
        this.vias.set(via.id, owned)
        undo.push(() => {
          if (this.vias.get(via.id) === owned) this.vias.delete(via.id)
        })
      }
      for (const devLoop of contribution.devLoops ?? []) {
        this.assertFree(this.devLoops, 'dev loop', devLoop.id, owner)
        const owned: Owned<DevLoopRegistration> = { owner, token: {}, entry: devLoop }
        this.devLoops.set(devLoop.id, owned)
        undo.push(() => {
          if (this.devLoops.get(devLoop.id) === owned) this.devLoops.delete(devLoop.id)
        })
      }
    } catch (cause) {
      for (const dispose of undo.reverse()) dispose()
      throw cause
    }
    this.revision += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      for (const dispose of undo.reverse()) dispose()
      this.revision += 1
    }
  }

  private assertFree<T>(table: Map<string, Owned<T>>, kind: string, id: string, owner: string): void {
    const existing = table.get(id)
    if (existing !== undefined) {
      throw new Error(`${kind} "${id}" is already registered by "${existing.owner}" (cannot register again from "${owner}")`)
    }
  }

  /** @param id - 运行类型 id。 @returns 登记或 undefined。 */
  runType(id: string): RunTypeRegistration | undefined {
    return this.runTypes.get(id)?.entry
  }

  /** @returns 全部运行类型（注册顺序）。 */
  listRunTypes(): readonly RunTypeRegistration[] {
    return [...this.runTypes.values()].map((owned) => owned.entry)
  }

  /** @param id - 执行策略 id。 @returns 登记或 undefined。 */
  via(id: string): LaunchViaRegistration | undefined {
    return this.vias.get(id)?.entry
  }

  /** @returns 全部执行策略（注册顺序）。 */
  listVias(): readonly LaunchViaRegistration[] {
    return [...this.vias.values()].map((owned) => owned.entry)
  }

  /** @param id - dev loop id。 @returns 登记或 undefined。 */
  devLoop(id: string): DevLoopRegistration | undefined {
    return this.devLoops.get(id)?.entry
  }

  /** @returns 全部 dev loop（注册顺序）。 */
  listDevLoops(): readonly DevLoopRegistration[] {
    return [...this.devLoops.values()].map((owned) => owned.entry)
  }

  /**
   * 某个运行类型使用的 dev loop（`runTypes` 含该 id 的第一个登记）。
   * @param runTypeId - 运行类型 id。
   * @returns dev loop 登记或 undefined。
   */
  devLoopForRunType(runTypeId: string): DevLoopRegistration | undefined {
    for (const owned of this.devLoops.values()) {
      if (owned.entry.runTypes.includes(runTypeId)) return owned.entry
    }
    return undefined
  }

  /** @returns 当前注册修订号（测试 / 缓存失效用）。 */
  getRevision(): number {
    return this.revision
  }
}
