#!/usr/bin/env node
/**
 * 一次性迁移：v1 语言服务设置 → Language Platform v2 provider 设置（ADR-0038）。
 *
 * 旧设置有两处来源：
 *
 * - 全局 `<ideHome>/settings.json` 的 `values`（扁平键，`<service>.<field>` /
 *   `<service>.<artifact>.<field>`）；
 * - 每个工作区的 `<projectRoot>/.dshremote/project.json` 的 `languageServices`
 *   段（`<service>` → 扁平字段表）。项目文件只读，绝不改写。
 *
 * 迁入的新文件是 `<ideHome>/language-platform-settings.json`（与语言平台 v2
 * `settings-store` 同一格式）：`{ version: 1, global: {...}, project: {root: {...}} }`。
 * 只做「旧键 → 新字段」的一次性显式迁移；运行时不会调用本脚本，也不会双写。
 *
 * ## 映射（旧 → 新）
 *
 * | 旧键 | 新字段 |
 * | --- | --- |
 * | `<service>.enabled = false` | `enabled: false` |
 * | `server.mode = manual` + 有效 server 路径 | `binary.path = <path>` |
 * | `java.jdk.mode = manual` + `java.jdk.path` | `jdkPath` |
 * | `typescript.typescript.mode = manual` + `.path` | `typescriptPath` |
 * | `vue.typescript.mode = manual` + `.path` | `typescriptPath` |
 *
 * 服务 id 映射：java → `java#jdtls`，python → `python#pyright`，
 * typescript → `typescript#language-server`，vue → `vue#language-server`。
 *
 * ## 明确不迁移（给出汇总 warning，不静默丢弃）
 *
 * - `version` / `installPolicy` / `trace`（v2 不再提供这些设置）；
 * - Python 解释器 artifact（`python.python.mode|path`）——解释器归工具链/自动发现，
 *   不能映射到 pyright 的 `binary.path`；
 * - 任何未知语言服务 id / artifact / 字段；
 * - mode=auto 下的旧 path（新模型空 `binary.path` 即自动，写非空路径会变成手动）；
 * - mode=manual 但没有有效路径（不能默认为 manual，提示用户填写 `binary.path`）。
 *
 * ## 特殊规则
 *
 * - **server 路径回退沿用旧优先级**：项目 `server.path` → 全局 `server.path` →
 *   项目服务级 `path` → 全局服务级 `path`（Java / TypeScript / Vue）。
 * - **Python 全局 `python.path` 不迁移**：它同时是工具链解释器键；旧逻辑在
 *   `python.server.mode=manual` 且 `python.server.path` 为空时会回退到它，可能把
 *   解释器当成 pyright 服务器。遇到这种组合只给 warning；项目
 *   `languageServices.python.path`（显式语言服务字段）仍按旧回退规则迁移。
 * - **逐层映射**：global 只用全局值，project 只用项目显式覆盖；不会把全局路径复制到
 *   每个项目。项目 `mode=auto` 覆盖全局非空手动路径时，迁成项目层的显式空路径
 *   （`binary.path: ""` / `jdkPath: ""` / `typescriptPath: ""`）：字段显式存在即覆盖
 *   全局，空串表示自动；字段缺失才继承全局。
 * - **已有新设置不覆盖**：目标层某个 provider 已有非空新设置时，整个 provider 跳过
 *   （并 warning 列出被保留的值）；其它 provider / 未知字段 / 其它 root / 未知顶层键
 *   原样保留。若已有值已包含本次要迁移的全部字段，视为已迁移（幂等，不再 warning）。
 * - **坏的新设置文件拒绝迁移**：坏 JSON / 结构不合法时不改任何文件，给出可读错误。
 * - 写前把原新设置文件备份为 `<file>.bak-<timestamp>`；同目录临时文件 + rename 原子写，
 *   新文件权限 0600；第二次运行无新迁移、不重写、不重复备份。
 *
 * ## 用法
 *
 * ```sh
 * # 预检（不改任何文件）
 * node scripts/migrate-ide-settings.mjs --dry-run
 *
 * # 确认后执行；非交互环境必须显式 --yes
 * node scripts/migrate-ide-settings.mjs --yes
 *
 * # 迁移旧数据根里的设置（例如尚未搬目录）并处理指定项目
 * node scripts/migrate-ide-settings.mjs --from ~/.dsh/devtools/settings.json \
 *   --project ~/codes/proj --project ~/codes/other --yes
 * ```
 *
 * 本模块作为 CLI 被直接运行时才执行 `main()`；测试可直接 import 纯函数与主函数。
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

/** 显式覆盖 IDE 数据根的环境变量（与 shared `ide-home` 同一名字）。 */
export const IDE_HOME_ENV = 'DSH_IDE_HOME'

/** 语言平台 v2 设置文件路径的显式覆盖变量（与 settings-store 同名）。 */
export const LANGUAGE_SETTINGS_ENV = 'DSH_LANGUAGE_PLATFORM_SETTINGS'

/** 新的默认 IDE 数据根（相对用户主目录）。 */
export const NEW_IDE_HOME_SEGMENTS = ['.dsh', 'dshIDE']

/** 旧全局设置文件名（位于 IDE 数据根下）。 */
export const LEGACY_SETTINGS_NAME = 'settings.json'

/** 新语言平台 provider 设置文件名（位于 IDE 数据根下）。 */
export const NEW_SETTINGS_NAME = 'language-platform-settings.json'

/** 迁移报告文件名（目标新设置文件所在目录）。 */
export const MIGRATION_REPORT_NAME = 'language-settings-migration-report.json'

/** 项目旧配置相对路径。 */
export const PROJECT_CONFIG_RELATIVE_PATH = '.dshremote/project.json'

/** 新设置文件结构版本。 */
export const NEW_SETTINGS_VERSION = 1

/** 旧语言服务 id → 新 canonical providerId（字段契约冻结，见 ADR-0038）。 */
export const LEGACY_SERVICE_PROVIDERS = Object.freeze({
  java: 'java#jdtls',
  python: 'python#pyright',
  typescript: 'typescript#language-server',
  vue: 'vue#language-server',
})

/** 每个旧语言服务拥有的 artifact id（server 之外的专属产物）。 */
export const LEGACY_SERVICE_ARTIFACTS = Object.freeze({
  java: Object.freeze(['server', 'jdk']),
  python: Object.freeze(['server', 'python']),
  typescript: Object.freeze(['server', 'typescript']),
  vue: Object.freeze(['server', 'typescript']),
})

/** 纯函数或文件层拒绝迁移时抛出的可读错误（带稳定 code）。 */
export class IdeSettingsMigrationError extends Error {
  /**
   * @param code - 稳定的错误分类。
   * @param message - 可直接展示的中文说明。
   */
  constructor(code, message) {
    super(message)
    this.name = 'IdeSettingsMigrationError'
    this.code = code
  }
}

const SERVICE_ORDER = Object.freeze(['java', 'python', 'typescript', 'vue'])
const STANDARD_CANONICAL = Object.freeze(['enabled', 'path', 'version', 'installPolicy', 'trace'])
const UNSUPPORTED_STANDARD = Object.freeze(['version', 'installPolicy', 'trace'])
const MAX_VALUE_CHARS = 4096

/** 工具链命名空间（不是语言服务设置）；其中只有 `python.path` 与语言服务旧键同名。 */
const TOOLCHAIN_NAMESPACES = new Set(['jdk', 'maven', 'gradle', 'node'])

/** 已知的非语言服务全局设置键（这些键仍由工具链读取，迁移时静默跳过）。 */
const KNOWN_TOOLCHAIN_GLOBAL_KEYS = new Set([
  'jdk.path',
  'maven.command',
  'gradle.command',
  'node.path',
  'node.packageManager',
  'python.venv',
  'python.packageManager',
])

