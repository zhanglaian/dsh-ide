#!/usr/bin/env node
/**
 * **生成「每门语言需要什么产物」表**（authoring 文档的生成块；票 08 收口）。
 *
 * 表**不手写**：手写的表在下一件产物 / 换 pin 之后就会静默漂（文档说装 JDK 21，
 * 代码已经装 21.0.13.1+2）。这里从**构建产物里的真实注册定义**（四个内置适配器的
 * `definition().artifacts`）渲染 markdown 块，`test/authoring-docs.test.mjs` 重新
 * 生成并逐字对比；漂了就红。
 *
 * 渲染规则只认声明本身（不读适配器源码、不调 `resolveServer`）：
 * - 服务 / 产物名、role、auto.kind、`minVersion`、`requiredForStartup` 来自声明；
 * - managed 产物的 pin：package 档 = manager + 精确版本 + 根包 sha256；artifact 档 =
 *   候选（固定 `linux` / `x64` 探测以保证跨机器确定性）的版本 / 归档格式 / sha256；
 * - 体积来自 pin 元数据（`sizeBytes`；没有就不编数字）。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/language-service-artifacts.mjs            # 打印生成的表格块（stdout）
 * node scripts/language-service-artifacts.mjs --write    # 写回中英 authoring 文档的生成块
 * node scripts/language-service-artifacts.mjs --check    # 对账：文档与声明不一致时退出 1
 * ```
 *
 * 前置：各包已构建（`pnpm build`）；只读各包的 `lib/` 构建产物，不写构建产物。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 仓库根（`scripts/` 的上一级）。 */
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 文档里的生成块标记（缺标记 = 文档被改坏，对账直接报错）。 */
export const TABLE_BEGIN = '<!-- BEGIN GENERATED: language-service-artifacts (scripts/language-service-artifacts.mjs) -->'
export const TABLE_END = '<!-- END GENERATED: language-service-artifacts -->'

/** 两篇 authoring 文档（locale → 仓库相对路径）。 */
export const ARTIFACT_DOCS = Object.freeze({
  zh: 'docs/language-plugins/authoring.md',
  en: 'docs/language-plugins/authoring.en.md',
})

/**
 * 四个内置适配器的定义入口（构建产物；与标准守卫同一份名单）。
 *
 * 顺序 = 文档里的服务顺序（Java → TypeScript → Vue → Python，与 spec §6 一致）。
 */
const ADAPTERS = [
  ['packages/languages/dsh-ide-lang-java/lib/language-service/host.js', 'JavaLanguageServiceHost'],
  ['packages/languages/dsh-ide-lang-typescript/lib/language-service/definition.js', 'TypeScriptLanguageServiceHost'],
  ['packages/languages/dsh-ide-lang-vue/lib/language-service/definition.js', 'VueLanguageServiceHost'],
  ['packages/languages/dsh-ide-lang-python/lib/language-service/definition.js', 'PythonLanguageServiceHost'],
]

/**
 * 候选探测的固定平台（表必须跨机器逐字一致；artifact 候选可能按平台/架构变）。
 *
 * `linux` / `x64` 是三平台里都有归档的一档；表只用来展示「装的是哪个版本」，
 * 真实安装时核心按当前平台探测。
 */
const PROBE = Object.freeze({ root: '', env: {}, platform: 'linux', arch: 'x64' })

/** 仓库内构建产物的 `file://` URL（动态 import 用）。 */
function built(relative) {
  return pathToFileURL(join(ROOT, relative)).href
}

/** 按 locale 取一段文案（表格的标题 / 单位；行值保持语言中立）。 */
function textOf(locale, zh, en) {
  return locale === 'zh' ? zh : en
}

/** 共享体积格式化器的构建产物（与 UI 用同一实现，见 shared `languageServiceSizeLabelOf`）。 */
const SHARED_SIZE_FORMATTER_PATH = 'packages/base/dsh-ide-shared/lib/language-service.js'

/** 懒加载的共享模块（--check 之外的工具子命令 / 结构测试不需要先构建）。 */
let sharedFormatters

