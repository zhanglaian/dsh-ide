/**
 * **热更新动作决策**（票 10 / ADR-0002）—— 纯函数，单测覆盖五分支。
 *
 * 一次保存后的动作只有五种：
 *
 * | 动作 | 含义 |
 * |---|---|
 * | `redefine` | 就地替换类（方法体级），**进程不重启** |
 * | `restart-container` | 结构变了：spring-boot-devtools 重启 Spring 上下文（进程不退出） |
 * | `restart-process` | 只有旧 devStart 会话（它自己拥有进程）才允许：冷启动替代进程 |
 * | `not-hot-swappable` | **拒绝**：没有 devtools 且会话没有重启能力（普通运行的 attach 会话）。进程保持 |
 * | `compile-error` | 编译失败：**进程保持**，只报原因 |
 *
 * ## 票 04：普通运行实例禁止偷偷整进程重启（D9）
 *
 * 普通运行（非调试启动）的实例上，热更新是 attach 上去的能力：进程属于那条 run，
 * 会话**没有** `restart` 回调（`canRestartProcess: false`）。这时结构 / 资源变化
 * 无处可去 —— 既没有 devtools 重启容器，也不许杀进程 —— 只能给出显式的
 * `not-hot-swappable` 拒绝（带可读原因）。旧实现无论有没有重启能力都返回
 * `restart-process`，于是「保存一次、整个应用悄悄重启一次」。
 *
 * 只有旧 `devStart` 双轨路径（进程由 dev 会话自己起的）仍可能拿到
 * `restart-process`；attach 出来的会话在**任何**输入下都产不出它（单测钉死）。
 *
 * ## 策略优先级（D-B4-2）
 *
 * `jrebel > jbr > devtools > jdi`：JRebel / JBR 是高级开关（替换默认策略、互斥），
 * 能处理"结构变化"的增强重定义；devtools 负责上下文重启；JDI 只做方法体替换。
 *
 * ## 为什么单独抽出来
 *
 * 这段逻辑以前散在 `DevSession.compileAndReload` 里、和真实进程/编译强绑定，只能
 * 真机验。抽成纯函数后，"方法体不重启 / 结构走 devtools 且提示已重启 / 无 devtools
 * 且能重启才整进程重启 / 不能重启则拒绝 / 编译失败不重启"五条边界可以单测钉住；
 * 真机只验"实际生效"。
 */

/** 热更新动作。 */
export type ReloadAction = 'redefine' | 'restart-container' | 'restart-process' | 'not-hot-swappable' | 'compile-error'

/** 实际生效的重载策略。 */
export type ReloadStrategy = 'jrebel' | 'jbr' | 'devtools' | 'jdi' | 'none'

/** 决策输入。 */
export interface ReloadDecisionInput {
  /** 编译是否成功（false 时优先返回 compile-error，不看其它字段）。 */
  readonly compileOk: boolean
  /**
   * 本次变化类型：
   * - `method-bodies`：只有方法体变了（JDI 能就地替换）；
   * - `resources`：只有 yml/xml 等资源变了；
   * - `structure`：类结构/新增删除类变了（JDI 替换不了）。
   */
  readonly change: 'method-bodies' | 'resources' | 'structure'
  /** 项目 classpath 上有 spring-boot-devtools（能重启 Spring 上下文）。 */
  readonly hasDevtools: boolean
  /** 高级开关：JBR 增强重定义。 */
  readonly hasJbr: boolean
  /** 高级开关：JRebel agent。 */
  readonly hasJrebel: boolean
  /**
   * 没有 devtools 时能否冷启动替代进程。
   *
   * ★ 只有旧 `devStart` 会话会传 true（它拥有进程、手里有 `host.startRun`）。
   *   普通运行实例的 attach 会话**永远**是 false —— 它不许杀用户的进程（票 04 / D9）。
   */
  readonly canRestartProcess: boolean
  /** 失败 / 结构变化时的可读原因（进 message）。 */
  readonly reason?: string | undefined
}

/** 决策结果。 */
export interface ReloadDecision {
  readonly action: ReloadAction
  readonly strategy: ReloadStrategy
  /** 给人看的一句话（面板状态栏直接展示，必须明示「已重启」「拒绝」或「编译失败」）。 */
  readonly message: string
}

