/**
 * **typescript-language-server / TypeScript SDK 的定位、版本与 tsconfig 事实**（票 06 / ADR-0032）。
 *
 * 这一层只做纯 fs 探测（fs 注入，便于单测），不做进程/协议（那是核心的通用管理器）。
 * 目标：回答三个问题，每个都带**来源**（设置页/状态里要显示「当前生效来源」）：
 *
 * 1. 服务本体在哪 —— 自动模式**只认托管产物**：标准全局安装根
 *    `<home>/.dsh/dshIDE/language-servers/<serviceId>/<version>/`，以及旧安装根
 *    `language-servers/node_modules/.bin` / `language-services/node_modules/.bin`
 *    （只读兼容）。**不读**项目 `node_modules` / `PATH` / 包管理器全局前缀
 *    （spec §5.1：执行项目里的服务 = 执行项目内容，与 ADR-0040 冲突）；
 * 2. 用哪个 TypeScript SDK —— 自动模式按 spec §5.4 的**项目内容例外**：项目
 *    `node_modules/typescript` 优先（source `project`，项目事实，任何机器结论相同），
 *    然后才是托管运行环境 `<home>/.dsh/dshIDE/runtimes/typescript/<pin>/node_modules/typescript`
 *    （source `managed`）。手动模式只用配置路径（三种写法都接受、**不校验**）；
 * 3. 项目有没有 `tsconfig.json` / `jsconfig.json`（tsserver 自己按文件发现项目，
 *    客户端只需如实报告"项目配置存在 / 用的是推断项目"）。
 *
 * ## 手动模式（spec §5.2）
 *
 * 用户填的路径**原样使用**：不检查它是不是 SDK 根、不读版本做门槛、不检查
 * `lib/tsserver.js` 是否存在、不回退自动、不偷偷换成托管那份。三种常见写法都接受
 * （SDK 根目录 / `lib` 目录 / `lib/tsserver.js`），只做形态归一，供
 * `initializationOptions.tsserver.path` 使用。
 *
 * ## 为什么不用 `require.resolve`
 *
 * 语言插件进程里的模块解析树不等于**工作区**的 node_modules（插件装在 profile 里，
 * 工作区是另一棵树）。`require.resolve('typescript', { paths: [root] })` 也只能
 * 覆盖 Node 的解析规则；而 `tsconfig` 项目可能用 pnpm/npm hoisting 的各种布局。
 * 这里直接探测最常见的落地位置，失败时给出 install 动作而不是静默。
 *
 * ## Windows
 *
 * 候选名会带 `.cmd`，但路径归一/盘符只在 macOS 上验证过（票 11 人工覆盖）；
 * 这一层不做字符串大小写折叠，交给平台。
 */

import {
  globalLanguageServersRoots,
  globalRuntimesRoot,
  globalServerCandidatesOf as sharedGlobalServerCandidatesOf,
  serverBinaryNamesOf as sharedServerBinaryNamesOf,
} from './locate-shared.js'
import { projectFactsOf, type ProjectConfigFacts } from '../project/model.js'

/** 文件探测能力（注入，便于单测）：定位编译器只需要这三种。 */
export interface FileProbeFs {
  /** 路径存在（文件或目录）。 */
  exists(path: string): Promise<boolean>
  /** 读文本文件；读不到（不存在/损坏）返回 undefined。 */
  readText(path: string): Promise<string | undefined>
  /** 可选：区分文件/目录（给了就能拒绝把目录当可执行文件）。 */
  stat?(path: string): Promise<{ readonly type: 'file' | 'directory' } | undefined>
}

/**
 * 服务定位要的能力：文件探测 + 列目录。
 *
 * 列目录是必需的：全局安装根按 `<serviceId>/<version>/` 分层，不枚举版本目录就
 * 找不到刚装好的服务（`FileProbeFs` 少这一项，编译器定位用不到它）。
 */
export interface ProbeFs extends FileProbeFs {
  readDir(path: string): Promise<readonly string[]>
}

