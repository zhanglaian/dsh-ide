/**
 * **TypeScript / JavaScript 项目模型**（票 07）：`tsconfig.json` / `jsconfig.json` 的
 * 解析、`extends` / `references` 展开、关键 `compilerOptions` 提取与项目发现。
 *
 * ## 为什么需要它（票 06 的边界）
 *
 * 票 06 的适配器只回答「工作区根有没有 tsconfig」（tsserver 自己按文件发现项目），
 * 但票 07 的运行（`tsx`/`ts-node`/包管理器脚本/`tsc` 编译）必须知道**这个文件
 * 属于哪个项目、这个项目用哪份 tsconfig、paths/jsx/moduleResolution 是什么**。
 * 这份模型是唯一事实源：运行 argv、`settingsFor` 应答、环境检查都读它。
 *
 * ## 边界
 *
 * - **纯 fs 探测**（`ProbeFs` 注入，便于单测），不 spawn、不写盘、不认识进程；
 * - 只做 v1 需要的子集：`extends`（相对路径 + `node_modules` 包）、`references`
 *   （解析路径 + 读被引用项目的 tsconfig）、`include`/`exclude`/`files` 原样保留、
 *   关键 compilerOptions（baseUrl/paths/jsx/module/moduleResolution/target/rootDir/
 *   outDir/allowJs/checkJs/noEmit）；
 * - `baseUrl` / `rootDir` / `outDir` 在定义它们的配置文件所在目录解析成**绝对**路径
 *   （被继承时也如此 —— 否则 monorepo 里路径会算到错误目录）；
 * - 解析失败**不抛**：收集成 `problems`（可读 code + message + path），调用方决定
 *   是降级（用推断项目）还是报给用户。
 *
 * ## Windows
 *
 * 路径按 POSIX 形态拼（本机 macOS 验证；Windows 盘符/大小写未验证，票 11 人工）。
 * `baseUrl` 等字段里用户写的反斜杠会先归一成 `/` 再拆分。
 */

/** 需要探测的文件系统能力（与语言服务定位层同一口径；注入，便于单测）。 */
export interface ProbeFs {
  /** 路径存在（文件或目录）。 */
  exists(path: string): Promise<boolean>
  /** 读文本文件；读不到（不存在/损坏）返回 undefined。 */
  readText(path: string): Promise<string | undefined>
  /** 可选：区分文件/目录（给了就能拒绝把目录当可执行文件）。 */
  stat?(path: string): Promise<{ readonly type: 'file' | 'directory' } | undefined>
}

import {
  directoriesUpTo,
  joinPath,
  normalizePath,
  parentOf,
  resolvePath,
} from './paths.js'

/** Node 包管理器（与 0.6 运行链路的判定口径一致，见注释里的三处同源实现）。 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn'

/** 关键 compilerOptions（只收票面点名的字段；其余原样忽略）。 */
export interface TsconfigCompilerOptions {
  /** 绝对路径（在定义它的配置文件目录解析）。 */
  readonly baseUrl?: string
  /** 别名映射；值是相对 `baseUrl` 的声明原文（消费方自己解析）。 */
  readonly paths?: Readonly<Record<string, readonly string[]>>
  readonly jsx?: string
  readonly module?: string
  readonly moduleResolution?: string
  readonly target?: string
  /** 绝对路径（在定义它的配置文件目录解析）。 */
  readonly rootDir?: string
  /** 绝对路径（在定义它的配置文件目录解析）。 */
  readonly outDir?: string
  readonly allowJs?: boolean
  readonly checkJs?: boolean
  readonly noEmit?: boolean
}

/** 一条 tsconfig `references` 条目。 */
export interface TsconfigReference {
  /** 声明原文（相对路径或包名）。 */
  readonly raw: string
  /** 解析后的绝对目录（被引用项目的目录）。 */
  readonly path: string
  /** 被引用项目实际存在的 tsconfig 绝对路径；不存在时省略。 */
  readonly configPath?: string
}

/** tsconfig 解析问题（可读；不抛异常）。 */
export interface TsconfigProblem {
  /** 稳定 code（`tsconfig.invalid-json` / `tsconfig.extends-not-found` / `tsconfig.reference-not-found`）。 */
  readonly code: string
  /** 用户可读的一句话（英文技术描述；本地化文案归票 09）。 */
  readonly message: string
  /** 出问题的文件绝对路径。 */
  readonly path: string
}

