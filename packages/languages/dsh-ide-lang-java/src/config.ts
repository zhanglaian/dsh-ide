/**
 * `dsh-ide-lang-java` 组件的配置。
 *
 * ★ 票 37：构建工具的命令全局覆盖（历史字段 `mavenCommand`）随适配器迁到
 *   构建工具包自己的 Config；语言插件不再有任何构建工具配置。
 *
 * ★ 0.7 票 03：jdtls 的定位/安装配置**随适配器迁进本包**。v2-only 后这些字段
 *   作为本包 `JavaLanguageServiceHost` 的局部设置兜底（没有 core 推送的兼容层）。
 *
 * ## 为什么还保留一个 schema
 *
 * loader 要求组件入口导出 `Config`（`~standard.validate`）；直接 apply 的调用点
 * （单测 / 旧宿主）也会传一份任意配置进来。schema 对未知字段宽松（语言插件允许
 * 被其它工作线加字段），已知字段做基本校验并填默认值。
 */

/** 日志级别（与其它 devtools 组件同一词表）。 */
export type JavaLogLevel = 'silent' | 'info' | 'debug'

/** 生效配置。 */
export interface JavaConfig {
  /** 本插件日志级别（默认 `info`）。 */
  readonly logLevel: JavaLogLevel
  /** Java 语言服务总开关（兜底；core 推送值优先）。 */
  readonly javaEnabled?: boolean
  /** jdtls 安装根 / launcher jar（兜底；core 推送值优先）。 */
  readonly jdtlsPath?: string
  /** jdtls 的堆上限 MB（兜底）。 */
  readonly jdtlsMaxHeapMb?: number
  /** 发行包 URL 覆盖（内网镜像；替换选中候选的来源，版本仍由 pin 清单决定）。 */
  readonly jdtlsDownloadUrl?: string
  /** 发行包 sha256 覆盖（非空时绕过 pin 校验，用户显式承担；默认用清单里的哈希）。 */
  readonly jdtlsSha256?: string
}

/** 默认配置。 */
const JAVA_CONFIG_DEFAULTS: JavaConfig = Object.freeze({ logLevel: 'info' })

/** 日志级别取值集合。 */
const LOG_LEVELS: readonly JavaLogLevel[] = ['silent', 'info', 'debug']

/**
 * 把 loader 给进来的原始 config 归一到 {@link JavaConfig}。
 *
 * 未知字段忽略；类型不对的已知字段退回默认值（配置坏了不该让插件起不来，
 * 与其它 devtools 组件的降级口径一致）。
 * @param raw - loader 校验前的配置。
 * @returns 归一后的配置。
 */
export function configOf(raw: unknown): JavaConfig {
  if (typeof raw !== 'object' || raw === null) return JAVA_CONFIG_DEFAULTS
  const value = raw as Record<string, unknown>
  const logLevel = LOG_LEVELS.includes(value['logLevel'] as JavaLogLevel)
    ? (value['logLevel'] as JavaLogLevel)
    : 'info'
  const text = (key: string): string | undefined => {
    const entry = value[key]
    return typeof entry === 'string' && entry.trim() !== '' ? entry : undefined
  }
  const number = (key: string): number | undefined => {
    const entry = value[key]
    return typeof entry === 'number' && Number.isFinite(entry) && entry >= 256 ? entry : undefined
  }
  const jdtlsPath = text('jdtlsPath')
  const jdtlsMaxHeapMb = number('jdtlsMaxHeapMb')
  const jdtlsDownloadUrl = text('jdtlsDownloadUrl')
  const jdtlsSha256 = text('jdtlsSha256')
  return {
    logLevel,
    ...(value['javaEnabled'] === false ? { javaEnabled: false } : {}),
    ...(jdtlsPath === undefined ? {} : { jdtlsPath }),
    ...(jdtlsMaxHeapMb === undefined ? {} : { jdtlsMaxHeapMb }),
    ...(jdtlsDownloadUrl === undefined ? {} : { jdtlsDownloadUrl }),
    ...(jdtlsSha256 === undefined ? {} : { jdtlsSha256 }),
  }
}

/** 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    /**
     * 校验 / 填默认值。
     * @param value - loader 给进来的原始配置。
     * @returns 标准化后的配置。
     */
    validate(value: unknown): { readonly value: JavaConfig } {
      return { value: configOf(value) }
    },
  },
}
