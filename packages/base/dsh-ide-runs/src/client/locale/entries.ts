/**
 * 票 02 新增的**入口文案**：服务窗口的 运行/调试/重跑 与全局快捷键。
 *
 * 键前缀 `svc.`（服务窗口工具条动作）和 `shortcut.`（快捷键引用里的命令名 +
 * 无选中时的提示）。放在独立的文件里而不是塞进 `rc.ts`：`rc.*` 是运行配置面板的
 * 词，服务窗口和快捷键是另外两块界面，混在一起删改时容易看花眼。
 *
 * ⚠️ 加键之后要同步 `ja/es/fr/de/ru/pt` 六份字典（`locale/index.ts` 那条
 *    「键集必须完全相等」的断言是编译期强制的）。
 */

/** 中文文案。 */
export const zh = {
  // ── 服务窗口工具条（票 02）─────────────────────────────────────
  'svc.act.run': '运行（按这条实例的运行配置再启动一次）',
  'svc.act.debug': '调试（JDWP 挂起启动 + 自动附加）',
  'svc.act.rerun': '重跑（先停当前实例，再按配置启动）',
  'svc.act.noConfig': '这条实例不是由运行配置启动的，没有可重跑的配置（只能停止）',
  'svc.act.configMissing': '这条实例的运行配置已被删除或不可用，无法重跑（只能停止）',
  'svc.act.mavenStopOnly': 'Maven 执行只能停止：它没有运行配置，不能运行或调试',
  'svc.act.gradleStopOnly': 'Gradle 执行只能停止：它没有运行配置，不能运行或调试',
  // 票 05：Maven 来源的实例经 Maven 工具动作重跑（精确复现同一次 execution）。
  'svc.act.mavenRerun': '重跑（按这条 Maven 实例原来的模块 / goal / profile 再执行一次）',
  'svc.act.mavenRerunUnavailable': '无法重跑：Maven 工具动作未注册（加载 Java 插件后才能从服务窗口重跑 Maven）',
  // 票 05：Gradle 与 Maven 同构（按这条实例原来的 project + tasks 再执行一次）。
  'svc.act.gradleRerun': '重跑（按这条 Gradle 实例原来的项目 / 任务再执行一次）',
  'svc.act.gradleRerunUnavailable': '无法重跑：Gradle 工具动作未注册（加载 Gradle 插件后才能从服务窗口重跑 Gradle）',
  // 票 09 收口：重跑已启动新进程，但热更新没能对新实例重新 attach（进程仍在跑）。
  'svc.act.reattachFailed': '已重跑，但热更新没能重新挂上：{p1}',
  // 票 03：会话工具栏的热更新开关。三态来自运行记录的 dev 快照；不可点时必须说明原因。
  'svc.act.devNoInstance': '没有正在运行的实例，热更新无处可挂',
  'svc.act.devNotRunning': '这条实例没有在运行（还没起进程或正在退出），热更新无处可挂',
  'svc.act.devFailedNoReason': '宿主没有给出失败原因',
  // ── 全局快捷键（票 02）─────────────────────────────────────────
  'shortcut.run': '运行选中的运行配置（Shift+F10）',
  'shortcut.debug': '调试选中的运行配置（Shift+F9）',
  'shortcut.noSelection': '先在「运行」页选中一条运行配置，再按 Shift+F10 / Shift+F9',
  'shortcut.launchFailed': '启动失败：{p1}',
  // ── 票 04：运行实例来源（ADR-0006；旧记录没有 origin → unknown）──────
  'origin.gutter': '编辑器 gutter',
  'origin.run-config': '运行页',
  'origin.services': '服务窗口',
  'origin.maven': 'Maven 工具窗',
  'origin.gradle': 'Gradle 工具窗',
  'origin.ai': 'AI',
  'origin.unknown': '未知来源',
  /** 工具提示里的「来源：…」。 */
  'svc.origin': '来源',
  /** 启动失败的错误标记 / 提示。 */
  'svc.launchFailed': '启动失败：{p1}',
  // 票 21：运行失败提示里的深链动作。
  // ── 票 04：运行页头部的运行条 ─────────────────────────────────
  'bar.run': '运行',
  'bar.debug': '调试',
  'bar.toolchain': '解析后的工具链',
  'bar.noConfig': '未选择运行配置',
} as const

/** 英文文案；键集必须与 {@link zh} 完全相等。 */
export const en: Record<keyof typeof zh, string> = {
  'svc.act.run': 'Run (start the instance’s run configuration again)',
  'svc.act.debug': 'Debug (suspended JDWP start with automatic attach)',
  'svc.act.rerun': 'Rerun (stop this instance, then start its configuration)',
  'svc.act.noConfig': 'This instance was not started from a run configuration, so there is nothing to rerun (stop only)',
  'svc.act.configMissing': 'The run configuration for this instance was deleted or is unavailable, so it cannot be rerun (stop only)',
  'svc.act.mavenStopOnly': 'Maven executions can only be stopped: they have no run configuration to run or debug',
  'svc.act.gradleStopOnly': 'Gradle executions can only be stopped: they have no run configuration to run or debug',
  'svc.act.mavenRerun': 'Rerun (execute this Maven instance’s original module / goals / profiles again)',
  'svc.act.mavenRerunUnavailable': 'Cannot rerun: the Maven tool action is not registered (load the Java plugin to rerun Maven from the Services pane)',
  'svc.act.gradleRerun': 'Rerun (execute this Gradle instance’s original project / tasks again)',
  'svc.act.gradleRerunUnavailable': 'Cannot rerun: the Gradle tool action is not registered (load the Gradle plugin to rerun Gradle from the Services pane)',
  'svc.act.reattachFailed': 'Reran, but hot reload could not be attached again: {p1}',
  'svc.act.devNoInstance': 'No running instance, so hot reload has nothing to attach to',
  'svc.act.devNotRunning': 'This instance is not running (no process yet or it is exiting), so hot reload has nothing to attach to',
  'svc.act.devFailedNoReason': 'The host did not report a failure reason',
  'shortcut.run': 'Run the selected run configuration (Shift+F10)',
  'shortcut.debug': 'Debug the selected run configuration (Shift+F9)',
  'shortcut.noSelection': 'Select a run configuration on the Run page first, then press Shift+F10 / Shift+F9',
  'shortcut.launchFailed': 'Launch failed: {p1}',
  'origin.gutter': 'Editor gutter',
  'origin.run-config': 'Run page',
  'origin.services': 'Services window',
  'origin.maven': 'Maven tool window',
  'origin.gradle': 'Gradle tool window',
  'origin.ai': 'AI',
  'origin.unknown': 'Unknown source',
  'svc.origin': 'Source',
  'svc.launchFailed': 'Launch failed: {p1}',
  'bar.run': 'Run',
  'bar.debug': 'Debug',
  'bar.toolchain': 'Resolved toolchain',
  'bar.noConfig': 'No run configuration selected',
}
