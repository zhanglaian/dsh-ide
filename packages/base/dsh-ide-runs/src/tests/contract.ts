/**
 * Tests 工具窗的**线上契约**（host `@Remote` 端点 → 客户端 store）。
 *
 * 只放纯类型，host / client 两个半身都能 import（编译后被擦除）。真正执行测试的
 * 仍是各语言包的 v2 `TestProvider`（经 `RoleGateway.testDiscover` / `testRun`）；
 * 这里不复制任何 provider 业务，只定义 runs 暴露给浏览器的投影形状：
 *
 * - 发现：`TestDiscoveryView` —— 按 provider 分组，**每个测试项（含嵌套 children）
 *   都带 `providerId`**，客户端才能把不同 provider 的树 / 结果分开；
 * - 运行：`TestRunOutcome` —— 原样携带 provider 的 `TestRunResult`（状态、逐项结果、
 *   耗时、outputTail、failure）；
 * - 取消：`TestCancelResult` —— `requestId` 对应的那次运行是否真的找到并中止。
 *
 * ⚠️ 这里**没有**任意命令 / cwd / root 字段：root 只能来自会话解析出的
 *    `WorkspaceFileScope.workspaceRoot`，运行目标只能是 provider 的 item id。
 */
import type {
  ProviderFailure,
  Range,
  TestItem,
  TestResult,
  TestRunResult,
  TestStatus,
} from '@zhangzhian/dsh-ide-shared/language-v2'

export type { ProviderFailure, Range, TestItem, TestResult, TestRunResult, TestStatus }

/** 一条发现阶段诊断（某个 provider 失败不影响其它 provider）。 */
export interface TestIssueView {
  readonly providerId?: string
  readonly code: string
  readonly message: string
}

/** 发现出来的一棵测试项（树形；每个节点都带来源 `providerId`）。 */
export interface TestItemView {
  readonly providerId: string
  readonly id: string
  readonly label: string
  readonly kind?: string
  readonly uri?: string
  readonly range?: Range
  readonly debug?: boolean
  readonly children?: readonly TestItemView[]
}

/** 一个 test provider 及其发现结果。 */
export interface TestProviderView {
  readonly providerId: string
  /** provider descriptor 的展示名（拿不到时客户端回退 `providerId`）。 */
  readonly label?: string
  readonly items: readonly TestItemView[]
}

/** `testDiscover` 的返回体：跨 provider 合并（顺序 = RoleGateway 解析顺序）。 */
export interface TestDiscoveryView {
  readonly providers: readonly TestProviderView[]
  readonly issues: readonly TestIssueView[]
}

/** `testDiscover` 的请求（可选按 uri / 语言收窄）。 */
export interface TestDiscoverInput {
  readonly uri?: string
  readonly languageId?: string
}

/** `testRun` 的请求：显式 provider + 目标 item ids（空数组 = 该 provider 全部）。 */
export interface TestRunInput {
  readonly providerId: string
  readonly items: readonly string[]
  /**
   * 客户端生成的本次运行令牌（用于 `testCancel` 定位）。省略 = 不可取消；
   * 同一会话内重复的 active requestId 会被拒绝。
   */
  readonly requestId?: string
}

/** `testRun` 的返回体：永远带 providerId，即使失败也回一个可展示的 `TestRunResult`。 */
export interface TestRunOutcome {
  readonly providerId: string
  readonly result: TestRunResult
  readonly requestId?: string
}

/** `testCancel` 的返回体。 */
export interface TestCancelResult {
  readonly cancelled: boolean
}
