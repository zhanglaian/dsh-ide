/**
 * **Vue 单文件组件（SFC）语言服务的定位、版本门槛、TypeScript SDK 与项目事实**
 * （Tax-04 / 票 06；ADR-0023 适配器标准、ADR-0032 产物声明）。
 *
 * 这一层只做**纯 fs 的只读探测**（fs 注入，便于单测），不做进程/协议（那是核心的
 * 通用管理器）。回答四个问题，每个都带**来源**：
 *
 * 1. `vue-language-server` 在哪 —— 自动模式**只认托管产物**：标准全局安装根
 *    `<home>/.dsh/dshIDE/language-servers/vue/<version>/`，以及旧安装根
 *    `language-servers/node_modules/.bin` / `language-services/node_modules/.bin`
 *    （只读兼容）。**不读**项目 `node_modules` / `PATH` / 全局前缀（spec §5.1）；
 * 2. 这个 server 的**版本能不能用**（见下「3.x 为什么被拒绝」）；
 * 3. 用哪个 TypeScript SDK（`typescript.tsdk`）—— 自动模式**项目自带优先**
 *    （`<root>/node_modules/typescript/lib`，source `project`），其次托管运行环境
 *    `<home>/.dsh/dshIDE/runtimes/typescript/<pin>/node_modules/typescript/lib`
 *    （source `managed`）；手动模式只用配置路径（三种写法都接受、**不校验**）；
 * 4. 项目有没有 `tsconfig.json` / `jsconfig.json`、`vueCompilerOptions`（Volar 自己
 *    会读；适配器只如实报告，不重复解析成第二套配置）。
 *
 * ## 3.x 为什么被拒绝（自动模式）
 *
 * Vue Language Tools **3.x**（`@vue/language-server` ≥ 3）把 TypeScript 智能搬到了
 * **客户端托管的 tsserver 隧道**：server 会向客户端发 `tsserver/request` 通知，等
 * 客户端把请求转给一个装了 `@vue/typescript-plugin` 的 tsserver，再用
 * `tsserver/response` 回包。ADR-0023 的核心 LSP 客户端是**通用**的（只认标准
 * LSP，未知通知按设计忽略），没有这条隧道 —— 3.x 起来后每个 `textDocument/*`
 * 请求都会等到超时（实测：initialize 成功、hover/definition/completion/
 * documentSymbols 全部 20s 超时），**这正是「绝不 spawn 一个注定挂起的进程」要
 * 避免的**。
 *
 * 自托管（self-hosted）的 **2.x 线**（`vue-language-server --stdio` +
 * `initialize.initializationOptions = { typescript: { tsdk }, vue: { hybridMode: false } }`）
 * 在进程内自带 TypeScript，是**普通 LSP server**：一个进程、标准请求/通知，正好走
 * ADR-0023 的冻结契约。所以本适配器 v1 自动模式只使用 2.x；3.x 支持是后续 ADR
 * 修订 + 独立票（通用 client-hosted tunnel 能力，不是本适配器 glue）。
 *
 * 手动模式**不做版本门槛**（spec §5.2：用户路径原样使用、零校验）—— 用户自己
 * 指定 3.x 时由服务自己失败（超时/退出码原样给用户），插件不替用户拦。
 *
 * ## 已知边界
 *
 * - 自动模式下版本读不到（没有相邻 `@vue/language-server/package.json` 的托管
 *   wrapper）时**拒绝启动**并给可读原因：未知 major 可能是 3.x，宁可让用户把手动
 *   路径指向包内 `.bin`，也不 spawn 一个可能挂起的进程；
 * - Windows 的 `.cmd` 候选按平台生成，只在 macOS/Linux 实测过（票面「未验证项」）。
 */

import {
  globalLanguageServersRoots,
  globalRuntimesRoot,
  globalServerCandidatesOf as sharedGlobalServerCandidatesOf,
  serverBinaryNamesOf as sharedServerBinaryNamesOf,
} from './locate-shared.js'