/**
 * 拒绝动作的固定前半句：说明**为什么**换不了、**该怎么办**、**进程没被杀**。
 *
 * ★ 宿主诊断统一用英文（英文界面直出也说得通；本地化在客户端按稳定 code 做）。
 * @param change - 变化类型。
 * @param reason - 附加原因（可读；没有时省略）。
 * @returns 一句面向用户的英文说明。
 */
function refusalMessage(change: 'resources' | 'structure', reason: string | undefined): string {
  const label = change === 'resources' ? 'resource' : 'structural'
  return (
    `Hot reload refused: this instance was not started in debug mode (no spring-boot-devtools), so ${label} changes cannot be applied in place. ` +
    'Rerun this instance to apply them; the process is still running (not restarted).' +
    (reason === undefined || reason === '' ? '' : ` Reason: ${reason}`)
  )
}

/**
 * 决定一次保存后怎么重载。
 *
 * @param input - 编译结果 / 变化类型 / 可用策略。
 * @returns 动作 + 策略 + 可读 message。
 */
export function decideReload(input: ReloadDecisionInput): ReloadDecision {
  if (!input.compileOk) {
    return {
      action: 'compile-error',
      strategy: 'none',
      message: `Compile failed${input.reason === undefined ? '' : `: ${input.reason}`}. The app keeps running.`,
    }
  }

  const fallbackReason = input.reason === undefined ? '' : ` (${input.reason})`

  // ① 方法体：就地替换，进程不重启。JRebel > JBR > JDI。
  if (input.change === 'method-bodies') {
    if (input.hasJrebel) {
      return { action: 'redefine', strategy: 'jrebel', message: 'JRebel is handling the class reload (no restart).' }
    }
    if (input.hasJbr) {
      return { action: 'redefine', strategy: 'jbr', message: 'Enhanced redefinition (JBR) applied — no restart.' }
    }
    return { action: 'redefine', strategy: 'jdi', message: 'Hot-reloaded classes in place — no restart.' }
  }

  // ② 资源变化：JRebel 能热重载；否则按 devtools 上下文重启 / 旧会话整进程重启 / 拒绝处理。
  if (input.change === 'resources') {
    if (input.hasJrebel) {
      return { action: 'redefine', strategy: 'jrebel', message: 'JRebel reloaded the changed resources (no restart).' }
    }
    if (input.hasDevtools) {
      return {
        action: 'restart-container',
        strategy: 'devtools',
        message: '已重启：资源变化，spring-boot-devtools 重启了 Spring 上下文（进程未退出）。',
      }
    }
    if (input.canRestartProcess) {
      return {
        action: 'restart-process',
        strategy: 'none',
        message: `已重启：资源变化，没有 devtools，已整进程重启。${fallbackReason}`.trim(),
      }
    }
    // 票 04 / D9：普通运行的 attach 会话没有重启能力 —— 明确拒绝，绝不偷偷杀进程。
    return { action: 'not-hot-swappable', strategy: 'none', message: refusalMessage('resources', input.reason) }
  }

  // ③ 结构变化：JDI 替换不了。JRebel > JBR > devtools 上下文重启 > 旧会话整进程重启 > 拒绝。
  if (input.hasJrebel) {
    return { action: 'redefine', strategy: 'jrebel', message: 'JRebel is handling the structural change (no restart).' }
  }
  if (input.hasJbr) {
    return {
      action: 'redefine',
      strategy: 'jbr',
      message: 'Enhanced redefinition (JBR) handled the structural change — no restart.',
    }
  }
  if (input.hasDevtools) {
    return {
      action: 'restart-container',
      strategy: 'devtools',
      message: '已重启：结构变化，spring-boot-devtools 重启了 Spring 上下文（进程未退出）。',
    }
  }
  if (input.canRestartProcess) {
    return {
      action: 'restart-process',
      strategy: 'none',
      message: `已重启：结构变化，没有 devtools，已整进程重启。${fallbackReason}`.trim(),
    }
  }
  // 票 04 / D9：没有 devtools、会话也不许重启进程 —— 这是**终态拒绝**，不是静默失败。
  return { action: 'not-hot-swappable', strategy: 'none', message: refusalMessage('structure', input.reason) }
}
