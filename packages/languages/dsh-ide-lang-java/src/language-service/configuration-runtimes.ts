/**
 * **`java.configuration.runtimes` 的形状**（jdtls settings 事实）。
 *
 * 票 05 / spec §5.5：这份事实**只**由选中的那一件 JDK 产物生成：
 *
 * - 自动模式：托管 JDK（`<runtimes>/jdk/<pin>`）—— 本机系统里装了哪些 JDK 不再参与；
 * - 手动模式：用户填的 JDK（`<serviceId>.jdk.path`）—— 版本读得到就带、读不到空着，
 *   **不做门槛**。
 *
 * 曾经这里喂的是「扫系统 JDK」的结果（`discoverJdkRuntimes`，`15664a9` 引入）；
 * 本票把系统发现从启动与设置路径整体删除（`discoverJdkRuntimes` /
 * `pickJdkRuntimeForJdtls` / `jdtlsMinimumJavaMajor` 的门槛语义退役），只留这张
 * 形状转换 + `javaMajorOf` / `javaVersionOfHome` 两个只读版本工具。
 */

/** 生成 `java.configuration.runtimes` 需要的最小 JDK 事实。 */
export interface JdkRuntime {
  /** JDK home（无尾斜杠）。 */
  readonly path: string
  /** 主版本（读不到 `release` 时 undefined）。 */
  readonly major?: number
  /** 完整版本（信息展示用；形状转换不读它）。 */
  readonly version?: string
}

/**
 * 转成 jdtls 的 `java.configuration.runtimes` 形状。
 *
 * `name` 用 Eclipse 执行环境写法：Java 8 是 `JavaSE-1.8`，其余 `JavaSE-<n>`。
 *
 * @param runtimes - 选中的 JDK（自动 / 手动模式都只传一件）。
 * @param defaultPath - 默认运行时的路径（跑 jdtls 的那一个 JDK）。
 * @returns 配置数组（版本未知的条目跳过 —— 没有 `name` 就没法下发）。
 */
export function configurationRuntimesOf(
  runtimes: readonly JdkRuntime[],
  defaultPath?: string | undefined,
): readonly { readonly name: string; readonly path: string; readonly default?: true }[] {
  const wanted = defaultPath === undefined ? undefined : defaultPath.replace(/[/\\]+$/u, '')
  return runtimes.flatMap((runtime) => {
    if (runtime.major === undefined) return []
    const path = runtime.path.replace(/[/\\]+$/u, '')
    const name = runtime.major === 8 ? 'JavaSE-1.8' : `JavaSE-${String(runtime.major)}`
    return [
      {
        name,
        path,
        ...(wanted !== undefined && path === wanted ? { default: true as const } : {}),
      },
    ]
  })
}
