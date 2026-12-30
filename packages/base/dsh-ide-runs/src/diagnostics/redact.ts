/**
 * **日志/失败信息的秘密脱敏**（ticket 10；ADR-0023 第 9 条「日志不泄密」）。
 *
 * ## 为什么要做
 *
 * 语言服务的日志尾会原样进状态接口、设置页、错误报告。jdtls/tsserver/pyright 都可能
 * 在 stderr/stdout 里打印环境变量（启动失败时尤其常见：打印收到的 env、代理 URL、
 * registry token）。把 `AWS_SECRET_ACCESS_KEY=…` 原样给 UI/日志 = 把秘密抄进用户
 * 能截图的地方。
 *
 * ## 判据
 *
 * 只做两件**低误伤**的事，不做「猜所有可能秘密」：
 *
 * 1. **环境变量值**：变量名按 token 判据看起来像秘密（`*TOKEN*` / `*SECRET*` /
 *    `*PASSWORD*` / `*KEY*` / `*AUTH*` / `*CREDENTIAL*` …），其值在文本里出现就替换
 *    成 `***`。短于 4 字符的值不替换（`"yes"`、`"1"` 这类值替换会把日志变成马赛克，
 *    而且几乎不可能是真秘密）。
 * 2. **URL 里的用户信息**：`scheme://user:password@host` → `scheme://***:***@host`
 *    （代理/registry URL 是另一种常见泄露点）；以及 `Bearer <token>`。
 *
 * 边界：这是**减害**不是「保证不泄密」。日志里出现的秘密如果既不在 env 里、也不是
 * URL/Bearer 形状，本模块认不出来；所以日志仍不进设置文件、只留有限环形缓冲。
 *
 * 本模块是纯函数（零 I/O），可以在会话、管理器、测试里共用。
 */

/**
 * 变量名里出现这些 token 就当作秘密（按 `_`/`-`/非字母数字切分后的 token 精确匹配，
 * 避免 `MONKEY` 里的 `KEY` 误伤）。
 */
const SECRET_NAME_TOKENS: ReadonlySet<string> = new Set([
  'TOKEN',
  'TOKENS',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWORDS',
  'PASSWD',
  'KEY',
  'KEYS',
  'APIKEY',
  'AUTH',
  'AUTHORIZATION',
  'CREDENTIAL',
  'CREDENTIALS',
  'PRIVATE',
  'CERT',
  'CERTIFICATE',
  'COOKIE',
  'COOKIES',
  'SIGNATURE',
  'SIGNING',
  'SESSIONKEY',
])

/** 短于此长度的 secret 值不脱敏（见文件头：误伤 > 收益）。 */
const MIN_SECRET_LENGTH = 4

/**
 * 判定一个环境变量名是否「看起来像秘密」。
 *
 * 规则用 token 而不是子串：`MONKEY` / `HOTKEY_MODE` 这类名字不该被误判成秘密，
 * 而 `GH_TOKEN` / `AWS_SECRET_ACCESS_KEY` / `Authorization`（大小写归一）应当命中。
 *
 * @param name - 环境变量名（不可信）。
 * @returns 看名字像秘密时 true。
 */
export function isSecretEnvName(name: string): boolean {
  const tokens = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/u)
    .filter((token) => token !== '')
  return tokens.some((token) => SECRET_NAME_TOKENS.has(token))
}

/** 一段文本的脱敏函数。 */
export type SecretRedactor = (text: string) => string

/**
 * URL userinfo（`user:pass@`）——只替换 userinfo，保留 host/path 方便排障。
 *
 * ⚠️ 量词必须**有界**：早期版本用 `[a-z0-9+.-]*`，在一条 2MB 的无结构日志行上会
 * 灾难性回溯（每个起点贪到行尾再回退 = O(n²)），实测把一次超限消息处理从毫秒级
 * 拖到 58s（票 10 的性能回归）。有界 + 前置 `includes` 双重保护。
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]{1,256}):([^/\s@]{1,256})@/giu

/** `Authorization: Bearer x` / 裸 `Bearer x`（x 至少 8 个 token 字符）。 */
const BEARER_TOKEN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu

/**
 * 收集 env 里像秘密的值（去重、按长度降序 —— 先替换长的，避免一个值是另一个值的
 * 前缀时留下残片）。
 *
 * @param env - 合并后的进程环境（不可信：值是任意字符串）。
 * @returns 要替换的秘密值（已过滤短值与空串）。
 */
function secretValuesOf(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const values = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_SECRET_LENGTH) continue
    if (!isSecretEnvName(name)) continue
    values.add(value)
  }
  return [...values].sort((left, right) => right.length - left.length)
}

/**
 * 造一个脱敏函数（session 持有；避免每一行都重新扫 env）。
 *
 * @param env - spawn 时实际合并过的环境（`{...env, ...spec.env}`）。
 * @returns 脱敏函数（幂等、不抛）。
 */
export function createSecretRedactor(
  env: Readonly<Record<string, string | undefined>>,
): SecretRedactor {
  const secrets = secretValuesOf(env)
  return (text: string): string => redactSecrets(text, secrets)
}

/**
 * 一次性脱敏（管理器拼失败消息这类低频路径用；会重新扫一遍 env）。
 *
 * @param text - 原始文本。
 * @param env - 合并后的进程环境。
 * @returns 脱敏后的文本。
 */
export function redactText(text: string, env: Readonly<Record<string, string | undefined>>): string {
  return redactSecrets(text, secretValuesOf(env))
}

/**
 * 用已收集的秘密值脱敏一段文本。
 *
 * @param text - 原始文本。
 * @param secrets - 秘密值（长的先替换）。
 * @returns 脱敏后的文本。
 */
function redactSecrets(text: string, secrets: readonly string[]): string {
  if (text === '') return text
  let out = text
  /*
   * 先处理结构性泄露（URL userinfo / Bearer），再替换 env 值（后者可能已被前面的
   * *** 覆盖，但顺序反了会先替换 userinfo 里的一部分，留下残片）。
   *
   * 两个 `includes` 前置判断是为了**大文本的线性成本**：一条 2MB 的日志行不该为
   * "可能不存在 @" 付出正则扫描；env 值替换也先看有没有命中再做分配。
   */
  if (out.includes('://') && out.includes('@')) out = out.replace(URL_USERINFO, '$1***:***@')
  if (/bearer /iu.test(out)) out = out.replace(BEARER_TOKEN, '$1 ***')
  for (const secret of secrets) {
    if (secret === '***' || !out.includes(secret)) continue
    out = out.split(secret).join('***')
  }
  return out
}
