/**
 * 工作台的中英文案。
 *
 * 键位联合来自 `zh`（`FilesLocaleKey` 同款做法）：写错一个键名是**编译错误**，
 * 而不是界面上冒出一个 `wb.tabs.terminal`。
 *
 * ⚠️ 不要在模块顶层把 `t()` 的结果存进常量 —— 那样切语言不会更新。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
// 宿主 0.2.2 起内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，
// 由生成脚本写入）。这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-workbench'

/** 全部中文文案。 */
export const zh = {
  // ── 开关入口 ──────────────────────────────────────────────────
  'toggle.open': '打开工作台',
  'toggle.close': '收起工作台',

  // ── 面板 ──────────────────────────────────────────────────────
  'panel.tabs': '工作台页签',
  'panel.resize': '拖动调整高度（双击复位）',

  // ── 页签 ──────────────────────────────────────────────────────
  'tab.terminal': '终端',
  // ── 票 06：Maven 内置下载 + 工具链候选 ──
  'tab.output': '输出',
  'tab.terminal.new': '新建终端',
  'tab.new': '新建页签',
  'tab.close': '关闭页签',
  'tab.menu.terminal': '终端',
  'tab.menu.panes': '面板',
  'panel.close': '关闭工作台',
  'panel.termList.show': '展开终端列表',
  'panel.termList.hide': '收起终端列表',
  'panel.maximize': '全屏',
  'terminal.list.resize': '拖动调整终端列表宽度（双击复位）',
  'panel.restore': '还原',

  // ── 终端 ──────────────────────────────────────────────────────
  'terminal.missing': '这个环境没有终端服务',
  'terminal.missing.hint': '宿主没有挂载 `dsh-api-terminal-controller`。工作台的其他页签仍然可用。',
  'terminal.loading': '正在准备终端…',
  'terminal.creating': '正在创建终端进程…',
  'terminal.connecting': '正在连接…',
  'terminal.connected': '已连接',
  'terminal.disconnected': '连接已断开',
  'terminal.closing': '正在关闭…',
  'terminal.closed': '已关闭',
  'terminal.failed': '终端起不来',
  'terminal.readonly': '只读（点「重连」恢复输入）',
  'terminal.retry': '重试',
  'terminal.reconnect': '重连',
  'terminal.shell': '选择 shell',

  // ── 输出 ──────────────────────────────────────────────────────
  'output.empty': '还没有输出',
  'output.clear': '清空',
  'output.copy': '复制全部',
  'output.copied': '已复制',
  'output.filter': '过滤…',
  'output.count': '{count} 条',

  // ── 底部工具窗容器（票 04；pass3 票 01 删除窗口头/底栏后不再有专属文案）──

  // ── 诊断 ──────────────────────────────────────────────────────

  // ── 开发面板（右栏唯一入口）─────────────────────────────────────
  'panel.tab': 'IDE',
  'panel.rail': '开发面板工具',
  'panel.empty': '还没有可用的开发工具',
  'tasks.center': '后台任务',
  'tasks.centerRunning': '后台任务（{p1} 个进行中）',
  'tasks.centerFailed': '后台任务（{p1} 个失败）',
  'tasks.progress': '{p1} 的进度',
  'tasks.idle': '暂无后台任务',
  'tasks.runningCount': '{p1} 个进行中',
  'tasks.failedCount': '{p1} 个失败',
  'tasks.clearFinished': '清除已完成',
  'tasks.empty': '暂无后台任务',
  'tasks.sectionRunning': '进行中',
  'tasks.sectionFinished': '最近完成',
  'tasks.dismiss': '移除这条任务',
  'tasks.age.now': '刚刚',
  'tasks.age.seconds': '{p1} 秒前',
  'tasks.age.minutes': '{p1} 分钟前',
  'tasks.age.hours': '{p1} 小时前',
  'tasks.stop': '停止',
  'tasks.cancel': '取消',
  'tasks.retry': '重试',
  'tasks.open': '打开',
  'tasks.stopping': '正在停止…',
  'tasks.stopFailed': '停止失败，请重试',
  'tasks.run.queued': '排队中 #{p1}',
  'tasks.run.starting': '正在启动…',
  'tasks.run.stopping': '正在停止…',
  'tasks.run.building': '正在构建…',
  'tasks.run.running': '正在运行…',
  'tasks.run.started': '已启动',
  'tasks.run.finished': '已完成',
  'tasks.run.failed': '启动失败',
  'tasks.run.cancelled': '已停止',
  'tasks.maven': '下载 Maven',
  'tasks.maven.downloading': '正在下载 Maven {p1}…',
  'tasks.maven.done': 'Maven {p1} 已安装',
  'tasks.maven.failed': 'Maven 下载失败',
  'tasks.maven.cancelled': '已取消 Maven 下载',
  'tasks.hide': '隐藏后台任务',
  'tasks.hideRunning': '隐藏后台任务（{p1} 个进行中）',
  'tasks.minimize': '最小化后台任务',


  // ── 项目配置弹窗（票 07）───────────────────────────────────
  'projectConfig.menu': '项目配置',
  'projectConfig.title': '项目配置',
  'projectConfig.openEnvironmentSettings': '管理全局 IDE 配置',
  'projectConfig.loading': '正在读取项目配置…',
  'projectConfig.groups': '项目配置分组',
  'projectConfig.group.toolchain': '运行环境',
  'projectConfig.group.env': '环境变量',
  'projectConfig.group.run': '运行默认',
  'projectConfig.group.language': '语言服务',
  'projectConfig.toolchainHint': '留空 = 用全局设置 / 环境变量；路径是本机配置，不写进仓库。',
  'projectConfig.envHint': 'KEY=value，一行一个；注入运行、构建与开发编译，不覆盖已经解析出的工具链。',
  'projectConfig.run.cwd': '默认工作目录（相对工作区，留空 = 根）',
  'projectConfig.run.jvmArgs': '默认 JVM 参数（一行一个，直接 java 启动时生效）',
  'projectConfig.run.programArgs': '默认程序参数（一行一个）',
  'projectConfig.run.port': '默认端口策略',
  'projectConfig.run.portAuto': '自动识别',
  'projectConfig.run.portOff': '不探测',
  'projectConfig.run.portExpected': '预计端口',
  'projectConfig.cancel': '取消',
  'projectConfig.apply': '应用',
  'projectConfig.ok': '确定',
  'projectConfig.saved': '已保存',
  'projectConfig.dirty': '有未保存的改动',
  'projectConfig.resolved': '当前解析：{p1}',
  'projectConfig.diagnostics': '项目配置诊断：{p1}',
  'projectConfig.noToolchain': '当前没有语言插件声明工具链字段。装上 Java 语言插件后，这里会出现 JDK / Maven。',
  'projectConfig.noLanguage': '没有语言插件声明项目配置分组；通用段（环境变量 / 运行默认）仍然可用。',
  'projectConfig.language.toolchains': '工具链：{p1}',
  'projectConfig.language.env': '支持项目级环境变量',
  'projectConfig.language.runDefaults': '支持项目级运行默认值',
  'projectConfig.noSession': '这个工作区还没有会话，读不到项目配置。先在它里面新建一个会话再试。',

  'projectConfig.close': '关闭',
  'projectConfig.discardConfirm': '有未保存的改动。关闭会丢弃这些改动。',
  'projectConfig.keepEditing': '继续编辑',
  'projectConfig.discard': '放弃改动',
  'projectConfig.busyClose': '正在保存，完成之后才能关闭。',
  'projectConfig.toolchain.unset': '未配置',
  'projectConfig.scopeBadge': '仅此工作区',
  'projectConfig.runtime.description': '为当前项目选择 JDK、构建工具和运行时。未覆盖的项继承全局 IDE 配置；两边都没有可用配置时，相关任务不会启动。',
  'projectConfig.env.description': '只作用于当前项目的 KEY=value 变量，会叠加到运行、构建和开发编译；同名的运行配置变量优先级更高。',
  'projectConfig.runtime.section.java': '编译、构建和运行 Java 项目。项目自带 Maven / Gradle wrapper 时优先使用它。',
  'projectConfig.runtime.section.typescript': '运行 TypeScript / JavaScript，并为项目选择 Node.js 运行时。',
  'projectConfig.runtime.section.python': '运行 Python 任务与使用虚拟环境。',
  'projectConfig.runtime.section.other': '当前项目可用的其他运行工具。',
  'projectConfig.scopeHint': '未覆盖项继承全局 IDE 配置',
  'projectConfig.issuesTitle': '还需要处理这些问题',
  'projectConfig.toolchain.section': '工具链',
  'projectConfig.toolchain.role.jdk': '运行与编译 Java',
  'projectConfig.toolchain.role.maven': '构建 Maven 项目',
  'projectConfig.toolchain.role.gradle': '构建 Gradle 项目',
  'projectConfig.toolchain.role.node': '运行 TypeScript / JavaScript',
  'projectConfig.toolchain.role.python': '运行 Python',
  'projectConfig.toolchain.pending': '待保存',
  'projectConfig.toolchain.pendingRemoval': '待清除覆盖',
  'projectConfig.toolchain.overridePlaceholder': '输入 {p1} 的路径或命令',
  'projectConfig.toolchain.missingHint': '运行需要 {p1} 的任务前，请先完成配置。',
  'projectConfig.toolchain.missingGlobalHint': '项目没有覆盖 {p1}，全局默认也无法解析为可用工具。',
  'projectConfig.toolchain.workspaceHint': '由项目文件提供，无需填写；显式覆盖会优先于它。',
  'projectConfig.toolchain.invalidHint': '{p1} 的项目配置无效，相关任务将无法启动。请修正路径或清除覆盖。',
  'projectConfig.source.project': '项目覆盖',
  'projectConfig.source.inherited': '继承全局',
  'projectConfig.source.workspace': '项目自带',
  'projectConfig.source.missing': '未配置',
  'projectConfig.source.invalid': '项目配置无效',
  'projectConfig.action.override': '覆盖…',
  'projectConfig.action.change': '更改',
  'projectConfig.action.done': '完成',
  'projectConfig.action.setProject': '设置项目路径',
  'projectConfig.action.clearOverride': '清除覆盖',
  'projectConfig.action.undoClear': '撤销清除',
  'projectConfig.action.cancel': '取消编辑',
  'projectConfig.action.configureGlobal': '去全局配置',
  'projectConfig.toolchain.configured': '当前路径：{p1}',
  'projectConfig.toolchain.pathPlaceholder': '/path/to/toolchain',
  'projectConfig.toolchain.browse': '浏览…',
  'projectConfig.toolchain.browseUnavailable': '当前环境没有目录选择器；直接粘贴绝对路径即可。',
  'path.chooseDirectory': '选择目录',
  'path.pickFailed': '选择目录失败：{p1}',
  'projectConfig.toolchain.downloadNeedsSession': '「下载 Maven」需要一个会话；请在工作区的会话里打开项目配置。',
  'projectConfig.env.add': '新增变量',
  'projectConfig.env.key': '变量名',
  'projectConfig.env.value': '值',
  'projectConfig.env.remove': '删除变量',
  'projectConfig.env.empty': '还没有项目级环境变量。',
  'projectConfig.toolchain.downloadMaven': '下载 Maven',
  'projectConfig.toolchain.downloadingMaven': '正在下载 Maven {p1}…',
  'projectConfig.toolchain.cancelDownload': '取消下载',
  'projectConfig.toolchain.mavenDownloaded': 'Maven {p1} 已装好：{p2}',
  'projectConfig.toolchain.mavenDownloadFailed': 'Maven 下载失败：{p1}',
  'projectConfig.toolchain.mavenDownloadFailedHint': '检查网络/代理，或安装自己的 Maven 后在项目配置里选它。',
  'projectConfig.toolchain.mavenDownloadCancelled': '已取消 Maven 下载（没有留下半成品）',
  'projectConfig.toolchain.gradleDownload': '下载 Gradle',
  'projectConfig.toolchain.gradleDownloading': '正在下载 Gradle…',
  'projectConfig.toolchain.gradleDownloaded': 'Gradle {p1} 已装好：{p2}',
  'projectConfig.toolchain.gradleDownloadFailed': 'Gradle 下载失败：{p1}',
  'projectConfig.toolchain.gradleDownloadFailedHint': '检查网络/代理，或安装自己的 Gradle 后在项目配置里选它；自检失败时还需要一个 JDK 17+。',
  'projectConfig.toolchain.gradleDownloadCancelled': '已取消 Gradle 下载（没有留下半成品）',
  'projectConfig.toolchain.gradleDownloadNeedsSession': '「下载 Gradle」需要一个会话；请在工作区的会话里打开项目配置。',
  'projectConfig.inheritGlobal': '继承全局：{p1}',
  'projectConfig.inheritedFromGlobal': '继承自全局设置：{p1}',
  'projectConfig.globalValueMissing': '全局设置里还没有这个值',
  'projectConfig.setGlobalDefault': '设为全局默认',
  'projectConfig.setGlobalSaving': '正在写入全局设置…',
  'projectConfig.setGlobalDone': '已写入全局设置',
  'projectConfig.setGlobalFailed': '设为全局默认失败：{p1}',

  // ── 票 02：设置页「环境与工具链」——一张表，一行一个工具链 ──
  'environmentSettings.tab': '环境与工具链',
  'environmentSettings.title': '环境与工具链',
  'environmentSettings.description': '这些是用户级设置，对这台机器上的所有工作区生效。',
  'environmentSettings.hint': '没配置就运行不起来。填入路径后点保存：会先校验一次，再写进设置文件。',
  'environmentSettings.hint.jdk': '选择本机 JDK 的安装目录。保存时会先校验路径。',
  'environmentSettings.hint.maven': '填写 Maven 的安装地址或可执行文件路径。保存时会先校验。',
  'environmentSettings.hint.gradle': '填写 Gradle 的安装地址或可执行文件路径。保存时会先校验。',
  'environmentSettings.hint.node': '选择 Node.js 运行时的可执行文件或安装目录。保存时会先校验。',
  'environmentSettings.hint.python': '选择 Python 解释器的地址。保存时会先校验。',
  'environmentSettings.loading': '正在读取全局设置…',
  'environmentSettings.unavailable': '当前宿主没有全局设置端点（需要升级 devtools-runs）。',
  'environmentSettings.settingsFile': '设置文件：{p1}',
  'environmentSettings.noSettingsFile': '还没有全局设置',
  'environmentSettings.diagnosticsTitle': '读取全局设置时发现问题：',
  'environmentSettings.column.name': '工具链',
  'environmentSettings.column.current': '当前值',
  'environmentSettings.column.input': '设置',
  'environmentSettings.column.actions': '操作',
  'environmentSettings.unset': '未配置',
  'environmentSettings.configured': '已配置',
  'environmentSettings.save': '保存',
  'environmentSettings.saving': '保存中…',
  'environmentSettings.clear': '清除',
  'environmentSettings.clearing': '清除中…',
  'environmentSettings.versionOk': '{p1}',
  'environmentSettings.validate.pathInvalid': '路径无效：这个路径下没有 {p1}',
  'environmentSettings.validate.notRunnable': '跑不起来：{p1}',
  'environmentSettings.validate.notRunnableNoDetail': '跑不起来：读不出版本',
  'environmentSettings.error.load': '读取全局设置失败：{p1}',
  'environmentSettings.error.save': '保存失败：{p1}',
  'environmentSettings.error.clear': '清除失败：{p1}',
  'environmentSettings.error.validate': '校验失败：{p1}',
  'environmentSettings.diagnostic.invalidJson': '设置文件不是有效的 JSON，已按空设置读取。',
  'environmentSettings.diagnostic.invalidValues': '设置文件的 values 结构不对，已按空设置读取。',
  'environmentSettings.diagnostic.invalidStructure': '设置文件的结构不对，已按空设置读取。',
  'environmentSettings.diagnostic.unknownVersion': '设置文件的版本比当前版本新，已按当前版本读取。',
  'environmentSettings.diagnostic.unreadable': '读不了设置文件（权限或路径问题）。',
  'environmentSettings.diagnostic.invalidKey': '丢弃了非法键 {p1}。',
  'environmentSettings.diagnostic.invalidValue': '丢弃了非字符串值 {p1}。',
  'environmentSettings.diagnostic.valueTooLong': '丢弃了过长的值 {p1}。',
  'environmentSettings.diagnostic.other': '无法识别的诊断：{p1}',
  'environmentSettings.kind.jdk': 'JDK',
  'environmentSettings.kind.maven': 'Maven',
  'environmentSettings.kind.gradle': 'Gradle',
  'environmentSettings.kind.node': 'Node.js 运行时',
  'environmentSettings.kind.python': 'Python 解释器',
  'environmentSettings.field.toolchain.jdk.path': 'JDK 路径',
  'environmentSettings.field.toolchain.maven.command': 'Maven 地址',
  'environmentSettings.field.toolchain.gradle.command': 'Gradle 地址',
  'environmentSettings.field.toolchain.python.path': 'Python 解释器',
  'environmentSettings.field.toolchain.node.path': 'Node.js 路径',
  'environmentSettings.enum.unset': '未设置',
  'environmentSettings.catalogFallback': '读取设置目录失败，已退回单行设置：{p1}',
  'domain.java': 'Java',
  'domain.java.description': 'JDK、Maven / Gradle 与 Java 语言服务（只显示已安装的组件）。',
  'domain.typescript': 'TypeScript / JavaScript',
  'domain.typescript.description': 'Node 运行时、TS/JS 语言服务与 TypeScript SDK（只显示已安装的组件）。',
  'domain.python': 'Python',
  'domain.python.description': 'Python 解释器与 Python 语言服务（只显示已安装的组件）。',
  'domain.vue': 'Vue',
  'domain.vue.description': 'Vue 语言服务与它依赖的 TypeScript SDK（只显示已安装的组件）。',

  // ── W4：Language Platform 提供者设置（IDE 配置 → 提供者设置） ──
  'providerSettings.title': '其它提供者与工具',
  'providerSettings.description': '查看未归入语言页的只读技术提供者与工作区级工具。语言服务、测试与可配置项请在对应语言页中设置；这里作为兜底入口。',
  'providerSettings.loading': '正在读取语言服务配置…',
  'providerSettings.loadFailed': '读取语言服务配置失败：{p1}',
  'providerSettings.empty': '还没有注册任何提供者。',
  'providerSettings.noSchema': '当前没有可配置的设置项。',
  'providerSettings.invalid': '设置值未通过校验',
  'providerSettings.retry': '重试',
  'providerSettings.enableToggle': '切换 {p1} 的启用状态',
  'providerSettings.saving': '保存中…',
  'providerSettings.statusTitle': '语言服务状态',
  'providerSettings.serversLoading': '正在读取语言服务状态…',
  'providerSettings.serversUnavailable': '语言服务状态暂不可用：{p1}',
  'providerSettings.serverState.starting': '启动中',
  'providerSettings.serverState.ready': '就绪',
  'providerSettings.serverState.failed': '失败',
  'providerSettings.serverState.stopped': '已停止',
  'providerSettings.serverState.disabled': '已禁用',
  'providerSettings.serverState.installing': '安装中',
  'providerSettings.serverHealthy': '健康',
  'providerSettings.serverUnhealthy': '异常',
  'providerSettings.start': '启动',
  'providerSettings.restart': '重启',
  'providerSettings.stop': '停止',
  'providerSettings.working': '处理中…',
  'providerSettings.viewLogs': '查看日志',
  'providerSettings.hideLogs': '收起日志',
  'providerSettings.logsLoading': '正在读取日志…',
  'providerSettings.logsEmpty': '暂无日志。',
  'providerSettings.logsFailed': '读取日志失败：{p1}',
  'providerSettings.logTail': '失败日志尾部',
  'providerSettings.actionFailed': '操作失败：{p1}',
  'providerSettings.restartHint': '修改后自动保存，并在下次启动或重启语言服务时生效；手动路径填写后需点击“保存”。',
  'providerSettings.otherEmpty': '没有其它提供者，所有已注册提供者都已归入对应语言页。',
  'providerSettings.settingsFold': '高级设置',
  'providerSettings.otherTools': '其它工具',
  'providerSettings.configurable': '可配置',
  'providerSettings.readOnly': '只读',
  'providerSettings.enabled': '已启用',
  'providerSettings.disabled': '已禁用',
  'providerSettings.providerState.registered': '已注册',
  'providerSettings.installMode.label': '安装方式',
  'providerSettings.installMode.auto': '自动',
  'providerSettings.installMode.manual': '手动',
  'providerSettings.installMode.autoHint': '由 IDE 管理并自动安装缺失组件；已填写的自定义路径会保留，但自动模式下不生效。',
  'providerSettings.installMode.manualHint': '使用下方填写的自定义路径，不会自动下载。',
  'providerSettings.installMode.manualMissingHint': '使用下方填写的自定义路径，不会自动下载；仍有 {p1} 个路径未填写。',
  'providerSettings.artifactInstall': '安装',
  'providerSettings.artifactCancel': '取消',
  'providerSettings.artifactRetry': '重试',
  'providerSettings.artifactInstalled': '已安装',
  'providerSettings.artifactFailed': '安装失败',
  'providerSettings.artifactCancelled': '已取消',
  'providerSettings.artifactProgress': '进度：{p1}%',
  'providerSettings.artifactState.missing': '缺失',
  'providerSettings.artifactState.installing': '安装中',
  'providerSettings.artifactState.failed': '失败',
  'providerSettings.artifactState.unknown': '未知',
  'providerSettings.artifactManaged': '受管',
  'providerSettings.artifactDiscover': '自动发现',
  'providerSettings.artifactRequired': '启动必需',
  'providerSettings.artifactActionFailed': '产物操作失败：{p1}',
  'providerSettings.autoInstall.label': '缺失语言服务时自动安装',
  'providerSettings.autoInstall.description': '当语言服务或其受管运行环境缺失时，自动下载并安装固定版本（默认开启）。',
  'providerSettings.autoInstall.failed': '自动安装设置失败：{p1}',
  'languageService.sectionTitle': '语言服务',
  'languageService.sectionDescription': '配置此语言的语言服务、测试与工具。',
  'languageService.domainDescription': '此语言的语言服务与工具。',
  'languageService.hiddenHint': '已折叠 {p1} 个只读技术提供者。',
  'languageStatus.title': '语言服务',
  'languageStatus.summary': '语言服务（{p1} 项）',
  'languageStatus.summaryFailed': '语言服务（{p1} 项，{p2} 项异常）',
  'languageStatus.stale': '刷新失败，正在显示上一次成功的状态。',
  'languageStatus.unavailable': '语言服务状态暂不可用：{p1}',
  'languageStatus.progress': '安装进度：{p1}%',
  'languageStatus.projectDisable': '在当前项目中禁用',
  'languageStatus.projectEnable': '在当前项目中重新启用',
  'languageStatus.projectDisabledNote': '已在此项目中禁用，不会自动启动；点「在当前项目中重新启用」可恢复。',
  'advancedSettings.title': '高级',
  'advancedSettings.description': '全局设置文件、读取诊断与节来源。',
  'advancedSettings.file': '全局设置文件：{p1}',
  'advancedSettings.noFile': '还没有全局设置文件',
  'advancedSettings.diagnosticsTitle': '读取诊断',
  'advancedSettings.sourcesTitle': '节来源',
  'advancedSettings.sourceUnknown': '未标注来源',
  'advancedSettings.noSources': '这个域还没有可显示的节来源。',
  'advancedSettings.loading': '正在读取全局设置…',
  'environmentSettings.kindMissing': '这个工具链没有可配置的全局设置。',

  // ── 票 05：设置 → 开发工具 →「语言服务」页 ──
  'languageServices.source.project': '项目',
  'languageServices.source.global': '全局',
  'languageServices.source.builtin': '内置',

  // ── 票 03：产物行（模式 / 来源 / 状态 / 动作；外壳通用键，插件不需要改外壳） ──

  'projectConfig.languageService.title': '语言服务',
  'projectConfig.languageService.available': '已找到可用服务',
  'projectConfig.languageService.unavailable': '没有找到可用服务',
  'projectConfig.languageService.source': '生效来源',
  'projectConfig.languageService.hint': '检测详情（由语言服务提供）',
  'projectConfig.languageService.path': '服务路径覆盖',
  'projectConfig.languageService.versionOverride': '版本固定',
  'projectConfig.languageService.placeholder.path': '留空 = 自动检测',
  'projectConfig.languageService.placeholder.version': '留空 = 不校验版本',
  'projectConfig.languageService.projectValue': '项目值',
  'projectConfig.languageService.effectiveValue': '生效值：{p1}',
  'projectConfig.languageService.inheritHint': '留空则继承全局/内置值',
  'projectConfig.languageService.noFacts': '当前宿主没有提供语言服务检测事实（旧宿主）。',
  'projectConfig.languageService.fact.available': '可用性',
  'projectConfig.languageService.fact.version': '服务版本',
  'projectConfig.languageService.fact.source': '来源',
  'projectConfig.languageService.fact.hint': '检测事实',
  'projectConfig.languageService.unknownSource': '未知来源',
  'projectConfig.toolchain.python': 'Python',
  'projectConfig.languageService.source.configured': '手动配置',
  'projectConfig.languageService.source.environment': '环境变量',
  'projectConfig.languageService.source.virtualenv': '虚拟环境',

  // ── 通用 ──────────────────────────────────────────────────────
} as const

