/**
 * 运行配置编辑器的表单模型（纯逻辑，客户端可单测）。
 *
 * 字段是否出现、叫什么由宿主投影的 `RunConfigEditorView` 决定；这里只负责
 * “草稿字符串 ↔ LaunchConfig”与通用格式校验。模板专属 options 以字符串草稿
 * 保存，保存时按控件词表还原为标量 / 字符串数组，核心不解释它们的语义。
 */
import type {
  LaunchConfig,
  LaunchPortPolicy,
  LaunchToolchainRef,
  RunConfigEditorView,
  RunConfigFieldView,
  RunConfigOptionValue,
  RunTypeView,
} from '../launch/contract.js'
import { validateLaunchConfig } from '../launch/validate.js'

/** 环境变量编辑行（空行保存时忽略）。 */
export interface RunConfigEnvRow {
  readonly key: string
  readonly value: string
}

/** 编辑中的表单状态。 */
export interface RunConfigDraft {
  /** 空串 = 新建。 */
  readonly id: string
  /** 新建时使用的模板；编辑已有配置时沿用 base.kind。 */
  readonly kind: string
  /** 新建时使用的执行策略；编辑已有配置时沿用 base.run.via。 */
  readonly via: string
  readonly name: string
  /** 工作区相对的工作目录；空串 = 根。 */
  readonly cwd: string
  /** 命令：单行 shell-like 文本，保存时解析成 argv。 */
  readonly argv: string
  /** 程序 / 脚本参数：单行参数文本。 */
  readonly programArgs: string
  /** JVM 参数：单行参数文本。 */
  readonly vmArgs: string
  /** 环境变量键值行。 */
  readonly env: readonly RunConfigEnvRow[]
  /** 工具链 id；空串 = 继承。kind 来自视图，不烘进草稿。 */
  readonly toolchainId: string
  readonly fallback: boolean
  readonly devStrategy: '' | 'jbr' | 'jrebel'
  /** 启动后自动开启热更新（持久化到运行配置）。 */
  readonly autoHotReload: boolean
  readonly portMode: 'auto' | 'off'
  readonly portExpected: string
  /** 模板专属字段的草稿值（按 option key；未触碰的字段不出现）。 */
  readonly options: Readonly<Record<string, string>>
}

/** 新建配置的初值。默认纯命令模板，不带任何工具链假设。 */
export function emptyDraft(runType?: Pick<RunTypeView, 'id' | 'via'>): RunConfigDraft {
  return {
    id: '',
    kind: runType?.id ?? 'command',
    via: runType?.via ?? 'command',
    name: '',
    cwd: '',
    argv: '',
    programArgs: '',
    vmArgs: '',
    env: [],
    toolchainId: '',
    fallback: false,
    devStrategy: '',
    autoHotReload: false,
    portMode: 'auto',
    portExpected: '',
    options: {},
  }
}

