/**
 * **Maven 项目识别**（wrapper / 模块清单）—— 从 `dsh-ide-runs` 搬到 shared
 * （票 12）：Java 的运行配置模板与检测搬进 `dsh-ide-lang-java`，但
 * 「读 `<modules>` 递归清单」和「wrapper 的平台差异」同时被 core（dev classpath、
 * Maven 工具窗，票 13/14 才搬）与语言插件使用，所以放 shared 一份。
 *
 * core 原来的两个 re-export（`runs/src/maven-wrapper.ts` 随票 14 删、
 * `runs/src/detect/maven.ts` 随票 20 清理删）已不存在；现在的消费方是
 * `dsh-ide-lang-java`（检测 / materialize / dev classpath）。
 */
import { existsAsFile, readFileIfPresent, type FsLike } from './fs-util.js'
import { artifactUsage, directChildText, mavenModules, parentChildText } from './detect.js'

/**
 * 工作区根有没有 Maven 工程（= 根 `pom.xml` 存在）。
 *
 * ★ 与 `readMavenModules` 刻意分开：后者在**没有 pom** 时也会把根目录当成一个
 *   模块返回（模块树要显示聚合根、`<modules>` 里声明了但缺 pom 的也要列出来）。
 *   运行配置的判断不能沿用那个兜底 —— 没有 pom 就没有 reactor、没有 classpath、
 *   没有可编译的东西，把它当"根模块"只会让启动前编译发出一发注定失败的
 *   `mvn -pl .`，再把 Maven 的 `-f … does not exist` 甩给用户。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param signal - 取消信号。
 * @returns 根 pom 存在时为 true。
 */
export async function hasMavenProject<T>(fs: FsLike<T>, root: string, signal?: AbortSignal): Promise<boolean> {
  return existsAsFile(fs, root, 'pom.xml', signal)
}

/**
 * Maven wrapper 的平台差异（一处定义，运行配置与 Maven 工具窗共用）。
 *
 * ## 为什么必须有这层
 *
 * 真项目的仓库根同时有 `mvnw`（POSIX sh 脚本）和 `mvnw.cmd`（Windows 批处理）。
 * 以前两边都写死 `./mvnw`，在 macOS/Linux 上对、在 Windows 上必炸：
 *
 *   `wrapArgv()` 会把非 `.exe` 的命令包进 `cmd.exe /d /s /c`，于是宿主拿到的
 *   是 `cmd /c ./mvnw -pl order-service spring-boot:run`，cmd 把 `./mvnw` 当成
 *   命令名 → `'.' 不是内部或外部命令`，进程还没起来就退出（exit 1）。
 *   实测：Windows 上点「运行一次」失败，同一条命令在终端里手打也失败。
 *
 * 所以：Windows 用 `mvnw.cmd`（cmd 能从 cwd 直接解析），POSIX 用 `./mvnw`。
 * 项目里没有对应 wrapper 时退回 `mvn`（交给宿主 PATH；Windows 上 cmd 会按
 * PATHEXT 找到 `mvn.cmd`）。
 *
 * 只探测**平台对应的那一个**文件，而不是"有 mvnw 就算有 wrapper"：Windows 上
 * 只有 sh 版 `mvnw` 的项目（跨平台仓库的常见形态）跑不了它，必须退回 `mvn`。
 *
 * ## 为什么平台要绕一层 `globalThis`
 *
 * shared 的子模块会进**客户端** tsconfig 的程序（只有 `types: ["react"]`，没有
 * `@types/node`）；本模块一旦被客户端入口间接带入，直接写 `process.platform` /
 * `NodeJS.Platform` 在那里就是 TS2591 / TS2503。这里用一次结构化读，闭包住 Node
 * 全局：类型上不依赖 @types/node，运行时拿到的就是真正的 `process.platform`。
 */

/** 要探测的 wrapper 文件名 + argv 里用的命令。 */
export interface MavenWrapperCommand {
  /** 在仓库根探测的文件名。 */
  readonly file: string
  /** 探测到之后 argv[0] 写什么。 */
  readonly argv0: string
}

/**
 * 当前宿主平台（等价于 `process.platform`，但不引 Node 类型）。
 * @returns `'win32'` / `'darwin'` / `'linux'` …
 */
function hostPlatform(): string {
  const globals = globalThis as { process?: { platform?: string } }
  return globals.process?.platform ?? 'linux'
}

