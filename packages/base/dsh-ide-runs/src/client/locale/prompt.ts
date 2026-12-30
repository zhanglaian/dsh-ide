/**
 * 「prompt」区域的文案。
 *
 * 键前缀 `prompt.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'prompt.sessionServiceReady': '会话服务还没就绪（宿主可能没配模型）',
  'prompt.sessionServiceUnavailable': '当前环境拿不到会话服务',
  'prompt.sessionReadyPrompt': '会话还没准备好（拿不到 prompt 接口）',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'prompt.sessionServiceReady': 'The session service is not ready yet (the host may have no model configured)',
  'prompt.sessionServiceUnavailable': 'The session service is unavailable in this environment',
  'prompt.sessionReadyPrompt': 'The session is not ready (no prompt interface available)',
}
