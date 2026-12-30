/**
 * `@zhangzhian/dsh-ide-languages/client` —— Cordis 客户端入口。
 *
 * 只做 boot 接线：构造一个 `EditorLanguageRegistry` 并通过 `ctx.provide` 暴露给
 * 文件编辑器等消费方（`ctx.devtoolsEditorLanguages`）；`ctx.effect` 回收 provide，
 * 插件卸载即撤销。注册表本身是纯 TS，入口在 import 时没有顶层副作用，也不读取
 * window / document（浏览器 wrapper 由 tsdown 在构建期加上）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { EditorLanguageRegistry } from './registry.js'

export const name = 'dsh-ide-languages'

export { EditorLanguageRegistry }
export type {
  EditorFileResolution,
  EditorSyntaxState,
  SnippetCompletionMetadata,
  SnippetDefinitionLike,
} from './registry.js'
export * from './snippets.js'

// 消费方（编辑器外壳、语言包客户端模块）通过契约类型读写注册表；类型仅编译期存在。
export type {
  DshPackManifest,
  EditorEditingMetadata,
  EditorLanguageContribution,
  EditorStructureContribution,
  EditorSyntaxSupport,
  EmbeddedLanguageContribution,
  LanguageId,
  ManifestReconciliation,
} from '@zhangzhian/dsh-ide-shared/language-v2'

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsEditorLanguages: EditorLanguageRegistry
  }
}

/**
 * Cordis 插件体：提供客户端编辑器语言注册表。
 *
 * @param ctx - 插件自己的 scope；`provide` 的 disposer 交给 `ctx.effect` 回收。
 */
export function apply(ctx: Context): void {
  const registry = new EditorLanguageRegistry()
  ctx.effect(() => ctx.provide('devtoolsEditorLanguages', registry), 'dsh-ide-languages: editor languages')
}
