/**
 * `dsh-ide-runs` 组件的配置：手写 interface + `z<RunsConfig>`。
 *
 * 这是 DSH 里函数入口插件的标准写法（对照 `@deepseek-ai/dsh-agent-tool-presentation`）：
 * schemastery 没有 `z.infer`，`z<T>` 就是 `Schema<T, T>`。
 *
 * 单独成文件是为了让 `service.ts` 能只依赖配置类型，不必回头 import 插件入口
 * （那会形成循环）。
 *
 * ⚠️ 拆包之前这里是整包的 `DevtoolsConfig`（`git` + `runs` + `logLevel` 三段）。
 * 拆成两个组件包之后每个包只认自己那一段 —— loader 是把**这一行**的
 * `config:` 段喂给这一行的 `Config` 校验的。
 */
import z from '@deepseek-ai/schemastery'

/** 生效配置（W7：v1 语言服务生命周期与 runs 侧 JDTLS 旧字段已删除）。 */
export interface RunsConfig {
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  /** ★ 官方出面板就关这个。 */
  readonly panel: boolean
  /** ★ 官方出工具就关这个。 */
  readonly tools: boolean
  /**
   * 同时**启动**的 run 上限，超出的排队。
   *
   * ★ 管的是"启动"不是"在跑"：Spring 启动那几秒最吃 CPU/内存，
   * 起来了就把槽位让给下一个。所以上限 3 时可以跑着 5 个服务。
   * ≤0 表示不限。
   */
  readonly maxConcurrentRuns: number
  /**
   * 等前置中间件（`dependsOn`）就绪的上限。
   *
   * 超时后照常启动，但在 run 上挂一句 note 说明"等谁等超时了"。
   * 一直等下去的话用户看到的是"排队中"卡死，还看不出在等什么。
   * ≤0 表示不限（永远等）。
   */
  readonly middlewareReadyMs: number
  /**
   * 每条流的**内存**日志窗口（stdout / stderr 各一份）。
   *
   * 溢出时保留**尾部**（`SubprocessCollect` 的语义，实测见 §6.2 验证 2）。
   * 256 KB 够放一次完整的 Spring Boot 启动，又不至于把宿主撑爆。
   */
  readonly logMaxBytes: number
  /**
   * 完整日志落盘的上限；`0` 表示不落盘。
   *
   * 落盘之后 `logSpillPath` 会指过去 —— 内存窗口丢过数据时，面板上
   * 可以告诉用户"完整日志在哪个文件里"。
   */
  readonly logSpillBytes: number
  /**
   * 停止时的 SIGTERM→SIGKILL 宽限期。
   *
   * **必填、没有默认值是设计稿的要求**（§6.8）—— 这里给一个配置默认值，
   * 但语义仍然是"必须显式决定"。10 秒够 Spring Boot 跑完 shutdown hook
   * 从 Nacos 摘除注册。
   */
  readonly graceMs: number
  /** 有 run 在跑时的推送间隔。日志面板的"实时"感由它决定。 */
  readonly logPollMs: number
  /** 全停了之后的推送间隔（省点电）。 */
  readonly idlePollMs: number
  /**
   * 一个工作区最多几条**运行配置**（v3）。
   *
   * ★ 用户长期积累的配置。上限只为"重建/脚本出错时别把存储撑爆"。
   * ≤0 表示不限。
   */
  readonly launchMaxConfigs: number

  // ── 开发模式（Dev Mode） ──────────────────────────────────────────
  //
  // 用扁平键而不是嵌套对象：schemastery 的嵌套 object 在这里没有先例，
  // 扁平键的默认值与校验最简单，也不会在 loader 那一层引入新的形状。
  /** 开发模式总开关。 */
  readonly devEnabled: boolean
  /** 指定 java 可执行文件；空串 = `JAVA_HOME/bin/java` → PATH。 */
  readonly devJavaPath: string
  /** JDWP 端口（被占用时宿主自动往后找）。 */
  readonly devJdwpPort: number
  /** 额外的 JVM 参数（`-Xmx1g` 等）。 */
  readonly devJvmArgs: string[]
  /** 额外的 classpath 条目（绝对路径，或相对工作区根）。 */
  readonly devExtraClasspath: string[]
  /** 单次模块编译超时。 */
  readonly devCompileTimeoutMs: number
  /** 文件变化防抖。 */
  readonly devDebounceMs: number
  /** JRebel agent jar；空串 = 不用 JRebel。 */
  readonly devJrebelJar: string
  /** 是否把 java 当成 JBR 用（加 `-XX:+AllowEnhancedClassRedefinition`）。 */
  readonly devUseJbr: boolean
  /** `mvn -o` 失败时是否允许联网重试一次。 */
  readonly devAllowOnline: boolean

}

/**
 * 配置 schema。
 *
 * `panel` / `tools` 这两个开关是「官方出面板就关这个」逃生门：官方一旦自己出
 * 启动管理面板或工具，用户不必卸载本插件，改配置即可。
 */
export const Config: z<RunsConfig> = z.object({
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
  enabled: z.boolean().default(true),
  panel: z.boolean().default(true),
  tools: z.boolean().default(true),
  maxConcurrentRuns: z.number().default(3),
  middlewareReadyMs: z.number().default(60000),
  logMaxBytes: z.number().default(256 * 1024),
  logSpillBytes: z.number().default(8 * 1024 * 1024),
  graceMs: z.number().default(10000),
  logPollMs: z.number().default(400),
  idlePollMs: z.number().default(2000),
  launchMaxConfigs: z.number().default(120),

  // ── 开发模式（Dev Mode） ──
  devEnabled: z.boolean().default(true),
  devJavaPath: z.string().default(''),
  devJdwpPort: z.number().min(1).max(65535).default(5005),
  devJvmArgs: z.array(z.string()).default([]),
  devExtraClasspath: z.array(z.string()).default([]),
  devCompileTimeoutMs: z.number().min(1_000).default(300_000),
  devDebounceMs: z.number().min(0).default(400),
  devJrebelJar: z.string().default(''),
  devUseJbr: z.boolean().default(false),
  devAllowOnline: z.boolean().default(true),

})
