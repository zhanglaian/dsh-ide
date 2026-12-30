/**
 * 开发模式文案（zh / en 两份，不进平台 locale 命名空间）。
 *
 * 为什么不并进 `locale/`：
 * - 平台 locale 的 6 种生成语言要求**键集与 zh 完全一致**（`test/locale.test.mjs`
 *   会逐个文件对账），为 41 条新键去补 6 份生成字典不值得；
 * - 入口的 `locale.register` 次数也被测试钉死为 2 次。
 *
 * 这里按页面语言二选一：中文环境用 zh，其它用 en。开发模式是开发者功能，
 * 英文兜底不会出现空字符串。
 */

/** 中文文案。 */
const zh = {
  'debug.title': '调试',
  // ── 「服务」（Services）面板 ────────────────────────────────────────
  'services.title': '服务',
  'services.empty': '这个工作区没有运行中的服务：用「运行配置」或编辑器 gutter 的 ▶ 启动。',
  'services.tab.threads': '线程与变量',
  'services.tab.console': '控制台',
  'services.act.stop': '停止',
  'services.act.startDebug': '启动调试（以调试模式启动并附加）',
  'services.act.resume': '继续执行（放行）',
  'services.act.pause': '暂停',
  'services.act.over': '跳过（Step Over）',
  'services.act.into': '进入（Step Into）',
  'services.act.out': '跳出（Step Out）',
  'services.act.attach': '重新连接调试器',
  'services.act.viewBreakpoints': '查看断点',
  'services.act.muteBreakpoints': '静音断点（不让程序停）',
  'services.act.unmuteBreakpoints': '取消静音断点',
  // ── 票 03：会话工具栏的热更新开关（三态 + 输出里的一行）──────────────
  /** 动作名（不可用时拼在原因前面；点名作用对象，避免被当成工作区级开关）。 */
  'services.act.dev': '热更新（这条实例）',
  /** 关态的可访问名称：写明作用对象是**这条实例**。 */
  'services.dev.off': '热更新：关（点击为这条实例开启）',
  /** 开态的可访问名称。 */
  'services.dev.on': '热更新：开（点击关闭这条实例的热更新）',
  /** 失败态的可访问名称：原因不可省（不能只靠颜色）。 */
  'services.dev.failed': '热更新：失败 — {p1}（点击关闭这条实例的热更新）',
  /** 失败但没有原因可显示时的兜底。 */
  'services.dev.noReason': '原因未知',
  /** 热替换成功的一行（类数 / 模块 / 耗时）。 */
  'services.dev.line.hotReloaded': '热更新：已热替换 {p1} 个类 · 模块 {p2} · {p3}ms',
  /** 结构变化走容器重启时的一行。 */
  'services.dev.line.restarted': '热更新：结构变化，已容器重启（{p1} 个类 · 模块 {p2} · {p3}ms）',
  /** 拒绝 / 失败的一行。 */
  'services.dev.line.failed': '热更新：失败（{p1}）',
  'services.dev.line.compileFailed': '热更新：编译失败 · 模块 {p1} · {p2}',
  /** 其它 warning（带稳定 code）的一行。 */
  'services.dev.line.warning': '热更新：{p1}（{p2}）',
  /** 根模块在输出里的写法（模块目录为空串）。 */
  'services.dev.rootModule': '根模块',
  // ── 热更新失败分类（稳定 code → 本地化人话）────────────────────────
  /** 不能就地应用（不是调试启动 / 没有 devtools）：要重跑，进程仍活着。 */
  'services.dev.cause.notHotSwappable': '这条实例不是调试启动（没有 spring-boot-devtools），这次变化不能就地应用；需要重跑这条实例才能生效，进程保持运行（未重启）。',
  /** JVM 拒绝结构变化（JDI 换不了）。 */
  'services.dev.cause.vmRejected': 'JVM 拒绝了这次类变更（结构变化不能被 JDI 就地替换）；需要重跑这条实例才能生效，进程保持运行。',
  /** 编译出的类还没被运行中的 JVM 加载。 */
  'services.dev.cause.classNotLoaded': '编译出的类还没有被运行中的 JVM 加载；等这些类被用到之后再保存，或重跑这条实例。',
  /** 编译模块不在运行实例的 classpath 上（真机「编译 A、跑 B」）。 */
  'services.dev.cause.moduleMismatch': '编译的模块不在运行实例的 classpath 上；请从包含该模块的运行配置启动，或重跑这条实例。',
  /** 连不上 JVM 的 JDWP 端口。 */
  'services.dev.cause.jdwpUnreachable': '连不上 JVM 的 JDWP 端口，JDI 热替换无法进行；请确认进程还活着，必要时关闭再开启热更新，或重跑这条实例。',
  /** JDI helper 没正常结束。 */
  'services.dev.cause.helperFailed': 'JDI 热替换工具没有正常结束；请重试，持续失败时重跑这条实例。',
  /** 计划阶段就发现没有 spring-boot-devtools。 */
  'services.dev.cause.devtoolsMissing': '没有 spring-boot-devtools（classpath 与 ~/.m2 里都找不到）；结构变化不能重启 Spring 上下文，只能重跑这条实例。',
  /** 资源变化但实例不能重启（不是失败，是「需要重跑」提示）。 */
  'services.dev.cause.resourceNeedsRestart': '保存改动了资源文件（src/main/resources），这条实例不能就地应用、需要重跑才能生效；热更新仍在监听，进程保持运行（未重启）。',
  /** 已知分类仍要补宿主细节（哪个模块 / JVM 原文 / helper 输出）时的前缀。 */
  'services.dev.causeDetail': '详情：{p1}',
  // ── 调试工具条禁用原因（pass3 票 02：每个禁用态都要能解释）──────────
  /** 上一个动作还没结算（防连点，所有动作统一原因）。 */
  'services.why.busy': '上一个动作还没完成',
  /** 没有连上调试器（不能暂停）。 */
  'services.why.notAttached': '调试器还没连上',
  /** 程序没暂停（继续 / 单步无处可去）。 */
  'services.why.notPaused': '程序未暂停',
  /** 已经暂停（暂停按钮此时无意义）。 */
  'services.why.paused': '程序已经暂停',
  /** 一个断点都没有（静音没有对象）。 */
  'services.why.noBreakpoints': '还没有断点',
  /** 槽位没有活着的实例（停止没有对象）。 */
  'services.why.notRunning': '没有正在运行的实例',
  /** 调试窗没有可启动的配置或当前配置不可调试（启动没有对象）。 */
  'services.why.noStart': '没有可启动的调试配置',
  /** 没有可重跑的配置 / Maven 工具动作（重跑没有入口）。 */
  'services.why.noRerun': '没有可重跑的实例',
  'services.bp.title': '断点',
  'services.bp.close': '关闭断点列表',
  'services.bp.empty': '还没有断点：在编辑器行号左侧点一下就行',
  'services.bp.remove': '删除这个断点',
  'services.bp.removeAll': '全部删除',
  'services.bp.edit': '编辑断点条件',
  'services.bp.save': '保存',
  'services.bp.cancel': '取消',
  'services.bp.badgeCondition': '条件',
  'services.bp.badgeHit': '次数',
  'services.bp.badgeLog': '日志',
  'services.bp.conditionLabel': '条件（true 才暂停）',
  'services.bp.hitLabel': '命中次数（满足才暂停 / 输出日志）',
  'services.bp.logLabel': '日志消息（输出后继续运行）',
  'services.bp.conditionPlaceholder': '例如 count > 3',
  'services.bp.hitPlaceholder': '例如 >= 3、== 5、% 2；留空 = 每次命中',
  'services.bp.logPlaceholder': '例如 i = {i}',
  'services.bp.logHint': '命中次数支持 >=、>、==、<=、<、!=、% 或正整数；日志消息用 {表达式} 插值；全部留空 = 普通断点。',
  'services.watch.title': '监视',
  'services.watch.addHint': '添加监视表达式（回车）',
  'services.watch.add': '添加监视表达式',
  'services.watch.remove': '删除监视',
  'services.watch.edit': '编辑表达式',
  'services.watch.save': '保存表达式',
  'services.watch.cancel': '取消编辑',
  'services.watch.empty': '还没有监视表达式：在上面的输入框添加，暂停后自动求值并记住',
  'services.watch.inactive': '未暂停，暂停后自动求值',
  'services.watch.evaluating': '求值中…',
  'services.watch.waiting': '等待求值',
  'services.debugOutput.title': '调试输出',
  'services.debugOutput.empty': '日志断点的输出会显示在这里',
  'services.noThread': '没有线程',
  'services.noFrames': '已经暂停，但还没读到调用栈',
  'services.notPaused': '未暂停',
  /** 单步命令已经发出，程序还在跑（比如刚跳过一行要等很久的调用）。 */
  'services.stepping': '正在单步：程序还在跑，等它停下来就回到这里',
  /** 继续执行中。 */
  'services.running': '正在继续执行：程序还在跑，停下来（断点 / 暂停）就回到这里',
  /** 暂停命令已经发出，还没停住。 */
  'services.pausing': '正在暂停…',
  'services.exited': '调试会话已结束（程序已退出）',
  'services.detached': '调试器未连接',
  'services.attaching': '正在连接调试器…',
  'services.frames': '调用栈',
  'services.noVariables': '这一帧没有局部变量：类文件里没有局部变量表（项目 pom 的 maven-compiler-plugin 配了 <debug>false</debug>；IDEA 自己编译时总带 -g 所以那边能看到）。去掉那个配置或在 IDEA 里 Build 一次，再启动即可。',
  'services.evaluateHint': '计算表达式（回车）',
  'services.split.tree': '调整应用列表宽度',
  'services.split.frames': '调整调用栈宽度',
} as const