/** 一份解析完成的 tsconfig / jsconfig 项目模型。 */
export interface TsconfigProjectModel {
  /** 生效的配置文件绝对路径。 */
  readonly configPath: string
  /** 配置文件所在目录（绝对）。 */
  readonly projectDir: string
  /** 是否 jsconfig（否则 tsconfig）。 */
  readonly isJsConfig: boolean
  /** 合并后的关键选项。 */
  readonly compilerOptions: TsconfigCompilerOptions
  /** include / exclude / files 原文（子配置覆盖父配置）。 */
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly files?: readonly string[]
  /** `extends` 链（从直接父到最根；只含成功解析的）。 */
  readonly extendsChain: readonly string[]
  /** `references` 列表（只来自本配置，不继承）。 */
  readonly references: readonly TsconfigReference[]
  /** 解析问题（空数组 = 完全正常）。 */
  readonly problems: readonly TsconfigProblem[]
}

/** tsconfig 原文里我们认识的形状（宽松读取，逐字段校验）。 */
interface RawTsconfig {
  readonly extends?: string | readonly string[]
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly files?: readonly string[]
  readonly references?: readonly { readonly path?: unknown }[]
  readonly compilerOptions?: Readonly<Record<string, unknown>>
}

// ─────────────────────────── JSONC 解析 ───────────────────────────

/**
 * 去注释与尾逗号（JSONC；tsconfig 允许注释和尾逗号）。
 *
 * 字符串里的 `//` / `/*` / `,` 必须原样保留，所以扫描时跟踪字符串与转义状态。
 *
 * @param text - 原文。
 * @returns 仍是 JSON 语法的文本。
 */
export function stripJsonc(text: string): string {
  let out = ''
  let index = 0
  let inString = false
  let escaped = false
  while (index < text.length) {
    const char = text[index] ?? ''
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return stripTrailingCommas(out)
}

/**
 * 去掉对象/数组的尾逗号（字符串外）。
 *
 * @param text - 已去注释的文本。
 * @returns 可 `JSON.parse` 的文本。
 */
function stripTrailingCommas(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let cursor = index + 1
      while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1
      const next = text[cursor]
      if (next === '}' || next === ']') continue
    }
    out += char
  }
  return out
}

/** JSONC 解析结果。 */
export type JsoncResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string }

/**
 * 解析 JSONC（tsconfig 的方言）。
 *
 * @param text - 原文。
 * @returns 解析结果（坏 JSON 给可读 message，不抛）。
 */
export function parseJsonc(text: string): JsoncResult {
  try {
    return { ok: true, value: JSON.parse(stripJsonc(text)) }
  } catch (cause) {
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
  }
}

// ─────────────────────────── 读取 / 合并 ───────────────────────────

/** 读配置文件并解析成宽松形状；坏 JSON 给问题。 */
async function readRawConfig(
  fs: ProbeFs,
  configPath: string,
  problems: TsconfigProblem[],
): Promise<{ readonly raw: RawTsconfig; readonly text: string } | undefined> {
  const text = await fs.readText(configPath)
  if (text === undefined) return undefined
  const parsed = parseJsonc(text)
  if (!parsed.ok) {
    problems.push({
      code: 'tsconfig.invalid-json',
      message: `invalid JSON in ${configPath}: ${parsed.message}`,
      path: configPath,
    })
    return { raw: {}, text }
  }
  const value = parsed.value
  if (typeof value !== 'object' || value === null) {
    problems.push({
      code: 'tsconfig.invalid-json',
      message: `${configPath} does not contain a JSON object`,
      path: configPath,
    })
    return { raw: {}, text }
  }
  return { raw: value as RawTsconfig, text }
}

/** 字符串数组字段（坏形状一律丢弃，不抛）。 */
function stringArrayOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

