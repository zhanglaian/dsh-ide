/**
 * 下载包校验的公共纯函数（JDK / Maven / 语言服务安装器共用同一判据）。
 *
 * 0.6 时它住在 `lsp/install.ts`（jdtls 安装器）；0.7 票 03 把 jdtls 安装整份搬进
 * `dsh-ide-lang-java` 后，core 里只剩 JDK 安装器还在用它 —— 抽成语言无关的
 * 小模块，避免为了一个 8 行函数保留整个 jdtls 安装模块。
 */

/**
 * 校验 sha256。
 *
 * @param expected - 设置里给的（小写十六进制）；空串表示**不校验**。
 * @param actual - 实际算出来的。
 * @returns 不匹配时返回人话；空期望或不匹配之外的情况返回 undefined。
 */
export function checksumMismatch(expected: string, actual: string): string | undefined {
  const want = expected.trim().toLowerCase()
  if (want === '') return undefined
  if (want === actual.trim().toLowerCase()) return undefined
  return `sha256 mismatch: expected ${want}, got ${actual}`
}