/** 键位联合。 */
export type DevLocaleKey = keyof typeof zh

/**
 * 热更新失败的稳定分类 code（客户端本地化用）。
 *
 * 值与宿主给的 code 同值、**不翻译**：`DevReloadState.code`（失败分类）与
 * `DevWarning.code`（`hot-reload-<分类>`，去掉前缀后同值）都按这张表收窄。
 * `resource-needs-restart` 对应资源提示的 `hot-reload-resource-needs-restart`。
 */
export const DEV_CAUSE_CODES = [
  'not-hot-swappable',
  'vm-rejected',
  'class-not-loaded',
  'module-mismatch',
  'jdwp-unreachable',
  'helper-failed',
  'devtools-missing',
  'resource-needs-restart',
] as const

/** 一个热更新失败分类。 */
export type DevCauseCode = (typeof DEV_CAUSE_CODES)[number]

/** 分类 → 文案键（`Record` 收窄保证 zh/en 两个字典都有这一句）。 */
export const DEV_CAUSE_KEYS: Readonly<Record<DevCauseCode, DevLocaleKey>> = {
  'not-hot-swappable': 'services.dev.cause.notHotSwappable',
  'vm-rejected': 'services.dev.cause.vmRejected',
  'class-not-loaded': 'services.dev.cause.classNotLoaded',
  'module-mismatch': 'services.dev.cause.moduleMismatch',
  'jdwp-unreachable': 'services.dev.cause.jdwpUnreachable',
  'helper-failed': 'services.dev.cause.helperFailed',
  'devtools-missing': 'services.dev.cause.devtoolsMissing',
  'resource-needs-restart': 'services.dev.cause.resourceNeedsRestart',
}

