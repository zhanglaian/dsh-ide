/**
 * ★ **W7 切换守卫**：v2 发布后全仓不得再出现 v1 语言注册面 / 旧端点 / 旧 Java 桥。
 *
 * 这是平台 v2 实施方案 §6.1 第 7 条（「切换守卫」）的可执行版本：
 * 1. shared 的 v1 契约模块与 exports 物理删除；
 * 2. 任何包的源码（去注释）不得引用 v1 注册服务、v1 注册类型、旧 Java 桥或
 *    `languageService*` / `editorLanguages` 端点命名；
 * 3. runs 的 `@Remote` 端点表里不存在 v1 语言 / java* 端点；
 * 4. v2 的唯一入口仍在：feature/workspace-edit/providers/settings 路由，
 *    以及各语言 / 构建 / 运行时包 manifest 与 `devtoolsLanguagePlatform` 接线。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKIP_DIRS = new Set(['node_modules', 'lib', 'dist', '.scratch', '.git', 'coverage'])

function walk(dir, accept) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      out.push(...walk(join(dir, entry.name), accept))
    } else if (accept(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
  return out.sort()
}

function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

function sourceFiles(dir, extensions = /\.tsx?$/u) {
  return walk(dir, (name) => extensions.test(name))
}

// ───────────────────── 1. shared v1 契约物理删除 ─────────────────────

test('★ W7：shared 的 v1 语言契约模块与 exports 已物理删除，领域模块已迁出', () => {
  const shared = join(ROOT, 'packages/base/dsh-ide-shared')
  for (const file of ['language.ts', 'language-service.ts', 'registries.ts', 'language-service-locate.ts']) {
    assert.equal(existsSync(join(shared, 'src', file)), false, `shared/src/${file} 仍存在`)
  }
  const pkg = JSON.parse(readFileSync(join(shared, 'package.json'), 'utf8'))
  for (const subpath of ['./language', './language-service', './registries', './language-service-locate']) {
    assert.equal(Object.hasOwn(pkg.exports, subpath), false, `shared 仍导出 v1 子路径 ${subpath}`)
  }
  assert.ok(pkg.exports['./language-v2'] !== undefined, 'shared 缺少 v2 契约 export ./language-v2')
  assert.ok(pkg.exports['./diagnostics'] !== undefined, 'shared 缺少领域诊断 export ./diagnostics')
  for (const file of ['diagnostics.ts', 'run-anchor.ts', 'debug.ts', 'language-v2/index.ts']) {
    assert.ok(existsSync(join(shared, 'src', file)), `shared 缺少保留的领域/v2 模块 ${file}`)
  }
})

test('★ W7：全仓源码 / 测试不再 import 已删除的 shared v1 子路径', () => {
  const files = [
    ...walk(join(ROOT, 'packages'), (name) => /\.(?:tsx?|mjs)$/u.test(name)),
    ...walk(join(ROOT, 'test'), (name) => /\.mjs$/u.test(name)),
    ...walk(join(ROOT, 'scripts'), (name) => /\.(?:tsx?|mjs)$/u.test(name)),
  ]
  const pattern = /['"]@zhangzhian\/dsh-ide-shared\/(language|language-service|registries|language-service-locate)(?:\/|['"])/u
  const offenders = []
  for (const file of files) {
    if (file.includes('/src/client/') || file.includes('/test/') || file.includes('/client/')) {
      // 客户端 bundle 源码也是源码；不跳过 client（只跳过已构建产物，walk 已排除 client 以外）。
    }
    const code = codeOf(readFileSync(file, 'utf8'))
    if (pattern.test(code)) offenders.push(relative(ROOT, file))
  }
  assert.deepEqual(offenders, [], `仍引用已删除的 shared v1 子路径：\n${offenders.join('\n')}`)
})

// ───────────────────── 2. 全仓无 v1 注册面 / 旧端点 / 旧 Java 桥 ─────────────────────

test('★ W7：包源码（去注释）无 v1 注册面、v1 注册类型、旧端点命名与 Java 兼容桥', () => {
  const files = sourceFiles(join(ROOT, 'packages'))
  assert.ok(files.length > 100, `源码扫描集太小（${files.length}）—— 守卫会空转`)
  const forbidden = [
    ['v1 注册服务/桥', /\bdevtools(?:Languages|Editor|RunContributions|BuildTools|Toolchains|LanguageServices|LanguageServiceSettings|JavaCompat|Java|Jvm)\b/u],
    ['v1 注册类型', /\b(?:LanguageRegistration|LanguageServiceDefinition|LanguageRegistry|LanguageServiceManager)\b/u],
    ['v1 languageService* 端点 / 项目字段命名', /\blanguageService(?:[A-Z]\w*|Facts\b)/u],
    ['v1 语言服务客户端注册面', /\bdevtoolsLanguageService\w*/u],
    ['v1 editorLanguages 端点命名', /\beditorLanguages\b/u],
  ]
  const offenders = []
  for (const file of files) {
    const code = codeOf(readFileSync(file, 'utf8'))
    for (const [label, pattern] of forbidden) {
      const match = code.match(pattern)
      if (match !== null) offenders.push(`${relative(ROOT, file)}: ${label} (${match[0]})`)
    }
  }
  assert.deepEqual(offenders, [], `发现 v1 残留：\n${offenders.join('\n')}`)
})

