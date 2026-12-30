/**
 * **日志/失败信息的秘密脱敏**（从旧 install-core 的 redact 本地化）。
 *
 * 安装器的失败消息会带子进程输出尾部，npm / tar 可能把环境变量（registry token、
 * 代理 URL）原样打出来。把 `AWS_SECRET_ACCESS_KEY=…` 原样放进 outcome message = 把
 * 秘密抄进用户能截图的地方。
 *
 * 判据只做两件**低误伤**的事：
 * 1. **环境变量值**：变量名按 token 判据看起来像秘密（`*TOKEN*` / `*SECRET*` /
 *    `*PASSWORD*` / `*KEY*` / `*AUTH*` / `*CREDENTIAL*` …），其值在文本里出现就
 *    替换成 `***`。短于 4 字符的值不替换（`"yes"`、`"1"` 这类值替换会把日志变成
 *    马赛克，而且几乎不可能是真秘密）。
 * 2. **URL 里的用户信息**：`scheme://user:password@host` → `scheme://***:***@host`
 *    （代理/registry URL 是另一种常见泄露点）；以及 `Bearer <token>`。
 *
 * 边界：这是**减害**不是「保证不泄密」；不在 env 里且不是 URL/Bearer 形状的秘密
 * 认不出来。安装器对子进程输出与最终失败消息都调用 {@link redactText}。
 */

/** 变量名里出现这些 token 就当作秘密（按 `_`/`-`/非字母数字切分后的 token 精确匹配）。 */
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

/** 短于此长度的 secret 值不脱敏（误伤 > 收益）。 */
const MIN_SECRET_LENGTH = 4

/**
 * 判定一个环境变量名是否「看起来像秘密」。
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
 * 量词必须**有界**（避免长无结构日志行上的 O(n²) 回溯）；有界 + 前置 `includes`。
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]{1,256}):([^/\s@]{1,256})@/giu

/** `Authorization: Bearer x` / 裸 `Bearer x`（x 至少 8 个 token 字符）。 */
const BEARER_TOKEN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu

/**
 * 收集 env 里像秘密的值（去重、按长度降序 —— 先替换长的，避免一个值是另一个值的
 * 前缀时留下残片）。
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
 * 造一个脱敏函数（避免每一行都重新扫 env）。
 * @param env - spawn 时实际合并过的环境。
 * @returns 脱敏函数（幂等、不抛）。
 */
export function createSecretRedactor(
  env: Readonly<Record<string, string | undefined>>,
): SecretRedactor {
  const secrets = secretValuesOf(env)
  return (text: string): string => redactSecrets(text, secrets)
}

/**
 * 一次性脱敏（失败消息这类低频路径用；会重新扫一遍 env）。
 * @param text - 原始文本。
 * @param env - 合并后的进程环境。
 * @returns 脱敏后的文本。
 */
export function redactText(text: string, env: Readonly<Record<string, string | undefined>>): string {
  return redactSecrets(text, secretValuesOf(env))
}

/**
 * 用已收集的秘密值脱敏一段文本。
 * @param text - 原始文本。
 * @param secrets - 秘密值（长的先替换）。
 * @returns 脱敏后的文本。
 */
function redactSecrets(text: string, secrets: readonly string[]): string {
  if (text === '') return text
  let out = text
  if (out.includes('://') && out.includes('@')) out = out.replace(URL_USERINFO, '$1***:***@')
  if (/bearer /iu.test(out)) out = out.replace(BEARER_TOKEN, '$1 ***')
  for (const secret of secrets) {
    if (secret === '***' || !out.includes(secret)) continue
    out = out.split(secret).join('***')
  }
  return out
}