/**
 * 服务二进制的生效来源。
 *
 * 自动模式只有 `managed`（托管新根 / 旧安装根）；`configured` 只出现在手动模式
 * （用户路径原样使用）。**没有** `project` / `environment` —— 服务本体不享受
 * 「项目内容例外」，也不读 PATH（spec §5.1）。
 */
export type ServerSource = 'managed' | 'configured'

/** 一个可用的服务二进制。 */
export interface ServerLocation {
  readonly command: string
  readonly source: ServerSource
  /** 从相邻 `package.json` 读到的版本（读不到省略；只显示，不是门槛）。 */
  readonly version?: string
  /** 命中的是不是**旧安装根**（`language-services/`；只读兼容，不迁移）。 */
  readonly legacyRoot?: boolean
}

/**
 * TypeScript SDK 的生效来源。
 *
 * 自动模式：`project`（项目自带，项目内容例外）→ `managed`（托管运行环境）；
 * 手动模式：`configured`（用户路径，零校验）。
 */
export type TypeScriptSource = 'project' | 'managed' | 'configured'

/** 一个可用的 TypeScript SDK（`lib/tsserver.js` 的绝对路径 + 包根 + 版本）。 */
export interface TypeScriptLocation {
  /** `.../typescript/lib/tsserver.js`（TLS 的 `initializationOptions.tsserver.path`）。 */
  readonly tsserverPath: string
  /** `.../typescript`（读 package.json 的目录）。 */
  readonly packageRoot: string
  /** `.../typescript/lib`。 */
  readonly libDir: string
  /** package.json 里的版本；读不到时省略（自动模式；手动模式不读版本做判断）。 */
  readonly version?: string
  readonly source: TypeScriptSource
}

/** `typescript-language-server` 的可执行文件名（平台决定后缀）。 */
export const LANGUAGE_SERVER_NAME = 'typescript-language-server'

/** 服务 id（= `TypeScriptLanguageServiceAdapter.id`；全局设置键 `typescript.<field>` 的前缀）。 */
export const TYPESCRIPT_SERVICE_ID = 'typescript'

/** 共享运行环境产物的 id（`runtimes/typescript/…`；TS 与 Vue 两个包同名 = 同一件产物）。 */
export const TYPESCRIPT_RUNTIME_ID = 'typescript'

/** 服务本体、运行环境与文案键的固定前缀（definition / client 字典共用同一份）。 */
export const TYPESCRIPT_STATUS_LABEL_KEY = 'languageService.typescript'

/**
 * 安装声明：npm + **精确版本**的 `typescript-language-server`，核心按根包 sha256 校验。
 *
 * 版本线钉 6.x：`typescript-language-server` 6 与 `tsserver` 的握手/协议配套，7.x 是
 * 另一条尚未验证的线；精确版本 + 根包哈希是 `auto` 策略的准入条件（ADR-0027 第 6 条）。
 */
export const TYPESCRIPT_INSTALL_PLAN = Object.freeze({
  kind: 'package' as const,
  manager: 'npm' as const,
  package: 'typescript-language-server',
  version: '6.1.0',
  integrity: {
    url: 'https://registry.npmjs.org/typescript-language-server/-/typescript-language-server-6.1.0.tgz',
    sha256: '7e32f3958f4ce9f6e5d7169dd091602456896d2768a62a32b5abc62ea51767b0',
  },
  bin: LANGUAGE_SERVER_NAME,
  verification: 'root-sha256' as const,
  // 出处：registry.npmjs.org/typescript-language-server/6.1.0 的 package.json `license`。
  license: 'Apache-2.0',
})

/**
 * 托管 TypeScript SDK 的 pin：`typescript@5.9.3`（精确版本，与仓库开发依赖同一条线）。
 *
 * ## 出处（2026-12-09，网络抓取后本地复算）
 *
 * - 元数据：`https://registry.npmjs.org/typescript/5.9.3`（5.9.x 线最新稳定版；
 *   7.0.2 是另一条线，5.9.3 与本仓库 devDependency `typescript@^5.9.0` 的解析结果
 *   逐字相同）；
 * - `dist.tarball`：`https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz`；
 * - `curl -sL <tarball> -o /tmp/ts-5.9.3.tgz && shasum -a 256` =
 *   `10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3`；
 * - 根包体积：`stat -f%z /tmp/ts-5.9.3.tgz` = 4377468 字节。
 *
 * ## 跨包一致性
 *
 * 同一份 pin 也声明在 `dsh-ide-lang-vue`（同一个 `typescript` 产物 id / 版本 /
 * 哈希；两个包不互相 import）。票 08 的仓库守卫会对账两处相等；本轮由两个包的单测
 * 各钉一遍同样的字面量。
 */
