/**
 * **Temurin 21 JDK pin**（票 05）的单测。
 *
 * 为什么单独钉一份：托管 JDK 是自动模式的唯一起点，pin 写错一个 sha256 就等于让
 * 所有用户装到一个校验不过的包上。这里钉四件事：
 *
 * 1. 固定版本是**精确构建**（不是 latest、不是范围）、sha256 是 64 位 hex、URL https；
 * 2. 平台候选按 `probe.platform` / `probe.arch` 选（Windows = zip，其余 = tar.gz；
 *    macOS 分 x64 / aarch64），每条都带 `stripComponents: 1` 与真实下载体积；
 * 3. 未知平台 / 架构返回空数组（核心据此报「本机没有可安装候选」）；
 * 4. `java.configuration.runtimes` 的形状（Java 8 用 `JavaSE-1.8`，只标一个 default）。
 *
 * pin 的出处写在 `temurin.ts` 的注释里（Adoptium v3 API，2026-12-09 抓取）；
 * 测试只对「抓回来的值」做形状与平台映射断言，不联网。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/language-service/'
const { TEMURIN_RUNTIME_ID, TEMURIN_JDK_PIN, temurinInstallCandidates, temurinRuntimeRootOf } = await import(
  `${lib}temurin.js`
)
const { configurationRuntimesOf } = await import(`${lib}configuration-runtimes.js`)

/** 64 位小写十六进制哈希。 */
const SHA256_HEX = /^[0-9a-f]{64}$/u

/** 一条候选 + 名字里必须出现的平台/架构标记。 */
const PLATFORM_CASES = [
  ['linux', 'x64', /_x64_linux_/u, 'tar.gz'],
  ['linux', 'arm64', /_aarch64_linux_/u, 'tar.gz'],
  ['darwin', 'x64', /_x64_mac_/u, 'tar.gz'],
  ['darwin', 'arm64', /_aarch64_mac_/u, 'tar.gz'],
  ['win32', 'x64', /_x64_windows_/u, 'zip'],
]

