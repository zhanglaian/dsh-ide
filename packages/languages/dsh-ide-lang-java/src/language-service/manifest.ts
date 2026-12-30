/**
 * jdtls 的 **pinned 版本清单**（ADR-0027 第 9 条；ADR-0032 修订后仍是一个 pin）。
 *
 * ## 为什么不能抓 latest
 *
 * jdtls 的快照与 JDK 强耦合：新快照可能要求更高的 Java 版本，旧 JDK 上启动即
 * code 13（真机证据见 `.scratch/roadmap/issues/17-jdtls-real-run.md`）。VS Code 的
 * 对策是**扩展发版时锁死一个 JDT LS 版本**；我们也一样：清单里只有一个精确构建，
 * 自动模式的结果只取决于这张清单，不取决于用户机器上的 JDK。
 *
 * 票 05 起**不再按 JDK 主版本 / 项目目标挑候选**（`15664a9` 引入的系统 JDK 选取
 * 退出自动路径，见 spec §5.5）：旧的 `pickJdtlsEntry` / `noJdtlsEntryReason` /
 * `jdtlsArtifactCandidates({ javaMajor, targetJava })` 已删除 —— 那些判据把「用户
 * 机器上有什么」带进了「我们装什么」，而跑 jdtls 的 JDK 由托管 runtime 产物提供。
 *
 * ## 为什么 sha256 写在代码里
 *
 * `auto` 安装（ADR-0027 第 6 条）必须强制校验；校验值来自本文件而不是用户输入，
 * 否则「自动下载」就退化成「下载任意 URL 并执行」。内网镜像可通过设置覆盖 URL；
 * 用户若同时覆盖 sha256，就显式绕过了 pin 校验 —— 那不是默认路径，清单仍是默认
 * 事实来源。
 *
 * 出处的历史记录：pin 来自 eclipse.org 官方快照
 * `jdt-language-server-1.54.0-202511200503.tar.gz`；sha256 是官方发行包的校验值，
 * 体积 49_503_950 B 取自同一 URL 的 `Content-Length`（2026-12-09 校验）。
 */
import type { ArtifactCandidate } from '../contracts.js'

/** jdtls 的一条 pin（版本 + 归档 + 校验值 + 体积 + 文档用的版本信息）。 */
export interface JdtlsPin {
  /** 精确构建号（版本目录名：`language-servers/java/<version>/`）。 */
  readonly version: string
  /** 官方发行包地址（tar.gz；根就是 `plugins/` / `config_*`，**没有**打头目录）。 */
  readonly url: string
  /** 发行包 sha256（小写十六进制）。 */
  readonly sha256: string
  /** 归档格式（jdtls 官方只发 tar.gz）。 */
  readonly archive: 'tar.gz'
  /** 发行包体积（pin 元数据；UI 在下载前显示）。 */
  readonly sizeBytes: number
  /** 跑这个 jdtls 需要的最低 JDK 主版本（出处：bundle 的 `osgi.ee`；**只用于 minVersion 文档**）。 */
  readonly minJavaMajor: number
  /** 这个版本能理解（编译/分析）的最高 Java 版本（文档用，不参与判断）。 */
  readonly supportsJava: number
}

/** 清单（票 05 起只有一个精确构建；升级 = 发版改 pin，不在运行期追 latest）。 */
export const JDTLS_PIN: JdtlsPin = Object.freeze({
  version: '1.54.0-202511200503',
  url: 'https://download.eclipse.org/jdtls/snapshots/jdt-language-server-1.54.0-202511200503.tar.gz',
  sha256: 'e0a31329eb402cc2f8f754983f4f06e0b96d588fdd476e134ce85582a42aba1c',
  archive: 'tar.gz',
  sizeBytes: 49_503_950,
  minJavaMajor: 21,
  supportsJava: 25,
})

/**
 * jdtls 的安装候选（`server` 产物的 `auto.install.candidates` 的唯一实现）。
 *
 * 固定返回 pin 那一条：自动模式的输入只有清单（不读 env / JDK / 项目目标）。
 * 不给 `executable`：产物是 `plugins/*.jar`，装完能不能用由适配器的 `inspect` /
 * `resolveServer` 复核，编一个假路径只会误导核心。
 *
 * @returns 唯一候选（永远非空）。
 */
export function jdtlsArtifactCandidates(): readonly ArtifactCandidate[] {
  return [
    {
      version: JDTLS_PIN.version,
      url: JDTLS_PIN.url,
      sha256: JDTLS_PIN.sha256,
      archive: JDTLS_PIN.archive,
      sizeBytes: JDTLS_PIN.sizeBytes,
    },
  ]
}