export const TYPESCRIPT_RUNTIME_PIN = Object.freeze({
  package: 'typescript',
  version: '5.9.3',
  url: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
  sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
  /** 根包 tarball 体积（UI 在下载前显示；知道才写）。 */
  sizeBytes: 4377468,
})

/**
 * 托管 TypeScript SDK 的安装声明（runtime 槽位：落到 `runtimes/typescript/<pin>/`）。
 *
 * `bin` 是包内真实存在的命令名（`tsc`）：runtime 产物不需要核心按 bin 定位可执行
 * 文件（SDK 由适配器自己从版本目录里找 `node_modules/typescript`），这个字段只是
 * 安装声明的合法形状（包管理器档位要求它）。
 */
export const TYPESCRIPT_RUNTIME_INSTALL_PLAN = Object.freeze({
  kind: 'package' as const,
  manager: 'npm' as const,
  package: TYPESCRIPT_RUNTIME_PIN.package,
  version: TYPESCRIPT_RUNTIME_PIN.version,
  integrity: { url: TYPESCRIPT_RUNTIME_PIN.url, sha256: TYPESCRIPT_RUNTIME_PIN.sha256 },
  bin: 'tsc',
  verification: 'root-sha256' as const,
  sizeBytes: TYPESCRIPT_RUNTIME_PIN.sizeBytes,
  // 出处：registry.npmjs.org/typescript/5.9.3 的 package.json `license`。
  license: 'Apache-2.0',
})

/**
 * 托管 TypeScript SDK 的包根：`<home>/.dsh/dshIDE/runtimes/typescript/<pin>/node_modules/typescript`。
 *
 * 与核心安装器的 runtime 槽位落位逐字一致（`runtimes/<artifactId>/<version>/` 下再由
 * npm 装出 `node_modules/typescript`）；主目录为空时返回空串（不产生根目录候选）。
 *
 * @param home - 用户主目录。
 * @returns 包根绝对路径；主目录为空时为空串。
 */
export function managedTypeScriptSdkRootOf(home: string): string {
  const runtimesRoot = globalRuntimesRoot(home)
  return runtimesRoot === ''
    ? ''
    : `${runtimesRoot}/${TYPESCRIPT_RUNTIME_ID}/${TYPESCRIPT_RUNTIME_PIN.version}/node_modules/typescript`
}

/**
 * 某个平台的服务可执行文件名候选（平台后缀规则由 shared 定，本包只给自己的 bin 名）。
 *
 * @param platform - `process.platform`。
 * @returns 文件名（`win32` 先 `.cmd` / `.exe`；POSIX 只有裸名）。
 */
export function serverBinaryNamesOf(platform: string): readonly string[] {
  return sharedServerBinaryNamesOf(LANGUAGE_SERVER_NAME, platform)
}

/** 一个托管服务候选（命令 + 是否来自旧安装根）。 */
export interface ManagedServerCandidate {
  readonly command: string
  /** `true` = 旧安装根（`language-services/` 或新的平坦旧布局），只读兼容。 */
  readonly legacyRoot: boolean
}

/**
 * 自动模式的服务候选：**只有托管根**（新布局版本目录 + 旧平坦布局）。
 *
 * 顺序由 shared 的 `globalServerCandidatesOf` 定：新布局版本目录从新到旧 →
 * `language-servers/node_modules/.bin` → `language-services/node_modules/.bin`。
 *
 * @param options - 主目录 / 平台 / 列目录端口。
 * @returns 候选（可能为空）。
 */
