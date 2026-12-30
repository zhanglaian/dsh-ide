/**
 * 「settings」区域的文案。
 *
 * 键前缀 `settings.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 *
 * ★ 启动管理页已经迁进「IDE 配置」：JDTLS 与通用运行配置各是一个**节**，节标题由
 *   页面按节 label 渲染，所以这里**没有**大标题文案 —— 只有面板内部的 lede 与分组。
 */

/** 中文文案。 */
export const zh = {
  'settings.readingHostConfiguration': '正在读取 host 侧配置 …',
  'settings.remoteReady': 'Remote 尚未就绪',
  'settings.failedRead': '读取失败：{p1}',
  'settings.unexpectedError': '异常：{p1}',
  'settings.lede': '启动管理组件的生效配置（只读）—— 值来自宿主加载本组件时的 patch 行（config: 段），不是在这一页改的。',
  // 分组标题：键名保持原样（enabled / maxConcurrentRuns …），用户拿它去 patch 里搜得到。
  'settings.general.title': '通用运行配置',
  'settings.groupToggles': '开关',
  'settings.groupConcurrency': '并发与超时',
  'settings.groupLogs': '日志',
  'settings.groupPolling': '轮询',
  'settings.javaAuto': '自动（~/.dsh/dshIDE/jdtls/<版本>）',
  'settings.javaCheck': '检测 jdtls',
  'settings.jdtls.title': 'JDTLS（Java 语言服务）',
  'settings.jdtls.lede': 'JDTLS（Java 语言服务）的启用 / 路径 / 堆来自宿主配置；下载地址与 sha256 可在本页保存，安装与状态在这里查看。',
  'settings.jdtls.urlLabel': '发行包下载 URL',
  'settings.jdtls.shaLabel': 'sha256（可选，留空不校验）',
  'settings.jdtls.shaPlaceholder': '留空 = 不校验',
  'settings.jdtls.save': '保存',
  'settings.jdtls.saving': '正在保存…',
  'settings.jdtls.saved': '已保存',
  'settings.jdtls.saveFailed': '保存失败（配置被别的窗口改过？刷新后重试）',
  'settings.jdtls.saveFailedWith': '保存失败：{p1}',
  'settings.jdtls.readonly': '平台设置服务不可用：这两项只能改 profile patch 里的 config.jdtlsDownloadUrl / jdtlsSha256。',
  'settings.jdtls.install': '安装 / 更新 jdtls',
  'settings.jdtls.installing': '正在安装 jdtls…',
  'settings.jdtls.reinstall': '重新下载并覆盖已装版本',
  'settings.jdtls.skipped': '已安装，跳过下载：{p1}（勾选「重新下载并覆盖」可强制更新）',
  'settings.jdtls.status': '语言服务状态',
  'settings.jdtls.statusEmpty': '还没有工作区启动过 Java 语言服务（打开一个 .java 文件或用「检测」触发）。',
  'settings.jdtls.phase.starting': '启动中',
  'settings.jdtls.phase.indexing': '索引中',
  'settings.jdtls.phase.ready': '就绪',
  'settings.jdtls.phase.failed': '失败',
  'settings.jdtls.phase.stopped': '未启动',
  'settings.javaChecking': '正在检测…',
  'settings.javaFound': '检测到 jdtls：{p1}（java = {p2}）',
  'settings.javaNotFound': '未检测到 jdtls：{p1}。{p2}',
  // 布尔值统一显示成「是/否」：裸 true/false 对非开发者不友好。
  'settings.yes': '是',
  'settings.no': '否',
  // 数字后面的单位说明。缺了它，一个裸数字看不出是毫秒、字节还是条数。
  'settings.unit.ms': '毫秒',
  'settings.unit.bytes': '字节',
  'settings.unit.runs': '个并发',
  'settings.changeConfigurationAdd': '改配置：在加载本组件的 patch 里给 devtools-runs 行加 config: 段（开发期是仓库根的 dev.patch.yml，安装后是 profile 的 cordis.patch.yml），然后重启 dsh web。',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'settings.readingHostConfiguration': 'Reading the host configuration…',
  'settings.jdtls.title': 'JDTLS (Java language service)',
  'settings.jdtls.lede': 'JDTLS (Java language service): enablement / path / heap come from the host configuration; the download URL and sha256 can be saved here, and install status is shown here.',
  'settings.jdtls.urlLabel': 'Release archive URL',
  'settings.jdtls.shaLabel': 'sha256 (optional; empty = no verification)',
  'settings.jdtls.shaPlaceholder': 'Empty = no verification',
  'settings.jdtls.save': 'Save',
  'settings.jdtls.saving': 'Saving…',
  'settings.jdtls.saved': 'Saved',
  'settings.jdtls.saveFailed': 'Save failed (configuration changed elsewhere? refresh and retry)',
  'settings.jdtls.saveFailedWith': 'Save failed: {p1}',
  'settings.jdtls.readonly': 'The platform settings service is unavailable: edit config.jdtlsDownloadUrl / jdtlsSha256 in the profile patch instead.',
  'settings.jdtls.install': 'Install / update jdtls',
  'settings.jdtls.installing': 'Installing jdtls…',
  'settings.jdtls.reinstall': 'Re-download and overwrite the installed version',
  'settings.jdtls.skipped': 'Already installed, download skipped: {p1} (tick "Re-download and overwrite" to force an update)',
  'settings.jdtls.status': 'Language service status',
  'settings.jdtls.statusEmpty': 'No workspace has started the Java language service yet (open a .java file or press Check).',
  'settings.jdtls.phase.starting': 'starting',
  'settings.jdtls.phase.indexing': 'indexing',
  'settings.jdtls.phase.ready': 'ready',
  'settings.jdtls.phase.failed': 'failed',
  'settings.jdtls.phase.stopped': 'stopped',
  'settings.remoteReady': 'Remote is not ready',
  'settings.failedRead': 'Failed to read: {p1}',
  'settings.unexpectedError': 'Unexpected error: {p1}',
  'settings.lede': 'Effective configuration of the run-control component (read-only) — these come from the patch line that loads this component (the config: section); they are not edited here.',
  'settings.general.title': 'General run settings',
  'settings.groupToggles': 'Switches',
  'settings.groupConcurrency': 'Concurrency and timeouts',
  'settings.groupLogs': 'Logs',
  'settings.groupPolling': 'Polling',
  'settings.javaAuto': 'auto (~/.dsh/dshIDE/jdtls/<version>)',
  'settings.javaCheck': 'Check jdtls',
  'settings.javaChecking': 'Checking…',
  'settings.javaFound': 'jdtls found: {p1} (java = {p2})',
  'settings.javaNotFound': 'jdtls not found: {p1}. {p2}',
  'settings.yes': 'Yes',
  'settings.no': 'No',
  'settings.unit.ms': 'milliseconds',
  'settings.unit.bytes': 'bytes',
  'settings.unit.runs': 'concurrent runs',
  'settings.changeConfigurationAdd': 'To change the configuration, add a config: section to the devtools-runs line in the patch that loads this component (during development that is the repository-root dev.patch.yml; once installed it is the profile\'s cordis.patch.yml), then restart dsh web.',
}
