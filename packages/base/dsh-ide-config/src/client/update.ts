/**
 * 这套插件的版本号与「检查更新」的取数口。
 *
 * ## 为什么版本是写死的常量
 *
 * 客户端 bundle 里没有 `package.json`（tsdown 只打 `src/client`），运行时也拿不到
 * 自己这个包的清单。所以版本只能是编译期常量 —— 代价是**发布时忘了改**，
 * 于是根守卫 `test/ide-config.test.mjs` 把这里的值和 `packages/base/dsh-ide-config`
 * 的 `package.json` 对账：不一致就红，而不是让首页悄悄显示上一版的版本号。
 *
 * ## 为什么查 npm 而不是站点
 *
 * 这套插件发布在 npm（`@zhangzhian/dsh-ide`），站点的 `/api/releases` 只有
 * 桌面端 / 手机端两条产品线。查 `registry.npmjs.org` 是只读的公开请求，不需要
 * 用户登录，也不会把本机信息带出去（只 GET 一个公开包的 latest 元数据）。
 */
import { IDE_TOOLKIT_VERSION } from './version.js'

/** 清单包的名字：装它就等于装齐这套插件。 */
export const TOOLKIT_PACKAGE = '@zhangzhian/dsh-ide'

/** 查最新版本的地址（registry 的 `latest` 文档，响应很小）。 */
const LATEST_URL = `https://registry.npmjs.org/${TOOLKIT_PACKAGE}/latest`

/** npm 上的这个包（给用户点过去看更新日志 / 版本历史）。 */
export const TOOLKIT_NPM_URL = `https://www.npmjs.com/package/${TOOLKIT_PACKAGE}`

/** 官网。 */
export const TOOLKIT_SITE_URL = 'https://dshremote.cn'

/**
 * 查 npm 上的最新版本。
 *
 * 失败一律抛出（由调用方翻成"检查失败"）—— 查更新失败不该让首页报错，
 * 但也不该假装"已是最新"。
 *
 * @param fetchImpl - 注入用（测试传假 fetch）。
 * @returns 版本号字符串，例如 `0.9.0`。
 * @throws 网络错误 / 非 2xx / 响应里没有版本号。
 */
export async function fetchLatestVersion(
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImpl(LATEST_URL, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const json: unknown = await response.json()
  const version =
    typeof json === 'object' && json !== null
      ? (json as { version?: unknown }).version
      : undefined
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error('响应里没有版本号')
  }
  return version.trim()
}

/**
 * 比较两个版本号（`x.y.z`，允许 `-` 后缀）。
 *
 * 只做「是不是更新」这一个判断：按数字段逐段比，某段带 `-` 后缀的算更早
 * （`1.0.0-rc.1 < 1.0.0`）。
 *
 * @param left - 版本号。
 * @param right - 版本号。
 * @returns 负数表示 left 更早，0 相同，正数更晚。
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { numbers: number[]; suffix: string } => {
    const [core = '', suffix = ''] = value.trim().split('-', 2)
    return {
      numbers: core.split('.').map((part) => {
        const parsed = Number.parseInt(part, 10)
        return Number.isFinite(parsed) ? parsed : 0
      }),
      suffix,
    }
  }
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.numbers.length, b.numbers.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (a.suffix === b.suffix) return 0
  if (a.suffix === '') return 1
  if (b.suffix === '') return -1
  return a.suffix < b.suffix ? -1 : 1
}

/**
 * 官方清单包是否有比当前更新的版本。
 *
 * @param candidate - 查到的版本号。
 * @param current - 当前版本（默认本包的编译期常量）。
 * @returns 是否需要提示更新。
 */
export function isNewer(candidate: string, current: string = IDE_TOOLKIT_VERSION): boolean {
  return compareVersions(candidate, current) > 0
}