export async function managedServerCandidatesOf(options: {
  readonly home: string
  readonly platform: string
  readonly readDir: (path: string) => Promise<readonly string[]>
}): Promise<readonly ManagedServerCandidate[]> {
  const legacyRoot = globalLanguageServersRoots(options.home)[1] ?? ''
  const normalizedLegacyRoot = trimTrailingSlash(legacyRoot.replaceAll('\\', '/'))
  const candidates = await sharedGlobalServerCandidatesOf({
    home: options.home,
    serviceId: TYPESCRIPT_SERVICE_ID,
    binNames: [LANGUAGE_SERVER_NAME],
    platform: options.platform,
    readDir: options.readDir,
  })
  return candidates.map((candidate) => {
    const normalized = candidate.command.replaceAll('\\', '/')
    return {
      command: candidate.command,
      legacyRoot: normalizedLegacyRoot !== '' && normalized.startsWith(`${normalizedLegacyRoot}/`),
    }
  })
}

/**
 * 按优先级找到第一个真实存在的**托管**服务二进制（自动模式唯一来源）。
 *
 * @param options - 主目录 / 平台 / fs。
 * @returns 命中位置（含旧安装根标记）；没有时 undefined（核心据此判未安装/自动装）。
 */
export async function locateManagedServer(options: {
  readonly home: string
  readonly platform: string
  readonly fs: ProbeFs
}): Promise<ServerLocation | undefined> {
  const candidates = await managedServerCandidatesOf({
    home: options.home,
    platform: options.platform,
    readDir: options.fs.readDir,
  })
  for (const candidate of candidates) {
    if (!(await isFile(options.fs, candidate.command))) continue
    const version = await serverVersionOf(candidate.command, options.fs)
    return {
      command: candidate.command,
      source: 'managed',
      ...(version === undefined ? {} : { version }),
      ...(candidate.legacyRoot ? { legacyRoot: true } : {}),
    }
  }
  return undefined
}

/**
 * 手动模式的服务命令：配置路径**原样**使用（只 trim，空串 = 没给）。
 *
 * 不展开目录候选、不查 PATH、不校验是不是可执行文件 —— 命令坏了就让 spawn 自己
 * 失败（spec §5.2：手动模式责任自负，只给服务自己的错误原文）。
 *
 * @param configuredPath - `<serviceId>.server.path`（或旧 `<serviceId>.path`）的值。
 * @returns 命令行（空 = undefined）。
 */