test('Temurin pin 形状：精确构建 + https + 64 位 sha256 + 每平台一条候选', () => {
  assert.equal(TEMURIN_RUNTIME_ID, 'jdk')
  assert.equal(TEMURIN_JDK_PIN.version, '21.0.13.1+2', '版本必须钉成精确构建（实现时定值）')
  assert.equal(TEMURIN_JDK_PIN.releaseName, 'jdk-21.0.13.1+2')
  assert.match(TEMURIN_JDK_PIN.source, /api\.adoptium\.net/u, 'pin 注释/字段里要记录出处')

  const seen = new Set()
  for (const [platform, arch, namePattern, archive] of PLATFORM_CASES) {
    const candidates = temurinInstallCandidates({ platform, arch })
    assert.equal(candidates.length, 1, `${platform}/${arch} 应恰好一条候选`)
    const [candidate] = candidates
    assert.equal(candidate.version, TEMURIN_JDK_PIN.version, `${platform}/${arch}: 版本必须同 pin`)
    assert.match(candidate.url, /^https:\/\//u, `${platform}/${arch}: 只允许 https`)
    assert.match(candidate.sha256, SHA256_HEX, `${platform}/${arch}: sha256 必须是 64 位小写 hex`)
    assert.match(candidate.url, namePattern, `${platform}/${arch}: 候选选错了平台归档`)
    assert.equal(candidate.archive, archive, `${platform}/${arch}: 归档格式`)
    assert.equal(candidate.stripComponents, 1, `${platform}/${arch}: 归档打头一层目录要剥掉`)
    assert.ok(
      Number.isInteger(candidate.sizeBytes) && candidate.sizeBytes > 150_000_000 && candidate.sizeBytes < 300_000_000,
      `${platform}/${arch}: 下载体积要写真实值（约 190–200 MB）`,
    )
    assert.ok(!('requires' in candidate), '托管 JDK 是自动模式的唯一来源，不该带环境门槛原因')
    seen.add(candidate.url)
  }
  assert.equal(seen.size, PLATFORM_CASES.length, '五个平台的归档不能重样')
})

test('Temurin pin 镜像（票 09）：5 平台各带同字节 NJU 备选源（https、非空、不得等于首选）', () => {
  /** 每平台期望的镜像 URL（形状：<NJU>/adoptium/21/jdk/<arch>/<os>/<发布文件名>）。 */
  const EXPECTED_MIRRORS = {
    'linux-x64':
      'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/linux/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz',
    'linux-aarch64':
      'https://mirrors.nju.edu.cn/adoptium/21/jdk/aarch64/linux/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13.1_2.tar.gz',
    'win32-x64':
      'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/windows/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13.1_2.zip',
    'darwin-x64':
      'https://mirrors.nju.edu.cn/adoptium/21/jdk/x64/mac/OpenJDK21U-jdk_x64_mac_hotspot_21.0.13.1_2.tar.gz',
    'darwin-aarch64':
      'https://mirrors.nju.edu.cn/adoptium/21/jdk/aarch64/mac/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
  }

  for (const [platform, arch] of PLATFORM_CASES) {
    const candidates = temurinInstallCandidates({ platform, arch })
    assert.equal(candidates.length, 1, `${platform}/${arch} 应恰好一条候选`)
    const [candidate] = candidates
    const key = `${platform}-${arch === 'arm64' ? 'aarch64' : arch}`
    assert.ok(Array.isArray(candidate.mirrors) && candidate.mirrors.length > 0, `${platform}/${arch}: 必须有镜像（GitHub 受限网络里 A1 的唯一活路）`)
    for (const mirror of candidate.mirrors) {
      assert.match(mirror, /^https:\/\//u, `${platform}/${arch}: 镜像只允许 https`)
      assert.notEqual(mirror, candidate.url, `${platform}/${arch}: 镜像不能等于首选 url`)
      assert.equal(
        new URL(mirror).pathname.split('/').pop(),
        new URL(candidate.url).pathname.split('/').pop(),
        `${platform}/${arch}: 镜像必须是同一发布文件（同名 = 同字节语义）`,
      )
      // 同一份 sha256 / sizeBytes 对镜像同样成立（同字节内容，完整性语义不变）。
      assert.match(candidate.sha256, SHA256_HEX, `${platform}/${arch}: 镜像与首选共用同一个 64 位 sha256`)
      assert.ok(Number.isInteger(candidate.sizeBytes) && candidate.sizeBytes > 150_000_000, `${platform}/${arch}: 镜像与首选共用同一个 sizeBytes`)
    }
    assert.deepEqual(candidate.mirrors, [EXPECTED_MIRRORS[key]], `${platform}/${arch}: 镜像 URL 形状（2026-12-09 实测 content-length 与 pin sizeBytes 一致）`)
  }
})

test('Temurin 候选：未知平台 / 架构返回空数组（不猜）', () => {
  assert.deepEqual(temurinInstallCandidates({ platform: 'freebsd', arch: 'x64' }), [])
  assert.deepEqual(temurinInstallCandidates({ platform: 'linux', arch: 'riscv64' }), [])
  assert.deepEqual(temurinInstallCandidates({ platform: 'win32', arch: 'arm64' }), [], '只声明了 windows x64')
})

test('托管 JDK 根：<runtimes>/jdk/<pin 版本>', () => {
  assert.equal(
    temurinRuntimeRootOf('/home/me/.dsh/dshIDE/runtimes'),
    `/home/me/.dsh/dshIDE/runtimes/jdk/${TEMURIN_JDK_PIN.version}`,
  )
  // 传尾斜杠也归一。
  assert.equal(
    temurinRuntimeRootOf('/home/me/.dsh/dshIDE/runtimes/'),
    `/home/me/.dsh/dshIDE/runtimes/jdk/${TEMURIN_JDK_PIN.version}`,
  )
})

test('configurationRuntimesOf：Java 8 用 JavaSE-1.8，默认项只标一个，版本未知跳过', () => {
  const out = configurationRuntimesOf(
    [
      { path: '/jdk8', major: 8 },
      { path: '/jdk21', major: 21, version: '21.0.13.1+2' },
      { path: '/unknown' },
    ],
    '/jdk21',
  )
  assert.deepEqual(out, [
    { name: 'JavaSE-1.8', path: '/jdk8' },
    { name: 'JavaSE-21', path: '/jdk21', default: true },
  ])
  // 只有一个 JDK 时它就是 default（自动 / 手动两种模式都只下发这一份）。
  assert.deepEqual(configurationRuntimesOf([{ path: '/only', major: 17 }], '/only'), [
    { name: 'JavaSE-17', path: '/only', default: true },
  ])
})
