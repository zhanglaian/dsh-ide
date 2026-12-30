/**
 * **构建工具的元数据常量**（票 37 新增，纯常量、零依赖）。
 *
 * 拆出构建工具包之后，语言插件（lang-java）源码里不能再出现任何具体构建工具词
 * （`test/lang-java-maven-convergence.test.mjs` 收紧为「零 Maven 词、且不 import
 * 构建工具包」），但它仍然要回答两个**与具体工具无关**的问题：
 *
 * 1. 「工作区根有哪些构建描述文件」—— 用来读项目要求的 Java 版本；
 * 2. 「Spring Boot 模板的兜底执行策略 / 运行实例分类的历史值」—— 行为冻结。
 *
 * 这些「生态事实」收在 shared 一处，语言插件只 import 常量，不知道背后是哪个
 * 构建工具；加第二/第三个构建工具时只在这里补名单。本模块**不含类型与逻辑**，
 * 也不构成第二个契约。
 *
 * ## ⚠️ 临时债务（票 38 评估）
 *
 * ADR-0018 的中立契约面本来**不该出现具体构建工具词**，本模块只承载「已知构建
 * 元数据约定」的常量（构建描述文件名 / Java 版本属性键 / 兜底 via / 记录分类）。
 * 等构建工具包能通过注册面声明自己的元数据（或语言插件拿到「构建要求端口」）后，
 * 本模块应由注册面数据取代并删除。在那之前：不要往这里加逻辑、类型或 import，
 * 也不要把它加入 `test/build-neutrality.test.mjs` 的扫描目标/白名单 —— 它的豁免
 * 是显式记录在这里的债务，不表示它"干净"。
 */

/**
 * 已知的构建描述文件名（工作区相对；按优先级）。
 *
 * 语言插件只拿它做「工作区根有没有构建文件」的通用探测（例如读 Java 版本要求），
 * 具体哪个工具管这个工作区由构建工具注册面自己判断。
 */
export const BUILD_DESCRIPTOR_FILES = [
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
] as const

/**
 * Java 版本要求在构建描述文件里的属性键（按优先级；来自各构建工具的约定）。
 *
 * 语言插件按名单读**通用** `<properties>` 声明，不认具体构建工具：
 * `maven.compiler.release` 是编译器目标平台、`java.version` 是 Spring Boot 生态
 * 常用键，source/target 是更老的写法；Gradle 的 `sourceCompatibility` 不是属性
 * 形态，本名单不含（由 Gradle 适配器自己的环境检查负责）。
 */
export const JAVA_VERSION_PROPERTY_KEYS = [
  'maven.compiler.release',
  'java.version',
  'maven.compiler.source',
  'maven.compiler.target',
] as const

/**
 * Spring Boot 运行模板「兜底模式」的执行策略 id（历史行为：构建工具执行器）。
 *
 * 为什么在 shared：模板归语言插件（`spring-boot` 的 into 字段/参数拼法都是
 * Java 知识），但兜底策略要引用构建工具注册的 via id；语言插件不能写具体工具名，
 * 所以把这个**生态默认值**收在 shared，构建工具包注册的 via 用同一个 id。
 * 没装对应构建工具包时，兜底模式会得到核心的「没有注册该执行策略」可读错误
 * （与拆包前一致）。
 */
export const BUILD_FALLBACK_VIA = 'maven'

/**
 * JVM 运行配置模板的**历史记录分类**（`RunRecord.kind`，只影响图标与日志分组）。
 *
 * 拆包前 spring-boot / java-application 模板都写 `recordKind: 'maven'`；行为冻结
 * （老记录、图标分组都不能漂），所以值留在 shared，语言插件不直接写这个词。
 */
export const DEFAULT_JVM_RUN_RECORD_KIND = 'maven'