/**
 * 取共享的体积格式化函数（唯一实现；不知道体积时返回 undefined，由调用方画 `—`）。
 * @returns shared 的 `languageServiceSizeLabelOf`。
 */
async function sharedSizeFormatterOf() {
  if (sharedFormatters !== undefined) return sharedFormatters
  if (!existsSync(join(ROOT, SHARED_SIZE_FORMATTER_PATH))) {
    throw new Error(`${SHARED_SIZE_FORMATTER_PATH} is missing; run \`pnpm build\` first`)
  }
  sharedFormatters = await import(built(SHARED_SIZE_FORMATTER_PATH))
  return sharedFormatters
}

/**
 * 体积的表格显示（十进制 MB / KB；不知道就不编数字）。
 *
 * 格式化本身走 shared 的 `languageServiceSizeLabelOf`（与配置页同一实现），
 * 这里只负责把 `undefined` 画成表格占位符 `—`。
 * @param bytes - 字节数（没有时 undefined）。
 * @param formatSize - shared 的格式化函数。
 * @returns `207.9 MB` 这类字符串；未知时 `—`。
 */
function sizeLabelOf(bytes, formatSize) {
  return formatSize(bytes) ?? '—'
}

/** sha256 的短显示（12 位 + 省略号；完整哈希在声明里）。 */
function shortShaOf(sha) {
  return typeof sha === 'string' && sha.length > 12 ? `${sha.slice(0, 12)}…` : String(sha ?? '—')
}

/**
 * 一件 managed 产物的 pin 事实（与渲染 / locale 无关）。
 * @param plan - 安装计划。
 * @returns pin 事实（package 档带 manager/package/version/sha；artifact 档带 version/archive/sha）。
 */
async function managedPinOf(plan) {
  if (plan.kind === 'package') {
    return {
      kind: 'package',
      manager: plan.manager,
      package: plan.package,
      version: plan.version,
      verification: plan.verification,
      sha256: plan.verification === 'root-sha256' ? plan.integrity?.sha256 : undefined,
      sizeBytes: plan.sizeBytes,
    }
  }
  if (plan.kind === 'artifact') {
    const candidates = await plan.candidates(PROBE)
    const first = candidates[0]
    return {
      kind: 'artifact',
      version: first?.version,
      archive: first?.archive,
      sha256: first?.sha256,
      sizeBytes: first?.sizeBytes,
    }
  }
  return { kind: 'unknown' }
}

/**
 * 从四个内置适配器的真实声明派生表格行（不渲染、不读文档）。
 * @returns 每件产物一行（服务顺序 = {@link ADAPTERS}；产物顺序 = 声明顺序）。
 */
export async function artifactTableRows() {
  const rows = []
  for (const [file, exportName] of ADAPTERS) {
    if (!existsSync(join(ROOT, file))) throw new Error(`${file} is missing; run \`pnpm build\` first`)
    const module = await import(built(file))
    const Host = module[exportName]
    if (typeof Host !== 'function') throw new Error(`${file} should export ${exportName}`)
    const definition = new Host().definition()
    if (!Array.isArray(definition.artifacts) || definition.artifacts.length === 0) {
      throw new Error(`language service "${definition.id}" declares no artifacts; run pnpm build and check the adapter`)
    }
    for (const artifact of definition.artifacts) {
      const auto = artifact.auto
      rows.push({
        serviceId: definition.id,
        serviceLabel: definition.label,
        artifactId: artifact.id,
        artifactLabel: artifact.label,
        role: artifact.role,
        autoKind: auto?.kind,
        minVersion: artifact.minVersion,
        requiredForStartup: artifact.requiredForStartup !== false,
        ...(auto?.kind === 'managed' ? { pin: await managedPinOf(auto.install) } : {}),
      })
    }
  }
  if (rows.length === 0) throw new Error('no artifacts found in the built-in adapters; is the build stale?')
  return rows
}

/**
 * 一行 → 一个 markdown 表格行（locale 决定措辞与标点）。
 * @param row - {@link artifactTableRows} 的一行。
 * @param locale - `zh` / `en`。
 * @param formatSize - 共享体积格式化函数。
 * @returns markdown 行。
 */