test('★ W7：v1 语言/构建/工具链/LSP 实现目录与旧 Java 桥已删除；类源码页通过 v2 恢复', () => {
  for (const dir of [
    'packages/base/dsh-ide-runs/src/language',
    'packages/base/dsh-ide-runs/src/language-service',
    'packages/base/dsh-ide-runs/src/build',
    'packages/base/dsh-ide-runs/src/toolchain',
  ]) {
    assert.equal(existsSync(join(ROOT, dir)), false, `${dir} 仍在（v1 实现目录）`)
  }
  for (const file of [
    'packages/base/dsh-ide-files/src/client/editor/java-api.ts',
    'packages/base/dsh-ide-files/src/client/editor/java-navigate.ts',
    'packages/base/dsh-ide-files/src/client/editor/class-navigate.ts',
  ]) {
    assert.equal(existsSync(join(ROOT, file)), false, `${file} 仍在（v1 Java 兼容桥）`)
  }
  // W9：类源码页签通过 v2 文档端点恢复（不再是 old java-api / java-navigate 桥）。
  for (const file of [
    'packages/base/dsh-ide-files/src/client/view/ClassSourceViewer.tsx',
    'packages/base/dsh-ide-files/src/client/documents/jdt.ts',
  ]) {
    assert.equal(existsSync(join(ROOT, file)), true, `${file} 应由 v2 文档端点提供`)
  }
  const classViewer = readFileSync(
    join(ROOT, 'packages/base/dsh-ide-files/src/client/view/ClassSourceViewer.tsx'),
    'utf8',
  )
  assert.match(classViewer, /devtools-languages\/document/u, '类源码页必须走 v2 document 端点')
  const filesEntry = readFileSync(join(ROOT, 'packages/base/dsh-ide-files/src/client/index.tsx'), 'utf8')
  assert.doesNotMatch(filesEntry, /devtoolsJava|devtoolsEditor(?:['"]|\b)/u, 'files 入口仍注入 v1 服务')
  assert.match(filesEntry, /devtoolsEditorLanguages/u, 'files 入口必须接入 v2 编辑器语言注册表')
})

test('★ W7：runs 的 @Remote 端点表没有 v1 languageService* / java* / editorLanguages 端点', () => {
  const service = codeOf(readFileSync(join(ROOT, 'packages/base/dsh-ide-runs/src/service.ts'), 'utf8'))
  const names = [...service.matchAll(/@Remote\b[^\n]*\r?\n\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gu)].map((match) => match[1])
  assert.ok(names.length >= 20, `@Remote 端点扫描太少（${names.length}）—— 正则可能失效`)
  const forbidden = names.filter((name) => /^(?:languageService|editorLanguages|java(?:Status|Sync|Close|Definition|References|Implementation|Declaration|TypeDefinition|Hover|Diagnostics|WorkspaceSymbols|ClassFile))/.test(name))
  assert.deepEqual(forbidden, [], `runs 仍暴露 v1 端点：${forbidden.join(', ')}`)
  for (const kept of ['devPlan', 'debugState', 'launchList', 'globalSettings']) {
    assert.ok(names.includes(kept), `runs 端点表缺少保留端点 ${kept}`)
  }
})

// ───────────────────── 3. v2 唯一入口与各包 v2-only 接线 ─────────────────────

test('★ W7：v2 路由与注册面是唯一语言入口（feature / workspace-edit / providers / settings）', () => {
  const remote = readFileSync(join(ROOT, 'packages/base/dsh-ide-languages/src/host/remote.ts'), 'utf8')
  assert.match(remote, /['"]\/devtools-languages\/feature['"]/u, '缺少 v2 feature 路由')
  assert.match(remote, /['"]\/devtools-languages\/workspace-edit['"]/u, '缺少 v2 workspace-edit 路由')
  const settings = readFileSync(join(ROOT, 'packages/base/dsh-ide-languages/src/host/settings-endpoint.ts'), 'utf8')
  assert.match(settings, /['"]\/devtools-languages\/providers['"]/u, '缺少 v2 providers 路由')
  assert.match(settings, /['"]\/devtools-languages\/settings['"]/u, '缺少 v2 settings 路由')
  const platform = readFileSync(join(ROOT, 'packages/base/dsh-ide-languages/src/index.ts'), 'utf8')
  assert.match(platform, /devtoolsLanguagePlatform/u, 'dsh-ide-languages 入口必须提供 devtoolsLanguagePlatform')
  const clientEntry = readFileSync(join(ROOT, 'packages/base/dsh-ide-languages/src/client/index.ts'), 'utf8')
  assert.match(clientEntry, /devtoolsEditorLanguages/u, 'dsh-ide-languages 客户端入口必须提供 devtoolsEditorLanguages')
})

test('★ W7：全部第一方语言/构建/运行时包走 manifest + devtoolsLanguagePlatform + devtoolsRunDomain', () => {
  const cases = [
    ['packages/languages/dsh-ide-lang-java', ['language-server', 'debug-adapter', 'debug-locator', 'run']],
    ['packages/languages/dsh-ide-lang-python', ['language-server', 'formatter', 'linter', 'test', 'run', 'toolchain', 'debug-adapter', 'debug-locator', 'knowledge']],
    ['packages/languages/dsh-ide-lang-typescript', ['language-server', 'run', 'debug-adapter']],
    ['packages/languages/dsh-ide-lang-vue', ['language-server', 'run', 'debug-adapter']],
    ['packages/builds/dsh-ide-build-gradle', ['build', 'toolchain', 'run']],
    ['packages/builds/dsh-ide-build-maven', ['build', 'toolchain', 'run']],
    ['packages/runtimes/dsh-ide-runtime-node', ['run', 'toolchain']],
  ]
  for (const [dir, requiredRoles] of cases) {
    const absolute = join(ROOT, dir)
    const manifest = JSON.parse(readFileSync(join(absolute, 'dsh-pack.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 1, `${dir} manifest schemaVersion 不是 1`)
    const roles = new Set((manifest.providers ?? []).map((provider) => provider.role))
    for (const role of requiredRoles) assert.ok(roles.has(role), `${dir} manifest 缺少 provider role ${role}`)
    const entry = readFileSync(join(absolute, 'src/index.ts'), 'utf8')
    assert.match(entry, /devtoolsLanguagePlatform/u, `${dir} 入口未接 devtoolsLanguagePlatform`)
    assert.match(entry, /devtoolsRunDomain/u, `${dir} 入口未注册运行域（devtoolsRunDomain）`)
    assert.doesNotMatch(entry, /export const inject\s*=\s*\[[^\]]*(?:devtoolsLanguages|devtoolsRunContributions|devtoolsBuildTools|devtoolsToolchains)/u, `${dir} 静态 inject 仍列 v1 服务`)
  }
})
