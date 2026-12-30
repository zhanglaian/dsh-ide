/**
 * **Maven 工具链获取的宿主侧契约**（票 06 / ADR-0008，票 14 随实现搬进适配器）。
 *
 * 客户端跨进程看到的返回体（`MavenInstallResult` 等）仍由核心的远端契约定义
 * （`dsh-ide-runs/src/launch/toolchain-contract.ts`）：核心按字段原样透传，
 * 不解释 Maven 语义。本文件只放**安装链路自己**用到的类型，形状与核心端点
 * 返回体逐字段一致（这是「搬实现不搬客户端契约」的落点）。
 */

/** Maven 安装/下载的请求参数（客户端可选传）。 */
export interface MavenInstallOptions {
  /** 要装的 3.9.x 版本（缺省用内置默认版本）。 */
  readonly version?: string
  /** 已装也重新下载覆盖（缺省 = 幂等跳过）。 */
  readonly force?: boolean
}

/** 安装失败的阶段（决定提示里说"网络 / 校验 / 解压 / 自检 / 落盘"哪一类）。 */
export type MavenInstallStage = 'plan' | 'http' | 'checksum' | 'extract' | 'write' | 'self-check'

/**
 * 一次 Maven 获取的结果（成功 / 跳过 / 取消 / 失败都带可读信息）。
 *
 * 与核心 `mavenInstall` 端点的返回体逐字段一致：适配器把它塞进
 * `ToolchainInstallResult.details`，核心原样映射回客户端 —— 字段名与语义在
 * 搬家前后不变（行为冻结）。
 */
export interface MavenInstallResult {
  readonly ok: boolean
  /** 计划结论：已经装好（跳过）/ 这次下载了 / 计划直接失败。 */
  readonly plan: 'installed' | 'download' | 'error'
  /** 装好的 Maven home（`<toolchainRoot>/maven/<version>`）。 */
  readonly root?: string
  /** 实际生效的版本（自检输出解析出的优先）。 */
  readonly version?: string
  /** `home/bin/mvn`（Windows：`mvn.cmd`）。 */
  readonly executable?: string
  /** 复用了已有安装（幂等：没有重新下载）。 */
  readonly skipped?: boolean
  /** 从哪个源装的（mirror id；排查"哪个镜像慢"用）。 */
  readonly source?: string
  /** 已下载并校验通过的 SHA-512（成功时）。 */
  readonly sha512?: string
  /** 失败阶段；成功时省略。 */
  readonly stage?: MavenInstallStage
  readonly reason?: string
  readonly hint?: string
  /** 用户取消（取消后不留半成品目录）。 */
  readonly cancelled?: boolean
}
