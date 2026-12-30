/**
 * ★ 契约依赖方向守卫（ADR-0018 第 7 条）：新的共享契约模块与核心新模块，只能向下
 * 依赖通用能力，不许反向依赖具体插件。
 *
 * 具体判据：
 * W7 之后 v1 的 `shared/src/language-service.ts` 与 `runs/src/{build,toolchain}` 已删除；
 * 守卫对象替换为 v2 契约与新的 runs 领域层：
 * 1. `shared/src/{build-tool,toolchain,diagnostics,run-anchor,launch,run-failure,debug}.ts`
 *    与 `shared/src/language-v2/**` 是**纯契约**：只允许相对路径 import（连 `node:` 与
 *    `@deepseek-ai/*` 都不行），保证能被客户端半、纯函数测试、其它运行环境复用；
 * 2. 核心新模块 `runs/src/domain/**` 只允许依赖：相对路径、`node:*`、平台包
 *    （`@deepseek-ai/*`）、共享契约包（`@zhangzhian/dsh-ide-shared/*`）。**不许**
 *    import 任何具体语言/构建工具插件包——那会让核心重新绑死在某个实现上。
 *
 * 怎么证明它会红：在 `shared/src/diagnostics.ts` 加一句 `import 'node:crypto'`，
 * 或在 `runs/src/domain/` 下任一文件 import `@zhangzhian/dsh-ide-lang-java`，
 * 这条测试立刻失败。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 新共享契约模块：只许相对依赖（含 v2 冻结契约全部纯类型/常量模块）。 */
const SHARED_CONTRACTS = [
  'packages/base/dsh-ide-shared/src/build-tool.ts',
  'packages/base/dsh-ide-shared/src/toolchain.ts',
  // 跨 bundle 的设置页签深链事件（常量 + detail 类型）。
  'packages/base/dsh-ide-shared/src/settings-tab.ts',
  // W7：诊断 DTO/归一从 v1 language.ts 拆出的领域模块。
  'packages/base/dsh-ide-shared/src/diagnostics.ts',
  'packages/base/dsh-ide-shared/src/run-anchor.ts',
  'packages/base/dsh-ide-shared/src/launch.ts',
  'packages/base/dsh-ide-shared/src/run-failure.ts',
  'packages/base/dsh-ide-shared/src/debug.ts',
  ...walkTs('packages/base/dsh-ide-shared/src/language-v2'),
]

/** 核心新模块允许的裸包前缀；其余 `@zhangzhian/*` 一律视为具体插件。 */
const RUNS_ALLOWED_BARE = [/^node:/, /^@deepseek-ai\//, /^@zhangzhian\/dsh-ide-shared(\/|$)/]

/**
 * 递归收集目录下的 `.ts` 源文件；目录不存在时返回空数组。
 * @param relativeDir - 仓库相对目录（`/` 分隔）。
 * @returns 仓库相对文件路径列表。
 */
function walkTs(relativeDir) {
  const absolute = join(ROOT, relativeDir)
  if (!existsSync(absolute)) return []
  const files = []
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const child = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) files.push(...walkTs(child))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) files.push(child)
  }
  return files.sort()
}

/** 核心新模块：W7 后的 runs 领域层（run domain / anchor / v2 gateway）。 */
const RUNS_MODULES = walkTs('packages/base/dsh-ide-runs/src/domain')

/**
 * 抠出源码里的模块说明符（`from '…'` 与动态 `import('…')`）。
 * @param text - 源码文本。
 * @returns 说明符列表。
 */
function specifiersOf(text) {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)]
    .map((match) => match[1])
    .filter((specifier) => !specifier.includes('${'))
}

/**
 * 判定一个说明符是否违反「只许相对依赖」。
 * @param specifier - 模块说明符。
 * @returns 是否违规。
 */
function violatesPureContract(specifier) {
  return !(specifier.startsWith('./') || specifier.startsWith('../'))
}

/**
 * 判定一个说明符是否违反核心新模块的依赖白名单。
 * @param specifier - 模块说明符。
 * @returns 是否违规。
 */
function violatesRunsWhitelist(specifier) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) return false
  return !RUNS_ALLOWED_BARE.some((pattern) => pattern.test(specifier))
}

test('★ 判定器本身能抓到违规（防守卫空转）', () => {
  assert.equal(violatesPureContract('node:crypto'), true)
  assert.equal(violatesPureContract('@zhangzhian/dsh-ide-shared/language-v2'), true)
  assert.equal(violatesPureContract('./environment.js'), false)
  assert.equal(violatesRunsWhitelist('@zhangzhian/dsh-ide-lang-java'), true)
  assert.equal(violatesRunsWhitelist('@zhangzhian/dsh-ide-build-maven'), true)
  assert.equal(violatesRunsWhitelist('@zhangzhian/dsh-ide-shared/language-v2'), false)
  assert.equal(violatesRunsWhitelist('@deepseek-ai/cordis'), false)
  assert.equal(violatesRunsWhitelist('node:fs'), false)
})

test('★ 说明符解析器不是空转', () => {
  assert.deepEqual(specifiersOf("import type { A } from './a.js'\nconst b = await import('node:fs')"), [
    './a.js',
    'node:fs',
  ])
})

test('★ 共享契约模块只允许相对依赖', () => {
  const offenders = []
  for (const file of SHARED_CONTRACTS) {
    for (const specifier of specifiersOf(readFileSync(join(ROOT, file), 'utf8'))) {
      if (violatesPureContract(specifier)) offenders.push(`${file}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [], `纯契约模块出现了非相对依赖：\n${offenders.join('\n')}`)
})

test('★ 核心新模块不依赖具体语言/构建工具插件包', () => {
  assert.ok(RUNS_MODULES.length >= 5, `核心新模块太少：${RUNS_MODULES.length}`)
  const offenders = []
  for (const file of RUNS_MODULES) {
    for (const specifier of specifiersOf(readFileSync(join(ROOT, file), 'utf8'))) {
      if (violatesRunsWhitelist(specifier)) offenders.push(`${file}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [], `核心新模块依赖了具体插件：\n${offenders.join('\n')}`)
})
