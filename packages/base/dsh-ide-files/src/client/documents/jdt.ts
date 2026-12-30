/**
 * `jdt:` 文档提供者 —— JDK / Maven 依赖里的**类源码**（旧「类文件例外」）。
 *
 * 认领与标题在这里；正文装配（v2 文档端点：jdtls 的 `java/classFileContents`、
 * 缺源码下载、空态）在 `view/ClassSourceViewer.tsx`。
 *
 * **编辑器需要的判据也在这里**：`navigation` 能力位告诉通用编辑器「这份文档还能
 * 继续 Ctrl+点击 / 跳声明 / 查引用」，具体怎么打端点是编辑器文档通道（
 * `language-service`）的事。别把 `jdt://` 的解析搬进注册表或编辑器：
 * `editor/class-source.ts` 是这一个提供者的 URI 解析器（与宿主
 * `host/document-endpoint.ts` / `lang-java` 的 `class-file.ts` 同规则），
 * 注册表只做 scheme 分派。`languageId` 让文档内悬停 / 位置请求路由到 Java 语言服务。
 */
import { baseName } from '../../contract.js'
import { classSourceLabel, classSourceOf } from '../editor/class-source.js'
import type { DocumentProvider } from './registry.js'

/** `jdt://` 文档的提供者（`readOnly` 恒 true：类文件源码没有可写回的地方）。 */
export const jdtDocument: DocumentProvider = {
  id: 'jdt',
  scheme: 'jdt',
  readOnly: true,
  languageId: 'java',
  // 文档内继续 Ctrl+点击 / Ctrl+B / 引用：v2 通用文档位置端点。
  navigation: 'language-service',

  labelOf(uri: string): string {
    const identity = classSourceOf(uri)
    // 形状对不上（不是 `.class`）时退回 URI 末段：标题难看但不是白页签。
    return identity === undefined ? baseName(uri) : classSourceLabel(identity)
  },
}
