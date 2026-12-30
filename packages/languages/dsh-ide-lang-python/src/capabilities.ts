/**
 * **Python 语言身份常量 + gutter 运行锚点**（W7：v1 语言注册面移除）。
 *
 * Language Platform v2 下：
 *
 * - 语言身份 / 编辑器贡献由 `src/v2/manifest.ts`（宿主）与
 *   `src/client/editor-language.ts`（客户端）贡献，分别经
 *   `ctx.devtoolsLanguagePlatform` 与 `ctx.devtoolsEditorLanguages` 注册；
 * - 编辑器的补全/导航/诊断等入口由 v2 feature 解析与编辑器消费方提供，不再有
 *   v1 的 `EditorRegistration` 能力位；
 * - gutter ▶ 仍是独立注册面：`ctx.devtoolsRunAnchors.register(createPythonRunAnchor())`
 *   （`want: 'python'`，只认 `.py`；`.pyi` 是类型桩不给 ▶）。
 *
 * 本文件只保留语言常量与 v2 / runs 仍在消费的锚点工厂。
 */
import type { RunAnchorRegistration } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { materializePythonAnchor } from './run.js'

/** Python 语言 id（LSP didOpen 的线上 id 与之一致，不需要 languageIdMap）。 */
export const PYTHON_LANGUAGE_ID = 'python'

/** Python 源文件扩展名（`.pyi` 是类型桩，同样交给 pyright）。 */
export const PYTHON_EXTENSIONS: readonly string[] = Object.freeze(['.py', '.pyi'])

/**
 * 造 Python 的 gutter 运行锚点（`want: 'python'`；ADR-0024 第 8 条）。
 *
 * 登记在独立注册面 `ctx.devtoolsRunAnchors`；`want` / `matches` 的语义逐字不变
 * （只认 `.py`，`.pyi` 是类型桩不给 ▶）。
 *
 * @returns 可以直接交给 `ctx.devtoolsRunAnchors.register` 的锚点 provider。
 */
export function createPythonRunAnchor(): RunAnchorRegistration {
  return {
    id: PYTHON_LANGUAGE_ID,
    want: 'python',
    matches: (file: string) => file.toLowerCase().endsWith('.py'),
    materialize: async (input) => materializePythonAnchor(input),
  }
}
