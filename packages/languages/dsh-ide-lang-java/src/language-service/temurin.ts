/**
 * **Temurin 21 JDK 的 pin 清单**（票 05；ADR-0032 的 `runtime` 产物）。
 *
 * ## 出处（2026-12-09 从 Adoptium v3 API 抓取）
 *
 * 对五组平台/架构各请求一次：
 *
 * ```
 * https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=<arch>&image_type=jdk&os=<os>&vendor=eclipse
 * ```
 *
 * 取 `.binary.package.{link, checksum, size, name}` 与 `.version.openjdk_version`
 * （响应里 `.version.semver` 是 Adoptium 归一化写法 `21.0.13+100000002.0.LTS`；
 * 这里用发行包自己的构建号 `21.0.13.1+2` 作版本目录名与显示值，更贴近 release
 * 资产名 `jdk-21.0.13.1+2`）。五组响应指向**同一个 release**
 * `https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.13.1%2B2`。
 *
 * 只认 **Temurin 21**（spec §10.1：不做 Zulu / Corretto / 多版本 JDK）。
 *
 * ## 归档形状
 *
 * - Linux / macOS：`.tar.gz`；Windows：`.zip`（平台没有 `unzip`，核心用内置 zip
 *   解包，见票 02）。
 * - 五个归档都是「一个顶层目录 `jdk-21.0.13.1+2/`」打头，所以
 *   `stripComponents: 1` —— 装完的版本目录本身就是 JDK home（`bin/java` + `release`）。
 *
 * ## 为什么体积也写进 pin
 *
 * 配置页要在下载前告诉用户「约 190 MB」（spec 用户故事 12）；体积只有清单知道。
 * 值来自 Adoptium 的 `.binary.package.size`，不是估算。
 *
 * ## 为什么 sha256 写在代码里
 *
 * 同 jdtls：`auto` 安装必须强制校验，校验值只能来自本文件（ADR-0027 第 6 条）；
 * 运行时抓哈希=没有 pin。升级 JDK = 改这里并重新核对五组校验值。
 */
import type { ArtifactCandidate } from '../contracts.js'

/** 共享运行环境产物 id（目录名：`<runtimes>/jdk/<version>/`；跨服务同名 = 共享产物）。 */
export const TEMURIN_RUNTIME_ID = 'jdk'

/** 一个平台归档（URL + 校验值 + 体积 + 解包参数）。 */
export interface TemurinArchive {
  /** 发行包地址（必须 https）。 */
  readonly url: string
  /**
   * **同一字节内容**的备选源（必须 https；顺序即回退顺序；票 09）。
   *
   * 首选源在 GitHub Releases：GitHub 受限网络里自动安装必失败（真实网络验证 R7）。
   * 备选源是南京大学开源镜像（NJU）对 Adoptium 的同步，发布文件**逐字节相同**，
   * 所以整包仍然只钉一个 `sha256` / `sizeBytes` —— 换源不改变完整性语义。
   *
   * 出处（2026-12-09，票 09 实测）：5 个平台的镜像 HTTP `content-length` 与下方
   * `sizeBytes` 逐一相等；`darwin-aarch64` 真实下载后 sha256 == pin 的 `48067f2b…`。
   */
  readonly mirrors: readonly string[]
  /** 发行包 sha256（64 位小写 hex）。 */
  readonly sha256: string
  /** 下载体积（字节；Adoptium `.binary.package.size`）。 */
  readonly sizeBytes: number
  /** 归档格式（Windows = zip；其余 = tar.gz）。 */
  readonly archive: 'tar.gz' | 'zip'
  /** 解包后剥掉的顶层目录层数（Temurin 归档是 `jdk-21.x/` 打头）。 */
  readonly stripComponents: 1
}

/** 本清单认识的平台/架构键（`process.platform` + 归一后的 `process.arch`）。 */
export type TemurinPlatformKey = 'linux-x64' | 'linux-aarch64' | 'win32-x64' | 'darwin-x64' | 'darwin-aarch64'

/** Temurin 21 的精确 pin。 */
export interface TemurinJdkPin {
  /** 精确构建号（版本目录名 / UI 显示值 / `runtime.json` 的 version）。 */
  readonly version: string
  /** release 资产名（`jdk-21.0.13.1+2`；审计用）。 */
  readonly releaseName: string
  /** 出处（Adoptium v3 API 模板；审计用）。 */
  readonly source: string
  /** 五组平台/架构的归档。 */
  readonly platforms: Readonly<Record<TemurinPlatformKey, TemurinArchive>>
}