/** 布尔字段（坏形状丢弃）。 */
function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** 字符串字段（坏形状丢弃）。 */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 解析 `extends` 的候选路径（相对路径或 `node_modules` 包）。
 *
 * v1 只认：`./` / `../` 相对路径、`node_modules` 里的包（含 scoped 包与包内
 * `tsconfig.json`/文件）。TypeScript 完整的 extends 解析规则（`.json` 省略、
 * 包 exports 等）超出本票，失败会给 `tsconfig.extends-not-found` 问题。
 *
 * @param fs - 探测能力。
 * @param spec - 声明原文。
 * @param fromDir - 声明它的配置目录。
 * @returns 存在的配置文件绝对路径；找不到 undefined。
 */
async function resolveExtendsPath(fs: ProbeFs, spec: string, fromDir: string): Promise<string | undefined> {
  const raw = spec.replaceAll('\\', '/').trim()
  const normalized = normalizePath(raw)
  const candidates: string[] = []
  // 相对路径判据用**原文**：normalizePath 会把 `./` 折叠掉（`./base.json` → `base.json`）。
  if (raw.startsWith('.') || raw.startsWith('/') || /^[A-Za-z]:\//u.test(raw)) {
    const base = resolvePath(fromDir, raw)
    candidates.push(base, `${base}.json`, joinPath(base, 'tsconfig.json'))
  } else {
    // 包名：从声明目录向上找 node_modules（npm/pnpm 的 hoisting 形状都覆盖）。
    for (const directory of directoriesUpTo(fromDir, '/')) {
      const packageBase = joinPath(directory, 'node_modules', normalized)
      candidates.push(packageBase, `${packageBase}.json`, joinPath(packageBase, 'tsconfig.json'))
    }
  }
  for (const candidate of candidates) {
    if (await fs.exists(candidate)) {
      // 目录命中时继续找目录里的 tsconfig.json（上面的候选已覆盖，这里兜底）。
      const stat = await fs.stat?.(candidate)
      if (stat === undefined || stat.type === 'file') return candidate
    }
  }
  return undefined
}

/**
 * 合并关键 compilerOptions（子配置覆盖父配置；路径字段在**定义它的目录**解析）。
 *
 * @param base - 已合并的父选项。
 * @param raw - 当前配置的 `compilerOptions`。
 * @param configDir - 当前配置所在目录（绝对）。
 * @returns 合并后的选项。
 */
function mergeCompilerOptions(
  base: TsconfigCompilerOptions,
  raw: Readonly<Record<string, unknown>> | undefined,
  configDir: string,
): TsconfigCompilerOptions {
  if (raw === undefined) return base
  let out: TsconfigCompilerOptions = { ...base }
  const baseUrlRaw = stringOf(raw['baseUrl'])
  if (baseUrlRaw !== undefined) out = { ...out, baseUrl: resolvePath(configDir, baseUrlRaw) }
  const pathsValue = raw['paths']
  if (typeof pathsValue === 'object' && pathsValue !== null && !Array.isArray(pathsValue)) {
    const paths: Record<string, readonly string[]> = {}
    for (const [key, list] of Object.entries(pathsValue as Record<string, unknown>)) {
      const array = stringArrayOf(list)
      if (array !== undefined) paths[key] = array
    }
    out = { ...out, paths }
  }
  const jsx = stringOf(raw['jsx'])
  if (jsx !== undefined) out = { ...out, jsx }
  const module = stringOf(raw['module'])
  if (module !== undefined) out = { ...out, module }
  const moduleResolution = stringOf(raw['moduleResolution'])
  if (moduleResolution !== undefined) out = { ...out, moduleResolution }
  const target = stringOf(raw['target'])
  if (target !== undefined) out = { ...out, target }
  const rootDirRaw = stringOf(raw['rootDir'])
  if (rootDirRaw !== undefined) out = { ...out, rootDir: resolvePath(configDir, rootDirRaw) }
  const outDirRaw = stringOf(raw['outDir'])
  if (outDirRaw !== undefined) out = { ...out, outDir: resolvePath(configDir, outDirRaw) }
  const allowJs = booleanOf(raw['allowJs'])
  if (allowJs !== undefined) out = { ...out, allowJs }
  const checkJs = booleanOf(raw['checkJs'])
  if (checkJs !== undefined) out = { ...out, checkJs }
  const noEmit = booleanOf(raw['noEmit'])
  if (noEmit !== undefined) out = { ...out, noEmit }
  return out
}


