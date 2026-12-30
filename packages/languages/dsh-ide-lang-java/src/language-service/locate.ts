/**
 * jdtls（Eclipse JDT Language Server）的**定位、启动参数与 JDK 解析**（0.7 票 03：
 * 整份从 core `runs/src/lsp/jdtls.ts` 搬进 Java 语言插件）。
 *
 * ## 从哪来（不做静默下载）
 *
 * 判据按顺序（票 05 起**只有**这三种来源，不再读 env / 系统 JDK）：
 * 1. **手动模式**下设置里显式给的路径（安装根目录，或直接指向 launcher jar）；
 * 2. 托管新根 `~/.dsh/dshIDE/language-servers/java/<版本>/`（安装器落位处，
 *    版本目录从新到旧扫）；自动模式只认这一个；
 * 3. 旧根 `~/.dsh/dshIDE/jdtls/<版本>/` 与更早的 npm 工具根
 *    `~/.dsh/dshIDE/language-services/`（只读识别：老用户装过的继续可用，
 *    不迁移不删除，ADR-0027 第 10 条 / ADR-0032）；
 * 4. 都没有 → **不可用**，但带一条能照做的 `hint`（下载地址、放哪）。
 *
 * 为什么不"首次触发自动下载 100MB"：那个时刻恰好是用户按 Ctrl+点击的一瞬间，
 * 他看着一个转圈的跳转按钮，不知道在等什么；内网/离线环境直接失败。安装是一个
 * **显式动作**（设置里点一下、带进度和校验），不做成隐式副作用。
 *
 * ## JDK 从哪来（票 05 起：托管 runtime 产物，不读 env）
 *
 * `15664a9` 曾经从 env 的 `JAVA_HOME` / 工具链 `jdk.path` / 扫盘里挑能跑 jdtls 的
 * JDK，再加一道「需要 JDK 21」的门槛（`pickJdkRuntimeForJdtls` /
 * `jdkTooOld`）。票 05 把这条线整体退役：启动用的 JDK 由 `jdk` 运行时产物的
 * `inspect` 给出绝对路径（自动 = 托管 pin，手动 = 用户路径，零校验）。
 * 本模块只剩**版本读取工具**（`javaVersionOfHome` / `javaMajorOf`）与 jdk home /
 * 可执行文件的路径归一 —— 它们只服务产物 `inspect` 与 settings 事实，不参与选
 * 运行时。
 *
 * ## 为什么这一层要能单测
 *
 * 它决定"能不能起来"，而错误只会在真机上表现为"语言服务不可用"。所以 fs 探测
 * 是注入的（`ProbeFs`），判据全是纯函数。
 */