/** 英文文案（键集与 zh 一致）。 */
const en: Record<DevLocaleKey, string> = {
  'debug.title': 'Debug',
  'services.title': 'Services',
  'services.empty': 'No service is running in this workspace. Start one from Run Configurations or the editor gutter ▶.',
  'services.tab.threads': 'Threads & Variables',
  'services.tab.console': 'Console',
  'services.act.stop': 'Stop',
  'services.act.startDebug': 'Start debugging (launch and attach)',
  'services.act.resume': 'Resume program',
  'services.act.pause': 'Pause',
  'services.act.over': 'Step Over',
  'services.act.into': 'Step Into',
  'services.act.out': 'Step Out',
  'services.act.attach': 'Reattach debugger',
  'services.act.viewBreakpoints': 'View breakpoints',
  'services.act.muteBreakpoints': 'Mute breakpoints',
  'services.act.unmuteBreakpoints': 'Unmute breakpoints',
  'services.act.dev': 'Hot reload (this instance)',
  'services.dev.off': 'Hot reload: off (click to enable it for this instance)',
  'services.dev.on': 'Hot reload: on (click to turn it off for this instance)',
  'services.dev.failed': 'Hot reload: failed — {p1} (click to turn it off for this instance)',
  'services.dev.noReason': 'the reason is unknown',
  'services.dev.line.hotReloaded': 'Hot reload: {p1} class(es) replaced · module {p2} · {p3}ms',
  'services.dev.line.restarted': 'Hot reload: structural change, container restarted ({p1} class(es) · module {p2} · {p3}ms)',
  'services.dev.line.failed': 'Hot reload: failed ({p1})',
  'services.dev.line.compileFailed': 'Hot reload: compile failed · module {p1} · {p2}',
  'services.dev.line.warning': 'Hot reload: {p1} ({p2})',
  'services.dev.rootModule': 'root module',
  // ── 热更新失败分类（稳定 code → 本地化人话）────────────────────────
  'services.dev.cause.notHotSwappable': 'This instance was not started in debug mode (no spring-boot-devtools), so the change cannot be applied in place. Rerun this instance to apply it; the process is still running (not restarted).',
  'services.dev.cause.vmRejected': 'The JVM rejected this class change (structural changes cannot be replaced in place by JDI). Rerun this instance to apply it; the process is still running.',
  'services.dev.cause.classNotLoaded': 'The compiled classes are not loaded in the running JVM yet. Save again after they are used, or rerun this instance.',
  'services.dev.cause.moduleMismatch': "The compiled module is not on the running instance's classpath. Start from a run configuration that includes it, or rerun this instance.",
  'services.dev.cause.jdwpUnreachable': 'The JVM JDWP port cannot be reached, so JDI hot reload cannot run. Check that the process is still alive; if needed, turn hot reload off and on again, or rerun this instance.',
  'services.dev.cause.helperFailed': 'The JDI hot reload helper did not finish normally. Try again; if it keeps failing, rerun this instance.',
  'services.dev.cause.devtoolsMissing': 'spring-boot-devtools is not on the classpath and was not found in ~/.m2; structural changes cannot restart the Spring context and need a rerun of this instance.',
  'services.dev.cause.resourceNeedsRestart': 'Resources were saved (src/main/resources) and cannot be applied in place on this instance. Rerun this instance to apply them; hot reload is still watching and the process is still running (not restarted).',
  'services.dev.causeDetail': 'detail: {p1}',
  // ── 调试工具条禁用原因（pass3 票 02）──────────────────────────────
  'services.why.busy': 'the previous action is still running',
  'services.why.notAttached': 'the debugger is not attached',
  'services.why.notPaused': 'the program is not paused',
  'services.why.paused': 'the program is already paused',
  'services.why.noBreakpoints': 'there is no breakpoint yet',
  'services.why.notRunning': 'there is no running instance',
  'services.why.noStart': 'there is no debugging configuration to start',
  'services.why.noRerun': 'there is nothing to rerun',
  'services.bp.title': 'Breakpoints',
  'services.bp.close': 'Close breakpoint list',
  'services.bp.empty': 'No breakpoints yet. Click the gutter to the left of a line.',
  'services.bp.remove': 'Remove this breakpoint',
  'services.bp.removeAll': 'Remove all',
  'services.bp.edit': 'Edit breakpoint options',
  'services.bp.save': 'Save',
  'services.bp.cancel': 'Cancel',
  'services.bp.badgeCondition': 'if',
  'services.bp.badgeHit': 'hits',
  'services.bp.badgeLog': 'log',
  'services.bp.conditionLabel': 'Condition (pause only when true)',
  'services.bp.hitLabel': 'Hit count (pause / log only when matched)',
  'services.bp.logLabel': 'Log message (print and continue)',
  'services.bp.conditionPlaceholder': 'e.g. count > 3',
  'services.bp.hitPlaceholder': 'e.g. >= 3, == 5, % 2; empty = every hit',
  'services.bp.logPlaceholder': 'e.g. i = {i}',
  'services.bp.logHint': 'Hit count supports >=, >, ==, <=, <, !=, % or a positive integer; log messages use {expression} placeholders; leave all empty for a plain breakpoint.',
  'services.watch.title': 'Watches',
  'services.watch.addHint': 'Add watch expression (Enter)',
  'services.watch.add': 'Add watch expression',
  'services.watch.remove': 'Remove watch',
  'services.watch.edit': 'Edit expression',
  'services.watch.save': 'Save expression',
  'services.watch.cancel': 'Cancel editing',
  'services.watch.empty': 'No watches yet: add one above; it is remembered and evaluated automatically when paused',
  'services.watch.inactive': 'Not paused — watches evaluate when paused',
  'services.watch.evaluating': 'Evaluating…',
  'services.watch.waiting': 'Waiting to evaluate',
  'services.debugOutput.title': 'Debug output',
  'services.debugOutput.empty': 'Logpoint output appears here',
  'services.noThread': 'No threads',
  'services.noFrames': 'Paused, but the call stack is not available yet',
  'services.notPaused': 'Not paused',
  'services.stepping': 'Stepping: the program is still running; this view updates when it stops',
  'services.running': 'Resuming: the program is still running; this view updates when it stops',
  'services.pausing': 'Pausing…',
  'services.exited': 'The debug session has ended (the program exited)',
  'services.detached': 'The debugger is not attached',
  'services.attaching': 'Attaching the debugger…',
  'services.frames': 'Call stack',
  'services.noVariables': 'No locals in this frame: the class has no LocalVariableTable (maven-compiler-plugin sets <debug>false</debug>; IDEA always compiles with -g, which is why it shows there). Drop that setting or build once in IDEA.',
  'services.evaluateHint': 'Evaluate expression (Enter)',
  'services.split.tree': 'Resize the application list',
  'services.split.frames': 'Resize the call stack',
}

/** 当前是不是中文界面。 */
function chinese(): boolean {
  if (typeof document === 'undefined') return true
  const lang = (document.documentElement.lang || navigator.language || '').toLowerCase()
  return lang.startsWith('zh')
}

/**
 * 取一条开发模式文案。
 * @param key - 键。
 * @param params - `{p1}` 模板参数。
 * @returns 文案。
 */
export function devT(key: DevLocaleKey, params?: Record<string, unknown>): string {
  const template = chinese() ? zh[key] : en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/gu, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}
