/**
 * 「Maven 下载」的**两端共享契约**（票 06 / ADR-0008）。
 *
 * ## 为什么在 `launch/` 而不是 `toolchain/`
 *
 * `runs/src/toolchain/**` 有中立性守卫（ADR-0018 第 7 条：新模块不得出现具体
 * 工具词），而这份契约就是**给客户端看 Maven 安装事实**的。票 14 把实现搬进
 * lang-java 后，契约留在核心的**旧落点** `launch/`（与 `launch/contract.ts`
 * 同一先例），形状与命名逐字段不变（行为冻结）。
 *
 * ## 为什么只剩安装
 *
 * `toolchain-explicit` 票 05/06 删掉了候选枚举（设置页的候选列表在票 02 就已
 * 删除）：解析只剩显式三层，"本机有哪些 Maven"不再是产品概念。**下载**属于
 * spec 的 Out of Scope（保留），所以这一份端点契约继续存在。
 *
 * ## 为什么客户端镜像自己写
 *
 * 客户端 bundle 只能 `import type` 本文件；workbench 不依赖 runs 包，自己有一份
 * 结构性镜像（`project-config/model.ts`）。两边都按这份契约对齐。
 *
 * 本文件**零运行时依赖**（类型 + 字符串字面量）。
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

/** `mavenInstall` 的返回体。 */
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