/** 读一份配置的 extends 链并合并（返回合并结果 + 链）。 */
async function readConfigWithExtends(
  fs: ProbeFs,
  configPath: string,
  problems: TsconfigProblem[],
  seen: readonly string[] = [],
): Promise<{
  readonly compilerOptions: TsconfigCompilerOptions
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly files?: readonly string[]
  readonly references: readonly { readonly path?: unknown }[]
  readonly extendsChain: readonly string[]
}> {
  const normalized = normalizePath(configPath)
  if (seen.includes(normalized) || seen.length > 32) {
    return { compilerOptions: {}, references: [], extendsChain: [] }
  }
  const read = await readRawConfig(fs, normalized, problems)
  if (read === undefined) {
    return { compilerOptions: {}, references: [], extendsChain: [] }
  }
  const raw = read.raw
  const configDir = parentOf(normalized)
  const extendsSpecs =
    typeof raw.extends === 'string'
      ? [raw.extends]
      : Array.isArray(raw.extends)
        ? raw.extends.filter((item): item is string => typeof item === 'string')
        : []
  let compilerOptions: TsconfigCompilerOptions = {}
  /** 子配置没显式声明时继承父配置的 include/exclude/files（TS 的覆盖语义）。 */
  let include = stringArrayOf(raw.include)
  let exclude = stringArrayOf(raw.exclude)
  let files = stringArrayOf(raw.files)
  const extendsChain: string[] = []
  /*
   * `extends` 可以是一个数组（TS 5.0+）：按顺序合并，后面的覆盖前面的。
   */
  for (const spec of extendsSpecs) {
    const parentPath = await resolveExtendsPath(fs, spec, configDir)
    if (parentPath === undefined) {
      problems.push({
        code: 'tsconfig.extends-not-found',
        message: `the "extends" entry "${spec}" in ${normalized} could not be resolved`,
        path: normalized,
      })
      continue
    }
    const parent = await readConfigWithExtends(fs, parentPath, problems, [...seen, normalized])
    compilerOptions = { ...compilerOptions, ...parent.compilerOptions }
    include ??= parent.include
    exclude ??= parent.exclude
    files ??= parent.files
    extendsChain.push(...parent.extendsChain, normalizePath(parentPath))
  }
  compilerOptions = mergeCompilerOptions(compilerOptions, raw.compilerOptions, configDir)
  return {
    compilerOptions,
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(files === undefined ? {} : { files }),
    references: Array.isArray(raw.references) ? raw.references : [],
    extendsChain,
  }
}

/**
 * 读一份 tsconfig / jsconfig 的项目模型（含 extends 展开与 references 探测）。
 *
 * @param fs - 探测能力。
 * @param configPath - 配置文件绝对路径。
 * @returns 项目模型（解析问题收集在 `problems`，不抛）。
 */
export async function readTsconfigModel(fs: ProbeFs, configPath: string): Promise<TsconfigProjectModel> {
  const normalized = normalizePath(configPath)
  const problems: TsconfigProblem[] = []
  const merged = await readConfigWithExtends(fs, normalized, problems)
  const projectDir = parentOf(normalized)
  const references: TsconfigReference[] = []
  for (const entry of merged.references) {
    const raw =
      typeof entry === 'object' && entry !== null && typeof (entry as { path?: unknown }).path === 'string'
        ? ((entry as { path: string }).path)
        : undefined
    if (raw === undefined || raw.trim() === '') {
      problems.push({
        code: 'tsconfig.reference-not-found',
        message: `a "references" entry in ${normalized} has no "path"`,
        path: normalized,
      })
      continue
    }
    const refDir = resolvePath(projectDir, raw)
    const refConfig = joinPath(refDir, 'tsconfig.json')
    const exists = await fs.exists(refConfig)
    if (!exists) {
      problems.push({
        code: 'tsconfig.reference-not-found',
        message: `the referenced project "${raw}" in ${normalized} has no tsconfig.json (looked at ${refConfig})`,
        path: normalized,
      })
    }
    references.push({
      raw,
      path: refDir,
      ...(exists ? { configPath: refConfig } : {}),
    })
  }
  return {
    configPath: normalized,
    projectDir,
    isJsConfig: /jsconfig\.json$/u.test(normalized),
    compilerOptions: merged.compilerOptions,
    ...(merged.include === undefined ? {} : { include: merged.include }),
    ...(merged.exclude === undefined ? {} : { exclude: merged.exclude }),
    ...(merged.files === undefined ? {} : { files: merged.files }),
    extendsChain: merged.extendsChain,
    references,
    problems,
  }
}