/** 本插件的文案键。 */
export type WorkbenchLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-workbench': WorkbenchLocaleKey
  }
}

/** 英文词典（键集合必须与 {@link zh} 完全一致）。 */
export const en: Record<WorkbenchLocaleKey, string> = {
  'toggle.open': 'Open workbench',
  'toggle.close': 'Collapse workbench',

  'panel.tabs': 'Workbench tabs',
  'panel.resize': 'Drag to resize (double-click to reset)',

  'tab.terminal': 'Terminal',
  // ── Ticket 19: generic environment checklist (grouped by owner / card / status bar) ──
  'tab.output': 'Output',
  'tab.terminal.new': 'New terminal',
  'tab.new': 'New tab',
  'tab.close': 'Close tab',
  'tab.menu.terminal': 'Terminals',
  'tab.menu.panes': 'Panels',
  'panel.close': 'Close workbench',
  'panel.termList.show': 'Show terminal list',
  'panel.termList.hide': 'Hide terminal list',
  'panel.maximize': 'Maximize',
  'terminal.list.resize': 'Drag to resize the terminal list (double-click to reset)',
  'panel.restore': 'Restore',

  'terminal.missing': 'No terminal service in this environment',
  'terminal.missing.hint': 'The host did not mount `dsh-api-terminal-controller`. The other workbench tabs still work.',
  'terminal.loading': 'Preparing the terminal…',
  'terminal.creating': 'Creating the terminal process…',
  'terminal.connecting': 'Connecting…',
  'terminal.connected': 'Connected',
  'terminal.disconnected': 'Disconnected',
  'terminal.closing': 'Closing…',
  'terminal.closed': 'Closed',
  'terminal.failed': 'The terminal could not start',
  'terminal.readonly': 'Read-only (press Reconnect to restore input)',
  'terminal.retry': 'Retry',
  'terminal.reconnect': 'Reconnect',
  'terminal.shell': 'Pick a shell',

  'output.empty': 'No output yet',
  'output.clear': 'Clear',
  'output.copy': 'Copy all',
  'output.copied': 'Copied',
  'output.filter': 'Filter…',
  'output.count': '{count} entries',

  'panel.tab': 'IDE',
  'panel.rail': 'Development panel tools',
  'panel.empty': 'No development tools are available yet',
  'tasks.center': 'Background Tasks',
  'tasks.centerRunning': 'Background Tasks ({p1} running)',
  'tasks.centerFailed': 'Background Tasks ({p1} failed)',
  'tasks.progress': '{p1} progress',
  'tasks.idle': 'No background tasks',
  'tasks.runningCount': '{p1} running',
  'tasks.failedCount': '{p1} failed',
  'tasks.clearFinished': 'Clear finished',
  'tasks.empty': 'No background tasks',
  'tasks.sectionRunning': 'Running',
  'tasks.sectionFinished': 'Recently finished',
  'tasks.dismiss': 'Dismiss this task',
  'tasks.age.now': 'just now',
  'tasks.age.seconds': '{p1}s ago',
  'tasks.age.minutes': '{p1}m ago',
  'tasks.age.hours': '{p1}h ago',
  'tasks.stop': 'Stop',
  'tasks.cancel': 'Cancel',
  'tasks.retry': 'Retry',
  'tasks.open': 'Open',
  'tasks.stopping': 'Stopping…',
  'tasks.stopFailed': 'Could not stop. Try again.',
  'tasks.run.queued': 'Queued #{p1}',
  'tasks.run.starting': 'Starting…',
  'tasks.run.stopping': 'Stopping…',
  'tasks.run.building': 'Building…',
  'tasks.run.running': 'Running…',
  'tasks.run.started': 'Started',
  'tasks.run.finished': 'Finished',
  'tasks.run.failed': 'Failed to start',
  'tasks.run.cancelled': 'Stopped',
  'tasks.maven': 'Download Maven',
  'tasks.maven.downloading': 'Downloading Maven {p1}…',
  'tasks.maven.done': 'Maven {p1} installed',
  'tasks.maven.failed': 'Maven download failed',
  'tasks.maven.cancelled': 'Maven download cancelled',
  'tasks.hide': 'Hide background tasks',
  'tasks.hideRunning': 'Hide background tasks ({p1} running)',
  'tasks.minimize': 'Minimize background tasks',

  'projectConfig.menu': 'Project configuration',
  'projectConfig.title': 'Project configuration',
  'projectConfig.openEnvironmentSettings': 'Manage global IDE settings',
  'projectConfig.loading': 'Loading the project configuration…',
  'projectConfig.groups': 'Project configuration groups',
  'projectConfig.group.toolchain': 'Runtime environment',
  'projectConfig.group.env': 'Environment',
  'projectConfig.group.run': 'Run defaults',
  'projectConfig.group.language': 'Language services',
  'projectConfig.toolchainHint': 'Empty = use global settings / environment. Paths are machine-local and are not committed.',
  'projectConfig.envHint': 'KEY=value, one per line. Added to runs, builds and dev compiles; it does not override the resolved toolchain.',
  'projectConfig.run.cwd': 'Default working directory (workspace-relative, empty = root)',
  'projectConfig.run.jvmArgs': 'Default JVM arguments (one per line, direct-java launches)',
  'projectConfig.run.programArgs': 'Default program arguments (one per line)',
  'projectConfig.run.port': 'Default port policy',
  'projectConfig.run.portAuto': 'Detect automatically',
  'projectConfig.run.portOff': "Don't probe",
  'projectConfig.run.portExpected': 'Expected port',
  'projectConfig.cancel': 'Cancel',
  'projectConfig.apply': 'Apply',
  'projectConfig.ok': 'OK',
  'projectConfig.saved': 'Saved',
  'projectConfig.dirty': 'Unsaved changes',
  'projectConfig.resolved': 'Current resolution: {p1}',
  'projectConfig.diagnostics': 'Project configuration diagnostics: {p1}',
  'projectConfig.noToolchain': 'No language plugin declares toolchain fields yet. Install the Java language plugin to edit JDK / Maven here.',
  'projectConfig.noLanguage': 'No language plugin declares project configuration groups; the generic sections (environment / run defaults) still work.',
  'projectConfig.language.toolchains': 'Toolchains: {p1}',
  'projectConfig.language.env': 'Supports project-level environment variables',
  'projectConfig.language.runDefaults': 'Supports project-level run defaults',
  'projectConfig.noSession': 'This workspace has no session yet, so its project configuration cannot be read. Create a session in it and try again.',

  'projectConfig.close': 'Close',
  'projectConfig.discardConfirm': 'You have unsaved changes. Closing discards them.',
  'projectConfig.keepEditing': 'Keep editing',
  'projectConfig.discard': 'Discard changes',
  'projectConfig.busyClose': 'Saving — you can close once it finishes.',
  'projectConfig.toolchain.unset': 'Not configured',
  'projectConfig.scopeBadge': 'This workspace',
  'projectConfig.runtime.description': 'Choose the JDK, build tools and runtimes for this project. Unoverridden tools inherit the global IDE settings; tasks stop when neither scope has a usable configuration.',
  'projectConfig.env.description': 'KEY=value variables scoped to this project. They are added to runs, builds and dev compiles; variables in a run configuration take precedence.',
  'projectConfig.runtime.section.java': 'Compile, build and run Java projects. A workspace Maven or Gradle wrapper is preferred when present.',
  'projectConfig.runtime.section.typescript': 'Run TypeScript / JavaScript and choose the Node.js runtime for this project.',
  'projectConfig.runtime.section.python': 'Run Python tasks and use virtual environments.',
  'projectConfig.runtime.section.other': 'Other runtime tools available to this project.',
  'projectConfig.scopeHint': 'Unoverridden tools inherit the global IDE settings',
  'projectConfig.issuesTitle': 'Things to resolve',
  'projectConfig.toolchain.section': 'Toolchains',
  'projectConfig.toolchain.role.jdk': 'Run and compile Java',
  'projectConfig.toolchain.role.maven': 'Build Maven projects',
  'projectConfig.toolchain.role.gradle': 'Build Gradle projects',
  'projectConfig.toolchain.role.node': 'Run TypeScript / JavaScript',
  'projectConfig.toolchain.role.python': 'Run Python',
  'projectConfig.toolchain.pending': 'Pending save',
  'projectConfig.toolchain.pendingRemoval': 'Pending removal',
  'projectConfig.toolchain.overridePlaceholder': 'Path or command for {p1}',
  'projectConfig.toolchain.missingHint': 'Configure {p1} before running tasks that need it.',
  'projectConfig.toolchain.missingGlobalHint': '{p1} is not overridden here, and the global default does not resolve to a usable tool.',
  'projectConfig.toolchain.workspaceHint': 'Provided by workspace files. No need to fill this in; an explicit override takes precedence.',
  'projectConfig.toolchain.invalidHint': 'This project override for {p1} is not usable. Fix the path or clear the override before running tasks that need it.',
  'projectConfig.source.project': 'Project override',
  'projectConfig.source.inherited': 'From global settings',
  'projectConfig.source.workspace': 'Workspace wrapper',
  'projectConfig.source.missing': 'Not configured',
  'projectConfig.source.invalid': 'Invalid project override',
  'projectConfig.action.override': 'Override…',
  'projectConfig.action.change': 'Change',
  'projectConfig.action.done': 'Done',
  'projectConfig.action.setProject': 'Set project path',
  'projectConfig.action.clearOverride': 'Clear override',
  'projectConfig.action.undoClear': 'Undo removal',
  'projectConfig.action.cancel': 'Cancel',
  'projectConfig.action.configureGlobal': 'Configure globally',
  'projectConfig.toolchain.configured': 'Current path: {p1}',
  'projectConfig.toolchain.pathPlaceholder': '/path/to/toolchain',
  'projectConfig.toolchain.browse': 'Browse…',
  'projectConfig.toolchain.browseUnavailable': 'This environment has no directory picker; paste an absolute path instead.',
  'path.chooseDirectory': 'Choose directory',
  'path.pickFailed': 'Could not choose a directory: {p1}',
  'projectConfig.toolchain.downloadNeedsSession': '“Download Maven” needs a session; open the project configuration from a session in this workspace.',
  'projectConfig.env.add': 'Add variable',
  'projectConfig.env.key': 'Name',
  'projectConfig.env.value': 'Value',
  'projectConfig.env.remove': 'Remove variable',
  'projectConfig.env.empty': 'No project-level environment variables yet.',
  'projectConfig.toolchain.downloadMaven': 'Download Maven',
  'projectConfig.toolchain.downloadingMaven': 'Downloading Maven {p1}…',
  'projectConfig.toolchain.cancelDownload': 'Cancel download',
  'projectConfig.toolchain.mavenDownloaded': 'Maven {p1} is ready: {p2}',
  'projectConfig.toolchain.mavenDownloadFailed': 'Maven download failed: {p1}',
  'projectConfig.toolchain.mavenDownloadFailedHint': 'Check your network/proxy, or install your own Maven and pick it in the project configuration.',
  'projectConfig.toolchain.mavenDownloadCancelled': 'Maven download cancelled (nothing was left behind)',
  'projectConfig.toolchain.gradleDownload': 'Download Gradle',
  'projectConfig.toolchain.gradleDownloading': 'Downloading Gradle…',
  'projectConfig.toolchain.gradleDownloaded': 'Gradle {p1} is ready: {p2}',
  'projectConfig.toolchain.gradleDownloadFailed': 'Gradle download failed: {p1}',
  'projectConfig.toolchain.gradleDownloadFailedHint': 'Check your network/proxy, or install your own Gradle and pick it in the project configuration; the self-check also needs a JDK 17+.',
  'projectConfig.toolchain.gradleDownloadCancelled': 'Gradle download cancelled (nothing was left behind)',
  'projectConfig.toolchain.gradleDownloadNeedsSession': '“Download Gradle” needs a session; open the project configuration from a session in this workspace.',
  'projectConfig.inheritGlobal': 'Inheriting global settings: {p1}',
  'projectConfig.inheritedFromGlobal': 'Inherited from global settings: {p1}',
  'projectConfig.globalValueMissing': 'No global value yet',
  'projectConfig.setGlobalDefault': 'Set as global default',
  'projectConfig.setGlobalSaving': 'Writing global settings…',
  'projectConfig.setGlobalDone': 'Saved to global settings',
  'projectConfig.setGlobalFailed': 'Could not set global default: {p1}',

  // ── Ticket 02: Settings page "Environment & toolchains" — one row per toolchain ──
  'environmentSettings.tab': 'Environment & toolchains',
  'environmentSettings.title': 'Environment & toolchains',
  'environmentSettings.description': 'These are user-level settings shared by every workspace on this machine.',
  'environmentSettings.hint': 'Nothing runs without a value. Saving checks the path once, then writes it.',
  'environmentSettings.hint.jdk': 'Choose this machine’s JDK installation directory. The path is checked when you save.',
  'environmentSettings.hint.maven': 'Enter Maven’s install location or executable path. It is checked when you save.',
  'environmentSettings.hint.gradle': 'Enter Gradle’s install location or executable path. It is checked when you save.',
  'environmentSettings.hint.node': 'Choose the Node.js runtime executable or installation directory. It is checked when you save.',
  'environmentSettings.hint.python': 'Choose the Python interpreter path. It is checked when you save.',
  'environmentSettings.loading': 'Loading global settings…',
  'environmentSettings.unavailable': 'This host has no global-settings endpoint (upgrade devtools-runs).',
  'environmentSettings.settingsFile': 'Settings file: {p1}',
  'environmentSettings.noSettingsFile': 'No global settings yet',
  'environmentSettings.diagnosticsTitle': 'Problems found while reading global settings:',
  'environmentSettings.column.name': 'Toolchain',
  'environmentSettings.column.current': 'Current value',
  'environmentSettings.column.input': 'Setting',
  'environmentSettings.column.actions': 'Actions',
  'environmentSettings.unset': 'Not configured',
  'environmentSettings.configured': 'Configured',
  'environmentSettings.save': 'Save',
  'environmentSettings.saving': 'Saving…',
  'environmentSettings.clear': 'Clear',
  'environmentSettings.clearing': 'Clearing…',
  'environmentSettings.versionOk': '{p1}',
  'environmentSettings.validate.pathInvalid': 'Invalid path: no {p1} under it',
  'environmentSettings.validate.notRunnable': 'Cannot run: {p1}',
  'environmentSettings.validate.notRunnableNoDetail': 'Cannot run: it reported no version',
  'environmentSettings.error.load': 'Could not read global settings: {p1}',
  'environmentSettings.error.save': 'Save failed: {p1}',
  'environmentSettings.error.clear': 'Clear failed: {p1}',
  'environmentSettings.error.validate': 'Validation failed: {p1}',
  'environmentSettings.diagnostic.invalidJson': 'The settings file is not valid JSON; it was read as empty settings.',
  'environmentSettings.diagnostic.invalidValues': 'The values structure in the settings file is invalid; it was read as empty settings.',
  'environmentSettings.diagnostic.invalidStructure': 'The settings file structure is invalid; it was read as empty settings.',
  'environmentSettings.diagnostic.unknownVersion': 'The settings file version is newer than this build; it was read as the current version.',
  'environmentSettings.diagnostic.unreadable': 'The settings file cannot be read (permissions or path).',
  'environmentSettings.diagnostic.invalidKey': 'Discarded invalid key {p1}.',
  'environmentSettings.diagnostic.invalidValue': 'Discarded non-string value {p1}.',
  'environmentSettings.diagnostic.valueTooLong': 'Discarded oversized value {p1}.',
  'environmentSettings.diagnostic.other': 'Unrecognized diagnostic: {p1}',
  'environmentSettings.kind.jdk': 'JDK',
  'environmentSettings.kind.maven': 'Maven',
  'environmentSettings.kind.gradle': 'Gradle',
  'environmentSettings.kind.node': 'Node.js runtime',
  'environmentSettings.kind.python': 'Python interpreter',
  'environmentSettings.field.toolchain.jdk.path': 'JDK path',
  'environmentSettings.field.toolchain.maven.command': 'Maven location',
  'environmentSettings.field.toolchain.gradle.command': 'Gradle location',
  'environmentSettings.field.toolchain.python.path': 'Python interpreter',
  'environmentSettings.field.toolchain.node.path': 'Node.js path',
  'environmentSettings.enum.unset': 'Not set',
  'environmentSettings.catalogFallback': 'Could not read the settings catalog; fell back to the single-row view: {p1}',
  'domain.java': 'Java',
  'domain.java.description': 'JDK, Maven / Gradle and the Java language service (only installed components are shown).',
  'domain.typescript': 'TypeScript / JavaScript',
  'domain.typescript.description': 'Node runtime, TS/JS language service and the TypeScript SDK (only installed components are shown).',
  'domain.python': 'Python',
  'domain.python.description': 'Python interpreter and the Python language service (only installed components are shown).',
  'domain.vue': 'Vue',
  'domain.vue.description': 'Vue language service and the TypeScript SDK it depends on (only installed components are shown).',

  // ── W4: Language Platform provider settings (IDE Config → Provider settings) ──
  'providerSettings.title': 'Other providers & tools',
  'providerSettings.description': 'View read-only technical providers and workspace-level tools that are not part of a language page. Configure language services, tests, and settings in their language pages; this page is a fallback.',
  'providerSettings.loading': 'Loading language service settings…',
  'providerSettings.loadFailed': 'Could not load language service settings: {p1}',
  'providerSettings.empty': 'No providers are registered yet.',
  'providerSettings.noSchema': 'No configurable settings are declared right now.',
  'providerSettings.invalid': 'The settings value failed validation',
  'providerSettings.retry': 'Retry',
  'providerSettings.enableToggle': 'Toggle {p1}',
  'providerSettings.saving': 'Saving…',
  'providerSettings.statusTitle': 'Language server status',
  'providerSettings.serversLoading': 'Loading language server status…',
  'providerSettings.serversUnavailable': 'Language server status is unavailable: {p1}',
  'providerSettings.serverState.starting': 'Starting',
  'providerSettings.serverState.ready': 'Ready',
  'providerSettings.serverState.failed': 'Failed',
  'providerSettings.serverState.stopped': 'Stopped',
  'providerSettings.serverState.disabled': 'Disabled',
  'providerSettings.serverState.installing': 'Installing',
  'providerSettings.serverHealthy': 'Healthy',
  'providerSettings.serverUnhealthy': 'Unhealthy',
  'providerSettings.start': 'Start',
  'providerSettings.restart': 'Restart',
  'providerSettings.stop': 'Stop',
  'providerSettings.working': 'Working…',
  'providerSettings.viewLogs': 'View logs',
  'providerSettings.hideLogs': 'Hide logs',
  'providerSettings.logsLoading': 'Loading logs…',
  'providerSettings.logsEmpty': 'No logs yet.',
  'providerSettings.logsFailed': 'Could not load logs: {p1}',
  'providerSettings.logTail': 'Failure log tail',
  'providerSettings.actionFailed': 'Action failed: {p1}',
  'providerSettings.restartHint': 'Changes are saved automatically and take effect the next time language services start or restart. Custom paths take effect after you press Save.',
  'providerSettings.otherEmpty': 'No other providers. Every registered provider is already covered by a language page.',
  'providerSettings.settingsFold': 'Advanced settings',
  'providerSettings.otherTools': 'Other tools',
  'providerSettings.configurable': 'Configurable',
  'providerSettings.readOnly': 'Read-only',
  'providerSettings.enabled': 'Enabled',
  'providerSettings.disabled': 'Disabled',
  'providerSettings.providerState.registered': 'Registered',
  'providerSettings.installMode.label': 'Installation mode',
  'providerSettings.installMode.auto': 'Automatic',
  'providerSettings.installMode.manual': 'Manual',
  'providerSettings.installMode.autoHint': 'The IDE manages and installs missing components automatically. Custom paths are kept, but ignored in automatic mode.',
  'providerSettings.installMode.manualHint': 'Uses the custom paths below and never downloads automatically.',
  'providerSettings.installMode.manualMissingHint': 'Uses the custom paths below and never downloads automatically; {p1} path(s) are still empty.',
  'providerSettings.artifactInstall': 'Install',
  'providerSettings.artifactCancel': 'Cancel',
  'providerSettings.artifactRetry': 'Retry',
  'providerSettings.artifactInstalled': 'Installed',
  'providerSettings.artifactFailed': 'Installation failed',
  'providerSettings.artifactCancelled': 'Cancelled',
  'providerSettings.artifactProgress': 'Progress: {p1}%',
  'providerSettings.artifactState.missing': 'Missing',
  'providerSettings.artifactState.installing': 'Installing',
  'providerSettings.artifactState.failed': 'Failed',
  'providerSettings.artifactState.unknown': 'Unknown',
  'providerSettings.artifactManaged': 'Managed',
  'providerSettings.artifactDiscover': 'Auto-discovered',
  'providerSettings.artifactRequired': 'Required for startup',
  'providerSettings.artifactActionFailed': 'Artifact action failed: {p1}',
  'providerSettings.autoInstall.label': 'Auto-install missing language services',
  'providerSettings.autoInstall.description': 'Automatically download and install pinned versions when a language service or its managed runtime is missing (on by default).',
  'providerSettings.autoInstall.failed': 'Auto-install setting failed: {p1}',
  'languageService.sectionTitle': 'Language services',
  'languageService.sectionDescription': 'Configure language services, tests, and tools for this language.',
  'languageService.domainDescription': 'Language services and tools for this language.',
  'languageService.hiddenHint': '{p1} read-only technical provider(s) hidden.',
  'languageStatus.title': 'Language services',
  'languageStatus.summary': 'Language services ({p1})',
  'languageStatus.summaryFailed': 'Language services ({p1}, {p2} with issues)',
  'languageStatus.stale': 'Refresh failed; showing the last successful status.',
  'languageStatus.unavailable': 'Language service status unavailable: {p1}',
  'languageStatus.progress': 'Install progress: {p1}%',
  'languageStatus.projectDisable': 'Disable in this project',
  'languageStatus.projectEnable': 'Re-enable in this project',
  'languageStatus.projectDisabledNote': 'Disabled in this project: it will not start automatically. Choose “Re-enable in this project” to restore it.',
  'advancedSettings.title': 'Advanced',
  'advancedSettings.description': 'Global settings file, read diagnostics and section sources.',
  'advancedSettings.file': 'Global settings file: {p1}',
  'advancedSettings.noFile': 'No global settings file yet',
  'advancedSettings.diagnosticsTitle': 'Read diagnostics',
  'advancedSettings.sourcesTitle': 'Section sources',
  'advancedSettings.sourceUnknown': 'Unknown source',
  'advancedSettings.noSources': 'No section sources to show in this domain yet.',
  'advancedSettings.loading': 'Loading global settings…',
  'environmentSettings.kindMissing': 'This toolchain has no configurable global settings.',

  // ── Ticket 05: Settings → Dev Tools → "Language services" ──
  'languageServices.source.project': 'Project',
  'languageServices.source.global': 'Global',
  'languageServices.source.builtin': 'Built-in',
  // ── Ticket 03: artifact rows (mode / source / state / action; shell-generic keys) ──

  'projectConfig.languageService.title': 'Language service',
  'projectConfig.languageService.available': 'Service available',
  'projectConfig.languageService.unavailable': 'No usable service found',
  'projectConfig.languageService.source': 'Effective source',
  'projectConfig.languageService.hint': 'Detection details (reported by the language service)',
  'projectConfig.languageService.path': 'Service path override',
  'projectConfig.languageService.versionOverride': 'Version pin',
  'projectConfig.languageService.placeholder.path': 'Leave empty to auto-detect',
  'projectConfig.languageService.placeholder.version': 'Leave empty to skip the check',
  'projectConfig.languageService.projectValue': 'Project value',
  'projectConfig.languageService.effectiveValue': 'Effective: {p1}',
  'projectConfig.languageService.inheritHint': 'Empty inherits the global/built-in value',
  'projectConfig.languageService.noFacts': 'This host provides no language service facts (older host).',
  'projectConfig.languageService.fact.available': 'Availability',
  'projectConfig.languageService.fact.version': 'Service version',
  'projectConfig.languageService.fact.source': 'Source',
  'projectConfig.languageService.fact.hint': 'Detected facts',
  'projectConfig.languageService.unknownSource': 'Unknown source',
  'projectConfig.toolchain.python': 'Python',
  'projectConfig.languageService.source.configured': 'Configured',
  'projectConfig.languageService.source.environment': 'Environment',
  'projectConfig.languageService.source.virtualenv': 'Virtual environment',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误：
 * 键集相等 → `unknown`（与 `Record` 相交后毫无影响）；不等 → `never`。
 */
type SameKeySet<T> = [keyof T] extends [WorkbenchLocaleKey]
  ? [WorkbenchLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/**
 * 宿主内置的另外六种语言（zh / en 之外）。
 *
 * 每份字典都用 `Record<Key, string> & SameKeySet<…>` 收口：**缺一条 / 多一条键都是
 * 编译错误**，和 {@link en} 同一套约束。译文由生成脚本写入，这里不手改。
 */
export const ja: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<WorkbenchLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<WorkbenchLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数。 */
let bound: ((key: WorkbenchLocaleKey, params?: Record<string, unknown>) => string) | undefined
/** 当前 locale 服务（读取活动语言、查询其它插件的命名空间用）。 */
let installedRuntime: LocaleRuntime | undefined

/**
 * 绑定 locale 服务。
 *
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS)
  installedRuntime = runtime
}

/** 当前活动语言；locale 服务缺席 / 测试替身没有 getLocale 时回退中文。 */
export function currentLocale(): string {
  try {
    const active = installedRuntime?.getLocale?.().active
    return typeof active === 'string' && active !== '' ? active : 'zh'
  } catch {
    return 'zh'
  }
}

/**
 * 查询其它插件命名空间的文案（只读）。当前服务没有该语言 / 该键时返回 undefined，
 * 由调用方回退到宿主数据带来的显示名。用于语言包产物名这类跨 bundle 文案。
 *
 * @param ns - 命名空间（例如语言包的 `devtools-lang-java`）。
 * @param key - 文案键。
 * @returns 当前语言文案；不可用时 undefined。
 */
export function translateInNamespace(ns: string, key: string): string | undefined {
  if (installedRuntime === undefined || ns === NS) return undefined
  try {
    const translate = installedRuntime.bind(ns) as (candidate: string) => string
    const value = translate(key)
    return typeof value === 'string' && value !== '' && value !== key ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 取一条文案。
 *
 * @param key - 字典键。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: WorkbenchLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/**
 * **动态键**的安全查询（`environmentSettings.kind.<kind>` 这类由宿主数据拼出来的键）。
 *
 * 认识的键返回当前语言文案；不认识返回 undefined，让调用方退回宿主给的 label。
 * 用 `Object.hasOwn` 而不是 `in`：`in` 会命中 `constructor` 之类的原型属性。
 * @param key - 候选文案键。
 * @returns 认识时文案；否则 undefined。
 */
export function tOptional(key: string): string | undefined {
  if (!Object.hasOwn(zh, key)) return undefined
  return t(key as WorkbenchLocaleKey)
}

/**
 * `{name}` 模板替换（locale 服务缺席时的兜底；有服务时由平台 bind 做同一件事）。
 * @param text - 模板。
 * @param params - 参数。
 * @returns 替换后的文本。
 */
function template(text: string, params?: Record<string, unknown>): string {
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? `{${name}}`))
}