import { join } from 'node:path'
import { ideCacheDirOf, ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'

/** 需要探测的文件系统能力（注入，便于单测）。 */
export interface ProbeFs {
  exists(path: string): Promise<boolean>
  listDir(path: string): Promise<readonly string[]>
  /** 读文本文件（读不到返回 undefined；JDK `release` 用）。 */
  readText?(path: string): Promise<string | undefined>
}

/** 一个可用的 jdtls 安装。 */
export interface JdtlsLocation {
  /** 安装根目录。 */
  readonly root: string
  /** `plugins/org.eclipse.equinox.launcher_*.jar` 的绝对路径。 */
  readonly launcherJar: string
  /** `config_win` / `config_linux` / `config_mac` 的绝对路径。 */
  readonly configDir: string
}

/** 定位结果。 */
export type JdtlsLookup =
  | {
      readonly ok: true
      readonly location: JdtlsLocation
      /** `configured` = 设置显式给的；`global` = 新全局安装根；`legacy` = 旧 jdtls 根。 */
      readonly source: 'configured' | 'global' | 'legacy'
    }
  | { readonly ok: false; readonly reason: string; readonly hint: string }

/**
 * 这个平台的 configuration 目录候选（新发行版在 macOS 上分 arm64）。
 * @param platform - `process.platform` 的值。
 * @returns 候选目录名，按优先级。
 */
export function configDirNames(platform: string): readonly string[] {
  if (platform === 'win32') return ['config_win']
  if (platform === 'darwin') return ['config_mac_arm64', 'config_mac', 'config_mac_arm']
  return ['config_linux']
}

/**
 * 在 `plugins/` 里挑 launcher jar。
 *
 * 取**版本号最大**的那个：同一个安装目录里可能并存几个（升级残留），挑错就起不来。
 * @param entries - `plugins/` 下的文件名。
 * @returns 文件名；没有时 undefined。
 */
export function pickLauncherJar(entries: readonly string[]): string | undefined {
  const jars = entries.filter((name) => /^org\.eclipse\.equinox\.launcher_.+\.jar$/u.test(name))
  if (jars.length === 0) return undefined
  return [...jars].sort((left, right) => compareVersions(left, right)).at(-1)
}

/**
 * 文件名里的版本号比较（`1.7.900.v20240614-0915` 这类）。
 * @param left - 文件名。
 * @param right - 文件名。
 * @returns 负数 / 0 / 正数。
 */
function compareVersions(left: string, right: string): number {
  const number = (name: string): string => /_([\d.]+)/u.exec(name)?.[1] ?? '0'
  const a = number(left).split('.').map((part) => Number(part) || 0)
  const b = number(right).split('.').map((part) => Number(part) || 0)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  // 版本号一样时按全名比（`v20240614` 这类时间戳后缀）
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 一个目录是不是 jdtls 安装根。
 * @param root - 候选根目录。
 * @param platform - 平台。
 * @param fs - 探测能力。
 * @returns 定位结果（`ok: false` 时只说这个目录为什么不行）。
 */
async function inspectRoot(
  root: string,
  platform: string,
  fs: ProbeFs,
): Promise<JdtlsLocation | undefined> {
  const pluginsDir = `${root}/plugins`
  if (!(await fs.exists(pluginsDir))) return undefined
  const launcher = pickLauncherJar(await fs.listDir(pluginsDir))
  if (launcher === undefined) return undefined
  for (const name of configDirNames(platform)) {
    const configDir = `${root}/${name}`
    if (await fs.exists(configDir)) {
      return { root, launcherJar: `${pluginsDir}/${launcher}`, configDir }
    }
  }
  return undefined
}

/** jdtls 的下载说明（写进 UI，用户照做即可）。 */
export const JDTLS_DOWNLOAD_HINT =
  'Install the jdtls artifact from the language service settings page (or download jdtls from ' +
  'https://download.eclipse.org/jdtls/snapshots/?d and extract it into ' +
  '~/.dsh/dshIDE/language-servers/java/<version>/ so that the folder contains plugins/ and ' +
  'config_win|config_linux|config_mac*). The Java plugin also installs a managed JDK 21 to run it; ' +
  'if you prefer your own JDK, switch the JDK artifact to manual and point it at a JDK home. ' +
  'If jdtls does not start, the status line under this section names the real cause from its Eclipse log.'

/** 用户主目录（jdtls 的安装目录与索引目录都放它下面）。 */
export function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.'
}

/**
 * jdtls 的全局安装根（`~/.dsh/dshIDE/language-servers/java`；安装器唯一落位处）。
 *
 * 只定位、不创建：装不装、装哪一版由安装计划决定；这里只回答「已装的有哪些」。
 */
export function jdtlsCacheRoot(): string {
  return join(ideHomeDirOf(homeDir()), 'language-servers', 'java')
}

/**
 * jdtls 的**旧**安装根（`~/.dsh/dshIDE/jdtls`；只读识别，不迁移不删除）。
 *
 * 保留一个 minor：老用户装过的版本继续可用（ADR-0027 第 10 条）；新安装一律写
 * {@link jdtlsCacheRoot}，同时存在时新根优先。
 */
export function jdtlsLegacyRoot(): string {
  return join(ideHomeDirOf(homeDir()), 'jdtls')
}

/**
 * **更早的全局工具根**（`~/.dsh/dshIDE/language-services`；只读识别，不迁移不删除）。
 *
 * spec §3 与 ADR-0027 第 10 条要求 server 产物的 `inspect` 继续把两处旧根
 * （`language-services/`、`jdtls/<version>/`）识别为 `managed` 并附 reason
 * 「legacy install root」；这是一份**受支持**的只读兼容路径，不是"以防万一"的兜底：
 * 用户升级前手工解压到旧工具根里的 jdtls 继续可用。新安装一律写新根。
 */
export function languageServicesLegacyRoot(): string {
  return join(ideHomeDirOf(homeDir()), 'language-services')
}

/**
 * 一次 jdtls 定位的输入（`configuredPath` 为空串 = 扫全局安装根）。
 */
export interface LocateJdtlsOptions {
  readonly configuredPath: string
  /** 新全局安装根（`jdtlsCacheRoot()`；单测注入）。 */
  readonly cacheRoot: string
  /**
   * 旧根（只读；省略 = 只扫 `jdtlsLegacyRoot()`）。
   *
   * 顺序 = 数组顺序；自动模式只读这些根，不读配置路径。
   */
  readonly legacyRoots?: readonly string[] | undefined
  readonly platform: string
  readonly fs: ProbeFs
}

/**
 * 找到一套可用的 jdtls。
 *
 * 顺序：显式配置 → 新全局安装根 → 旧根（只读）。两个根都扫版本目录、新到旧，
 * 同一版本号目录里挑 launcher 版本最高的那套。
 *
 * @param options - 配置里的路径、两个安装根、平台与探测能力。
 * @returns 定位结果（`source` 告诉调用方"生效来源"）。
 */
export async function locateJdtls(options: LocateJdtlsOptions): Promise<JdtlsLookup> {
  const configured = options.configuredPath.trim()
  if (configured !== '') {
    /*
     * ★ 手动模式的**窄例外**（spec §5.2 / ADR-0032 §2）：服务本体是「目录 / 归档」
     * 形状，不能把目录当命令 spawn —— 必须先在里面定位 launcher jar + config 目录才
     * 能构造 argv。所以这里做的是**结构解析**（"能不能拼出启动命令"），不是版本 /
     * 门槛校验：用户填的 JDK 17、奇怪的目录布局都不拦，只有"拼不出命令"才失败，
     * 且失败消息带上他填的路径。绝不回退托管 / 自动来源。
     */
    // 允许直接指 launcher jar：那样 root 是它上面的两级
    if (/\.jar$/iu.test(configured)) {
      const root = configured.replace(/\/plugins\/[^/]+$/u, '')
      const location = await inspectRoot(root, options.platform, options.fs)
      if (location !== undefined) return { ok: true, location, source: 'configured' }
      return {
        ok: false,
        reason:
          `cannot construct a jdtls launch command from the configured path ${configured}: ` +
          'the jar must be a jdtls launcher jar under plugins/ (structural resolution only — ' +
          'manual mode does not validate the JDK version or minimum requirements)',
        hint: JDTLS_DOWNLOAD_HINT,
      }
    }
    const location = await inspectRoot(configured.replace(/[/\\]+$/u, ''), options.platform, options.fs)
    if (location !== undefined) return { ok: true, location, source: 'configured' }
    return {
      ok: false,
      reason:
        `cannot construct a jdtls launch command from the configured path ${configured}: ` +
        'expected a jdtls install root with plugins/org.eclipse.equinox.launcher_*.jar and a ' +
        'config_win|config_linux|config_mac* folder (structural resolution only — manual mode ' +
        'does not validate the JDK version or minimum requirements)',
      hint: JDTLS_DOWNLOAD_HINT,
    }
  }

  const legacyRoots = options.legacyRoots ?? [jdtlsLegacyRoot()]
  const roots: readonly { readonly root: string; readonly source: 'global' | 'legacy' }[] = [
    { root: options.cacheRoot, source: 'global' },
    ...legacyRoots.map((root) => ({ root, source: 'legacy' as const })),
  ]
  for (const { root, source } of roots) {
    if (!(await options.fs.exists(root))) continue
    // 版本目录：取字典序最大的（`1.54.0-2025…` > `1.40.0-2025…`）
    const versions = [...(await options.fs.listDir(root))].sort().reverse()
    for (const version of versions) {
      const location = await inspectRoot(`${root}/${version}`, options.platform, options.fs)
      if (location !== undefined) return { ok: true, location, source }
    }
  }

  return { ok: false, reason: 'jdtls is not installed', hint: JDTLS_DOWNLOAD_HINT }
}

/**
 * 启动 jdtls 用的 argv。
 *
 * 参数含义（都是 Eclipse Equinox 的硬要求，少一个就起不来）：
 * - `-Declipse.application=org.eclipse.jdt.ls.core.id1` + `-Declipse.product=…`：选应用；
 * - `-Dosgi.bundles.defaultStartLevel=4`：必须 4，否则 bundle 不激活；
 * - `-configuration` / `-data`：配置目录与**工作区索引目录**（每个 DSH 工作区一份，
 *   分开才不会互相打架）；
 * - `--add-modules=ALL-SYSTEM` 与两个 `--add-opens`：JDK 17+ 模块系统下反射要用；
 * - `-Dstdout.encoding` / `-Dstderr.encoding`（JDK 18+ 认）与 `-Dsun.*.encoding`
 *   （JDK 17 认）：让子 JVM 把日志写成 **UTF-8**。不写的话中文 Windows 上是 GBK，
 *   我们按 UTF-8 解就是 `11�� 20 …` 那种乱码。
 *   ⚠️ 故意**不设** `-Dfile.encoding`：那会改 jdtls 读写源码文件的默认编码，
 *   老工程的 GBK 源码会被读错；日志乱码用 stdout/stderr 两个开关就够了。
 * @param options - 安装位置、java 可执行文件、索引目录、堆上限与 JVM agent。
 * @returns 可执行 argv。
 */
export function jdtlsArgv(options: {
  readonly javaPath: string
  readonly location: JdtlsLocation
  readonly dataDir: string
  readonly maxHeapMb?: number
  /** 需要挂到 jdtls 子 JVM 上的 javaagent jar（例如项目 classpath 里的 Lombok）。 */
  readonly javaAgents?: readonly string[]
}): string[] {
  const heap = options.maxHeapMb ?? 1024
  const agents = (options.javaAgents ?? [])
    .map((file) => file.trim())
    .filter((file) => file !== '')
    .map((file) => `-javaagent:${file}`)
  return [
    options.javaPath,
    '-Declipse.application=org.eclipse.jdt.ls.core.id1',
    '-Dosgi.bundles.defaultStartLevel=4',
    '-Declipse.product=org.eclipse.jdt.ls.core.product',
    '-Dlog.level=ERROR',
    '-Dstdout.encoding=UTF-8',
    '-Dstderr.encoding=UTF-8',
    '-Dsun.stdout.encoding=UTF-8',
    '-Dsun.stderr.encoding=UTF-8',
    `-Xmx${String(heap)}m`,
    '--add-modules=ALL-SYSTEM',
    '--add-opens',
    'java.base/java.util=ALL-UNNAMED',
    '--add-opens',
    'java.base/java.lang=ALL-UNNAMED',
    ...agents,
    '-jar',
    options.location.launcherJar,
    '-configuration',
    options.location.configDir,
    '-data',
    options.dataDir,
  ]
}

/**
 * jdtls 配置 schema 里的两个命名空间键（见 {@link jdtlsSettings} 的注释）。
 *
 * 字面量**必须**是 jdtls 协议键本身：jdtls 的 schema 就是 `java.import.maven.*` /
 * `java.maven.*`，换名字 jdtls 直接不认设置（0.6 行为回归）。仓库的「语言插件源码
 * 零构建工具词」守卫对这两处字面量走**显式 jdtls 协议键 allowlist**（仓库根的
 * lang-java 收敛守卫 `test/lang-java-*-convergence.test.mjs`），其它构建工具词在语言
 * 插件里仍然严格禁止 —— 不要用转义/拼接技巧绕过守卫（那会让守卫打印的不变量失真）。
 */
const JDTLS_IMPORT_NAMESPACE = 'maven'
const JDTLS_BUILD_NAMESPACE = 'maven'

/**
 * jdtls 扫描/导入工程时要跳过的目录（`java.import.exclusions`，工作区相对 glob）。
 *
 * ## 为什么显式写全（不能只写增量）
 *
 * jdtls 对这个键的语义是**覆盖默认值**：只写一条也会把 `node_modules` 从排除表里
 * 放回来，等于用一次修复换一次退化。所以这里把 jdtls 自己的默认项也照抄
 * （`node_modules`、`.metadata`、`archetype-resources`），并把默认项里 `META-INF`
 * 下那份构建文件清单放宽成整个 `META-INF` 目录（它本来就不是工程根，而且仓库守卫
 * 不允许语言插件源码出现具体工具词）。再补 DSH 场景里两类**不是用户工程**的目录：
 *
 * - `.agents/`：agent worktree（整份仓库的第二份拷贝）。导入它 = 同一套
 *   module 再导一次：索引翻倍、构建导入各跑一遍，而且 worktree 随时会被
 *   删掉，jdtls 的工程注册会留下悬空项。
 * - `.fixtures/android-real/`：缺 wrapper / `local.properties` 的移动端夹具
 *   （构建文件却完整）。jdtls 会把它当真工程导入，卡在插件解析/下载上，工作区
 *   初始化停在 21%，`.index` 一个都建不出来 —— 表现就是"每次启动都重新索引"。
 *
 * ★ 这里**只排掉真正会卡住的那个夹具**，不再整片排掉 `.fixtures/`：仓库里的
 * 示例 Java 工程（`boot-shop` / `cloud-shop`）是用户真会打开来改的代码，把它们
 * 排除掉 = jdtls 永远拿不到它们的依赖 classpath，「搜索里搜不到 jar 里的类」。
 * 判断标准是"这份目录会不会让导入卡死"，不是"它是不是在 fixtures 目录下"。
 *
 * 匹配语义是**绝对路径**（jdtls 拿工程目录的绝对路径去比 glob），所以把
 * `.fixtures/android-real` 单独作为工作区根打开时它自己也会被排掉。这种情况由
 * {@link jdtlsImportExclusions} 收回：根目录自己命中的规则不生效。
 *
 * @see https://github.com/eclipse-jdtls/eclipse.jdt.ls/blob/master/org.eclipse.jdt.ls.core/src/org/eclipse/jdt/ls/core/internal/preferences/Preferences.java
 */
export const JDTLS_IMPORT_EXCLUSIONS: readonly string[] = Object.freeze([
  '**/node_modules/**',
  '**/.metadata/**',
  '**/archetype-resources/**',
  '**/META-INF/**',
  '**/.git/**',
  '**/.agents/**',
  // 脚本的临时产物目录（本仓库 `scripts/*` 与 .gitignore 都用 `.tmp/`）：里面是
  // 生成物 / 压测数据，不是用户工程 —— 让 jdtls 去导它们只会把整次导入拖垮。
  '**/.tmp/**',
  // 文件夹本身和它下面的内容都要排：导入器拿工程目录的绝对路径去比，`…/android-real/**`
  // 匹配不到目录自己（末尾没有分隔符），会漏掉这个夹具。
  '**/.fixtures/android-real',
  '**/.fixtures/android-real/**',
])

/** `**\/<目录>` / `**\/<目录>/**` 两种形状的排除项 → 中间那段路径。 */
const EXCLUDED_SEGMENT = /^\*\*\/(.+?)(?:\/\*\*)?$/u

/**
 * 工作区根是不是**就落在**这条排除规则指向的目录里。
 *
 * @param root - 工作区绝对路径。
 * @param pattern - `**\/<目录>/**` 形状的排除项。
 * @returns 根目录命中时为 `true`。
 */
function rootIsInside(root: string, pattern: string): boolean {
  const segment = EXCLUDED_SEGMENT.exec(pattern)?.[1]
  if (segment === undefined) return false
  const normalized = `/${root.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '')}/`
  return normalized.includes(`/${segment}/`)
}

/**
 * 这个工作区的排除表：默认表去掉"根目录自己命中的那几条"。
 *
 * 为什么要按根裁：排除表是按绝对路径匹配的，用户直接把 `.fixtures/android-real`
 * 或某个 agent worktree 当工作区打开时，它是**用户要编辑的工程**，被排除掉就
 * 只剩"散装源码"（无 classpath、搜不到依赖 jar 里的类）。裁掉自己命中的规则之后，
 * 打开仓库根时仍然排除它们，单独打开时正常工作。
 *
 * @param root - 工作区绝对路径；缺省/空串 = 用整张默认表。
 * @returns 本次 `initialize` 要下发的排除表。
 */
export function jdtlsImportExclusions(root?: string): readonly string[] {
  if (root === undefined || root.trim() === '') return [...JDTLS_IMPORT_EXCLUSIONS]
  return JDTLS_IMPORT_EXCLUSIONS.filter((pattern) => !rootIsInside(root, pattern))
}

/**
 * jdtls 的 `initializationOptions.settings`（对齐文档 §6.4）。
 *
 * ## 为什么必须关掉 `java.autobuild.enabled`
 *
 * jdtls（Eclipse JDT）在依赖导入后会**用自己的 ecj 编译器构建工作区**，产物
 * 写到各模块的 `target/classes` —— 也就是构建工具/javac 的输出目录。而 jdtls 这
 * 里没有挂 Lombok agent，`@Slf4j` 之类的类全部解析失败；ecj 的做法是"带着错误
 * 继续生成 class"，这些 class 里嵌着 `Unresolved compilation problems`，运行到
 * 就抛 `java.lang.Error`。
 *
 * 结论：语言服务只做导航/补全，**不产出 class**；构建永远交给构建工具。
 * @param options - JDK home、构建工具的用户设置文件路径、工作区根。
 * @returns settings 对象。
 */
export function jdtlsSettings(options: {
  readonly jdkHome?: string
  readonly mavenUserSettings?: string
  /** 本机 JDK（`java.configuration.runtimes`；空数组 = 不下发）。 */
  readonly runtimes?: readonly {
    readonly name: string
    readonly path: string
    readonly default?: true
  }[]
  /** 工作区绝对路径；用来裁掉"根目录自己命中"的排除规则（见 {@link jdtlsImportExclusions}）。 */
  readonly root?: string
}): Record<string, unknown> {
  const configuration: Record<string, unknown> = {
    ...(options.runtimes === undefined || options.runtimes.length === 0
      ? {}
      : { runtimes: [...options.runtimes] }),
    ...(options.mavenUserSettings === undefined
      ? {}
      : { [JDTLS_BUILD_NAMESPACE]: { userSettings: options.mavenUserSettings } }),
  }
  return {
    java: {
      ...(options.jdkHome === undefined ? {} : { 'jdt.ls.java.home': options.jdkHome }),
      /*
       * ⚠️ 这些键是 **jdtls 自己的配置 schema**（`java.import.maven.*` /
       * `java.configuration.maven.*` 协议字段），不是语言插件对构建工具的集成：改名
       * jdtls 就不认设置。仓库守卫「语言插件源码零构建工具词」对**这些协议键字面量**
       * 有显式 allowlist（见仓库根的 lang-java 收敛守卫），其它构建工具词仍然严格禁止。
       */
      /*
       * `exclusions` 与 `java.import` 下已有的开关同级。为什么要排除 `.agents` /
       * `.fixtures/android-real` 见 {@link JDTLS_IMPORT_EXCLUSIONS} 的注释：它们是
       * 第二份拷贝 / 会卡住导入的夹具，不是用户要编辑的工程；其它示例工程必须能被
       * 导入，否则它们的依赖 jar 不在 classpath 上，搜索里就看不到 jar 里的类。
       */
      import: {
        [JDTLS_IMPORT_NAMESPACE]: { enabled: true },
        exclusions: [...jdtlsImportExclusions(options.root)],
      },
      [JDTLS_BUILD_NAMESPACE]: {
        downloadSources: true,
      },
      /*
       * 用户 settings 的协议键在 `java.configuration.maven.*`，不在旧的
       * `java.maven.*` 命名空间下；同时 `configuration` 里还有 runtimes。
       */
      ...(Object.keys(configuration).length === 0 ? {} : { configuration }),
      // ★ 不许写 target/classes：详见上面注释（ecj 错误标记会污染构建产物）
      autobuild: { enabled: false },
      completion: { enabled: true },
      referencesCodeLens: { enabled: false },
      signatureHelp: { enabled: true },
      format: { enabled: false },
    },
  }
}

/**
 * 版本字符串 → Java 主版本（`21.0.5` → 21，`1.8.0_392` → 8）。
 *
 * 判据在这个子目录里自带一份（不 import 别处），让 language-service 可以独立成
 * 纯模块；口径由单测钉住。
 * @param version - 版本字符串（可空）。
 * @returns 主版本；解析不出来时 undefined。
 */
export function javaMajorOf(version: string | undefined): number | undefined {
  if (version === undefined) return undefined
  const match = /^(\d+)(?:\.(\d+))?/u.exec(version.trim())
  if (match === null) return undefined
  const first = Number(match[1])
  if (!Number.isFinite(first)) return undefined
  if (first === 1) {
    const second = match[2] === undefined ? undefined : Number(match[2])
    return second !== undefined && Number.isFinite(second) ? second : undefined
  }
  return first
}

/**
 * JDK 路径 → JDK home。
 *
 * 接受三种写法：JDK 根（`…/zulu21`）、`bin`（`…/zulu21/bin`）、java 可执行文件
 * （`…/zulu21/bin/java`）。判据与 0.6 core 的 `jdkHomeOf` 一致。
 * @param raw - 用户配置/环境变量给的路径。
 * @returns JDK home（正斜杠、无尾斜杠）。
 */
export function jdkHomeOf(raw: string): string {
  const normalized = raw.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (/\/bin$/u.test(normalized)) return normalized.slice(0, -'/bin'.length)
  if (/\/bin\/java(?:\.exe)?$/iu.test(normalized)) return normalized.replace(/\/bin\/java(?:\.exe)?$/iu, '')
  return normalized
}

/**
 * JDK home 里的 `java` 可执行文件路径。
 * @param home - JDK home。
 * @param platform - 平台（Windows 加 `.exe`）。
 * @returns 可执行文件绝对路径。
 */
export function javaExecutableIn(home: string, platform: string = process.platform): string {
  return `${home.replace(/\/+$/u, '')}/bin/${platform === 'win32' ? 'java.exe' : 'java'}`
}

/**
 * JDK home 的 `release` 文件里读版本（纯 fs，不起进程）。
 *
 * @param home - JDK home。
 * @param fs - 探测能力（必须实现 `readText`；没有时视为未知）。
 * @returns `JAVA_VERSION` 的值；读不到时 undefined。
 */
export async function javaVersionOfHome(home: string, fs: ProbeFs): Promise<string | undefined> {
  if (fs.readText === undefined) return undefined
  const release = await fs.readText(`${home.replace(/[/\\]+$/u, '')}/release`)
  if (release === undefined) return undefined
  return /JAVA_VERSION="([^"]+)"/u.exec(release)?.[1]?.trim()
}