export function configuredServerCommandOf(configuredPath: string): string | undefined {
  const trimmed = configuredPath.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 手动模式的服务位置（版本只做显示：读得到就带上，读不到不影响可用性）。
 *
 * @param options - 配置路径 + fs。
 * @returns 位置；配置为空时 undefined。
 */
export async function locateManualServer(options: {
  readonly configuredPath: string
  readonly fs: FileProbeFs
}): Promise<ServerLocation | undefined> {
  const command = configuredServerCommandOf(options.configuredPath)
  if (command === undefined) return undefined
  const version = await serverVersionOf(command, options.fs)
  return { command, source: 'configured', ...(version === undefined ? {} : { version }) }
}

/**
 * 从包根造 SDK 事实：判据是 `<包根>/lib/tsserver.js` 真实存在（tsserver 入口）。
 *
 * @param packageRoot - `.../typescript`。
 * @param source - 事实来源。
 * @param fs - 探测能力。
 * @returns SDK 位置；`lib/tsserver.js` 不在时 undefined。
 */
async function typeScriptSdkAt(
  packageRoot: string,
  source: 'project' | 'managed',
  fs: FileProbeFs,
): Promise<TypeScriptLocation | undefined> {
  const libDir = `${packageRoot}/lib`
  const tsserverPath = `${libDir}/tsserver.js`
  if (!(await isFile(fs, tsserverPath))) return undefined
  const version = await packageVersionOf(packageRoot, fs)
  return {
    tsserverPath,
    packageRoot,
    libDir,
    ...(version === undefined ? {} : { version }),
    source,
  }
}

/**
 * 自动模式定位 TypeScript SDK：**项目自带优先，托管兜底**（spec §5.4）。
 *
 * - 项目：`<root>/node_modules/typescript`（source `project`）—— 项目事实，不触发
 *   托管下载（自动执行器看到 `fact.available = true` 就跳过）；
 * - 托管：`<home>/.dsh/dshIDE/runtimes/typescript/<pin>/node_modules/typescript`
 *   （source `managed`）；
 * - 都没有 → undefined（核心判「缺运行环境」，自动执行器装托管那份）。
 *
 * **不读**全局 `language-servers` 的平坦落点、不读 server 自带解析树（那是过渡期
 * 的行为，ADR-0032 后运行时只来自 `runtimes/` 或项目）。
 *
 * @param options - 工作区根 / 主目录 / fs。
 * @returns SDK 位置或 undefined。
 */
export async function locateTypeScriptSdk(options: {
  readonly root: string
  readonly home: string
  readonly fs: FileProbeFs
}): Promise<TypeScriptLocation | undefined> {
  const root = trimTrailingSlash(options.root.trim())
  if (root !== '') {
    const project = await typeScriptSdkAt(`${root}/node_modules/typescript`, 'project', options.fs)
    if (project !== undefined) return project
  }
  const managedRoot = managedTypeScriptSdkRootOf(options.home)
  if (managedRoot !== '') {
    const managed = await typeScriptSdkAt(managedRoot, 'managed', options.fs)
    if (managed !== undefined) return managed
  }
  return undefined
}

/** 手动路径归一后的 SDK 三件套（形态归一，**不校验存在性/版本**）。 */
export interface ConfiguredTypeScriptSdk {
  readonly packageRoot: string
  readonly libDir: string
  readonly tsserverPath: string
}

/**
 * 把用户填的 TypeScript SDK 路径归一成 `lib` / `tsserver.js` 绝对路径。
 *
 * 接受三种写法（spec 票 06）：
 * - SDK 根目录（`.../typescript`）→ `.../typescript/lib/tsserver.js`；
 * - `lib` 目录（`.../typescript/lib`）→ 同目录下的 `tsserver.js`；
 * - `lib/tsserver.js` → 原样作为 tsserver 路径。
 *
 * **零校验**：不 `exists`、不读版本、不判目录形状；填错了让服务自己失败。
 *
 * @param configuredPath - 用户路径（空串 = 没给）。
 * @returns 归一结果；空串 undefined。
 */
export function typeScriptSdkOfConfiguredPath(configuredPath: string): ConfiguredTypeScriptSdk | undefined {
  const trimmed = trimTrailingSlash(configuredPath.trim())
  if (trimmed === '') return undefined
  const normalized = trimmed.replaceAll('\\', '/')
  if (normalized.endsWith('/lib/tsserver.js')) {
    const libDir = normalized.slice(0, -'/tsserver.js'.length)
    return { packageRoot: libDir.slice(0, -'/lib'.length), libDir, tsserverPath: trimmed }
  }
  if (normalized.endsWith('/lib')) {
    return {
      packageRoot: normalized.slice(0, -'/lib'.length),
      libDir: trimmed,
      tsserverPath: `${trimmed}/tsserver.js`,
    }
  }
  return {
    packageRoot: trimmed,
    libDir: `${trimmed}/lib`,
    tsserverPath: `${trimmed}/lib/tsserver.js`,
  }
}

/**
 * 手动模式的 TypeScript SDK 位置：配置路径归一如上，版本只做显示（读得到才带）。
 *
 * @param options - 配置路径 + fs。
 * @returns SDK 位置；配置为空时 undefined。
 */
export async function locateConfiguredTypeScriptSdk(options: {
  readonly configuredPath: string
  readonly fs: FileProbeFs
}): Promise<TypeScriptLocation | undefined> {
  const sdk = typeScriptSdkOfConfiguredPath(options.configuredPath)
  if (sdk === undefined) return undefined
  const version = await packageVersionOf(sdk.packageRoot, options.fs)
  return { ...sdk, source: 'configured', ...(version === undefined ? {} : { version }) }
}

/**
 * 从 server 二进制路径反推"可能的包目录"（读 package.json 版本 / 可信源码根）。
 *
 * 覆盖三种常见落点：
 * - `.../node_modules/.bin/typescript-language-server` → `.../node_modules/typescript-language-server`；
 * - `.../typescript-language-server/lib/cli.mjs` → 包目录；
 * - PATH 里的 `/usr/local/bin/typescript-language-server` → 向上找 `node_modules` /
 *   `lib/node_modules`（npm 全局 prefix 布局）。
 *
 * 注意：这里只服务于**读版本 / 报可信根**；不再用于定位服务本体（自动模式只认托管根）。
 *
 * @param command - server 二进制路径。
 * @returns 去重后的候选包目录（按可信度排序）。
 */
export function packageRootCandidatesOf(command: string): readonly string[] {
  const normalized = command.replaceAll('\\', '/')
  const out: string[] = []
  const bin = /^(.*)\/\.bin\/[^/]+$/u.exec(normalized)
  if (bin !== null) out.push(`${bin[1]}/${LANGUAGE_SERVER_NAME}`)
  if (normalized.endsWith('/lib/cli.mjs')) out.push(normalized.slice(0, -'/lib/cli.mjs'.length))
  let directory = parentDirectoryOf(normalized)
  for (let index = 0; index < 5 && directory !== ''; index += 1) {
    out.push(`${directory}/node_modules/${LANGUAGE_SERVER_NAME}`)
    // npm 全局 prefix 布局：`<prefix>/bin/<bin>` + `<prefix>/lib/node_modules/<pkg>`。
    out.push(`${directory}/lib/node_modules/${LANGUAGE_SERVER_NAME}`)
    directory = parentDirectoryOf(directory)
  }
  return [...new Set(out)]
}

/**
 * 读一个 package.json 的 version（读不到/坏 JSON 返回 undefined）。
 *
 * @param packageRoot - 包目录。
 * @param fs - 探测能力。
 * @returns 版本字符串。
 */
export async function packageVersionOf(packageRoot: string, fs: FileProbeFs): Promise<string | undefined> {
  const text = await fs.readText(`${packageRoot}/package.json`)
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const version = (parsed as { readonly version?: unknown }).version
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 读 server 自己的版本（从 package.json；不 spawn `--version`）。
 *
 * @param command - server 二进制路径。
 * @param fs - 探测能力。
 * @returns 版本字符串或 undefined。
 */
export async function serverVersionOf(command: string, fs: FileProbeFs): Promise<string | undefined> {
  for (const packageRoot of packageRootCandidatesOf(command)) {
    const text = await fs.readText(`${packageRoot}/package.json`)
    if (text === undefined) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) continue
      const raw = parsed as { readonly name?: unknown; readonly version?: unknown }
      if (raw.name !== LANGUAGE_SERVER_NAME) continue
      if (typeof raw.version === 'string' && raw.version.trim() !== '') return raw.version.trim()
    } catch {
      // 坏 JSON：继续试下一个候选（可能命中的是另一个包同名 package.json）。
    }
  }
  return undefined
}