// ─────────────────────────── 项目发现 ───────────────────────────

/** 项目配置事实（`locate.ts` 的 `ProjectConfigFacts` 由本类型定义/复用）。 */
export interface ProjectConfigFacts {
  /** 工作区根 `tsconfig.json` 的绝对路径（存在时）。 */
  readonly tsconfigPath?: string
  /** 工作区根 `jsconfig.json` 的绝对路径（存在时）。 */
  readonly jsconfigPath?: string
  /** 实际生效的那个（tsconfig 优先；都没有时省略）。 */
  readonly activeConfigPath?: string
  /** 当前生效配置的完整模型（解析失败时也有，`problems` 非空）。 */
  readonly model?: TsconfigProjectModel
  /** 工作区里全部已知项目（根 + references，用于 monorepo 环境检查）。 */
  readonly projects?: readonly TsconfigProjectModel[]
}

/**
 * 文件归哪个项目配置管：从文件目录向上找最近一份 tsconfig/jsconfig（止于工作区根）。
 *
 * 找不到时退回工作区根配置；根也没有时返回 undefined 事实。
 *
 * @param fs - 探测能力。
 * @param root - 工作区根（绝对）。
 * @param file - 工作区相对文件路径。
 * @returns 生效配置路径（存在时）+ 模型。
 */
export async function projectForFile(
  fs: ProbeFs,
  root: string,
  file: string,
): Promise<{ readonly activeConfigPath?: string; readonly model?: TsconfigProjectModel }> {
  const normalizedRoot = normalizePath(root)
  if (normalizedRoot === '') return {}
  const absoluteFile = resolvePath(normalizedRoot, file)
  for (const directory of directoriesUpTo(parentOf(absoluteFile), normalizedRoot)) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const candidate = joinPath(directory, name)
      if (await fs.exists(candidate)) {
        return { activeConfigPath: candidate, model: await readTsconfigModel(fs, candidate) }
      }
    }
  }
  return {}
}

/**
 * 工作区根的项目配置事实（根 tsconfig/jsconfig + 全部 references 项目）。
 *
 * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
 * @param fs - 探测能力。
 * @returns 事实（可能为空对象）。
 */
export async function projectFactsOf(root: string, fs: ProbeFs): Promise<ProjectConfigFacts> {
  const normalizedRoot = normalizePath(root)
  if (normalizedRoot.trim() === '') return {}
  const tsconfigPath = joinPath(normalizedRoot, 'tsconfig.json')
  const jsconfigPath = joinPath(normalizedRoot, 'jsconfig.json')
  const hasTsconfig = await fs.exists(tsconfigPath)
  const hasJsconfig = !hasTsconfig && (await fs.exists(jsconfigPath))
  const activeConfigPath = hasTsconfig ? tsconfigPath : hasJsconfig ? jsconfigPath : undefined
  if (activeConfigPath === undefined) return {}
  const model = await readTsconfigModel(fs, activeConfigPath)
  const projects: TsconfigProjectModel[] = [model]
  // references 项目也读一遍（monorepo 环境检查 / 项目数量展示用；上限防环）。
  const queue = [...model.references]
  const seen = new Set<string>([model.configPath])
  while (queue.length > 0 && projects.length < 64) {
    const reference = queue.shift()
    if (reference === undefined || reference.configPath === undefined) continue
    if (seen.has(reference.configPath)) continue
    seen.add(reference.configPath)
    const child = await readTsconfigModel(fs, reference.configPath)
    projects.push(child)
    queue.push(...child.references)
  }
  return {
    tsconfigPath: hasTsconfig ? tsconfigPath : jsconfigPath,
    ...(hasJsconfig ? { jsconfigPath } : {}),
    activeConfigPath,
    model,
    projects,
  }
}
