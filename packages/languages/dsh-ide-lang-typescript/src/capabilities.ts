/**
 * **TypeScript / JavaScript 的语言 id 与扩展名常量**（W7：v2-only）。
 *
 * *.js/.jsx/.mjs/.cjs* 归 `javascript`、*.ts/.tsx/.mts/.cts* 归 `typescript`。
 * 文件语言身份、扩展名与编辑器元数据由 v2 manifest 注册（`src/v2/manifest.ts`
 * 与 `dsh-pack.json`）；v1 `LanguageRegistration` / `EditorRegistration` 工厂已删除。
 *
 * 运行锚点（`want: 'typescript'`）与运行/调试 provider 保持独立注册：
 * `ctx.devtoolsRunAnchors` / `ctx.devtoolsRunDomain` / `ctx.devtoolsLanguagePlatform`。
 */

/** JavaScript 语言 id。 */
export const JAVASCRIPT_LANGUAGE_ID = 'javascript'

/** TypeScript 语言 id。 */
export const TYPESCRIPT_LANGUAGE_ID = 'typescript'

/** JS 侧扩展名（由本包认领）。 */
export const JAVASCRIPT_EXTENSIONS: readonly string[] = Object.freeze(['.js', '.jsx', '.mjs', '.cjs'])

/** TS 侧扩展名。 */
export const TYPESCRIPT_EXTENSIONS: readonly string[] = Object.freeze(['.ts', '.tsx', '.mts', '.cts'])