/**
 * 一个路径当前是不是"文件"（可执行文件 / tsserver.js 候选）。
 *
 * fs 有 `stat` 时能排除目录；没有时退化为 `exists`（单测/极简 fs）。
 *
 * @param fs - 探测能力。
 * @param path - 绝对路径。
 * @returns 是文件时 true。
 */
async function isFile(fs: FileProbeFs, path: string): Promise<boolean> {
  if (fs.stat !== undefined) {
    const info = await fs.stat(path)
    return info?.type === 'file'
  }
  return fs.exists(path)
}

/** 把 `a/b/c` 变成 `a/b`（POSIX 形态；Windows 路径不在这里归一，票 11 覆盖）。 */
function parentDirectoryOf(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '' : normalized.slice(0, slash)
}

/** 去掉末尾斜杠（POSIX/Windows 分隔符都归一成 `/`）。 */
function trimTrailingSlash(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+$/u, '')
}

/**
 * 项目配置事实（tsconfig / jsconfig + 完整项目模型）。
 *
 * 类型定义搬到 `project/model.ts`（票 07 的项目模型是唯一事实源）；这里 re-export
 * 保持既有 import（`definition.ts` / 单测）不变。
 */
export type { ProjectConfigFacts } from '../project/model.js'

/**
 * 读工作区的项目配置事实（票 07 起走完整项目模型：extends / references /
 * compilerOptions 关键项；见 `project/model.ts`）。
 *
 * 失败（坏 JSON 等）**不抛**：问题收集在 `model.problems` 里，状态/检查文案照常
 * 可读（"项目配置解析失败"而不是"语言服务不可用"）。
 *
 * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
 * @param fs - 探测能力。
 * @returns 事实（可能为空对象）。
 */