/**
 * 当前平台的 Maven wrapper 命令。
 * @param platform - 目标平台（默认宿主；测试/跨平台预演可显式传）。
 * @returns 探测文件名与 argv[0]。
 */
export function mavenWrapperCommand(platform: string = hostPlatform()): MavenWrapperCommand {
  return platform === 'win32' ? { file: 'mvnw.cmd', argv0: 'mvnw.cmd' } : { file: 'mvnw', argv0: './mvnw' }
}

export interface MavenModule {
  /** 相对工作区根的目录；根项目为空串。 */
  readonly dir: string
  readonly artifactId?: string
  readonly packaging?: string
  /** `<parent><artifactId>` —— 用来写"继承自父 pom"。 */
  readonly parentArtifactId?: string
  /** 自己或父 pom 的 `<build><plugins>` 里**真的**配了 spring-boot-maven-plugin。 */
  readonly hasBootPlugin: boolean
  /** 只在 `pluginManagement` 里被管着 —— 说明不了这个模块能不能跑。 */
  readonly managedOnly: boolean
  /** 这个模块是不是 `<modules>` 里声明出来的（false 表示它是聚合根）。 */
  readonly declared: boolean
}

/** 父 pom 链上 boot 插件的使用方式。 */
type BootUsage = 'plugin' | 'managed' | 'none'

/** 递归读模块清单时的上限，防 pom 互相引用导致死循环。 */
const MAX_MODULE_DEPTH = 6
const MAX_MODULES = 500

/** 把 `a/b` 与 `../x` 拼成一个规范化的相对路径。 */
function joinPath(base: string, child: string): string {
  const parts = base === '' ? [] : base.split('/')
  for (const segment of child.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return parts.join('/')
}

/**
 * 递归读出一个 Maven 项目的全部模块。
 *
 * 递归是必须的：真实的 Spring Cloud 项目几乎都是
 * `根 pom → <module>services</module> → services/pom.xml → <module>user-service</module>`
 * 这种两层结构，只看根 pom 会漏掉所有业务模块。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param pomDir - 起始 pom 所在目录（相对根；根 pom 传空串）。
 * @param signal - 取消信号。
 * @returns 模块清单，父在前、子在后；聚合根始终在第一位。
 */
export async function readMavenModules<T>(
  fs: FsLike<T>,
  root: string,
  pomDir: string,
  signal?: AbortSignal,
): Promise<MavenModule[]> {
  const modules: MavenModule[] = []
  const visited = new Set<string>()

  /** 读一个 pom 并递归它的 `<modules>`。 */
  const visit = async (
    dir: string,
    depth: number,
    declared: boolean,
    parentBoot: BootUsage,
  ): Promise<void> => {
    if (depth > MAX_MODULE_DEPTH || modules.length >= MAX_MODULES) return
    if (visited.has(dir)) return
    visited.add(dir)

    const pomPath = dir === '' ? 'pom.xml' : `${dir}/pom.xml`
    const pom = await readFileIfPresent(fs, root, pomPath, signal)
    if (pom === undefined) {
      // `<modules>` 里声明了但目录里没有 pom —— 照样列出来，理由写在候选里
      modules.push({ dir, hasBootPlugin: parentBoot === 'plugin', managedOnly: parentBoot === 'managed', declared })
      return
    }
    // `plugin` 才算真的能跑；`managed` 只说明版本被父 pom 管着
    const own = artifactUsage(pom, 'spring-boot-maven-plugin')
    const hasBootPlugin = parentBoot === 'plugin' || own === 'plugin'
    const managedOnly = !hasBootPlugin && (parentBoot === 'managed' || own === 'managed')
    const artifactId = directChildText(pom, 'artifactId')
    const packaging = directChildText(pom, 'packaging')
    const parentArtifactId = parentChildText(pom, 'artifactId')
    modules.push({
      dir,
      ...(artifactId === undefined ? {} : { artifactId }),
      ...(packaging === undefined ? {} : { packaging }),
      ...(parentArtifactId === undefined ? {} : { parentArtifactId }),
      hasBootPlugin,
      managedOnly,
      declared,
    })

    for (const child of mavenModules(pom)) {
      await visit(joinPath(dir, child), depth + 1, true, own === 'none' ? parentBoot : own)
    }
  }

  await visit(pomDir, 0, false, 'none')
  return modules
}

