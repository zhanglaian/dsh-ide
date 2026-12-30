/**
 * `@zhangzhian/dsh-ide-builtin-syntax/client` —— Cordis 客户端入口。
 *
 * Language Platform v2 的编辑器语言面：通过 `ctx.inject(['devtoolsEditorLanguages'])`
 * 等待语言平台注册表，再经公开的 `EditorLanguageRegistry` 注册面注册全部内置语言
 * 描述符与编辑器贡献。平台包缺席时 inject 回调不执行（或取不到服务）→ 安静跳过；
 * 本包不 import `dsh-ide-languages` 运行时，只按结构消费注册表窄面。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  BUILTIN_EDITOR_CONTRIBUTIONS,
  BUILTIN_LANGUAGE_DESCRIPTORS,
  registerBuiltinSyntax,
  type BuiltinSyntaxRegistry,
} from './editor-language.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-builtin-syntax'

export {
  BUILTIN_EDITOR_CONTRIBUTIONS,
  BUILTIN_LANGUAGE_DESCRIPTORS,
  registerBuiltinSyntax,
  type BuiltinSyntaxRegistry,
}

/**
 * 挂载客户端半身。
 *
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: Context): void {
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: BuiltinSyntaxRegistry
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as BuiltinSyntaxRegistry | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(
      () => registerBuiltinSyntax(registry),
      'dsh-ide-builtin-syntax: editor language contributions',
    )
  })
}