/** 五组平台/架构的归档（类型注解保住字面量类型，`Object.freeze` 只做运行期冻结）。 */
const TEMURIN_PLATFORMS: Readonly<Record<TemurinPlatformKey, TemurinArchive>> = Object.freeze({
    'linux-x64': {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz',
      mirrors: [
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/linux/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz',
      ],
      sha256: 'bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e',
      sizeBytes: 207_869_899,
      archive: 'tar.gz',
      stripComponents: 1,
    },
    'linux-aarch64': {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13.1_2.tar.gz',
      mirrors: [
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/aarch64/linux/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13.1_2.tar.gz',
      ],
      sha256: '8c72816a6b308842d5ed1f13e5826b69c567da4784f7238d7e800efa71fe54b1',
      sizeBytes: 206_031_041,
      archive: 'tar.gz',
      stripComponents: 1,
    },
    'win32-x64': {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13.1_2.zip',
      mirrors: [
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/windows/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13.1_2.zip',
      ],
      sha256: 'bbebea1469996b276683c9299c227b294f85c847039c82633218186a4ad4fbf2',
      sizeBytes: 205_447_663,
      archive: 'zip',
      stripComponents: 1,
    },
    'darwin-x64': {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_mac_hotspot_21.0.13.1_2.tar.gz',
      mirrors: [
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/mac/OpenJDK21U-jdk_x64_mac_hotspot_21.0.13.1_2.tar.gz',
      ],
      sha256: '1b5eff1741bb83d32e2e19aade71452bb42e40f047c01d3e178d438304c9a26d',
      sizeBytes: 193_986_883,
      archive: 'tar.gz',
      stripComponents: 1,
    },
    'darwin-aarch64': {
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
      mirrors: [
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/aarch64/mac/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
      ],
      sha256: '48067f2b7c958ed104a9d8a5749be7d25220b0a356b4d2d1bcfaab3e16ad0b14',
      sizeBytes: 199_772_678,
      archive: 'tar.gz',
      stripComponents: 1,
    },
})

/** Temurin 21 JDK pin（Adoptium `latest/21`，2026-12-09）。 */
export const TEMURIN_JDK_PIN: TemurinJdkPin = Object.freeze({
  version: '21.0.13.1+2',
  releaseName: 'jdk-21.0.13.1+2',
  source:
    'https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=<arch>&image_type=jdk&os=<os>&vendor=eclipse',
  platforms: TEMURIN_PLATFORMS,
})

/** 本机的平台/架构键（`process.arch` 的 `arm64` 对 Adoptium 的 `aarch64`）。 */
function platformKeyOf(platform: string, arch: string): TemurinPlatformKey | undefined {
  const normalizedArch = arch === 'arm64' ? 'aarch64' : arch
  const key = `${platform}-${normalizedArch}`
  switch (key) {
    case 'linux-x64':
    case 'linux-aarch64':
    case 'win32-x64':
    case 'darwin-x64':
    case 'darwin-aarch64':
      return key
    default:
      return undefined
  }
}

/**
 * 按 `probe.platform` / `probe.arch` 给出 Temurin 候选。
 *
 * @param probe - 宿主平台与架构（核心安装器给的事实，不读 process）。
 * @returns 该平台的一条候选；不认识的平台/架构返回空数组（不猜）。
 */
export function temurinInstallCandidates(probe: {
  readonly platform: string
  readonly arch: string
}): readonly ArtifactCandidate[] {
  const key = platformKeyOf(probe.platform, probe.arch)
  if (key === undefined) return []
  const archive = TEMURIN_JDK_PIN.platforms[key]
  return [
    {
      version: TEMURIN_JDK_PIN.version,
      url: archive.url,
      // 同字节备选源（NJU 镜像）：GitHub 受限网络里 A1 只能靠它装完。
      mirrors: archive.mirrors,
      sha256: archive.sha256,
      archive: archive.archive,
      sizeBytes: archive.sizeBytes,
      stripComponents: archive.stripComponents,
      // Adoptium 发布的 Temurin 21 构建：GPLv2 + Classpath Exception。
      license: 'GPL-2.0 WITH Classpath-exception-2.0',
    },
  ]
}

/**
 * 托管 JDK 的版本目录（`<runtimesRoot>/jdk/<pin 版本>`）。
 *
 * `inspect` 只认这个目录：托管的那一份就是按 pin 装出来的那一棵（spec §5.1）。
 *
 * @param runtimesRoot - 托管运行环境根（默认 `~/.dsh/dshIDE/runtimes`）。
 * @returns 版本目录（无尾斜杠）。
 */
export function temurinRuntimeRootOf(runtimesRoot: string): string {
  return `${runtimesRoot.replace(/[/\\]+$/u, '')}/${TEMURIN_RUNTIME_ID}/${TEMURIN_JDK_PIN.version}`
}

