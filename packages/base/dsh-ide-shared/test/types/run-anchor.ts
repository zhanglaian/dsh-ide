/**
 * **运行锚点注册面契约的类型级断言**（`tsc -p test/tsconfig.json`，不进运行时）。
 *
 * W7 后 v1 `LanguageRegistration` 与 `language.ts` 已删除；只保留运行锚点领域注册面：
 * 1. `RunAnchorRegistration` 形状：`want` / `matches` / `materialize`
 *    必填，`id`（新注册键）可选；
 * 2. `RunAnchorRegistry` 的注册 / 查找 / 注销签名固定（注销闭包是 `() => void`）。
 */
import type { RunAnchorRegistration, RunAnchorRegistry } from '../../src/run-anchor.js'
import type { AnchorMaterializeInput, AnchorMaterializeResult } from '../../src/launch.js'

type Assert<T extends true> = T
type Equal<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false

/** 注册形状固定：加必填字段 = 旧 provider 迁移要改代码 = 破坏一版兼容。 */
export type RegistrationShapeIsExact = Assert<
  Equal<
    RunAnchorRegistration,
    {
      readonly id?: string
      readonly want: string
      readonly matches: (file: string) => boolean
      readonly materialize: (input: AnchorMaterializeInput) => Promise<AnchorMaterializeResult>
    }
  >
>

/** 注册表方法签名固定（运行时行为由 `test/run-anchor.test.mjs` 钉住）。 */
export type RegistryApi = Assert<
  Equal<
    {
      register: RunAnchorRegistry['register']
      unregister: RunAnchorRegistry['unregister']
      get: RunAnchorRegistry['get']
      has: RunAnchorRegistry['has']
      listAnchorProviders: RunAnchorRegistry['listAnchorProviders']
      anchorFor: RunAnchorRegistry['anchorFor']
      subscribe: RunAnchorRegistry['subscribe']
      getRevision: RunAnchorRegistry['getRevision']
      isEmpty: RunAnchorRegistry['isEmpty']
    },
    {
      register: (registration: RunAnchorRegistration) => () => void
      unregister: (key: string) => boolean
      get: (key: string) => RunAnchorRegistration | undefined
      has: (key: string) => boolean
      listAnchorProviders: () => readonly RunAnchorRegistration[]
      anchorFor: (file: string, want: string) => RunAnchorRegistration | undefined
      subscribe: (listener: () => void) => () => void
      getRevision: () => number
      isEmpty: () => boolean
    }
  >
>