export async function projectConfigFactsOf(root: string, fs: FileProbeFs): Promise<ProjectConfigFacts> {
  if (root.trim() === '') return {}
  try {
    return await projectFactsOf(root, fs)
  } catch {
    return {}
  }
}

/**
 * 把一条服务位置压成一句给人看的来源说明（状态/检查 hint 用）。
 *
 * @param located - 命中的 server（可选）。
 * @returns 可读词。
 */
export function serverSourceLabel(located: ServerLocation | undefined): string {
  if (located === undefined) return 'nowhere'
  if (located.source === 'configured') return 'the configured typescript.server.path setting'
  return located.legacyRoot === true
    ? 'the legacy language-services install root'
    : 'the managed language-servers directory'
}

/**
 * TypeScript SDK 来源的可读词。
 *
 * @param source - SDK 来源。
 * @returns 可读词。
 */
export function typeScriptSourceLabel(source: TypeScriptSource): string {
  if (source === 'project') return 'project'
  if (source === 'managed') return 'managed'
  return 'configured'
}

/** 缺 server 的安装提示（设置页 / 检查文案；照做即可）。 */
export const MISSING_SERVER_HINT =
  'Install typescript-language-server from the language service settings (the host runs the pinned ' +
  'install into the managed language-servers directory). Automatic mode only uses that managed copy: ' +
  'the project node_modules and PATH are never searched for the server itself. To override it, switch ' +
  'the server row to manual and set `typescript.server.path`.'

/** 自动模式找不到托管 server 的原因。 */
export const MISSING_SERVER_REASON =
  'typescript-language-server is not installed in the managed language-servers directory ' +
  '(automatic mode only uses the pinned managed artifacts, not the project node_modules or PATH)'

/** server 在但没有 TypeScript SDK 的说明。 */
export const MISSING_TYPESCRIPT_REASON =
  'typescript-language-server was found, but no TypeScript SDK (typescript/lib/tsserver.js) was found ' +
  'for this workspace and no managed TypeScript runtime is installed'

/** 缺 TypeScript SDK 的安装提示。 */
export const MISSING_TYPESCRIPT_HINT =
  'Install the pinned TypeScript SDK from the language service settings (the host downloads it into the ' +
  'managed runtimes/typescript directory), or add `typescript` to the project devDependencies (the project ' +
  'version is preferred in automatic mode). To use your own copy, switch the TypeScript row to manual and ' +
  'set `typescript.typescript.path`.'

/** 没有 tsconfig/jsconfig 时的说明（不是错误：tsserver 用推断项目）。 */
export const NO_PROJECT_CONFIG_HINT =
  'no tsconfig.json or jsconfig.json was found in the workspace root; tsserver will use an inferred project ' +
  '(add a tsconfig.json to control paths/jsx/moduleResolution)'

/**
 * tsserver 的 `--log-level`（0–4）→ trace 设置的三档。
 *
 * 票 05 的 `trace` 只存值，消费点是适配器/管理器：这里把它映射成 server 自己的
 * 日志级别（off = 默认 warn=2；messages = info=3；verbose = log=4）。
 *
 * @param trace - `off` / `messages` / `verbose`（不可信）。
 * @returns 2 / 3 / 4。
 */
export function logLevelOfTrace(trace: string): 2 | 3 | 4 {
  const normalized = trace.trim().toLowerCase()
  if (normalized === 'verbose') return 4
  if (normalized === 'messages') return 3
  return 2
}
