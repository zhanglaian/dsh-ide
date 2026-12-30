/**
 * **Gradle 的运行贡献**（票 37）：Gradle 任务执行策略 + 目标任务模板。
 *
 * Gradle 项目里的 Java 应用默认仍走 Java 语言插件的 `java` via（classpath 由
 * `JvmBuildPort.classpath` 给出，即本适配器的 Gradle classpath）；这里的
 * `gradle` via 是「用 Gradle 自己的任务跑」的逃生门（`bootRun` 等）。
 *
 * 命令优先用核心按工作区工具链解析出来的 `toolchainCommand`（票 09）；旧宿主
 * 不传时才退回本包的 wrapper 探测 → PATH 上的 `gradle`。任务一律从工作区根用
 * `:path:bootRun`。
 */
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  LaunchViaRegistration,
  RunFallbackArgumentsInput,
  RunTypeRegistration,
} from './contracts.js'
import type { RunContributor } from './contracts.js'
import { resolveGradleCommand } from './command.js'
import { dirToProjectPath, taskPathOf } from './project-paths.js'

/** 本包在运行贡献面的 contributor id。 */
export const GRADLE_RUN_CONTRIBUTOR_ID = 'build-gradle'

/** Gradle 执行策略 id。 */
export const GRADLE_VIA_ID = 'gradle'

/** Gradle 任务运行模板 id。 */
export const GRADLE_GOAL_RUN_TYPE_ID = 'gradle-goal'

/** 运行贡献依赖。 */
export interface GradleRunDeps {
  readonly fs: () => FsLike<unknown> | undefined
}

/** 造 Gradle 运行贡献。 */
export function createGradleRunContributions(deps: GradleRunDeps): RunContributor {
  const via: LaunchViaRegistration = {
    id: GRADLE_VIA_ID,
    label: 'Gradle',
    mode: 'spawn',
    fallbackArguments: async (input: RunFallbackArgumentsInput) => {
      // 核心已经按工作区工具链解析过（项目配置 / wrapper / 全局 / 自装目录）；
      // 只有旧宿主不传时，才退回本包自己的 wrapper → PATH 探测。
      const command =
        input.toolchainCommand ?? (await resolveGradleCommand({
          root: input.root,
          platform: input.platform,
          fs: deps.fs(),
        }))
      const argv = [command, '--console=plain', taskPathOf(dirToProjectPath(input.module), 'bootRun')]
      return {
        argv,
        goals: ['bootRun'],
        display: argv.join(' '),
      }
    },
  }
  const runType: RunTypeRegistration = {
    id: GRADLE_GOAL_RUN_TYPE_ID,
    label: 'Gradle task',
    via: GRADLE_VIA_ID,
    recordKind: 'gradle',
    configEditor: {
      version: 1,
      fields: [{ id: 'command' }, { id: 'port' }],
    },
  }
  return { id: GRADLE_RUN_CONTRIBUTOR_ID, runTypes: [runType], vias: [via] }
}