/** 需要探测的文件系统能力（注入，便于单测）。 */
export interface ProbeFs {
  /** 路径存在（文件或目录）。 */
  exists(path: string): Promise<boolean>
  /** 读文本文件；读不到（不存在/损坏）返回 undefined。 */
  readText(path: string): Promise<string | undefined>
  /** 可选：区分文件/目录（给了就能拒绝把目录当可执行文件）。 */
  stat?(path: string): Promise<{ readonly type: 'file' | 'directory' } | undefined>
  /** 列目录（枚举全局安装根下的版本目录；读不到返回空数组）。 */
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

/** 一个可用的服务二进制（自动模式版本已验证兼容；手动模式不验证）。 */
export interface ServerLocation {
  readonly command: string
  readonly source: ServerSource
  /** 从相邻 `package.json` 读到的版本（自动模式必须能读；手动模式读不到省略）。 */
  readonly version?: string
  /** 命中的是不是**旧安装根**（`language-services/`；只读兼容，不迁移）。 */
  readonly legacyRoot?: boolean
}

/** 找到但**自动模式不能用**的 server（3.x / 版本无法确认）。 */
export interface IncompatibleServer {
  readonly command: string
  readonly source: ServerSource
  readonly version?: string
  /** `unsupported-major` = major ≠ 2；`unverified-version` = 读不到 package.json 版本。 */
  readonly reason: 'unsupported-major' | 'unverified-version'
}

/** 一次 server 定位的完整结论（自动模式）。 */
export interface ServerResolution {
  /** 可用的 server（缺失时 undefined）。 */
  readonly server?: ServerLocation
  /** 找到但不能用的那个（缺失时 undefined；优先级最高的一个）。 */
  readonly incompatible?: IncompatibleServer
}

/**
 * TypeScript SDK 的生效来源。
 *
 * 自动模式：`project`（项目自带，项目内容例外）→ `managed`（托管运行环境）；
 * 手动模式：`configured`（用户路径，零校验）。
 */
export type TypeScriptSource = 'project' | 'managed' | 'configured'

/** 一个可用的 TypeScript SDK（Volar 的 `initializationOptions.typescript.tsdk`）。 */
export interface TypeScriptLocation {
  /** `.../typescript/lib` 目录（Volar `tsdk` 要的就是它）。 */
  readonly tsdk: string
  /** TypeScript 版本（读 package.json；读不到省略）。 */
  readonly version?: string
  readonly source: TypeScriptSource
}

/** `vue-language-server` 的可执行文件名。 */
export const VUE_LANGUAGE_SERVER = 'vue-language-server'

/** server 的 npm 包名（读 package.json 版本、安装计划、文档都按它）。 */
export const VUE_LANGUAGE_SERVER_PACKAGE = '@vue/language-server'

/** 文件语言 id（= `VueLanguageServiceAdapter.id`、`statusLabelKey` 前缀）。 */
export const VUE_SERVICE_ID = 'vue'

/** 服务/产物文案键的固定前缀（definition / client 字典共用同一份）。 */
export const VUE_STATUS_LABEL_KEY = `languageService.${VUE_SERVICE_ID}`

/** 唯一支持的文件语言 id。 */
export const VUE_LANGUAGE_ID = 'vue'

/** Vue SFC 的扩展名（文件语言身份；`LanguageRegistration` 用）。 */
export const VUE_EXTENSIONS: readonly string[] = Object.freeze(['.vue'])

/** 支持的自托管 server major（2.x 线；3.x 见文件头）。 */
export const VUE_SUPPORTED_SERVER_MAJORS: readonly number[] = Object.freeze([2])

/** 服务本体产物的固定 id（ADR-0032：恰好一件、id `'server'`）。 */
export const SERVER_ARTIFACT_ID = 'server'

/** 共享运行环境产物的 id（`runtimes/typescript/…`；与 TS 插件同 id = 同一件产物）。 */
export const TYPESCRIPT_RUNTIME_ID = 'typescript'

/**
 * 安装声明：npm + **精确版本**的 `@vue/language-server`，核心按根包 sha256 校验。
 *
 * 版本线钉 **2.x**：自托管线才能被通用 LSP 客户端直接使用（文件头「3.x 为什么
 * 被拒绝」）。装 3.x 会得到一个能 initialize、但所有请求超时的进程，所以安装声明
 * 必须把用户带到能工作的版本线；3.x 支持走后续 ADR 修订。
 *
 * 已知局限（诚实记录）：`@vue/language-server@2.2.12` 的 tarball 只有 4.8 KB，只是一个
 * 入口壳，实现在 `dependencies` 里。`root-sha256` 钉住的是**根包版本与入口**，不是
 * 整棵依赖树 —— 传递依赖仍由 npm 按 registry integrity 解析（spec「校验档位」的
 * 已知取舍）。另外两个 npm 服务没有这个问题（依赖已打进产物 / 内置 typeshed）。
 */
export const VUE_INSTALL_PLAN = Object.freeze({
  kind: 'package' as const,
  manager: 'npm' as const,
  package: VUE_LANGUAGE_SERVER_PACKAGE,
  version: '2.2.12',
  integrity: {
    url: 'https://registry.npmjs.org/@vue/language-server/-/language-server-2.2.12.tgz',
    sha256: 'd12e972aee1fdcdd7fac69c9b50599af624e09e08a2995da0d9959f2b66f84e3',
  },
  bin: VUE_LANGUAGE_SERVER,
  verification: 'root-sha256' as const,
  // 出处：registry.npmjs.org/@vue/language-server/2.2.12 的 package.json `license`。
  license: 'MIT',
  /*
   * 声明式 npm overrides（票 09）：让 Volar 在 **GitHub git 受限**的网络里也装得上。
   *
   * 事实（2026-12-09 真实网络验证 R8）：`@vue/language-server@2.2.12` 的传递依赖里，
   * `volar-service-emmet@0.0.64` 把 `@emmetio/css-parser` 声明成 GitHub git shorthand
   * （`ramya-rao-a/css-parser#vscode`）；本网络 GitHub git 被阻断
   * （`npm error git ... Permission denied (publickey)`），整个安装必失败。
   *
   * 上游已修复：`volar-service-emmet@0.0.72` 改用 registry 依赖 `@emmetio/css-parser@^0.4.1`。
   * 在当前 Volar 2.2.12 pin 下，用声明式 override 把这只传递依赖钉到 npm registry 的
   * 精确版本 `0.4.1`（与上游 0.0.72 的依赖线一致），换到的是**同一个包**、同一个来源
   * 语义；不换 Volar 版本、不改安装器校验档。已实测：带 override 的安装 22s 成功、
   * Volar 真实 initialize 成功（票 09）。
   */
  overrides: {
    packages: { '@emmetio/css-parser': '0.4.1' },
    reason: 'volar-service-emmet@0.0.64 pulls @emmetio/css-parser from a GitHub git shorthand',
  },
})

/**
 * 托管 TypeScript SDK 的 pin：`typescript@5.9.3`（与 `dsh-ide-lang-typescript`
 * 逐字相同：同一个产物 id、同版本、同根包 sha256；两个包不互相 import）。
 *
 * ## 出处（2026-12-09，网络抓取后本地复算）
 *
 * - 元数据：`https://registry.npmjs.org/typescript/5.9.3`（5.9.x 线最新稳定版，
 *   与仓库 devDependency `typescript@^5.9.0` 的解析结果逐字相同）；
 * - `dist.tarball`：`https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz`；
 * - `curl -sL <tarball> -o /tmp/ts-5.9.3.tgz && shasum -a 256` =
 *   `10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3`；
 * - 根包体积：`stat -f%z /tmp/ts-5.9.3.tgz` = 4377468 字节。
 *
 * 票 08 的仓库守卫会对账两个包这份常量相等；本轮由两个包的单测各钉一遍同样的字面量。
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
 * 某个平台的服务可执行文件名候选（平台后缀规则由 shared 定）。
 *
 * @param platform - `process.platform`。
 * @returns 文件名（`win32` 先 `.cmd` / `.exe`；POSIX 只有裸名）。
 */
export function serverBinaryNamesOf(platform: string): readonly string[] {
  return sharedServerBinaryNamesOf(VUE_LANGUAGE_SERVER, platform)
}

/**
 * server 包内直接跑 JS 入口的落点（`bin` 脚本；绕过 `.bin` 符号链接的安装形态）。
 *
 * `@vue/language-server` 的 bin 是 `bin/vue-language-server.js`（带 shebang 的
 * Node 脚本）。项目/全局目录里 `.bin` 通常存在，但「用户把包目录直接给
 * `vue.server.path`」时这条候选能少猜一层。
 *
 * @param packageRoot - `@vue/language-server` 包目录（绝对）。
 * @returns bin 脚本路径。
 */
export function packageBinScriptOf(packageRoot: string): string {
  return `${packageRoot}/bin/vue-language-server.js`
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
  const normalizedLegacyRoot = trimTrailingSlash(legacyRoot)
  const candidates = await sharedGlobalServerCandidatesOf({
    home: options.home,
    serviceId: VUE_SERVICE_ID,
    binNames: [VUE_LANGUAGE_SERVER],
    platform: options.platform,
    readDir: options.readDir,
  })
  return candidates.map((candidate) => {
    const normalized = normalizeSeparators(candidate.command)
    return {
      command: candidate.command,
      legacyRoot: normalizedLegacyRoot !== '' && normalized.startsWith(`${normalizedLegacyRoot}/`),
    }
  })
}

/**
 * 一个路径当前是不是"文件"（可执行文件候选）。
 *
 * fs 有 `stat` 时能排除目录；没有时退化为 `exists`（单测/极简 fs）。
 *
 * @param fs - 探测能力。
 * @param path - 绝对路径。
 * @returns 是文件时 true。
 */
async function isFile(fs: ProbeFs, path: string): Promise<boolean> {
  if (fs.stat !== undefined) {
    const info = await fs.stat(path)
    return info?.type === 'file'
  }
  return fs.exists(path)
}

/** 把 `a/b/c` 变成 `a/b`（POSIX/Windows 分隔符都归一成 `/`）。 */
function parentDirectoryOf(path: string): string {
  const normalized = normalizeSeparators(path)
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '' : normalized.slice(0, slash)
}

/** 分隔符归一成 `/`（只用于字符串判定，不改写返回给用户的路径）。 */
function normalizeSeparators(path: string): string {
  return path.replaceAll('\\', '/')
}

/** 去掉末尾斜杠（POSIX/Windows 分隔符都归一成 `/`）。 */
function trimTrailingSlash(path: string): string {
  return normalizeSeparators(path.trim()).replace(/\/+$/u, '')
}

/**
 * 从版本字符串取 major（`2.2.12` → 2；`3.3.14` → 3；坏值 undefined）。
 *
 * @param version - 版本字符串。
 * @returns major 或 undefined。
 */
export function serverMajorOf(version: string): number | undefined {
  const match = /^v?(\d+)(?:\.|$)/u.exec(version.trim())
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/**
 * 一个 server 版本是否受支持（自托管 2.x 线；见文件头）。
 *
 * @param version - 版本字符串。
 * @returns 支持时 true。
 */
export function isSupportedServerVersion(version: string): boolean {
  const major = serverMajorOf(version)
  return major !== undefined && VUE_SUPPORTED_SERVER_MAJORS.includes(major)
}

/**
 * 把「找到但不能用」的 server 压成一句可读原因（设置页检测/环境检查用）。
 *
 * 注意：这只在**自动模式**出现（托管目录里误装 3.x）。手动模式的用户路径不做
 * 版本门槛（spec §5.2），服务自己失败。
 *
 * @param incompatible - 找到但不能用的 server。
 * @returns 可读原因。
 */
export function incompatibleServerReasonOf(incompatible: IncompatibleServer): string {
  if (incompatible.reason === 'unsupported-major') {
    const version = incompatible.version ?? '3.x'
    return (
      `found ${VUE_LANGUAGE_SERVER_PACKAGE}@${version} at ${incompatible.command}, but the ` +
      `${String(serverMajorOf(version) ?? '3')}.x line serves Vue files through a ` +
      'client-hosted tsserver tunnel (`tsserver/request` / `tsserver/response` notifications) ' +
      'that this generic LSP client does not bridge — starting it would hang every ' +
      '`textDocument/*` request. Install the self-hosted 2.x line from the language service ' +
      'settings (the host runs the pinned install into the managed language-servers directory), ' +
      'or switch the server row to manual and point `vue.server.path` at a 2.x ' +
      '`vue-language-server` executable.'
    )
  }
  return (
    `found a vue-language-server candidate at ${incompatible.command}, but its ` +
    `${VUE_LANGUAGE_SERVER_PACKAGE} version could not be read (no adjacent package.json). ` +
    'Automatic mode refuses to start an unverified major (3.x would hang on every request); ' +
    'install the self-hosted 2.x line from the language service settings, or switch the server ' +
    'row to manual and point `vue.server.path` at the package\'s .bin/vue-language-server.'
  )
}

/**
 * 从 server 路径反推"可能的 `@vue/language-server` 包目录"（读 package.json 版本用）。
 *
 * 覆盖三种常见落点（只服务于读版本/可信根，不再用于定位服务本体）：
 * - `.../node_modules/.bin/vue-language-server` → `.../node_modules/@vue/language-server`；
 * - `.../node_modules/@vue/language-server/bin/vue-language-server.js` → 包目录；
 * - PATH / npm 全局 prefix 里的 `/usr/local/bin/vue-language-server` → 向上找
 *   `node_modules` / `lib/node_modules`（npm 全局 prefix 布局）。
 *
 * @param command - server 二进制路径。
 * @returns 去重后的候选包目录（按可信度排序）。
 */
export function packageRootCandidatesOf(command: string): readonly string[] {
  const normalized = normalizeSeparators(command)
  const out: string[] = []
  const bin = /^(.*)\/\.bin\/[^/]+$/u.exec(normalized)
  if (bin?.[1] !== undefined) out.push(`${bin[1]}/${VUE_LANGUAGE_SERVER_PACKAGE}`)
  const packageBin = new RegExp(`^(.*)/${VUE_LANGUAGE_SERVER_PACKAGE.replace('/', '\\/')}/bin/[^/]+$`, 'u').exec(
    normalized,
  )
  if (packageBin?.[1] !== undefined) out.push(`${packageBin[1]}/${VUE_LANGUAGE_SERVER_PACKAGE}`)
  let directory = parentDirectoryOf(normalized)
  for (let index = 0; index < 6; index += 1) {
    const base = directory === '' ? '/' : `${directory}/`
    out.push(`${base}node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}`)
    out.push(`${base}lib/node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}`)
    if (directory === '') break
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
export async function packageVersionOf(packageRoot: string, fs: ProbeFs): Promise<string | undefined> {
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
 * 只认 `name === '@vue/language-server'` 的 package.json：向上走的候选可能命中别的
 * 包，名字不匹配就继续（宁可不报版本，不报错版本）。
 *
 * @param command - server 二进制路径。
 * @param fs - 探测能力。
 * @returns 版本字符串或 undefined。
 */
export async function serverVersionOf(command: string, fs: ProbeFs): Promise<string | undefined> {
  for (const packageRoot of packageRootCandidatesOf(command)) {
    const text = await fs.readText(`${packageRoot}/package.json`)
    if (text === undefined) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) continue
      const raw = parsed as { readonly name?: unknown; readonly version?: unknown }
      if (raw.name !== VUE_LANGUAGE_SERVER_PACKAGE) continue
      if (typeof raw.version === 'string' && raw.version.trim() !== '') return raw.version.trim()
    } catch {
      // 坏 JSON：继续试下一个候选。
    }
  }
  return undefined
}

/**
 * 按优先级找到第一个**托管且版本受支持**（2.x）的 server 二进制。
 *
 * 3.x / 版本无法确认的候选会被跳过并记录下来（继续往下找，例如旧安装根里还有一条
 * 2.x）—— 这样「托管目录里误装了 3.x」不会挡住能用的那条。一个可用都没有时返回
 * `incompatible`（inspect 给可读原因，不 spawn）。
 *
 * @param candidates - `managedServerCandidatesOf()` 的结果（或测试自定义）。
 * @param fs - 探测能力。
 * @returns 定位结论（可用 server / 第一个不能用候选 / 都没有）。
 */
export async function pickManagedServerCandidate(
  candidates: readonly ManagedServerCandidate[],
  fs: ProbeFs,
): Promise<ServerResolution> {
  let incompatible: IncompatibleServer | undefined
  for (const candidate of candidates) {
    if (!(await isFile(fs, candidate.command))) continue
    const version = await serverVersionOf(candidate.command, fs)
    if (version !== undefined && isSupportedServerVersion(version)) {
      return {
        server: {
          command: candidate.command,
          source: 'managed',
          version,
          ...(candidate.legacyRoot ? { legacyRoot: true } : {}),
        },
      }
    }
    incompatible ??= {
      command: candidate.command,
      source: 'managed',
      ...(version === undefined ? {} : { version }),
      reason: version === undefined ? 'unverified-version' : 'unsupported-major',
    }
  }
  return incompatible === undefined ? {} : { incompatible }
}

/**
 * 自动模式定位 server：只认托管根（新布局 + 旧安装根），并过 2.x 版本门槛。
 *
 * @param options - 主目录 / 平台 / fs。
 * @returns 定位结论（见 {@link ServerResolution}）。
 */
export async function locateManagedServer(options: {
  readonly home: string
  readonly platform: string
  readonly fs: ProbeFs
}): Promise<ServerResolution> {
  return pickManagedServerCandidate(
    await managedServerCandidatesOf({
      home: options.home,
      platform: options.platform,
      readDir: options.fs.readDir,
    }),
    options.fs,
  )
}

/**
 * 手动模式的服务命令：配置路径**原样**使用（只 trim，空串 = 没给）。
 *
 * 不展开目录候选、不查 PATH、不做版本门槛 —— 命令坏了就让 spawn / 服务自己失败
 * （spec §5.2：手动模式责任自负，只给服务自己的错误原文）。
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
  readonly fs: ProbeFs
}): Promise<ServerLocation | undefined> {
  const command = configuredServerCommandOf(options.configuredPath)
  if (command === undefined) return undefined
  const version = await serverVersionOf(command, options.fs)
  return { command, source: 'configured', ...(version === undefined ? {} : { version }) }
}

// ─────────────────────────── TypeScript SDK（`typescript.tsdk`） ───────────────────────────

/**
 * 自动模式定位 TypeScript SDK：**项目自带优先，托管兜底**（spec §5.4）。
 *
 * - 项目：`<root>/node_modules/typescript/lib`（source `project`）—— 项目事实，
 *   不触发托管下载（自动执行器看到 `fact.available = true` 就跳过）；
 * - 托管：`<home>/.dsh/dshIDE/runtimes/typescript/<pin>/node_modules/typescript/lib`
 *   （source `managed`）；
 * - 都没有 → undefined（核心判「缺运行环境」，自动执行器装托管那份）。
 *
 * 判据是 `<tsdk>/typescript.js` 真实存在 —— Volar 的 `loadTsdkByPath()` 就是从这个
 * 文件 `require` 的；只看目录存在会把空包当成能用。
 *
 * @param options - 工作区根 / 主目录 / fs。
 * @returns SDK 位置或 undefined。
 */
export async function locateTypeScriptSdk(options: {
  readonly root: string
  readonly home: string
  readonly fs: ProbeFs
}): Promise<TypeScriptLocation | undefined> {
  const root = trimTrailingSlash(options.root)
  const candidates: { readonly packageRoot: string; readonly source: 'project' | 'managed' }[] = []
  if (root !== '') candidates.push({ packageRoot: `${root}/node_modules/typescript`, source: 'project' })
  const managedRoot = managedTypeScriptSdkRootOf(options.home)
  if (managedRoot !== '') candidates.push({ packageRoot: managedRoot, source: 'managed' })
  for (const candidate of candidates) {
    const tsdk = `${candidate.packageRoot}/lib`
    if (!(await isFile(options.fs, `${tsdk}/typescript.js`))) continue
    const version = await packageVersionOf(candidate.packageRoot, options.fs)
    return { tsdk, ...(version === undefined ? {} : { version }), source: candidate.source }
  }
  return undefined
}

/**
 * 把用户填的 TypeScript SDK 路径归一成 `lib` 目录（Volar `tsdk` 要的形态）。
 *
 * 接受三种写法（spec 票 06）：
 * - SDK 根目录（`.../typescript`）→ `.../typescript/lib`；
 * - `lib` 目录（`.../typescript/lib`）→ 原样；
 * - `lib/tsserver.js` → 同级的 `lib` 目录。
 *
 * **零校验**：不 `exists`、不读版本、不判目录形状；填错了让服务自己失败。
 *
 * @param configuredPath - 用户路径（空串 = 没给）。
 * @returns `lib` 目录；空串 undefined。
 */
export function typeScriptTsdkOfConfiguredPath(configuredPath: string): string | undefined {
  const trimmed = trimTrailingSlash(configuredPath)
  if (trimmed === '') return undefined
  const normalized = normalizeSeparators(trimmed)
  if (normalized.endsWith('/lib/tsserver.js')) {
    return normalized.slice(0, -'/tsserver.js'.length)
  }
  if (normalized.endsWith('/lib')) return trimmed
  return `${trimmed}/lib`
}

/**
 * 手动模式的 TypeScript SDK 位置：配置路径归一如上，版本只做显示。
 *
 * @param options - 配置路径 + fs。
 * @returns SDK 位置；配置为空时 undefined。
 */
export async function locateConfiguredTypeScriptSdk(options: {
  readonly configuredPath: string
  readonly fs: ProbeFs
}): Promise<TypeScriptLocation | undefined> {
  const tsdk = typeScriptTsdkOfConfiguredPath(options.configuredPath)
  if (tsdk === undefined) return undefined
  const packageRoot = tsdk.endsWith('/lib') ? tsdk.slice(0, -'/lib'.length) : tsdk
  const version = await packageVersionOf(packageRoot, options.fs)
  return { tsdk, source: 'configured', ...(version === undefined ? {} : { version }) }
}

// ─────────────────────────── 项目事实（tsconfig / vueCompilerOptions） ───────────────────────────

/** 项目配置事实（Volar 自己会读；适配器只如实报告来源）。 */
export interface VueProjectFacts {
  /** `<root>/tsconfig.json`（存在时）。 */
  readonly tsconfigPath?: string
  /** `<root>/jsconfig.json`（存在时；SFC 项目也用 jsconfig）。 */
  readonly jsconfigPath?: string
  /** tsconfig 里 `vueCompilerOptions` 的键数量（完整内容 Volar 自己读）。 */
  readonly vueCompilerOptionsKeys?: readonly string[]
  /** tsconfig/jsonconfig 顶层的 `extends`（存在时）。 */
  readonly extendsValue?: string
}

/**
 * 去掉 JSONC 的 `//` / `/* *​/` 注释（**识别字符串**，不会把 URL 里的 `//` 当注释）。
 *
 * tsconfig 官方允许注释与尾逗号，`JSON.parse` 直接吃会坏；这里只做事实读取用的
 * 容错，真正的配置解析归 Volar。
 *
 * @param text - JSONC 原文。
 * @returns 去注释后的文本（仍可能保留尾逗号）。
 */
export function stripJsonComments(text: string): string {
  let out = ''
  let index = 0
  let inString = false
  while (index < text.length) {
    const char = text[index] ?? ''
    const next = text[index + 1] ?? ''
    if (inString) {
      out += char
      if (char === '\\') {
        out += next
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return out
}

/**
 * 容错解析一份 tsconfig/jsonconfig（去注释 + 去尾逗号；坏文件返回 undefined）。
 *
 * @param text - 文件原文。
 * @returns 顶层对象或 undefined。
 */
export function parseJsonConfig(text: string): Readonly<Record<string, unknown>> | undefined {
  const withoutComments = stripJsonComments(text).replace(/,(\s*[}\]])/gu, '$1')
  try {
    const parsed: unknown = JSON.parse(withoutComments)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Readonly<Record<string, unknown>>
  } catch {
    return undefined
  }
}

/**
 * 读工作区的项目配置事实（`tsconfig.json` 优先，`jsconfig.json` 兜底）。
 *
 * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
 * @param fs - 探测能力。
 * @returns 事实（可能为空对象）。
 */
export async function projectConfigFactsOf(root: string, fs: ProbeFs): Promise<VueProjectFacts> {
  if (root.trim() === '') return {}
  const projectRoot = trimTrailingSlash(root)
  const tsconfigPath = `${projectRoot}/tsconfig.json`
  const jsconfigPath = `${projectRoot}/jsconfig.json`
  const hasTsconfig = await isFile(fs, tsconfigPath)
  const hasJsconfig = hasTsconfig ? false : await isFile(fs, jsconfigPath)
  const activePath = hasTsconfig ? tsconfigPath : hasJsconfig ? jsconfigPath : undefined
  const text = activePath === undefined ? undefined : await fs.readText(activePath)
  const parsed = text === undefined ? undefined : parseJsonConfig(text)
  const vueCompilerOptions = parsed?.['vueCompilerOptions']
  const vueCompilerOptionsKeys =
    typeof vueCompilerOptions === 'object' && vueCompilerOptions !== null && !Array.isArray(vueCompilerOptions)
      ? Object.keys(vueCompilerOptions as Readonly<Record<string, unknown>>)
      : undefined
  const extendsValue = typeof parsed?.['extends'] === 'string' ? (parsed['extends'] as string) : undefined
  return {
    ...(hasTsconfig ? { tsconfigPath } : {}),
    ...(hasJsconfig ? { jsconfigPath } : {}),
    ...(vueCompilerOptionsKeys === undefined || vueCompilerOptionsKeys.length === 0
      ? {}
      : { vueCompilerOptionsKeys }),
    ...(extendsValue === undefined ? {} : { extendsValue }),
  }
}

// ─────────────────────────── 可读文案（来源/缺失/安装） ───────────────────────────

/**
 * 把一条服务位置压成一句给人看的来源说明（状态/检查 hint 用）。
 *
 * @param located - 命中的 server（可选）。
 * @returns 可读词。
 */
export function serverSourceLabel(located: ServerLocation | undefined): string {
  if (located === undefined) return 'nowhere'
  if (located.source === 'configured') return 'the configured vue.server.path setting'
  return located.legacyRoot === true
    ? 'the legacy language-services install root'
    : 'the managed language-servers directory'
}

/**
 * 把一条 TypeScript SDK 来源压成一句给人看的说明。
 *
 * @param source - SDK 来源。
 * @returns 可读词。
 */
export function typeScriptSourceLabel(source: TypeScriptSource): string {
  if (source === 'project') return 'the project node_modules'
  if (source === 'managed') return 'the managed runtimes/typescript directory'
  return 'the configured vue.typescript.path setting'
}

/** 自动模式找不到托管 server 的原因。 */
export const MISSING_VUE_SERVER_REASON =
  'vue-language-server is not installed in the managed language-servers directory ' +
  '(automatic mode only uses the pinned managed artifacts, not the project node_modules or PATH)'

/** 缺 server 的安装提示（设置页 / 检查文案；照做即可）。 */
export const MISSING_VUE_SERVER_HINT =
  'Install the self-hosted 2.x line of the Vue language server from the language service ' +
  'settings (the host runs the pinned install and puts the `vue-language-server` executable in ' +
  'the managed language-servers directory). Automatic mode only uses that managed copy: the ' +
  'project node_modules and PATH are never searched for the server itself. To override it, switch ' +
  'the server row to manual and set `vue.server.path`. The 3.x line needs a client-hosted tsserver ' +
  'tunnel that this client does not bridge, so automatic mode refuses it.'

/** 缺 TypeScript SDK 的原因（Volar 的 peer dependency；没有它 initialize 直接抛错）。 */
export const MISSING_TYPESCRIPT_REASON =
  'no TypeScript SDK was found for this workspace and no managed TypeScript runtime is installed ' +
  '(Volar loads `typescript/lib` at initialize)'

/** 缺 TypeScript SDK 的安装提示。 */
export const MISSING_TYPESCRIPT_HINT =
  'Install the pinned TypeScript SDK from the language service settings (the host downloads it into ' +
  'the managed runtimes/typescript directory), or add `typescript` to the project devDependencies ' +
  '(the project version is preferred in automatic mode). To use your own copy, switch the TypeScript ' +
  'row to manual and set `vue.typescript.path`.'

/** 没有项目配置时的说明（不阻塞；Volar 用推断项目）。 */
export const NO_PROJECT_CONFIG_HINT =
  'no tsconfig.json or jsconfig.json was found in the workspace root; Volar will fall back to ' +
  'an inferred project, so path aliases and strict options from a project config will not apply'

/**
 * TypeScript SDK 事实 → 一句可读 hint（inspect 用）。
 *
 * @param typescript - SDK 位置。
 * @returns 可读句子。
 */
export function typeScriptFactOf(typescript: TypeScriptLocation): string {
  const version = typescript.version === undefined ? '' : ` ${typescript.version}`
  return `TypeScript${version} (${typescript.source}) at ${typescript.tsdk}`
}

/**
 * 项目配置事实 → 一句可读 hint（inspect 用）。
 *
 * @param project - 项目配置事实。
 * @returns 可读句子。
 */
export function projectFactOf(project: VueProjectFacts): string {
  const activePath = project.tsconfigPath ?? project.jsconfigPath
  if (activePath === undefined) return NO_PROJECT_CONFIG_HINT
  const details: string[] = []
  if (project.extendsValue !== undefined) details.push(`extends=${project.extendsValue}`)
  if (project.vueCompilerOptionsKeys !== undefined) {
    details.push(`vueCompilerOptions=${project.vueCompilerOptionsKeys.join(',')}`)
  }
  const suffix = details.length === 0 ? '' : ` (${details.join(', ')})`
  return `project config: ${activePath}${suffix}`
}
