/**
 * 客户端 Remote 贡献里**两个组件包都要用**的那点骨架。
 *
 * 从原来的 `client/remote.ts`（单包时代）里抽出来的 —— `git` 和 `runs`
 * 两个命名空间的描述符外壳逐字相同，只有命名空间名和包名前缀不同。
 *
 * ⚠️ 这是**纯函数 + 常量**，没有任何副作用、不 import 平台包：它会被
 * tsdown 分别内联进 `dsh-ide-git` 和 `dsh-ide-runs` 各自的
 * 客户端 bundle（平台运行时只提供 9 个种子模块，多一个裸导入就炸）。
 *
 * 三条约束决定了描述符长这样（都在 `dsh-api-gateway/lib/client.js` 里可查）：
 * 1. `validateContribution` → `requireStrictInputs` 对 **parameters / uplink /
 *    context 三处**的 codec 强制 `mode === 'strict'`，否则 `$mount` 直接抛。
 * 2. `result` 走 SRC：调用点只在 `result.mode === 'strict' && decode !== undefined`
 *    时才解，其余原样返回 `result.value`。所以 `{ mode: 'src-json' }` 就行。
 * 3. `prepareInvocation` 按 `descriptor.parameters` 的 `wire` 名装配 args，
 *    按 `descriptor.cancellation` 判断「最后一个参数是不是 AbortSignal」。
 *    这些名字必须和 host 侧 SRC 推导出的名字逐字相同 —— 即函数源码里的参数名。
 */

/**
 * 一个 strict codec 的最小实现。
 *
 * `TypertSchema` 只是 `{ parse(value): Output }`，而且客户端从不调用
 * `codec.create()` —— 这里的存在意义只是满足 `requireStrictInputs` 的
 * `mode === 'strict'` 检查。
 *
 * @param typeSymbol - 诊断用的类型符号（不参与校验）。
 * @returns 满足 strict 检查的最小 schema。
 */
export function strictCodec(typeSymbol: string): unknown {
  return {
    mode: 'strict',
    typeSymbol,
    create: () => ({ parse: (value: unknown): unknown => value }),
  }
}

/**
 * `workspaceFileScope` 这个 lookup 参数的线上形状。
 *
 * `wire` 与 `lookup` 必须和 `dsh-api-workspace-files` 注册的一致
 * （`parameter: 'workspaceFileScope'`、`wire: 'workspaceFileScopeId'`）；
 * 名字对不上时 host 侧 `assertExactArguments` 会直接拒绝。
 */
export const SCOPE_PARAMETER = {
  name: 'workspaceFileScope',
  wire: 'workspaceFileScopeId',
  source: 'lookup',
  lookup: 'workspaceFileScope',
  codec: strictCodec('@deepseek-ai/dsh-session/types#SessionId'),
} as const

/**
 * 普通 JSON 参数。
 *
 * @param owner - 贡献它的包名（只进 codec 的类型符号，方便排查）。
 * @param name - 线上参数名，必须和 host 侧函数源码里的参数名逐字相同。
 * @param endpoint - `namespace/method`，只进诊断字符串。
 * @returns 描述符 parameters 里的一项。
 */
export function jsonParameter(owner: string, name: string, endpoint: string): unknown {
  return {
    name,
    wire: name,
    source: 'json',
    codec: strictCodec(`${owner}#${endpoint}:${name}`),
  }
}

/**
 * 某个命名空间下每个方法的共同外壳。
 *
 * @param owner - 贡献它的包名；同时是描述符 id 的前缀。
 * @param namespace - Remote 命名空间（= host 侧服务键）。
 * @param method - 方法名。
 * @param extra - 该方法的 parameters / cancellation / mode 等。
 * @returns 可直接塞进 `descriptors` 数组的描述符。
 */
export function methodDescriptor(
  owner: string,
  namespace: string,
  method: string,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: `${owner}#${namespace}/${method}`,
    service: namespace,
    namespace,
    method,
    invocation: { kind: 'direct' },
    result: { mode: 'src-json' },
    ...extra,
  }
}

/**
 * 开发面板一页的**可见性快照**（插件级注册 ↔ 会话级检测的连接点）。
 *
 * 为什么需要这一层：面板页注册在插件级（槽账本一份），而"这个工作区是不是
 * Maven / Gradle 工程"是会话级事实。要让非该工程类型的会话里不显示图标，只能由
 * 各包在检测结果变化时**动态注册/注销**那一页；这个可订阅的布尔快照就是两边
 * 的连接点（写侧监听会话，页注册的 effect 订阅它）。
 *
 * 默认可见：检测是异步的（一次文件探测）。默认隐藏会让工程在检测回来之前没有
 * 图标，而面板壳"记住上次那一页"的逻辑会先落到第一页、检测回来再跳回来 ——
 * 比短暂多一个图标更难受。非该类型的工程在检测（毫秒级）后图标消失。
 */
export interface PaneGate {
  /** 当前是否可见（`useSyncExternalStore` 形态的读法）。 */
  getSnapshot(): boolean
  /** 订阅变化；返回值退订（幂等）。 */
  subscribe(listener: () => void): () => void
  /** 写可见性（值没变不通知 —— 否则页列表每帧重建）。 */
  set(visible: boolean): void
}

/**
 * 造一个可见性快照。
 * @param initial - 初值（默认可见；见 {@link PaneGate} 的说明）。
 * @returns 快照。
 */
export function createPaneGate(initial = true): PaneGate {
  let visible = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => visible,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next) => {
      if (next === visible) return
      visible = next
      for (const listener of [...listeners]) listener()
    },
  }
}
