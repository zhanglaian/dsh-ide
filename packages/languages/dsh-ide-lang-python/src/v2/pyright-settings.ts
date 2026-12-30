/**
 * `python#pyright` v2 provider 设置的纯归一化（W8）。
 *
 * Schema 声明见包根 `settings/pyright.schema.json`（随 manifest 加载）。设置可能来自
 * 未校验的旧全局文件 / fake 平台，所以这里对每个字段做运行时防御：类型不对回退默认，
 * 非法的 `binary.env` / `binary.arguments` 项被忽略，不让坏设置阻断语言服务启动。
 *
 * 注意 `installPolicy`（auto / manual）与 `binary.path` 只影响 pyright 服务本体的
 * 定位（`locateServer` 的 manual 模式）；Python 解释器仍由现有自动探测 / 工具链解析，
 * 不读取这些字段。`installPolicy` 缺省或非法时由 `binary.path` 是否非空推断模式，
 * 保持旧行为。
 */

/** pyright provider 的运行时生效设置（默认值已填充）。 */
export interface PyrightProviderSettings {
  /** false 时 pyright 不启动；缺失 / 非布尔 / true 均保持默认启用。 */
  readonly enabled: boolean
  /**
   * 自定义 server 路径（原始字符串）。显式 `installPolicy: 'manual'` 时即使为空也
   * 保持 manual（空 = 未配置路径，不回退自动）；否则空串 = 自动 / 受管。
   */
  readonly binaryPath: string
  /**
   * 显式安装策略：auto 忽略 `binaryPath`、由 IDE 管理并自动安装；manual 原样使用
   * `binaryPath`（包括空串）。缺省 / 非法时不出现，保持按路径非空推断的旧行为。
   */
  readonly installPolicy?: 'auto' | 'manual'
  /** 追加到最终 launch args 末尾的字符串参数。 */
  readonly extraArgs: readonly string[]
  /** 从 `KEY=VALUE` 数组解析出的 overlay 环境（同 key 后者覆盖前者）。 */
  readonly env: Readonly<Record<string, string>>
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 解析 `KEY=VALUE` 字符串数组为环境对象。
 *
 * - 每项按**第一个** `=` 切分（value 可以再含 `=`）；
 * - 空项 / 非字符串 / 没有 `=` / 空 key 忽略；
 * - 同 key 后者覆盖前者；key 去首尾空白，value 原样保留。
 *
 * @param entries - 原始 `binary.env` 值。
 * @returns 解析后的环境（可能为空对象）。
 */
export function parsePyrightEnvOf(entries: unknown): Readonly<Record<string, string>> {
  if (!Array.isArray(entries)) return {}
  const out: Record<string, string> = {}
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    const separator = entry.indexOf('=')
    if (separator <= 0) continue
    const key = entry.slice(0, separator).trim()
    if (key === '') continue
    out[key] = entry.slice(separator + 1)
  }
  return out
}

/**
 * 把 `platform.settingsOf('python#pyright', root).value`（或 `context.settings`）归一成
 * 运行时设置。
 *
 * @param raw - 原始设置值（未知 / 非对象按全部默认值处理）。
 * @returns 默认值填充后的运行时设置。
 */
export function normalizePyrightSettings(raw: unknown): PyrightProviderSettings {
  const record = isRecord(raw) ? raw : {}
  const binary = isRecord(record['binary']) ? record['binary'] : {}
  const binaryPath = typeof binary['path'] === 'string' ? binary['path'] : ''
  const rawInstallPolicy = record['installPolicy']
  const installPolicy =
    rawInstallPolicy === 'auto' || rawInstallPolicy === 'manual' ? rawInstallPolicy : undefined
  const rawArguments = binary['arguments']
  const extraArgs = Array.isArray(rawArguments)
    ? rawArguments.filter((item): item is string => typeof item === 'string')
    : []
  return {
    enabled: record['enabled'] !== false,
    binaryPath,
    ...(installPolicy === undefined ? {} : { installPolicy }),
    extraArgs,
    env: parsePyrightEnvOf(binary['env']),
  }
}
