/**
 * 「panel」区域的文案。
 *
 * 键前缀 `panel.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这里只剩**跨面板的通用文案**（连接状态、运行配置空状态里的「AI 帮我配」）。
 *    旧 v2 的「可启动 / 发现 / 建议 / 诊断」那一大套已随扫描器退役删除
 *    （ADR-0001）—— 不要再往这里加扫描相关的键。
 */

/** 中文文案。 */
export const zh = {
  'panel.clientConnectedHost': '客户端还没连上宿主',
  'panel.findLaunchables': 'AI 帮我配',
  'panel.letAiRead': '让 AI 读一遍项目里的启动脚本，挑出开发时要起的那一套，写成运行配置',
  'panel.promptWasSent': '已把提示词发到当前会话（正在忙就排队）。AI 写好后运行配置会自动出现。',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'panel.clientConnectedHost': 'The client is not connected to the host yet',
  'panel.findLaunchables': 'Let the AI configure it',
  'panel.letAiRead':
    'Let the AI read the project\'s start scripts, pick the set to run during development, and write it as run configurations',
  'panel.promptWasSent':
    'The prompt was sent to the current session (queued if busy). The run configurations appear once the AI is done.',
}