/** 生产文件系统操作的默认实现（测试可经 `options.ops` 只替换其中几个）。 */
const DEFAULT_OPS = {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error) {
  if (typeof error !== 'object' || error === null) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function isUnsafeKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

function cloneJson(value) {
  return structuredClone(value)
}

function valueTypeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function shortValueOf(value) {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return String(value)
    return text.length > 80 ? `${text.slice(0, 77)}...` : text
  } catch {
    return String(value)
  }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function nowDateOf(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now
  if (now !== undefined) {
    const parsed = new Date(now)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

function formatStamp(date) {
  return date.toISOString().replace(/[-:.TZ]/gu, '')
}

// ════════════════════════════ 纯函数：解析旧设置 ════════════════════════════

function emptyParsedLayer() {
  return { fields: {}, labels: {} }
}

function isExpectedArtifactOf(serviceId, artifactId) {
  return LEGACY_SERVICE_ARTIFACTS[serviceId].includes(artifactId)
}

function isKnownCanonical(serviceId, canonical) {
  if (STANDARD_CANONICAL.includes(canonical)) return true
  const dot = canonical.indexOf('.')
  if (dot <= 0) return false
  const artifactId = canonical.slice(0, dot)
  const field = canonical.slice(dot + 1)
  if (field !== 'mode' && field !== 'path') return false
  return isExpectedArtifactOf(serviceId, artifactId)
}

function storeLayerValue({ parsed, canonical, label, text, where, warnings }) {
  if (text === '') return
  if (canonical === 'enabled') {
    if (text !== 'true' && text !== 'false') {
      warnings.push(`${where} ${label}=${JSON.stringify(text)} 不是 "true"/"false"，已忽略。`)
      return
    }
  } else if (canonical.endsWith('.mode')) {
    if (text !== 'auto' && text !== 'manual') {
      warnings.push(`${where} ${label}=${JSON.stringify(text)} 不是 "auto"/"manual"，已忽略。`)
      return
    }
  }
  parsed.fields[canonical] = text
  parsed.labels[canonical] = label
}

/** 归一化全局 values：非字符串 / 过长 / 含 NUL 的值忽略并报告。 */
function normalizeLegacyValues(rawValues, warnings) {
  const entries = new Map()
  if (rawValues === undefined || rawValues === null) return entries
  if (!isPlainObject(rawValues)) {
    warnings.push('旧设置的 values 必须是对象，已忽略全部内容。')
    return entries
  }
  for (const [key, raw] of Object.entries(rawValues)) {
    if (typeof raw !== 'string') {
      warnings.push(
        `旧设置键 ${JSON.stringify(key)} 的值不是字符串（实际为 ${valueTypeOf(raw)}：${shortValueOf(raw)}），已忽略。`,
      )
      continue
    }
    if (raw.length > MAX_VALUE_CHARS || raw.includes('\u0000')) {
      warnings.push(`旧设置键 ${JSON.stringify(key)} 的值不合法（过长或包含控制字符），已忽略。`)
      continue
    }
    entries.set(key, raw)
  }
  return entries
}

/** 解析一个已知服务的全局旧键（只消费 `<service>.` 前缀）。 */
function parseGlobalService(serviceId, entries, warnings) {
  const parsed = emptyParsedLayer()
  const where = '旧设置'
  const prefix = `${serviceId}.`
  for (const [key, raw] of entries) {
    if (!key.startsWith(prefix)) continue
    const canonical = key.slice(prefix.length)
    // Python 工具链的其它全局键与语言服务无关，静默跳过；python.path 单独处理。
    if (serviceId === 'python' && KNOWN_TOOLCHAIN_GLOBAL_KEYS.has(key)) {
      if (key !== 'python.path') continue
    }
    if (isKnownCanonical(serviceId, canonical)) {
      storeLayerValue({ parsed, canonical, label: key, text: raw.trim(), where, warnings })
      continue
    }
    if (canonical.includes('.')) {
      const [artifactId, field, ...rest] = canonical.split('.')
      if (rest.length === 0 && artifactId !== '' && (field === 'mode' || field === 'path')) {
        warnings.push(
          `${where} 未知 artifact：${key}=${JSON.stringify(raw.trim())}（${serviceId} 不使用 artifact ${JSON.stringify(artifactId)}），已忽略。`,
        )
        continue
      }
    }
    warnings.push(
      `${where} 未知字段：${key}=${JSON.stringify(raw.trim())} 不是受支持的旧语言服务设置，已忽略。`,
    )
  }
  return parsed
}

/** 解析一个项目的 `languageServices.<serviceId>` 覆盖表。 */
function parseProjectService(serviceId, raw, root, warnings) {
  const parsed = emptyParsedLayer()
  const where = `项目 ${JSON.stringify(root)} 的旧设置`
  if (!isPlainObject(raw)) {
    warnings.push(`${where} languageServices.${serviceId} 必须是对象，已忽略。`)
    return parsed
  }
  for (const [canonical, rawValue] of Object.entries(raw)) {
    const label = `languageServices.${serviceId}.${canonical}`
    if (typeof rawValue !== 'string') {
      warnings.push(
        `${where} ${label} 的值不是字符串（实际为 ${valueTypeOf(rawValue)}：${shortValueOf(rawValue)}），已忽略。`,
      )
      continue
    }
    if (rawValue.length > MAX_VALUE_CHARS || rawValue.includes('\u0000')) {
      warnings.push(`${where} ${label} 的值不合法（过长或包含控制字符），已忽略。`)
      continue
    }
    const text = rawValue.trim()
    if (isKnownCanonical(serviceId, canonical)) {
      storeLayerValue({ parsed, canonical, label, text, where, warnings })
      continue
    }
    if (canonical.includes('.')) {
      const [artifactId, field, ...rest] = canonical.split('.')
      if (rest.length === 0 && artifactId !== '' && (field === 'mode' || field === 'path')) {
        warnings.push(
          `${where} 未知 artifact：${label}=${JSON.stringify(text)}（${serviceId} 不使用 artifact ${JSON.stringify(artifactId)}），已忽略。`,
        )
        continue
      }
    }
    warnings.push(`${where} 未知字段：${label}=${JSON.stringify(text)} 不是受支持的旧语言服务设置，已忽略。`)
  }
  return parsed
}

// ════════════════════════════ 警告文案 ════════════════════════════

function unsupportedStandardWarning(where, label, current, canonical) {
  if (canonical === 'version') {
    return `${where} ${label}=${JSON.stringify(current)} 已忽略：version（版本固定）不再受支持；新模型使用自动发现/受管安装。`
  }
  if (canonical === 'installPolicy') {
    return `${where} ${label}=${JSON.stringify(current)} 已忽略：installPolicy（安装策略）不再受支持；默认自动安装/更新，自定义 binary.path 时不下载。`
  }
  return `${where} ${label}=${JSON.stringify(current)} 已忽略：trace 不再受支持；请使用语言服务的状态/日志。`
}

function autoIgnoredServerWarning(where, label, path) {
  return `${where} ${label}=${JSON.stringify(path)} 在 server.mode=auto（或未设置）下不生效，已忽略；新模型中空 binary.path 表示自动，不会把它当作手动路径。`
}

function autoIgnoredPathWarning(where, label, path, modeCanonical, newField) {
  return `${where} ${label}=${JSON.stringify(path)} 在 ${modeCanonical}=auto（或未设置）下不生效，已忽略；新模型中空 ${newField} 表示自动。`
}

function manualEmptyServerWarning(where, modeLabel, modeValue = 'manual') {
  return `${where} ${modeLabel}=${modeValue} 但有效 server 路径为空，未迁移；新模型中空 binary.path 表示自动，不能静默当作 manual。请到语言服务设置中填写 binary.path。`
}

function manualEmptyPathWarning(where, modeLabel, pathLabel, newField) {
  return `${where} ${modeLabel}=manual 但 ${pathLabel} 为空，未迁移；新模型中空 ${newField} 表示自动。请填写 ${newField}。`
}

function unusedFallbackWarning(where, label, path, reason) {
  return `${where} ${label}=${JSON.stringify(path)} 未被采用：${reason}；旧的服务级 path 回退不再单独保留。`
}

function pythonAmbiguousWarning(where, label, path) {
  return `${where} ${label}=${JSON.stringify(path)} 含义不明确（旧键同时可能被工具链当作 Python 解释器路径）；为避免把解释器当作 pyright 服务器，未迁移。请在语言服务设置中显式填写 binary.path（仅 pyright 可执行文件）。`
}

function pythonInterpreterArtifactWarning(where, label, value, isMode) {
  if (isMode) {
    return `${where} ${label}=manual 已忽略：Python 解释器 artifact 不再受支持（解释器由工具链/自动发现选择）；binary.path 仅用于 pyright 可执行文件。`
  }
  return `${where} ${label}=${JSON.stringify(value)} 已忽略：Python 解释器手动路径（artifact python）不再受支持，解释器由工具链/自动发现选择，不能映射到 pyright 的 binary.path；binary.path 仅用于 pyright 可执行文件。`
}

// ════════════════════════════ 新设置结构校验 ════════════════════════════

function assertSafeSettingKey(key, where) {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new IdeSettingsMigrationError('invalid-existing-settings', `现有新设置结构不合法：${where} 必须是非空字符串。`)
  }
  if (isUnsafeKey(key)) {
    throw new IdeSettingsMigrationError(
      'invalid-existing-settings',
      `现有新设置结构不合法：${where} 使用了不安全的名字 ${JSON.stringify(key)}。`,
    )
  }
}

function validateExistingProviderLayer(layer, where) {
  if (!isPlainObject(layer)) {
    throw new IdeSettingsMigrationError('invalid-existing-settings', `现有新设置结构不合法：${where} 必须是对象。`)
  }
  for (const [providerId, values] of Object.entries(layer)) {
    assertSafeSettingKey(providerId, `${where} 的 provider id`)
    if (!isPlainObject(values)) {
      throw new IdeSettingsMigrationError(
        'invalid-existing-settings',
        `现有新设置结构不合法：${where}[${JSON.stringify(providerId)}] 必须是设置对象，不能是 ${valueTypeOf(values)}。`,
      )
    }
  }
}

function validateExistingNew(existingNew) {
  if (!isPlainObject(existingNew)) {
    throw new IdeSettingsMigrationError('invalid-existing-settings', '现有新设置结构不合法：根必须是 JSON 对象。')
  }
  for (const key of Object.keys(existingNew)) {
    if (isUnsafeKey(key)) {
      throw new IdeSettingsMigrationError(
        'invalid-existing-settings',
        `现有新设置结构不合法：顶层键 ${JSON.stringify(key)} 不安全。`,
      )
    }
  }
  if (existingNew.version !== NEW_SETTINGS_VERSION) {
    throw new IdeSettingsMigrationError(
      'invalid-existing-settings',
      `现有新设置结构不合法：version 必须为 ${String(NEW_SETTINGS_VERSION)}（实际为 ${shortValueOf(existingNew.version)}）。`,
    )
  }
  if (existingNew.global !== undefined) validateExistingProviderLayer(existingNew.global, 'global')
  if (existingNew.project !== undefined) {
    if (!isPlainObject(existingNew.project)) {
      throw new IdeSettingsMigrationError('invalid-existing-settings', '现有新设置结构不合法：project 必须是以工作区根为键的对象。')
    }
    for (const [root, providers] of Object.entries(existingNew.project)) {
      assertSafeSettingKey(root, 'project 的工作区根')
      validateExistingProviderLayer(providers, `project[${JSON.stringify(root)}]`)
    }
  }
}

function preparedNextNew(existingNew) {
  if (existingNew === undefined) return { version: NEW_SETTINGS_VERSION, global: {}, project: {} }
  validateExistingNew(existingNew)
  const next = cloneJson(existingNew)
  if (next.global === undefined) next.global = {}
  if (next.project === undefined) next.project = {}
  return next
}

function deepEqual(left, right) {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!deepEqual(left[index], right[index])) return false
    }
    return true
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!hasOwn(right, key) || !deepEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

/** existing 是否已包含 proposed 的全部字段（existing 可以带其它用户字段）。 */
function containsProposed(existing, proposed) {
  if (isPlainObject(proposed)) {
    if (!isPlainObject(existing)) return false
    for (const [key, value] of Object.entries(proposed)) {
      if (!hasOwn(existing, key) || !containsProposed(existing[key], value)) return false
    }
    return true
  }
  return deepEqual(existing, proposed)
}

// ════════════════════════════ 映射到新字段 ════════════════════════════

function binaryPathOf(providerSettings) {
  if (!isPlainObject(providerSettings)) return ''
  const binary = providerSettings.binary
  if (!isPlainObject(binary) || typeof binary.path !== 'string') return ''
  return binary.path.trim()
}

function enabledOfNewProvider(providerSettings) {
  if (!isPlainObject(providerSettings)) return true
  return providerSettings.enabled !== false
}

function stringFieldOf(providerSettings, key) {
  if (!isPlainObject(providerSettings)) return ''
  const value = providerSettings[key]
  return typeof value === 'string' ? value.trim() : ''
}

function globalLabel(serviceId, canonical) {
  return `${serviceId}.${canonical}`
}

function projectLabel(serviceId, canonical) {
  return `languageServices.${serviceId}.${canonical}`
}

/** 全局层映射（只消费全局值）。 */
function mapGlobalService(serviceId, parsed, warnings) {
  const where = '旧设置'
  const fields = {}
  const legacyKeys = []
  const labelOf = (canonical) => parsed.labels[canonical] ?? globalLabel(serviceId, canonical)

  if (parsed.fields.enabled === 'false') {
    fields.enabled = false
    legacyKeys.push(labelOf('enabled'))
  }

  for (const canonical of UNSUPPORTED_STANDARD) {
    const current = parsed.fields[canonical]
    if (current !== undefined) {
      warnings.push(unsupportedStandardWarning(where, labelOf(canonical), current, canonical))
    }
  }

  if (serviceId === 'python') {
    if (parsed.fields['python.mode'] === 'manual') {
      warnings.push(pythonInterpreterArtifactWarning(where, labelOf('python.mode'), 'manual', true))
    }
    if (parsed.fields['python.path'] !== undefined) {
      warnings.push(pythonInterpreterArtifactWarning(where, labelOf('python.path'), parsed.fields['python.path'], false))
    }
  }

  // server：mode 只看全局；server.path 回退服务级 path（Python 的全局 python.path 特殊）。
  const serverMode = parsed.fields['server.mode'] ?? 'auto'
  const serverPath = parsed.fields['server.path'] ?? ''
  const servicePath = parsed.fields.path ?? ''
  const fallbackPath = serviceId === 'python' ? '' : servicePath
  const effectivePath = firstNonEmpty(serverPath, fallbackPath)
  if (serverMode === 'manual') {
    if (effectivePath !== '') {
      fields.binary = { path: effectivePath }
      legacyKeys.push(labelOf('server.mode'))
      legacyKeys.push(serverPath !== '' ? labelOf('server.path') : labelOf('path'))
      if (serviceId !== 'python' && serverPath !== '' && servicePath !== '') {
        warnings.push(
          unusedFallbackWarning(where, labelOf('path'), servicePath, `更优先的 ${labelOf('server.path')} 已生效`),
        )
      }
    } else if (serviceId === 'python' && servicePath !== '') {
      warnings.push(pythonAmbiguousWarning(where, labelOf('path'), servicePath))
    } else {
      warnings.push(manualEmptyServerWarning(where, labelOf('server.mode'), 'manual'))
    }
  } else {
    if (serverPath !== '') warnings.push(autoIgnoredServerWarning(where, labelOf('server.path'), serverPath))
    if (serviceId !== 'python' && servicePath !== '') {
      warnings.push(autoIgnoredServerWarning(where, labelOf('path'), servicePath))
    }
    // Python 的全局 python.path：mode 非 manual 时属于工具链解释器设置，不当作语言服务 path 处理。
  }

  if (serviceId === 'java') {
    mapGlobalPathArtifact({
      parsed,
      warnings,
      fields,
      legacyKeys,
      labelOf,
      where,
      modeCanonical: 'jdk.mode',
      pathCanonical: 'jdk.path',
      newField: 'jdkPath',
    })
  }
  if (serviceId === 'typescript' || serviceId === 'vue') {
    mapGlobalPathArtifact({
      parsed,
      warnings,
      fields,
      legacyKeys,
      labelOf,
      where,
      modeCanonical: 'typescript.mode',
      pathCanonical: 'typescript.path',
      newField: 'typescriptPath',
    })
  }

  return { fields, legacyKeys }
}

function mapGlobalPathArtifact({
  parsed,
  warnings,
  fields,
  legacyKeys,
  labelOf,
  where,
  modeCanonical,
  pathCanonical,
  newField,
}) {
  const mode = parsed.fields[modeCanonical] ?? 'auto'
  const path = parsed.fields[pathCanonical] ?? ''
  if (mode === 'manual') {
    if (path !== '') {
      fields[newField] = path
      legacyKeys.push(labelOf(modeCanonical))
      legacyKeys.push(labelOf(pathCanonical))
    } else {
      warnings.push(manualEmptyPathWarning(where, labelOf(modeCanonical), labelOf(pathCanonical), newField))
    }
  } else if (path !== '') {
    warnings.push(autoIgnoredPathWarning(where, labelOf(pathCanonical), path, modeCanonical, newField))
  }
}

/** 项目层 enabled：按新全局最终生效值决定是否需要写项目覆盖。 */
function mapProjectEnabled({ p, globalProvider, fields, legacyKeys, pk }) {
  const pEnabled = p.fields.enabled
  if (pEnabled === undefined) return
  const desired = pEnabled === 'true'
  const newGlobalEnabled = enabledOfNewProvider(globalProvider)
  if (desired !== newGlobalEnabled) {
    fields.enabled = desired
    legacyKeys.push(pk('enabled'))
  }
}

/** 项目层 server 路径（沿用旧的可表达组合；显式 auto 覆盖全局手动路径写成项目空串）。 */
function mapProjectServer({ serviceId, g, p, root, actualGlobalPath, warnings }) {
  const where = `项目 ${JSON.stringify(root)} 的旧设置`
  const pk = (canonical) => p.labels[canonical] ?? projectLabel(serviceId, canonical)
  const fields = {}
  const legacyKeys = []

  const gMode = g.fields['server.mode'] ?? 'auto'
  const gServerPath = g.fields['server.path'] ?? ''
  const gServicePath = g.fields.path ?? ''
  const gFallbackPath = serviceId === 'python' ? '' : gServicePath
  const pMode = p.fields['server.mode']
  const pServerPath = p.fields['server.path'] ?? ''
  const pServicePath = p.fields.path ?? ''
  const oldMode = pMode ?? gMode
  const oldEffectivePath = firstNonEmpty(pServerPath, gServerPath, pServicePath, gFallbackPath)

  if (oldMode !== 'manual') {
    if (pServerPath !== '') warnings.push(autoIgnoredServerWarning(where, pk('server.path'), pServerPath))
    if (pServicePath !== '') warnings.push(autoIgnoredServerWarning(where, pk('path'), pServicePath))
    if (pMode === 'auto' && actualGlobalPath !== '') {
      // 旧项目显式 auto 覆盖全局手动路径：项目层写显式空串（空 = 自动），覆盖全局。
      fields.binary = { path: '' }
      legacyKeys.push(pk('server.mode'))
    }
    return { fields, legacyKeys }
  }

  // 旧逻辑里项目可贡献的生效路径：项目 server.path 第一优先；项目服务级 path 仅在
  // 「项目 server.path 与全局 server.path 都为空」时生效（全局 server.path 优先于它）。
  let chosenPath = ''
  let chosenLabel = ''
  if (pServerPath !== '') {
    chosenPath = pServerPath
    chosenLabel = pk('server.path')
  } else if (gServerPath === '' && pServicePath !== '') {
    chosenPath = pServicePath
    chosenLabel = pk('path')
  }
  if (pServerPath !== '' && pServicePath !== '') {
    warnings.push(unusedFallbackWarning(where, pk('path'), pServicePath, `更优先的 ${pk('server.path')} 已生效`))
  } else if (pServerPath === '' && gServerPath !== '' && pServicePath !== '') {
    warnings.push(
      unusedFallbackWarning(where, pk('path'), pServicePath, '全局 server.path 优先于项目服务级 path'),
    )
  }

  if (chosenPath !== '') {
    fields.binary = { path: chosenPath }
    if (pMode === 'manual') legacyKeys.push(pk('server.mode'))
    legacyKeys.push(chosenLabel)
    return { fields, legacyKeys }
  }

  // 项目没有显式生效路径：旧的生效路径可能来自全局，需对照合并后的新全局值判断。
  if (oldEffectivePath !== '') {
    if (actualGlobalPath === oldEffectivePath) return { fields, legacyKeys }
    if (actualGlobalPath === '') {
      warnings.push(
        `${where} ${pk('server.mode')} 为 manual（或继承全局 manual），但没有项目级 server 路径；旧的全局回退路径 ${JSON.stringify(oldEffectivePath)} 在新全局 binary.path 中不存在（未迁移或已有新设置优先），项目层只迁显式覆盖，无法保留该组合，未写入项目路径。请在项目语言服务设置中填写 binary.path。`,
      )
    } else {
      warnings.push(
        `${where} 的 server 路径在旧设置中为 ${JSON.stringify(oldEffectivePath)}（来自全局），但新全局 binary.path 为 ${JSON.stringify(actualGlobalPath)}（已有新设置优先）；未把旧全局路径复制到项目层。如该项目需要旧路径，请在项目语言服务设置中填写 binary.path。`,
      )
    }
    return { fields, legacyKeys }
  }

  // 旧的有效路径为空：manual 不能编码（新模型空路径 = 自动）。
  if (serviceId === 'python' && gServicePath !== '' && pMode === 'manual') {
    warnings.push(
      `${where} ${pk('server.mode')}=manual 但在旧设置中会回退到全局 python.path=${JSON.stringify(gServicePath)}，该键含义不明确（可能是工具链解释器）；未迁移。新模型下${actualGlobalPath === '' ? '回到自动发现' : `沿用全局 binary.path=${JSON.stringify(actualGlobalPath)}`}；如需自定义请填写 binary.path。`,
    )
    return { fields, legacyKeys }
  }
  if (pMode === 'manual') {
    if (actualGlobalPath !== '') {
      warnings.push(
        `${where} ${pk('server.mode')}=manual 但没有项目级 server 路径；旧设置的有效路径为空（新模型下等同自动），而新全局 binary.path=${JSON.stringify(actualGlobalPath)} 仍会在该项目生效。请确认项目的语言服务设置。`,
      )
    } else {
      warnings.push(
        `${where} ${pk('server.mode')}=manual 但没有项目级 server 路径，也未继承到全局手动路径，未迁移；新模型中空 binary.path 表示自动。请在项目语言服务设置中填写 binary.path。`,
      )
    }
  }
  return { fields, legacyKeys }
}

/** Java JDK / TS-Vue TypeScript SDK 的单一产物路径（没有服务级 path 回退；auto 覆盖写空串）。 */
function mapProjectPathArtifact({
  serviceId,
  g,
  p,
  root,
  modeCanonical,
  pathCanonical,
  newField,
  kind,
  actualGlobalValue,
  warnings,
}) {
  const where = `项目 ${JSON.stringify(root)} 的旧设置`
  const pk = (canonical) => p.labels[canonical] ?? projectLabel(serviceId, canonical)
  const fields = {}
  const legacyKeys = []

  const gMode = g.fields[modeCanonical] ?? 'auto'
  const gPath = g.fields[pathCanonical] ?? ''
  const pMode = p.fields[modeCanonical]
  const pPath = p.fields[pathCanonical] ?? ''
  const oldMode = pMode ?? gMode
  const oldEffectivePath = firstNonEmpty(pPath, gPath)

  if (oldMode !== 'manual') {
    if (pPath !== '') {
      warnings.push(autoIgnoredPathWarning(where, pk(pathCanonical), pPath, modeCanonical, newField))
    }
    if (pMode === 'auto' && actualGlobalValue !== '') {
      // 旧项目显式 auto 覆盖全局手动路径：项目层写显式空串（空 = 自动），覆盖全局。
      fields[newField] = ''
      legacyKeys.push(pk(modeCanonical))
    }
    return { fields, legacyKeys }
  }

  if (pPath !== '') {
    fields[newField] = pPath
    if (pMode === 'manual') legacyKeys.push(pk(modeCanonical))
    legacyKeys.push(pk(pathCanonical))
    return { fields, legacyKeys }
  }

  if (oldEffectivePath !== '') {
    if (actualGlobalValue === oldEffectivePath) return { fields, legacyKeys }
    if (actualGlobalValue === '') {
      warnings.push(
        `${where} ${pk(modeCanonical)} 为 manual（或继承全局 manual），但没有项目级 ${pathCanonical}；旧的全局回退路径 ${JSON.stringify(oldEffectivePath)} 在新全局 ${newField} 中不存在（未迁移或已有新设置优先），项目层只迁显式覆盖，无法保留该组合，未写入项目路径。请在项目语言服务设置中填写 ${newField}。`,
      )
    } else {
      warnings.push(
        `${where} 的 ${newField} 在旧设置中为 ${JSON.stringify(oldEffectivePath)}（来自全局），但新全局 ${newField} 为 ${JSON.stringify(actualGlobalValue)}（已有新设置优先）；未把旧全局路径复制到项目层。如该项目需要旧路径，请在项目语言服务设置中填写 ${newField}。`,
      )
    }
    return { fields, legacyKeys }
  }

  if (pMode === 'manual') {
    if (actualGlobalValue !== '') {
      warnings.push(
        `${where} ${pk(modeCanonical)}=manual 但没有项目级 ${pathCanonical}；旧设置的有效路径为空（新模型下等同自动），而新全局 ${newField}=${JSON.stringify(actualGlobalValue)} 仍会在该项目生效。请确认项目的语言服务设置。`,
      )
    } else {
      warnings.push(
        `${where} ${pk(modeCanonical)}=manual 但没有项目级 ${pathCanonical}，也未继承到全局手动路径，未迁移；新模型中空 ${newField} 表示自动。请在项目语言服务设置中填写 ${newField}。`,
      )
    }
  }
  return { fields, legacyKeys }
}

/** 项目层映射（只消费项目显式覆盖 + 旧全局模式 + 合并后的新全局有效值）。 */
function mapProjectService({ serviceId, g, p, root, globalProvider, warnings }) {
  const where = `项目 ${JSON.stringify(root)} 的旧设置`
  const pk = (canonical) => p.labels[canonical] ?? projectLabel(serviceId, canonical)
  const fields = {}
  const legacyKeys = []

  mapProjectEnabled({ p, globalProvider, fields, legacyKeys, pk })

  for (const canonical of UNSUPPORTED_STANDARD) {
    const current = p.fields[canonical]
    if (current !== undefined) {
      warnings.push(unsupportedStandardWarning(where, pk(canonical), current, canonical))
    }
  }

  if (serviceId === 'python') {
    if (p.fields['python.mode'] === 'manual') {
      warnings.push(pythonInterpreterArtifactWarning(where, pk('python.mode'), 'manual', true))
    }
    if (p.fields['python.path'] !== undefined) {
      warnings.push(pythonInterpreterArtifactWarning(where, pk('python.path'), p.fields['python.path'], false))
    }
  }

  const server = mapProjectServer({
    serviceId,
    g,
    p,
    root,
    actualGlobalPath: binaryPathOf(globalProvider),
    warnings,
  })
  Object.assign(fields, server.fields)
  legacyKeys.push(...server.legacyKeys)

  if (serviceId === 'java') {
    const jdk = mapProjectPathArtifact({
      serviceId,
      g,
      p,
      root,
      modeCanonical: 'jdk.mode',
      pathCanonical: 'jdk.path',
      newField: 'jdkPath',
      kind: 'jdk',
      actualGlobalValue: stringFieldOf(globalProvider, 'jdkPath'),
      warnings,
    })
    if (jdk.fields.jdkPath !== undefined) fields.jdkPath = jdk.fields.jdkPath
    legacyKeys.push(...jdk.legacyKeys)
  }
  if (serviceId === 'typescript' || serviceId === 'vue') {
    const ts = mapProjectPathArtifact({
      serviceId,
      g,
      p,
      root,
      modeCanonical: 'typescript.mode',
      pathCanonical: 'typescript.path',
      newField: 'typescriptPath',
      kind: 'typescript',
      actualGlobalValue: stringFieldOf(globalProvider, 'typescriptPath'),
      warnings,
    })
    if (ts.fields.typescriptPath !== undefined) fields.typescriptPath = ts.fields.typescriptPath
    legacyKeys.push(...ts.legacyKeys)
  }

  return { fields, legacyKeys }
}

// ════════════════════════════ 合并与冲突（provider 级） ════════════════════════════

function applyLayerChange({ nextNew, layer, root, providerId, fields, legacyKeys, warnings, skipped, changes }) {
  const container = layer === 'global' ? nextNew.global : (nextNew.project[root] ??= {})
  const existing = container[providerId]
  if (isPlainObject(existing) && Object.keys(existing).length > 0) {
    const reason = containsProposed(existing, fields) ? 'already-migrated' : 'existing-settings'
    skipped.push({
      layer,
      ...(root === undefined ? {} : { root }),
      providerId,
      reason,
      existing: cloneJson(existing),
      proposed: cloneJson(fields),
    })
    if (reason === 'existing-settings') {
      const place = layer === 'global' ? 'global' : `project[${JSON.stringify(root)}]`
      warnings.push(
        `目标 ${place} 已存在 ${providerId} 的新设置，跳过该 provider 的迁移并保留现有配置：${JSON.stringify(existing)}；未应用旧值：${JSON.stringify(fields)}。如确需应用旧值，请先手动备份/清除该 provider 的新设置后重跑。`,
      )
    }
    return
  }
  const merged = isPlainObject(existing) ? { ...cloneJson(existing), ...cloneJson(fields) } : cloneJson(fields)
  container[providerId] = merged
  changes.push({
    layer,
    ...(root === undefined ? {} : { root }),
    providerId,
    fields: cloneJson(fields),
    legacyKeys: [...new Set(legacyKeys)],
  })
}

/**
 * 纯函数：把旧语言服务设置迁成 Language Platform v2 provider 设置。
 *
 * 不读写文件；不修改入参。返回值：
 *
 * - `nextNew`：合并后的新设置（保留 existingNew 的未知顶层键 / provider / root /
 *   provider 内未知字段）；无变更时等于规范化后的 existingNew；
 * - `changes`：本次真正写入的条目 `{ layer, root?, providerId, fields, legacyKeys }`；
 * - `warnings`：需要用户知晓的所有告警 / 未迁移原因（字符串数组）；
 * - `skipped`：因目标已有新设置而跳过的条目
 *   `{ layer, root?, providerId, reason, existing, proposed }`，reason 为
 *   `'existing-settings'`（保留用户新值）或 `'already-migrated'`（幂等，无 warning）。
 *
 * @param options - 入参对象。
 * @param options.legacyValues - 旧 `settings.json` 的 `values` 原始对象（值可能非字符串）。
 * @param options.legacyProjects - 旧项目覆盖数组 `{ root, languageServices }`；root 必须是
 *   写入新设置时使用的键（文件执行层会规范成绝对/真实路径）。
 * @param options.existingNew - 现有新设置对象（`{version:1, global, project}`）；缺省视为空。
 * @param options.now - 未使用（保留给调用方统一时间戳）；纯函数不写时间。
 * @returns `{ nextNew, changes, warnings, skipped }`。
 */
export function migrateLegacyLanguageSettings({
  legacyValues = {},
  legacyProjects = [],
  existingNew,
  now: _now,
} = {}) {
  const nextNew = preparedNextNew(existingNew)
  const warnings = []
  const skipped = []
  const changes = []

  const entries = normalizeLegacyValues(legacyValues, warnings)

  // 不在已知服务 / 工具链命名空间的全局键：未知语言服务 id（不静默丢弃）。
  for (const [key, raw] of entries) {
    const first = key.split('.')[0]
    if (SERVICE_ORDER.includes(first)) continue
    if (TOOLCHAIN_NAMESPACES.has(first)) continue
    warnings.push(
      `旧设置未知语言服务设置 ${key}=${JSON.stringify(raw.trim())}（不支持的服务 id ${JSON.stringify(first)}），已忽略。`,
    )
  }

  const globalParsed = {}
  for (const serviceId of SERVICE_ORDER) {
    globalParsed[serviceId] = parseGlobalService(serviceId, entries, warnings)
  }

  // 全局层先映射并写入 working nextNew，项目层据此看合并后的新全局有效值。
  for (const serviceId of SERVICE_ORDER) {
    const { fields, legacyKeys } = mapGlobalService(serviceId, globalParsed[serviceId], warnings)
    if (Object.keys(fields).length === 0) continue
    applyLayerChange({
      nextNew,
      layer: 'global',
      providerId: LEGACY_SERVICE_PROVIDERS[serviceId],
      fields,
      legacyKeys,
      warnings,
      skipped,
      changes,
    })
  }

  if (legacyProjects !== undefined && !Array.isArray(legacyProjects)) {
    warnings.push('legacyProjects 必须是数组，已忽略。')
  }
  const projectList = Array.isArray(legacyProjects) ? legacyProjects : []
  const seenRoots = new Set()
  for (const entry of projectList) {
    if (!isPlainObject(entry) || typeof entry.root !== 'string' || entry.root.trim() === '') {
      warnings.push('legacyProjects 的条目缺少有效的 root 字符串，已忽略。')
      continue
    }
    const root = entry.root.trim()
    if (seenRoots.has(root)) {
      warnings.push(`项目根 ${JSON.stringify(root)} 重复，已只处理第一次。`)
      continue
    }
    seenRoots.add(root)
    const rawServices = entry.languageServices !== undefined ? entry.languageServices : entry.values
    if (rawServices === undefined) continue
    if (!isPlainObject(rawServices)) {
      warnings.push(`项目 ${JSON.stringify(root)} 的 languageServices 必须是对象，已忽略。`)
      continue
    }

    const projectParsed = {}
    for (const serviceId of SERVICE_ORDER) {
      if (!hasOwn(rawServices, serviceId)) continue
      projectParsed[serviceId] = parseProjectService(serviceId, rawServices[serviceId], root, warnings)
    }
    for (const [serviceId, raw] of Object.entries(rawServices)) {
      if (SERVICE_ORDER.includes(serviceId)) continue
      warnings.push(
        `项目 ${JSON.stringify(root)} 的 languageServices 含未知语言服务 ${JSON.stringify(serviceId)}（${shortValueOf(raw)}），已忽略。`,
      )
    }

    for (const serviceId of SERVICE_ORDER) {
      if (!hasOwn(projectParsed, serviceId)) continue
      const providerId = LEGACY_SERVICE_PROVIDERS[serviceId]
      const { fields, legacyKeys } = mapProjectService({
        serviceId,
        g: globalParsed[serviceId],
        p: projectParsed[serviceId],
        root,
        globalProvider: nextNew.global[providerId],
        warnings,
      })
      if (Object.keys(fields).length === 0) continue
      applyLayerChange({
        nextNew,
        layer: 'project',
        root,
        providerId,
        fields,
        legacyKeys,
        warnings,
        skipped,
        changes,
      })
    }
  }

  return { nextNew, changes, warnings, skipped }
}

// ════════════════════════════ 文件路径 / 读取 ════════════════════════════

/**
 * 解析本次迁移的旧 / 新设置文件路径。
 *
 * 默认：旧 `<ideHome>/settings.json`；新 `<ideHome>/language-platform-settings.json`。
 * `DSH_IDE_HOME` 覆盖默认 ideHome；`DSH_LANGUAGE_PLATFORM_SETTINGS`（若设置）覆盖
 * 默认新设置文件路径（与 settings-store 一致）；`--from` / `--to` 优先。
 *
 * @param options - `{ from?, to?, env?, home?, cwd? }`。
 * @returns `{ from, to, ideHome }` 绝对路径。
 */
export function resolveMigrationPaths({
  from,
  to,
  env = process.env,
  home = homedir(),
  cwd = process.cwd(),
} = {}) {
  const ideHomeOverride = env[IDE_HOME_ENV]?.trim()
  const ideHome =
    ideHomeOverride !== undefined && ideHomeOverride !== ''
      ? resolve(cwd, ideHomeOverride)
      : join(home, ...NEW_IDE_HOME_SEGMENTS)
  const fromPath = from !== undefined ? resolve(cwd, from) : join(ideHome, LEGACY_SETTINGS_NAME)
  const toOverride = env[LANGUAGE_SETTINGS_ENV]?.trim()
  const toPath =
    to !== undefined
      ? resolve(cwd, to)
      : toOverride !== undefined && toOverride !== ''
        ? resolve(cwd, toOverride)
        : join(ideHome, NEW_SETTINGS_NAME)
  return { from: fromPath, to: toPath, ideHome }
}

function readTextIfExists(ops, path) {
  try {
    return ops.readFileSync(path, 'utf8')
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return undefined
    throw error
  }
}

function canonicalRootOf(ops, cwd, root) {
  const absolute = resolve(cwd, root)
  try {
    return ops.realpathSync(absolute)
  } catch {
    return absolute
  }
}

/** 读项目旧配置的 `languageServices` 段（只读，不改写）。项目问题降级为 warning。 */
function loadLegacyProjects({ ops, cwd, projects, noProject }) {
  const warnings = []
  const entries = []
  const projectFiles = []
  if (noProject === true) return { entries, warnings, projectFiles }
  const requested =
    Array.isArray(projects) && projects.length > 0
      ? projects.map((root) => ({ root, explicit: true }))
      : [{ root: cwd, explicit: false }]
  const seen = new Set()
  for (const { root, explicit } of requested) {
    if (typeof root !== 'string' || root.trim() === '') {
      warnings.push('--project 的根路径不能为空，已忽略。')
      continue
    }
    const canonical = canonicalRootOf(ops, cwd, root)
    if (seen.has(canonical)) {
      warnings.push(`项目根重复（规范路径 ${JSON.stringify(canonical)}），已只处理一次。`)
      continue
    }
    seen.add(canonical)
    const projectFile = join(canonical, ...PROJECT_CONFIG_RELATIVE_PATH.split('/'))
    let text
    try {
      text = readTextIfExists(ops, projectFile)
    } catch (error) {
      warnings.push(`无法读取项目旧配置 ${projectFile}：${messageOf(error)}；已跳过该项目。`)
      projectFiles.push({ root: canonical, path: projectFile, exists: true, readable: false })
      continue
    }
    if (text === undefined) {
      if (explicit) {
        warnings.push(`未找到项目旧配置 ${projectFile}（--project ${JSON.stringify(root)}），已跳过该项目。`)
      }
      projectFiles.push({ root: canonical, path: projectFile, exists: false })
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      warnings.push(`项目旧配置不是合法 JSON：${projectFile}：${messageOf(error)}；已跳过该项目。`)
      projectFiles.push({ root: canonical, path: projectFile, exists: true, valid: false })
      continue
    }
    if (!isPlainObject(parsed)) {
      warnings.push(`项目旧配置根必须是 JSON 对象：${projectFile}；已跳过该项目。`)
      projectFiles.push({ root: canonical, path: projectFile, exists: true, valid: false })
      continue
    }
    const languageServices = parsed.languageServices
    if (languageServices === undefined) {
      projectFiles.push({ root: canonical, path: projectFile, exists: true })
      continue
    }
    if (!isPlainObject(languageServices)) {
      warnings.push(`项目旧配置的 languageServices 必须是对象：${projectFile}；已忽略。`)
      projectFiles.push({ root: canonical, path: projectFile, exists: true, valid: false })
      continue
    }
    entries.push({ root: canonical, languageServices })
    projectFiles.push({ root: canonical, path: projectFile, exists: true })
  }
  return { entries, warnings, projectFiles }
}

// ════════════════════════════ 原子写 / 备份 ════════════════════════════

function uniqueBackupPath(ops, file, stamp) {
  const base = `${file}.bak-${stamp}`
  let candidate = base
  let index = 1
  while (ops.existsSync(candidate)) {
    candidate = `${base}-${String(index)}`
    index += 1
  }
  return candidate
}

function writeFileAtomic(ops, file, content, mode = 0o600) {
  ops.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = join(dirname(file), `.${basename(file)}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    ops.writeFileSync(temp, content, { encoding: 'utf8', mode, flag: 'wx' })
    ops.chmodSync(temp, mode)
    ops.renameSync(temp, file)
  } catch (error) {
    try {
      ops.rmSync(temp, { force: true })
    } catch {
      /* 清理临时文件失败不掩盖原始错误 */
    }
    throw error
  }
}

function planOf(result) {
  return {
    from: result.from,
    to: result.to,
    legacyFileExists: result.legacyFileExists,
    targetExisted: result.targetExisted,
    changes: result.changes,
    warnings: result.warnings,
    skipped: result.skipped,
  }
}

/**
 * 文件层入口：读取旧设置 / 项目覆盖 / 已有新设置，计算并（在允许时）写回。
 *
 * @param options - `{ from?, to?, env?, home?, cwd?, projects?, noProject?, dryRun?, yes?,
 *   confirm?, now?, ops? }`。
 *   - `projects`：显式项目根列表（相对于 cwd 解析）；省略时默认仅当 cwd 有
 *     `.dshremote/project.json` 才处理 cwd；`noProject: true` 关闭项目处理。
 *   - `confirm(plan)`：未传 `yes` 时的异步确认函数；返回 true 才写。
 *   - `ops`：文件系统操作覆盖（测试注入失败用）。
 * @returns 结构化结果（`ok` / `status` / `changes` / `warnings` / `skipped` / `nextNew` /
 *   `backupPath` / `reportPath` / `error` 等）。`status` 取值：`'dry-run'`、`'up-to-date'`、
 *   `'confirmation-required'`、`'cancelled'`、`'refused'`、`'failed'`、`'migrated'`。
 */
export async function migrateIdeLanguageSettings(options = {}) {
  const ops = { ...DEFAULT_OPS, ...(options.ops ?? {}) }
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? process.cwd()
  const now = nowDateOf(options.now)
  const paths = resolveMigrationPaths({ from: options.from, to: options.to, env, home, cwd })
  const dryRun = options.dryRun === true

  /** 拒绝迁移：不创建/修改任何文件。 */
  const refuse = (error, extra = {}) => ({
    ok: false,
    status: 'refused',
    from: paths.from,
    to: paths.to,
    dryRun,
    legacyFileExists: extra.legacyFileExists === true,
    targetExisted: extra.targetExisted === true,
    changes: [],
    warnings: extra.warnings ?? [],
    skipped: [],
    wrote: false,
    backupPath: null,
    reportPath: null,
    error: messageOf(error),
  })

  let legacyFileExists = false
  let legacyValues = {}
  const loaderWarnings = []
  try {
    const text = readTextIfExists(ops, paths.from)
    if (text !== undefined) {
      legacyFileExists = true
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new IdeSettingsMigrationError(
          'invalid-legacy-settings',
          `旧设置文件不是合法 JSON（${paths.from}）：${messageOf(error)}`,
        )
      }
      if (!isPlainObject(parsed)) {
        throw new IdeSettingsMigrationError('invalid-legacy-settings', `旧设置文件根必须是 JSON 对象（${paths.from}）`)
      }
      if (!isPlainObject(parsed.values)) {
        throw new IdeSettingsMigrationError(
          'invalid-legacy-settings',
          `旧设置文件缺少 values 对象（${paths.from}）；期望格式 {"version":1,"values":{...}}`,
        )
      }
      if (parsed.version !== undefined && parsed.version !== NEW_SETTINGS_VERSION) {
        loaderWarnings.push(
          `旧设置文件 version 为 ${shortValueOf(parsed.version)}（不是 1）；仍按 version 1 的 values 格式读取。`,
        )
      }
      legacyValues = parsed.values
    }
  } catch (error) {
    return refuse(
      error instanceof IdeSettingsMigrationError
        ? new IdeSettingsMigrationError(error.code, `${error.message}。拒绝迁移，未改动任何文件。`)
        : new IdeSettingsMigrationError('legacy-read-failed', `无法读取旧设置文件 ${paths.from}：${messageOf(error)}。拒绝迁移，未改动任何文件。`),
      { warnings: loaderWarnings },
    )
  }

  const loadedProjects = loadLegacyProjects({
    ops,
    cwd,
    projects: options.projects,
    noProject: options.noProject === true,
  })
  loaderWarnings.push(...loadedProjects.warnings)

  let existingNew
  let targetExisted = false
  try {
    const text = readTextIfExists(ops, paths.to)
    if (text !== undefined) {
      targetExisted = true
      try {
        existingNew = JSON.parse(text)
      } catch (error) {
        throw new IdeSettingsMigrationError(
          'invalid-existing-settings',
          `现有新设置文件不是合法 JSON（${paths.to}）：${messageOf(error)}`,
        )
      }
    }
  } catch (error) {
    return refuse(
      error instanceof IdeSettingsMigrationError
        ? new IdeSettingsMigrationError(error.code, `${error.message}。拒绝迁移，未改动任何文件。`)
        : new IdeSettingsMigrationError('existing-read-failed', `无法读取现有新设置文件 ${paths.to}：${messageOf(error)}。拒绝迁移，未改动任何文件。`),
      { legacyFileExists, warnings: loaderWarnings },
    )
  }

  let plan
  try {
    plan = migrateLegacyLanguageSettings({
      legacyValues,
      legacyProjects: loadedProjects.entries,
      existingNew,
      now,
    })
  } catch (error) {
    return refuse(
      error instanceof IdeSettingsMigrationError
        ? new IdeSettingsMigrationError(error.code, `${error.message}。拒绝迁移，未改动任何文件。`)
        : error,
      { legacyFileExists, targetExisted, warnings: loaderWarnings },
    )
  }

  const warnings = [...plan.warnings, ...loaderWarnings]
  const base = {
    ok: true,
    from: paths.from,
    to: paths.to,
    dryRun,
    legacyFileExists,
    targetExisted,
    projectFiles: loadedProjects.projectFiles,
    changes: plan.changes,
    warnings,
    skipped: plan.skipped,
    nextNew: plan.nextNew,
    wrote: false,
    backupPath: null,
    reportPath: null,
  }

  if (dryRun) return { ...base, status: 'dry-run' }
  if (plan.changes.length === 0) {
    return {
      ...base,
      status: 'up-to-date',
      ...(legacyFileExists ? {} : { message: `未找到旧设置文件 ${paths.from}；没有需要迁移的设置。` }),
    }
  }

  if (options.yes !== true) {
    if (typeof options.confirm !== 'function') {
      return {
        ...base,
        ok: false,
        status: 'confirmation-required',
        message: '需要交互确认，或在非交互环境显式传入 --yes。未做任何改动。',
      }
    }
    let approved
    try {
      approved = await options.confirm(planOf({ ...base, status: 'plan' }))
    } catch (error) {
      return { ...base, ok: false, status: 'failed', error: `读取确认失败：${messageOf(error)}。未做任何改动。` }
    }
    if (approved !== true) {
      return { ...base, ok: false, status: 'cancelled', message: '已取消，未做任何改动。' }
    }
  }

  const stamp = formatStamp(now)
  let backupPath = null
  let reportPath = null
  let report
  let reportError
  try {
    // 写前备份原新设置文件（若存在）；备份保留原文件权限。
    if (ops.existsSync(paths.to)) {
      const backup = uniqueBackupPath(ops, paths.to, stamp)
      let originalMode = 0o600
      try {
        originalMode = ops.statSync(paths.to).mode & 0o777
      } catch {
        originalMode = 0o600
      }
      try {
        ops.copyFileSync(paths.to, backup)
        ops.chmodSync(backup, originalMode)
      } catch (error) {
        try {
          ops.rmSync(backup, { force: true })
        } catch {
          /* 忽略清理失败，保留原始错误 */
        }
        throw error
      }
      backupPath = backup
    }

    const body = `${JSON.stringify(plan.nextNew, null, 2)}\n`
    writeFileAtomic(ops, paths.to, body, 0o600)
  } catch (error) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error: `写入新设置失败：${messageOf(error)}。原新设置文件保持不变。`,
      backupPath,
      wrote: false,
    }
  }

  report = {
    version: 1,
    migratedAt: now.toISOString(),
    from: paths.from,
    to: paths.to,
    backupPath,
    legacyFileExists,
    projectFiles: loadedProjects.projectFiles,
    changes: plan.changes,
    warnings,
    skipped: plan.skipped,
    note: '本报告只反映本次迁移；旧 settings.json 与项目 .dshremote/project.json 均未被修改。',
  }
  reportPath = join(dirname(paths.to), MIGRATION_REPORT_NAME)
  try {
    writeFileAtomic(ops, reportPath, `${JSON.stringify(report, null, 2)}\n`, 0o600)
  } catch (error) {
    reportError = messageOf(error)
  }

  return {
    ...base,
    ok: true,
    status: 'migrated',
    wrote: true,
    backupPath,
    reportPath,
    report,
    ...(reportError === undefined ? {} : { reportError }),
  }
}

// ════════════════════════════ CLI ════════════════════════════

/**
 * 解析 CLI 参数；未知参数 / 冲突 / 缺值抛错（由 main 转成用法错误）。
 * @param argv - 参数数组（不含 node / 脚本路径）。
 * @returns `{ from?, to?, projects, noProject, dryRun, yes, help }`。
 */
export function parseArgs(argv) {
  const args = {
    from: undefined,
    to: undefined,
    projects: [],
    noProject: false,
    dryRun: false,
    yes: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (raw === '--help' || raw === '-h') {
      args.help = true
      continue
    }
    if (raw === '--dry-run' || raw === '--check') {
      args.dryRun = true
      continue
    }
    if (raw === '--yes' || raw === '-y') {
      args.yes = true
      continue
    }
    if (raw === '--no-project') {
      args.noProject = true
      continue
    }
    if (raw === '--from' || raw === '--to' || raw === '--project') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) throw new Error(`${raw} 需要一个路径参数`)
      if (raw === '--from') args.from = value
      else if (raw === '--to') args.to = value
      else args.projects.push(value)
      index += 1
      continue
    }
    if (raw.startsWith('--from=') || raw.startsWith('--to=') || raw.startsWith('--project=')) {
      const equals = raw.indexOf('=')
      const name = raw.slice(0, equals)
      const value = raw.slice(equals + 1)
      if (value === '') throw new Error(`${name} 需要一个路径参数`)
      if (name === '--from') args.from = value
      else if (name === '--to') args.to = value
      else args.projects.push(value)
      continue
    }
    throw new Error(`未知参数：${raw}`)
  }
  if (args.noProject && args.projects.length > 0) {
    throw new Error('--no-project 不能与 --project 同时使用')
  }
  return args
}

/** 帮助文本。 */
export function helpText() {
  return [
    '用法: node scripts/migrate-ide-settings.mjs [选项]',
    '',
    '一次性把 v1 语言服务设置迁到 Language Platform v2 的 provider 设置（ADR-0038）：',
    '  旧全局: <ideHome>/settings.json 的 values（扁平 <service>.<field> 键）',
    '  旧项目: <root>/.dshremote/project.json 的 languageServices 段（只读，不改写）',
    '  新文件: <ideHome>/language-platform-settings.json',
    '          { version: 1, global: { providerId: {...} }, project: { <absRoot>: { providerId: {...} } } }',
    '',
    '映射（服务 id → providerId）:',
    '  java → java#jdtls；python → python#pyright；',
    '  typescript → typescript#language-server；vue → vue#language-server',
    '  <service>.enabled=false → enabled:false；',
    '  server.mode=manual + 有效 server 路径 → binary.path（服务级 path 仅在旧规则生效时兜底）；',
    '  java.jdk.mode=manual + java.jdk.path → jdkPath；',
    '  typescript/vue 的 typescript.mode=manual + typescript.path → typescriptPath。',
    '  不迁移 version / installPolicy / trace / Python 解释器 artifact / 未知键，均汇总 warning；',
    '  项目显式 mode=auto 覆盖全局手动路径 → 项目层显式空串（binary.path:"" / jdkPath:"" /',
    '  typescriptPath:""），空串表示自动；字段缺失才继承全局。',
    '  mode=auto 下的旧 path、manual 但无路径等给出明确 warning。',
    '  全局 python.path 与工具链解释器键冲突：不迁为 pyright.binary.path，只给 warning。',
    '',
    '选项:',
    '  --from <file>      旧全局设置文件（默认 <ideHome>/settings.json）',
    '  --to <file>        新设置文件（默认 <ideHome>/language-platform-settings.json；',
    '                     若设置了 DSH_LANGUAGE_PLATFORM_SETTINGS 则默认用它）',
    '  --project <root>   项目根（可重复；只读取 <root>/.dshremote/project.json 的 languageServices）',
    '                     缺省仅当当前目录存在该文件时处理当前目录；显式给 --project 时不自动处理 cwd',
    '  --no-project       不处理任何项目覆盖（与 --project 互斥）',
    '  --dry-run          只读取并打印迁移计划，不创建/修改/备份/写报告（--check 同义）',
    '  --yes, -y          跳过交互确认（非交互环境必须加；否则拒绝写入且不改任何文件）',
    '  -h, --help         显示本帮助',
    '',
    'ideHome 解析: DSH_IDE_HOME（trim 后非空）优先，否则 ~/.dsh/dshIDE。',
    '项目根写成真实绝对路径（能 realpath 时）以匹配设置端点的 project 槽；项目文件永不改写。',
    '',
    '安全:',
    '  - 新设置文件坏 JSON / 结构不合法 → 拒绝迁移，不改原文件；',
    '  - 目标层某 provider 已有非空新设置 → 整个 provider 跳过并 warning，列出被保留的值；',
    '    其它 provider / 未知字段 / 其它 root / 未知顶层键原样保留；',
    '  - 写前备份原新文件到 <file>.bak-<timestamp>（若存在）；同目录临时文件 + rename 原子写；',
    '    新文件权限 0600；成功写摘要 <to 同目录>/language-settings-migration-report.json；',
    '  - 幂等：第二次运行无新迁移时不重写、不再备份；已迁移的 provider 只记 skipped。',
    '',
    '退出码: 0 = 成功/已是最新/预检通过；1 = 拒绝、失败、取消或非交互未加 --yes；2 = 用法错误。',
    '',
    '示例:',
    '  node scripts/migrate-ide-settings.mjs --dry-run',
    '  node scripts/migrate-ide-settings.mjs --yes',
    '  node scripts/migrate-ide-settings.mjs --from /tmp/old/settings.json --to /tmp/new.json \\',
    '    --project /tmp/proj-a --project /tmp/proj-b --yes',
    '  node scripts/migrate-ide-settings.mjs --no-project --from ~/.dsh/devtools/settings.json --dry-run',
  ].join('\n')
}

function formatFields(fields) {
  return JSON.stringify(fields)
}

/** 迁移计划 / 结果的可读摘要（CLI 与测试可复用）。 */
export function formatMigrationPlan(result) {
  const lines = []
  if (result.legacyFileExists === false) {
    lines.push(`旧设置：${result.from}（不存在）`)
  } else {
    lines.push(`旧设置：${result.from}`)
  }
  lines.push(`新设置：${result.to}`)
  if (result.targetExisted === true) lines.push('目标新设置已存在：将保留其它 provider/未知字段，仅在缺失的 provider 上迁入。')
  lines.push(`变更：${String(result.changes.length)} 个 provider 层`)
  for (const change of result.changes) {
    const place = change.layer === 'global' ? 'global' : `project ${JSON.stringify(change.root)}`
    lines.push(`  + [${place}] ${change.providerId}: ${formatFields(change.fields)}`)
    lines.push(`    旧键: ${change.legacyKeys.join(', ')}`)
  }
  if (result.changes.length === 0) lines.push('  （没有需要迁移的新字段）')
  if (result.skipped.length > 0) {
    lines.push(`跳过：${String(result.skipped.length)} 个已有/已迁移的 provider 层`)
    for (const item of result.skipped) {
      const place = item.layer === 'global' ? 'global' : `project ${JSON.stringify(item.root)}`
      lines.push(`  = [${place}] ${item.providerId}: ${item.reason}`)
    }
  }
  if (result.warnings.length > 0) {
    lines.push(`警告（${String(result.warnings.length)}）：`)
    for (const warning of result.warnings) lines.push(`  ! ${warning}`)
  }
  return lines.join('\n')
}

async function askForConfirmation(stdin, stdout) {
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const answer = await rl.question('确认迁移？输入 yes 继续，其他任意输入取消: ')
    return answer.trim().toLowerCase() === 'yes'
  } finally {
    rl.close()
  }
}

/**
 * CLI 入口。`io` 仅用于测试注入（默认读 process）。
 * @param argv - 参数数组（不含 node / 脚本路径）。
 * @param io - `{ env?, home?, cwd?, stdout?, stderr?, stdin?, isTTY?, confirm?, now? }`。
 * @returns 进程退出码（0 / 1 / 2）。
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env ?? process.env
  const home = io.home ?? homedir()
  const cwd = io.cwd ?? process.cwd()
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const stdin = io.stdin ?? process.stdin
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stderr.write(`✗ ${messageOf(error)}\n\n${helpText()}\n`)
    return 2
  }
  if (args.help) {
    stdout.write(`${helpText()}\n`)
    return 0
  }
  const options = {
    from: args.from,
    to: args.to,
    env,
    home,
    cwd,
    projects: args.projects,
    noProject: args.noProject,
    now: io.now,
  }

  if (args.dryRun) {
    const result = await migrateIdeLanguageSettings({ ...options, dryRun: true })
    if (!result.ok) {
      stderr.write(`✗ 迁移预检失败：${result.error ?? result.message ?? result.status}\n`)
      return 1
    }
    stdout.write('dry-run：只读取并生成迁移计划，不会改动任何文件。\n')
    stdout.write(`${formatMigrationPlan(result)}\n`)
    return 0
  }

  const interactive = io.isTTY ?? stdin.isTTY === true
  const confirm =
    interactive && !args.yes
      ? async (plan) => {
          stdout.write(`${formatMigrationPlan(plan)}\n`)
          stdout.write(`⚠ 将写入 ${plan.to}（若已存在会先备份为 .bak-<timestamp>）。\n`)
          if (typeof io.confirm === 'function') return await io.confirm(plan)
          return await askForConfirmation(stdin, stdout)
        }
      : undefined

  let result
  try {
    result = await migrateIdeLanguageSettings({
      ...options,
      dryRun: false,
      yes: args.yes,
      confirm,
    })
  } catch (error) {
    stderr.write(`✗ 迁移脚本异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
    return 1
  }

  if (result.status === 'up-to-date') {
    stdout.write(`${formatMigrationPlan(result)}\n`)
    stdout.write('没有需要迁移的设置（已是最新）；未改动任何文件。\n')
    return 0
  }
  if (result.status === 'refused' || result.status === 'failed') {
    stderr.write(`✗ 迁移失败：${result.error ?? result.message ?? result.status}\n`)
    return 1
  }
  if (result.status === 'confirmation-required') {
    stdout.write(`${formatMigrationPlan(result)}\n`)
    stderr.write('非交互环境默认拒绝写入：请确认后加上 --yes 重新运行。未做任何改动。\n')
    return 1
  }
  if (result.status === 'cancelled') {
    if (!interactive) stdout.write(`${formatMigrationPlan(result)}\n`)
    stdout.write('已取消，未做任何改动。\n')
    return 1
  }
  if (result.status !== 'migrated') {
    stderr.write(`✗ 未预期的迁移状态：${String(result.status)}\n`)
    return 1
  }

  stdout.write('迁移完成：\n')
  stdout.write(`  ${result.from} → ${result.to}\n`)
  stdout.write(`  已写入 ${String(result.changes.length)} 个 provider 层。\n`)
  for (const change of result.changes) {
    const place = change.layer === 'global' ? 'global' : `project ${JSON.stringify(change.root)}`
    stdout.write(`  ✓ [${place}] ${change.providerId}: ${formatFields(change.fields)}\n`)
  }
  if (result.backupPath !== null) stdout.write(`  原文件备份: ${result.backupPath}\n`)
  if (result.reportPath !== null) {
    stdout.write(`  迁移报告: ${result.reportPath}\n`)
    if (result.reportError !== undefined) {
      stdout.write(`  ⚠ 设置已写入，但写迁移报告失败: ${result.reportError}\n`)
    }
  }
  if (result.warnings.length > 0) {
    stdout.write(`  警告（${String(result.warnings.length)}）：\n`)
    for (const warning of result.warnings) stdout.write(`    ! ${warning}\n`)
  }
  if (result.skipped.length > 0) {
    stdout.write(`  跳过已有/已迁移的 provider 层 ${String(result.skipped.length)} 个（未覆盖新设置）。\n`)
  }
  return 0
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`✗ 迁移脚本异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