function rowTextOf(row, locale, formatSize) {
  const dash = '—'
  const pin = row.pin
  let pinCell = dash
  if (pin?.kind === 'package') {
    pinCell =
      locale === 'zh'
        ? `${pin.manager} \`${pin.package}@${pin.version}\`（${pin.verification} \`${shortShaOf(pin.sha256)}\`）`
        : `${pin.manager} \`${pin.package}@${pin.version}\` (${pin.verification} \`${shortShaOf(pin.sha256)}\`)`
  } else if (pin?.kind === 'artifact') {
    pinCell =
      locale === 'zh'
        ? `\`${pin.version}\`（${pin.archive}，sha256 \`${shortShaOf(pin.sha256)}\`）`
        : `\`${pin.version}\` (${pin.archive}, sha256 \`${shortShaOf(pin.sha256)}\`)`
  }
  const serviceCell =
    locale === 'zh' ? `${row.serviceLabel}（\`${row.serviceId}\`）` : `${row.serviceLabel} (\`${row.serviceId}\`)`
  const role = row.role
  const auto = row.autoKind === 'discover' ? 'discover' : row.autoKind === 'managed' ? 'managed' : '—'
  const minVersion = row.minVersion === undefined ? dash : `\`${row.minVersion}\``
  const blocks = row.requiredForStartup ? textOf(locale, '是', 'yes') : textOf(locale, '否', 'no')
  return `| ${serviceCell} | \`${row.artifactId}\` · ${row.artifactLabel} | ${role} | ${auto} | ${pinCell} | ${sizeLabelOf(pin?.sizeBytes, formatSize)} | ${minVersion} | ${blocks} |`
}

/**
 * 渲染完整生成块（含标记与生成说明；不读文档）。
 * @param locale - `zh` / `en`。
 * @returns markdown 文本（首尾是 {@link TABLE_BEGIN} / {@link TABLE_END}）。
 */
export async function generatedArtifactsBlock(locale = 'zh') {
  const rows = await artifactTableRows()
  const formatSize = (await sharedSizeFormatterOf()).languageServiceSizeLabelOf
  const header = textOf(
    locale,
    '| 服务 | 产物 | 角色 | 自动模式 | 版本 / pin | 体积 | 最低版本（仅提示） | 缺失阻断启动 |',
    '| Service | Artifact | Role | Auto mode | Version / pin | Size | minVersion (hint only) | Blocks startup |',
  )
  const divider = '|---|---|---|---|---|---|---|---|'
  const note = textOf(
    locale,
    '<!-- 本表由 scripts/language-service-artifacts.mjs 从构建产物里的产物声明生成；勿手改，跑 `--write` 重新生成。\n' +
      `     自动模式 = managed：核心按 pin 装进 ~/.dsh/dshIDE/；discover：无法托管、从项目/机器发现（缺失不阻断）。 -->`,
    '<!-- Generated by scripts/language-service-artifacts.mjs from the built-in artifact declarations; do not edit.\n' +
      `     Auto mode: managed = the core installs the pinned copy under ~/.dsh/dshIDE/; discover = cannot be managed, found in the project/machine (missing never blocks). -->`,
  )
  return [TABLE_BEGIN, note, header, divider, ...rows.map((row) => rowTextOf(row, locale, formatSize)), TABLE_END].join('\n')
}

/**
 * 从一篇文档里抠出生成块（含标记）。
 * @param markdown - 文档文本。
 * @returns 生成块文本（原样）。
 * @throws 标记缺失 / 顺序颠倒 / 重复时抛错（文档被改坏的失败方式要可读）。
 */
export function generatedBlockOf(markdown) {
  const begin = markdown.indexOf(TABLE_BEGIN)
  const end = markdown.indexOf(TABLE_END)
  if (begin < 0) throw new Error(`missing generated-table marker: ${TABLE_BEGIN}`)
  if (end < 0) throw new Error(`missing generated-table end marker: ${TABLE_END}`)
  if (end < begin) throw new Error('generated-table end marker appears before the begin marker')
  if (markdown.indexOf(TABLE_BEGIN, begin + 1) >= 0) throw new Error('generated-table begin marker appears twice')
  return markdown.slice(begin, end + TABLE_END.length)
}

