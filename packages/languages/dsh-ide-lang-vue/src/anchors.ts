/**
 * Vue 项目的运行锚点（gutter ▶）：Vue 项目的 `package.json` dev 脚本行。
 *
 * ## 为什么是 Vue 插件的事
 *
 * “这个项目是不是 Vue、哪个脚本起 dev server、点下去要不要走 `vue-dev`（浏览器
 * 调试目标）”是框架 / 语言知识。以前基础包的共享扫描器根据 `vue` 依赖猜，Vue
 * 插件没装也会出 `want: 'vue'` 的 ▶；现在由本插件客户端注册 detector 提供，
 * 宿主侧仍由 `createVueRunAnchor` 按 `want: 'vue'` materialize。
 *
 * detector 只返回 Vue dev 脚本的锚点；其它脚本行（build / preview / test…）由
 * runs 客户端内置的 `npm-script` detector 提供。两者同 line 时后注册的本 detector
 * 覆盖内置项（见 shared 的 `RunAnchorDetectorRegistry` 合并规则）。
 */
import { packageScriptAnchors } from '@zhangzhian/dsh-ide-shared/anchors'
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'

/** Vue 项目的 dev 脚本名（`vue-dev` 模板能接的那些）。 */
function isVueDevScript(name: string): boolean {
  return name === 'dev' || name === 'serve' || name === 'start' || name.startsWith('dev:')
}

/**
 * package.json 是不是 Vue SFC 项目（看依赖，不猜脚本内容）。
 *
 * 只认 `vue` / `@vitejs/plugin-vue`：`vite` 单独出现可能是 React/其它框架，
 * 那些项目继续走内置 `npm-script`（只有运行，没有浏览器调试）。
 */
function isVueProject(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return false
    const record = parsed as {
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    const deps = { ...(record.dependencies ?? {}), ...(record.devDependencies ?? {}) }
    return 'vue' in deps || '@vitejs/plugin-vue' in deps
  } catch {
    return false
  }
}

/**
 * Vue 项目的运行锚点（只返回 Vue dev 脚本行；非 Vue 项目 / 其它脚本为空）。
 * @param file - 工作区相对文件路径。
 * @param text - 文件内容。
 * @returns 锚点（`kind: 'vue'`）。
 */
export function vueRunAnchors(file: string, text: string): RunAnchorMark[] {
  if (file.replace(/^.*[/\\]/u, '').toLowerCase() !== 'package.json') return []
  if (!isVueProject(text)) return []
  return packageScriptAnchors(file, text)
    .filter((anchor) => isVueDevScript(anchor.script))
    .map((anchor) => ({
      line: anchor.line,
      kind: 'vue',
      script: anchor.script,
      label: `Vue '${anchor.script}'`,
      primary: anchor.primary,
    }))
}
