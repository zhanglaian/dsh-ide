/**
 * `dsh-ide-files` 组件的配置。
 *
 * 手写 interface + `z<FilesConfig>` —— DSH 里函数入口插件的标准写法
 * （schemastery 没有 `z.infer`，`z<T>` 就是 `Schema<T, T>`）。
 *
 * ⚠️ 每个组件包**只认自己那一段**配置：loader 是把**这一行**的 `config:`
 * 段喂给这一行的 `Config` 校验的，跨包共享配置没有意义。
 */
import z from '@deepseek-ai/schemastery'
import type { FilesCaps } from './contract.js'

/** 生效配置 = 客户端要的那部分 + 只有宿主关心的那部分。 */
export interface FilesConfig extends FilesCaps {
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  /** ★ 官方出文件树就关这个。 */
  readonly panel: boolean
  /** 是否启用编辑器选区 Inline Assistant。 */
  readonly inlineAssistEnabled: boolean
  /**
   * Inline Assistant 显式指定的模型路由（设置层）。
   *
   * 留空 / 只填一半视为未配，按「设置 → 当前会话 → 部署默认」回退到会话模型。
   * 第一版不提供用户设置页，只支持 loader 配置。
   */
  readonly inlineAssistProvider: string
  readonly inlineAssistModel: string
  readonly inlineAssistReasoningEffort: string
}

export const Config: z<FilesConfig> = z.object({
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
  enabled: z.boolean().default(true),
  panel: z.boolean().default(true),
  /*
   * ── 下面这几个是**对着 VSCode 的 `files.*` / `editor.*` 抄的**语义：
   *
   *    - `maxEditableBytes` 5 MiB：超过之后 CodeMirror 的语法树和
   *      撤销栈会把标签页拖死，VSCode 自己也有类似的软上限。
   *    - `pageBytes` 128 KiB：分页预览一页的大小。太小会翻到手酸，
   *      太大一页的 JSON.parse 会卡。
   *    - `previewMode: 'auto'`：文本进编辑器、图片/媒体进预览 —— 这是
   *      VSCode 的默认行为（它按 `workbench.editorAssociations` 判）。
   */
  maxEditableBytes: z.number().default(5 * 1024 * 1024),
  pageBytes: z.number().default(128 * 1024),
  uploadMaxBytes: z.number().default(512 * 1024 * 1024),
  htmlPreview: z.boolean().default(true),
  wordWrap: z.boolean().default(true),
  previewMode: z.union(['auto', 'editor', 'preview']).default('auto'),
  inlineAssistEnabled: z.boolean().default(true),
  inlineAssistProvider: z.string().default(''),
  inlineAssistModel: z.string().default(''),
  inlineAssistReasoningEffort: z.string().default(''),
})