/**
 * 用新块替换文档里的旧块（找不到标记时追加到文末会掩盖错误 —— 这里直接抛）。
 * @param markdown - 文档文本。
 * @param block - 新生成块。
 * @returns 替换后的文档。
 */
export function replaceGeneratedBlock(markdown, block) {
  const previous = generatedBlockOf(markdown)
  return markdown.replace(previous, block)
}

/**
 * 文档生成块的对账问题（空数组 = 一致）。
 * @param entries - `{locale, file, markdown}` 列表。
 * @returns 问题的人话列表。
 */
export async function generatedTableProblemsOf(entries) {
  const problems = []
  for (const { locale, file, markdown } of entries) {
    let expected
    try {
      expected = await generatedArtifactsBlock(locale)
    } catch (cause) {
      problems.push(`${file}: cannot render the generated table (build missing?): ${cause instanceof Error ? cause.message : String(cause)}`)
      continue
    }
    let actual
    try {
      actual = generatedBlockOf(markdown)
    } catch (cause) {
      problems.push(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`)
      continue
    }
    if (actual.trim() !== expected.trim()) {
      problems.push(`${file}: the generated artifact table is stale; run \`node scripts/language-service-artifacts.mjs --write\``)
    }
  }
  return problems
}

/** 读两篇文档（仓库相对路径 → 文本）。 */
function readDocs() {
  const docs = {}
  for (const [locale, file] of Object.entries(ARTIFACT_DOCS)) {
    docs[locale] = { file, markdown: readFileSync(join(ROOT, file), 'utf8') }
  }
  return docs
}

/** `--write`：把生成块写回两篇文档（幂等）。 @returns 是否改了文件。 */
export async function writeArtifactsDocs() {
  let changed = false
  for (const [locale, file] of Object.entries(ARTIFACT_DOCS)) {
    const markdown = readFileSync(join(ROOT, file), 'utf8')
    const next = replaceGeneratedBlock(markdown, await generatedArtifactsBlock(locale))
    if (next !== markdown) {
      writeFileSync(join(ROOT, file), next)
      changed = true
      process.stdout.write(`language-services-artifacts: wrote ${file}\n`)
    } else {
      process.stdout.write(`language-services-artifacts: ${file} already up to date\n`)
    }
  }
  return changed
}

/** `--check`：对账两篇文档。 @returns 问题列表（空 = 通过）。 */
export async function checkArtifactsDocs() {
  const docs = readDocs()
  return generatedTableProblemsOf(Object.entries(docs).map(([locale, doc]) => ({ locale, ...doc })))
}

/** CLI 入口。 */
async function main() {
  const args = process.argv.slice(2)
  const unknown = args.filter((arg) => !['--write', '--check', '--help', '-h'].includes(arg))
  if (unknown.length > 0) {
    console.error(`✖ unknown argument(s): ${unknown.join(', ')}`)
    process.exit(2)
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      'usage: node scripts/language-service-artifacts.mjs [--write | --check]\n' +
        '  (no flag)  print the generated markdown block\n' +
        '  --write    regenerate the block in docs/language-plugins/authoring.md and authoring.en.md\n' +
        '  --check    verify both docs match the artifact declarations (exit 1 when stale)\n',
    )
    return
  }
  if (args.includes('--write')) {
    await writeArtifactsDocs()
    return
  }
  if (args.includes('--check')) {
    const problems = await checkArtifactsDocs()
    if (problems.length > 0) {
      console.error(`✖ language-service artifact table is out of date:\n${problems.map((item) => `  - ${item}`).join('\n')}`)
      process.exit(1)
    }
    process.stdout.write('✔ language-service artifact table matches the built-in declarations\n')
    return
  }
  process.stdout.write(`${await generatedArtifactsBlock('zh')}\n`)
}

// 只有直接执行时才跑 CLI（测试 import 本模块拿纯函数）。
if (process.argv[1] !== undefined && pathToFileURL(fileURLToPath(import.meta.url)).href === pathToFileURL(process.argv[1]).href) {
  await main().catch((cause) => {
    console.error(`✖ language-services-artifacts failed: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`)
    process.exit(1)
  })
}
