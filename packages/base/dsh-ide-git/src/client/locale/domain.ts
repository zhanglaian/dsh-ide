/**
 * 「IDE 配置」里 **Git 域**的文案。
 *
 * 键前缀 `domain.`；域名「Git」与节名「提交信息」不同，所以域头渲染「Git」、
 * 域里的节渲染「提交信息」。域的 label / description 是节声明里的 locale 键，
 * 页面按贡献方绑的 `translate` 解析。
 *
 * 同一域的多个节必须给逐字一致的域描述（登记簿运行期校验）；本包只有一节，
 * 这里把键集中放一份，收口对账（09）从这里找。
 */

/** 中文文案。 */
export const zh = {
  'domain.git': 'Git',
  'domain.git.description': '提交信息、Git 路径与只读配置。',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'domain.git': 'Git',
  'domain.git.description': 'Commit messages, Git path, and read-only configuration.',
}
