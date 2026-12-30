/**
 * Node 运行时插件的**客户端半**（票 10 / ADR-0022）：注册项目配置分组 + 运行锚点 detector
 * （`.js/.mjs/.cjs` 的 gutter ▶ 位置）。
 *
 * ★ 0.8 Tax-02 / ADR-0024：包名改为 `runtime-node`，但项目配置分组里的
 *   `languageId: 'node'` 是**用户可见身份**（项目配置弹窗按它归组、旧项目配置里
 *   存的也是 `node`），逐字不变。这里不注册语言服务/编辑器能力——UI 侧不存在
 *   任何「Node 语言」注册。
 *
 * ★ 旧包薄壳的客户端半是这份文件**分组注册**的冻结副本（`dsh-devtools-lang-node`
 *   不跟随本包演进，下一个 minor 一起删除）；新包的 detector 注册不回填薄壳
 *   （薄壳退役前两份分组保持一致，`test/client` 断言同一份分组）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { nodeRunAnchors } from '../anchors.js'

/** 项目配置弹窗的语言分组（本地结构类型；v2-only 不再 import v1 shared）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}

/** Cordis 插件名（= 包名，0.8 起 `runtime-node`）。 */
export const name = 'dsh-ide-runtime-node'

/** 静态依赖门：客户端根必须挂好 remote 命名空间服务。 */
export const inject = ['remote']

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/** Node 在项目配置弹窗里的分组（`languageId: 'node'` 是旧配置存的键，逐字不变）。 */
const NODE_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'node',
  label: 'Node.js',
  toolchains: ['node'],
  env: true,
  runDefaults: true,
}

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // 运行锚点 detector（runs 客户端提供注册表；没装 runs 时动态 inject 静默不执行）。
  ctx.inject(['devtoolsRunAnchorDetectors'], (withAnchors) => {
    const registry = (withAnchors as unknown as { devtoolsRunAnchorDetectors?: RunAnchorDetectorRegistry })
      .devtoolsRunAnchorDetectors
    if (registry === undefined) return
    withAnchors.effect(
      () =>
        registry.register({
          id: 'node',
          detect: ({ file, text }) => nodeRunAnchors(file, text),
        }),
      'dsh-ide-runtime-node: run anchor detector',
    )
  })

  const ui = ctx.inject(['devtoolsProjectConfigGroups'], (scoped) => {
    scoped.effect(
      () => scoped.devtoolsProjectConfigGroups.register(NODE_PROJECT_CONFIG_GROUP),
      'dsh-devtools-runtime-node: project config group',
    )
  })
  await ui
}