/** 一条参数里是否必须加引号。 */
function needsQuotes(token: string): boolean {
  return token === '' || /[\s"'\\]/u.test(token)
}

/**
 * argv → 可读、可无损回读的单行文本（不是 shell 拼接，只服务本编辑器的解析器）。
 * @param argv - 参数数组。
 * @returns 单行文本。
 */
export function formatArgv(argv: readonly string[]): string {
  return argv
    .map((token) => {
      if (!needsQuotes(token)) return token
      return `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    })
    .join(' ')
}

/** 参数解析结果。 */
export type ArgvParseResult =
  | { readonly ok: true; readonly argv: readonly string[] }
  | { readonly ok: false; readonly error: string }

/**
 * 单行参数文本 → argv。支持单 / 双引号与反斜杠转义，不展开变量、不经过 shell。
 * @param text - 输入文本。
 * @returns argv 或可读错误。
 */
export function parseArgvLine(text: string): ArgvParseResult {
  const argv: string[] = []
  let current = ''
  let started = false
  let quote: "'" | '"' | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (quote === "'") {
      if (char === "'") quote = undefined
      else current += char
      started = true
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined
      } else if (char === '\\') {
        const next = text[index + 1]
        if (next === undefined) return { ok: false, error: 'unfinished escape at the end of the line' }
        if (next === '"' || next === '\\') {
          current += next
          index += 1
        } else {
          current += char
        }
      } else {
        current += char
      }
      started = true
      continue
    }
    if (/\s/u.test(char)) {
      if (started) {
        argv.push(current)
        current = ''
        started = false
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === '\\') {
      const next = text[index + 1]
      if (next === undefined) return { ok: false, error: 'unfinished escape at the end of the line' }
      current += next
      index += 1
      started = true
      continue
    }
    current += char
    started = true
  }
  if (quote !== undefined) return { ok: false, error: 'unclosed quote' }
  if (started) argv.push(current)
  return { ok: true, argv }
}

/**
 * 表单初值 ← 已保存配置。只恢复值，不推导模板能力。
 * @param config - 已保存配置。
 * @param view - 宿主投影的编辑视图（缺失时只恢复核心字段，不生成工具链 id）。
 * @returns 草稿。
 */
export function draftOf(config: LaunchConfig, view?: RunConfigEditorView): RunConfigDraft {
  const toolchainKind = view?.toolchain?.kind
  const options: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.options ?? {})) {
    options[key] = Array.isArray(value) ? formatArgv(value) : String(value)
  }
  return {
    id: config.id,
    kind: config.kind,
    via: config.run.via,
    name: config.name,
    cwd: config.cwd,
    argv: formatArgv(config.run.argv),
    programArgs: formatArgv(config.programArgs),
    vmArgs: formatArgv(config.vmArgs),
    env: Object.entries(config.env).map(([key, value]) => ({ key, value })),
    toolchainId:
      toolchainKind === undefined
        ? ''
        : ((config.toolchain as Readonly<Record<string, string | undefined>> | undefined)?.[toolchainKind] ?? ''),
    fallback: config.fallback === true,
    devStrategy: config.devStrategy ?? '',
    autoHotReload: config.autoHotReload === true,
    portMode: config.port?.mode === 'off' ? 'off' : 'auto',
    portExpected: config.port?.expected === undefined ? '' : String(config.port.expected),
    options,
  }
}

/**
 * 环境变量对象 → 可编辑行。
 * @param env - 已保存 env。
 * @returns 行。
 */
export function envRowsOf(env: Readonly<Record<string, string>>): readonly RunConfigEnvRow[] {
  return Object.entries(env).map(([key, value]) => ({ key, value }))
}

/** 环境变量名（与宿主校验同一规则）。 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * 环境变量编辑行 → 对象；坏行和重复键逐条报错，不静默丢弃。
 * @param rows - 编辑行。
 * @returns env 与错误。
 */
export function parseEnvRows(rows: readonly RunConfigEnvRow[]): { env: Record<string, string>; errors: string[] } {
  const env: Record<string, string> = {}
  const errors: string[] = []
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const key = row.key.trim()
    if (key === '' && row.value === '') continue
    const line = index + 1
    if (key === '') {
      errors.push(`row ${String(line)}: variable name is empty`)
      continue
    }
    if (!ENV_NAME.test(key)) {
      errors.push(`row ${String(line)}: "${key}" is not a valid environment variable name`)
      continue
    }
    if (seen.has(key)) {
      errors.push(`row ${String(line)}: duplicate variable "${key}"`)
      continue
    }
    if (/[\r\n]/u.test(row.value)) {
      errors.push(`row ${String(line)}: value of "${key}" must not contain line breaks`)
      continue
    }
    seen.add(key)
    env[key] = row.value
  }
  return { env, errors }
}

/**
 * `KEY=value` 多行文本 → 对象（保留给批量粘贴 / 旧调用方）。
 * @param text - 多行文本。
 * @returns 解析出的 env 与逐条错误。
 */
export function parseEnvLines(text: string): { env: Record<string, string>; errors: string[] } {
  const rows: RunConfigEnvRow[] = []
  const errors: string[] = []
  for (const [index, line] of text.split('\n').entries()) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const cut = trimmed.indexOf('=')
    if (cut < 0) {
      errors.push(`line ${String(index + 1)}: expected KEY=value, got ${JSON.stringify(trimmed)}`)
      continue
    }
    const key = trimmed.slice(0, cut).trim()
    if (!ENV_NAME.test(key)) {
      errors.push(`line ${String(index + 1)}: "${key}" is not a valid environment variable name`)
      continue
    }
    rows.push({ key, value: trimmed.slice(cut + 1) })
  }
  const parsed = parseEnvRows(rows)
  return { env: parsed.env, errors: [...errors, ...parsed.errors] }
}

/** 一次「表单 → 配置」的结果。 */
export type DraftResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly error: string }

/**
 * 字段在冻结条件下是否显示。目前只有“选兜底时不显示热更新策略”。
 * @param field - 字段视图。
 * @param draft - 当前草稿。
 * @returns 是否显示。
 */
export function isFieldVisible(field: RunConfigFieldView, draft: RunConfigDraft): boolean {
  if (field.when?.fallbackSelected === false && draft.fallback) return false
  return true
}

/**
 * 高级区是否已有自定义值（决定首次打开是否自动展开）。
 * @param view - 编辑视图。
 * @param draft - 草稿。
 * @returns 是否需要展开高级区。
 */
export function hasAdvancedValues(view: RunConfigEditorView, draft: RunConfigDraft): boolean {
  for (const field of view.fields) {
    if (field.section !== 'advanced') continue
    if (field.binding.source === 'option') {
      const value = draft.options[field.binding.key]
      if (value !== undefined && value !== '' && value !== 'false') return true
      continue
    }
    switch (field.binding.key) {
      case 'name':
      case 'cwd':
      case 'argv':
        break
      case 'programArgs':
        if (draft.programArgs.trim() !== '') return true
        break
      case 'vmArgs':
        if (draft.vmArgs.trim() !== '') return true
        break
      case 'env':
        if (draft.env.some((row) => row.key.trim() !== '' || row.value !== '')) return true
        break
      case 'toolchain':
        if (draft.toolchainId !== '') return true
        break
      case 'port':
        if (draft.portMode === 'off' || draft.portExpected.trim() !== '') return true
        break
      case 'fallback':
        if (draft.fallback) return true
        break
      case 'devStrategy':
        if (draft.devStrategy !== '') return true
        break
      case 'autoHotReload':
        if (draft.autoHotReload) return true
        break
    }
  }
  return false
}

/**
 * 草稿 → 可保存配置。解析错误先报，最后复用宿主同一份基础校验。
 * @param draft - 表单状态。
 * @param base - 原配置（新建 / 复制时为来源配置；普通新建 undefined）。
 * @param view - 模板编辑视图；工具链 kind 只从这里读，缺失时不写工具链。
 * @returns 配置或第一条可读错误。
 */
export function configFromDraft(
  draft: RunConfigDraft,
  base: LaunchConfig | undefined,
  view?: RunConfigEditorView,
): DraftResult {
  const parseCommand = parseArgvLine(draft.argv)
  if (!parseCommand.ok) return { ok: false, error: `Command: ${parseCommand.error}` }
  const parseProgram = parseArgvLine(draft.programArgs)
  if (!parseProgram.ok) return { ok: false, error: `Program arguments: ${parseProgram.error}` }
  const parseVm = parseArgvLine(draft.vmArgs)
  if (!parseVm.ok) return { ok: false, error: `JVM arguments: ${parseVm.error}` }

  const parsedEnv = parseEnvRows(draft.env)
  if (parsedEnv.errors.length > 0) {
    return { ok: false, error: `Invalid environment variables — ${parsedEnv.errors.join('; ')}` }
  }

  const port = portOf(draft)
  if (!port.ok) return { ok: false, error: port.error }

  const toolchain = toolchainOf(draft.toolchainId, view?.toolchain?.kind, base)
  if (!toolchain.ok) return { ok: false, error: toolchain.error }

  const parsedOptions = optionsOf(draft, view, base)
  if (!parsedOptions.ok) return { ok: false, error: parsedOptions.error }

  const argv = [...parseCommand.argv]
  const autoHotReloadSupported = view === undefined || view.fields.some((field) => field.id === 'autoHotReload')
  const next: LaunchConfig = {
    id: draft.id,
    name: draft.name.trim() === '' ? (argv[0] ?? 'Run configuration') : draft.name.trim(),
    kind: base?.kind ?? draft.kind,
    origin: base?.origin ?? 'dialog',
    ...(base?.anchor === undefined ? {} : { anchor: base.anchor }),
    cwd: draft.cwd.trim(),
    run: {
      via: base?.run.via ?? draft.via,
      argv,
      ...(base?.run.module === undefined ? {} : { module: base.run.module }),
      ...(base?.run.goals === undefined ? {} : { goals: base.run.goals }),
      display: argv.join(' '),
    },
    programArgs: [...parseProgram.argv],
    vmArgs: [...parseVm.argv],
    env: parsedEnv.env,
    ...(parsedOptions.value === undefined ? {} : { options: parsedOptions.value }),
    ...(toolchain.value === undefined ? {} : { toolchain: toolchain.value }),
    ...(port.value === undefined ? {} : { port: port.value }),
    ...(draft.fallback ? { fallback: true } : {}),
    ...(!draft.fallback && draft.devStrategy !== '' ? { devStrategy: draft.devStrategy } : {}),
    ...(!draft.fallback && draft.autoHotReload && autoHotReloadSupported ? { autoHotReload: true } : {}),
    ...(base?.serviceMember === true ? { serviceMember: true } : {}),
    maxInstances: base?.maxInstances ?? 1,
    createdAt: base?.createdAt ?? '',
    updatedAt: '',
  }

  const invalid = validateLaunchConfig(next)
  if (invalid !== undefined) return { ok: false, error: invalid }
  return { ok: true, config: next }
}

/**
 * 模板专属字段草稿 → options。只处理草稿里实际出现的 key；未触碰的字段不写默认值。
 * @param draft - 草稿。
 * @param view - 视图（决定每个 option key 用哪种控件解析）。
 * @param base - 原配置（保留视图未暴露的未知 option）。
 * @returns options 或错误。
 */
function optionsOf(
  draft: RunConfigDraft,
  view: RunConfigEditorView | undefined,
  base: LaunchConfig | undefined,
): { readonly ok: true; readonly value: Readonly<Record<string, RunConfigOptionValue>> | undefined } | { readonly ok: false; readonly error: string } {
  const out: Record<string, RunConfigOptionValue> = { ...(base?.options ?? {}) }
  if (view !== undefined) {
    for (const field of view.fields) {
      if (field.binding.source !== 'option') continue
      const key = field.binding.key
      if (!Object.hasOwn(draft.options, key)) continue
      const raw = draft.options[key] ?? ''
      if (field.control === 'tokens') {
        const parsed = parseArgvLine(raw)
        if (!parsed.ok) return { ok: false, error: `${field.id}: ${parsed.error}` }
        out[key] = [...parsed.argv]
      } else if (field.control === 'toggle') {
        out[key] = raw === 'true'
      } else if (field.control === 'number') {
        const trimmed = raw.trim()
        if (trimmed === '') {
          delete out[key]
          continue
        }
        const value = Number(trimmed)
        if (!Number.isFinite(value)) return { ok: false, error: `${field.id}: expected a number, got ${JSON.stringify(raw)}` }
        out[key] = value
      } else {
        out[key] = raw
      }
    }
  }
  return { ok: true, value: Object.keys(out).length === 0 ? undefined : out }
}

/**
 * 端口输入框 → 端口策略。
 * @param draft - 表单状态。
 * @returns 策略或可读错误。
 */
function portOf(draft: RunConfigDraft): { ok: true; value: LaunchPortPolicy | undefined } | { ok: false; error: string } {
  const raw = draft.portExpected.trim()
  if (raw === '') {
    return draft.portMode === 'off' ? { ok: true, value: { mode: 'off' } } : { ok: true, value: undefined }
  }
  if (!/^\d+$/u.test(raw)) {
    return { ok: false, error: `The expected port must be a number between 1 and 65535 (got ${JSON.stringify(raw)})` }
  }
  const expected = Number(raw)
  if (!Number.isInteger(expected) || expected < 1 || expected > 65_535) {
    return { ok: false, error: `The expected port must be between 1 and 65535 (got ${raw})` }
  }
  return { ok: true, value: { mode: draft.portMode, expected } }
}

/**
 * 工具链选择 → 引用。kind 缺失时不写也不删（模板不提供这项能力）。
 * @param id - 选中 id；空串 = 继承。
 * @param kind - 视图里显式声明的工具链 kind。
 * @param base - 原配置。
 * @returns 引用或错误。
 */
function toolchainOf(
  id: string,
  kind: string | undefined,
  base: LaunchConfig | undefined,
): { ok: true; value: LaunchToolchainRef | undefined } | { ok: false; error: string } {
  const existing = base?.toolchain
  if (kind === undefined || kind.trim() === '') return { ok: true, value: existing }
  const key = kind.trim()
  const selected = id.trim()
  if (selected === '') {
    if (existing === undefined) return { ok: true, value: undefined }
    const next: Record<string, string | undefined> = { ...existing }
    delete next[key]
    return { ok: true, value: Object.keys(next).length === 0 ? undefined : (next as LaunchToolchainRef) }
  }
  return { ok: true, value: { ...(existing ?? {}), [key]: selected } as LaunchToolchainRef }
}