/**
 * 工作区根的缓存目录名（`ws_<h1><h2>`）。
 *
 * ⚠️ 算法与 core `launch/store.ts` 的 `workspaceIdOf` **逐字符一致**（双种子
 * FNV-1a 32 位）：jdtls 的索引目录名沿用它，换了算法老用户会重新索引一次。
 * @param root - 工作区根绝对路径。
 * @returns 形如 `ws_1a2b3c4d5e6f`。
 */
export function workspaceIdOf(root: string): string {
  return `ws_${fnv1a32(root, 0x811c9dc5).toString(36)}${fnv1a32(root, 0x01000193).toString(36)}`
}

/**
 * 双种子 FNV-1a 32 位散列（与 core `launch/store.ts` 同一实现，不得改算法）。
 * @param text - 输入。
 * @param seed - 初始值。
 * @returns 32 位无符号整数。
 */
function fnv1a32(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * jdtls 的索引目录（每个工作区一份；与 0.6 的落点逐字节一致）。
 * @param root - 工作区根绝对路径。
 * @returns `~/.dsh/dshIDE/cache/jdtls/ws_xxx`。
 */
export function jdtlsDataDirOf(root: string): string {
  return join(ideCacheDirOf(homeDir()), 'jdtls', workspaceIdOf(root))
}
