/**
 * 「域」的文案：左侧导航的域标题 + 域头的一句说明。
 *
 * 键前缀 `domain.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 域描述是**跨包契约**：同一个域由多个包声明时，`id` / `order` / `label` /
 *    `description` 必须逐字一致（共享登记簿在注册时校验）。本包只声明其中两个域：
 *    - `domain.java`：与票 03 / workbench / lang-java / build-maven / build-gradle
 *      的声明逐字一致；**文案字面量也必须与 workbench 字典相同**（页面实际显示
 *      的是 catalog 里排最前的节 —— JDK 来自 workbench —— 的字典；根守卫
 *      `test/ide-config.test.mjs` 会逐语言对账两份字面量，防跨包文案漂移）；
 *    - `domain.run`：「运行」工具域只有本包声明。
 */
export const zh = {
  'domain.java': 'Java',
  // 域说明要写明「只显示已安装组件」：半截域不是坏了，缺的组件只是没装。
  'domain.java.description': 'JDK、Maven / Gradle 与 Java 语言服务（只显示已安装的组件）。',
  'domain.run': '运行',
  'domain.run.description': '通用运行配置（只读）：并发、超时、日志与轮询。',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'domain.java': 'Java',
  'domain.java.description':
    'JDK, Maven / Gradle and the Java language service (only installed components are shown).',
  'domain.run': 'Run',
  'domain.run.description': 'General run settings (read-only): concurrency, timeouts, logs and polling.',
}
