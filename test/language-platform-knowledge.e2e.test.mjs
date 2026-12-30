/**
 * W6 真实 DSH Agent 工具面冒烟（语言平台知识查询）。
 *
 * 目标：不用 mock 内核内部，直接在真实 DSH 运行时模块（`@deepseek-ai/cordis`
 * 的 `Context` + `@deepseek-ai/dsh-tools` 的 `ToolsService` + native tool registry）
 * 上装载**本仓库编译后的** `@zhangzhian/dsh-ide-languages` 宿主入口插件与 Python
 * 语言包 v2 注册，再经 `ctx.tools.execute` 真实分发 `language_knowledge_query`：
 *
 * - docs：`languageId: 'python', query: 'pdb'` → 带 `providerId` / `source.url` 的条目；
 * - context：真实临时工作区（cwd）与真实 `WorkspaceReadPort` → 带 `source:{kind:'file'}`
 *   与 0-based 范围的条目；`../` 越界静默返回空；
 * - 无 provider（尚未注册 Python v2）时返回 `ok:true` 空结果；非法参数 / 未知工具由
 *   DSH 真实工具流水线拒绝；
 * - 语言包不会因安装/注册自动获得其它 Agent 工具：工具表中只有只读的
 *   `language_knowledge_query`、7 个 `ide_*` 语言工具与 5 个 `ide_build_*` 构建工具；`network` 未在 Python manifest 声明，不会出现在权限端口；
 * - 查询全程不写工作区 / 不写 `DSH_HOME`；插件卸载后工具从 `ctx.tools` 回收。
 *
 * 隔离与门控：
 * - 子进程使用临时 `cwd`、临时 `HOME`、临时 `DSH_HOME` 与最小环境变量，不读取用户私有
 *   profile、不加载任何模型凭据，也不调用 LLM/网络；不需要 API key。
 * - 真实 DSH 运行时模块通过 `DSH_RUNTIME_MODULES` / `DSH_RUNTIME_ROOT` /
 *   `DSH_INSTALL` 或 `~/.dsh-remote/runtime/*\/node_modules` 自动发现；缺失时 skip
 *   并说明（`DSH_REAL_AGENT=1` 可显式要求本次运行，但仍按题目约定在缺运行时 skip）。
 * - 仓库包未 build（`lib/` 缺失）时 skip 并说明。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 发现真实 DSH 运行时模块根目录（含 `@deepseek-ai/{cordis,dsh-tools,dsh-tool-registry-native}`）。 */
function findRuntimeModules() {
  const candidates = []
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim() !== '') candidates.push(resolve(dir.trim()))
  }
  add(process.env.DSH_RUNTIME_MODULES)
  if (process.env.DSH_RUNTIME_ROOT !== undefined) {
    add(process.env.DSH_RUNTIME_ROOT)
    add(join(process.env.DSH_RUNTIME_ROOT, 'node_modules'))
  }
  if (process.env.DSH_INSTALL !== undefined) add(join(process.env.DSH_INSTALL, 'node_modules'))
  const remoteRuntime = join(homedir(), '.dsh-remote', 'runtime')
  if (existsSync(remoteRuntime)) {
    let entries = []
    try {
      entries = readdirSync(remoteRuntime, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse()
    } catch {
      entries = []
    }
    for (const entry of entries) add(join(remoteRuntime, entry, 'node_modules'))
  }
  for (const dir of [...new Set(candidates)]) {
    const ok =
      existsSync(join(dir, '@deepseek-ai', 'cordis', 'lib', 'index.js')) &&
      existsSync(join(dir, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')) &&
      existsSync(join(dir, '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js'))
    if (ok) return dir
  }
  return undefined
}

const runtimeModules = findRuntimeModules()
const missingBuilds = []
for (const relative of [
  'packages/base/dsh-ide-languages/lib/index.js',
  'packages/languages/dsh-ide-lang-python/lib/v2/register.js',
]) {
  if (!existsSync(join(ROOT, relative))) missingBuilds.push(relative)
}

let skip
if (process.env.DSH_REAL_AGENT === '0' || process.env.DSH_REAL_AGENT === 'off') {
  skip = 'DSH_REAL_AGENT=0：显式跳过真实 DSH 冒烟'
} else if (missingBuilds.length > 0) {
  skip = `仓库包未 build（缺 ${missingBuilds.join(', ')}）；先由 lead/构建流程生成 lib/ 后重跑`
} else if (runtimeModules === undefined) {
  skip = '未发现真实 DSH 运行时（@deepseek-ai/cordis + dsh-tools + dsh-tool-registry-native）；设置 DSH_RUNTIME_MODULES 指向 DSH 安装的 node_modules 后重跑'
}

const CHILD_SCRIPT = [
  "import assert from 'node:assert/strict'",
  "import { readdirSync, readFileSync } from 'node:fs'",
  "import { join } from 'node:path'",
  "import { pathToFileURL } from 'node:url'",
  'const repo = process.env.W6_REPO',
  'const runtimeModules = process.env.W6_RUNTIME_MODULES',
  'const workspace = process.env.W6_WORKSPACE',
  'const workspace2 = process.env.W6_WORKSPACE2',
  'const isolatedHome = process.env.W6_HOME',
  'const isolatedDshHome = process.env.W6_DSH_HOME',
  'const runtimeModuleUrl = (relative) => pathToFileURL(join(runtimeModules, relative)).href',
  "const { Context } = await import(runtimeModuleUrl('@deepseek-ai/cordis/lib/index.js'))",
  "const { ToolsService } = await import(runtimeModuleUrl('@deepseek-ai/dsh-tools/lib/index.js'))",
  "const nativeRegistry = await import(runtimeModuleUrl('@deepseek-ai/dsh-tool-registry-native/lib/index.js'))",
  "const ideLanguages = await import(pathToFileURL(join(repo, 'packages/base/dsh-ide-languages/lib/index.js')).href)",
  "const { registerPythonV2 } = await import(pathToFileURL(join(repo, 'packages/languages/dsh-ide-lang-python/lib/v2/register.js')).href)",
  'assert.equal(process.cwd(), workspace, "child cwd must be the isolated workspace")',
  'assert.equal(process.env.DSH_HOME, isolatedDshHome, "DSH_HOME must be isolated in the child")',
  'const sourceBefore = readFileSync(join(workspace, "src", "app.py"), "utf8")',
  'const workspaceBefore = JSON.stringify([readdirSync(workspace).sort(), readdirSync(join(workspace, "src")).sort()])',
  'const source2Before = readFileSync(join(workspace2, "src", "app.py"), "utf8")',
  'const workspace2Before = JSON.stringify([readdirSync(workspace2).sort(), readdirSync(join(workspace2, "src")).sort()])',
  'const homeBefore = JSON.stringify(readdirSync(isolatedHome).sort())',
  'const ctx = new Context()',
  'ctx.provide("systemPrompt", {',
  '  tools(provider) { return () => {} },',
  '  section() { return () => {} },',
  '  getSectionOrder() { return 0 },',
  '})',
  'await ctx.plugin(ToolsService)',
  'await ctx.plugin(nativeRegistry)',
  'const ideFiber = await ctx.plugin(ideLanguages)',
  'const platform = ctx.get("devtoolsLanguagePlatform")',
  'const knowledge = ctx.get("devtoolsKnowledge")',
  'assert.ok(platform, "devtoolsLanguagePlatform should be provided")',
  'assert.ok(knowledge, "devtoolsKnowledge should be provided")',
  'await new Promise((resolve) => setTimeout(resolve, 20))',
  'const agent = { id: "w6-real-agent", session: { header: { id: "w6-session", cwd: workspace } } }',
  'const signal = new AbortController().signal',
  'async function dispatch(callId, name, args, targetAgent = agent) {',
  '  const batch = await ctx.tools.execute({',
  '    calls: [{ type: "tool-call", id: callId, name, arguments: JSON.stringify(args) }],',
  '    signal,',
  '    agent: targetAgent,',
  '  })',
  '  return batch.results[0].result',
  '}',
  'const ALL_LANGUAGE_TOOLS = ["ide_build_cancel", "ide_build_classpath", "ide_build_compile", "ide_build_modules", "ide_build_status", "ide_code_actions", "ide_definition", "ide_diagnostics", "ide_document_symbols", "ide_language_service_action", "ide_language_services", "ide_references", "language_knowledge_query"]',
  'assert.deepEqual(ctx.tools.getAll().map((tool) => tool.name).sort(), ALL_LANGUAGE_TOOLS)',
  'const tool = ctx.tools.get("language_knowledge_query")',
  'assert.equal(tool.name, "language_knowledge_query")',
  'assert.equal(tool.isConcurrencySafe({}), true)',
  'assert.match(tool.description, /read-only/i)',
  'assert.match(tool.description, /reference data/i)',
  '// 未注册任何语言 provider：空解析为 ok 空结果（安静降级，不抛）',
  'const beforeProvider = await dispatch("call-pre", "language_knowledge_query", { kind: "docs", languageId: "python", query: "pre-registration" })',
  'assert.equal(beforeProvider.isError, false)',
  'assert.deepEqual(beforeProvider.value, { ok: true, entries: [], providers: [], issues: [] })',
  'const registration = registerPythonV2(platform)',
  'assert.equal(platform.reconcile("python").ok, true, JSON.stringify(platform.reconcile("python").issues))',
  'assert.deepEqual(ctx.tools.getAll().map((entry) => entry.name).sort(), ALL_LANGUAGE_TOOLS)',
  'const knowledgePorts = platform.portsFor("python#knowledge")',
  'assert.equal(typeof knowledgePorts.workspace?.readFile, "function")',
  'assert.equal("network" in knowledgePorts, false)',
  'const docsResult = await dispatch("call-docs", "language_knowledge_query", { kind: "docs", languageId: "python", query: "pdb" })',
  'assert.equal(docsResult.isError, false, JSON.stringify(docsResult.error))',
  'const docs = docsResult.value',
  'assert.deepEqual(Object.keys(docs).sort(), ["entries", "issues", "ok", "providers"])',
  'assert.equal(docs.ok, true)',
  'assert.deepEqual(docs.issues, [])',
  'assert.deepEqual(docs.providers, ["python#knowledge"])',
  'assert.equal(docs.entries.length, 1)',
  'const docEntry = docs.entries[0]',
  'assert.equal(docEntry.providerId, "python#knowledge")',
  'assert.equal(docEntry.title, "pdb —— Python 调试器")',
  'assert.deepEqual(docEntry.source, { kind: "external", url: "https://docs.python.org/3/library/pdb.html" })',
  'assert.equal(typeof docEntry.timestamp, "string")',
  'assert.equal(new Date(docEntry.timestamp).toISOString(), docEntry.timestamp)',
  'assert.match(docsResult.content[0].text, /"providerId": "python#knowledge"/)',
  'assert.deepEqual(JSON.parse(docsResult.content[0].text), docs)',
  'const contextResult = await dispatch("call-context", "language_knowledge_query", { kind: "context", languageId: "python", uri: "src/app.py", line: 9, character: 4 })',
  'assert.equal(contextResult.isError, false, JSON.stringify(contextResult.error))',
  'const contextValue = contextResult.value',
  'assert.equal(contextValue.ok, true)',
  'assert.deepEqual(contextValue.providers, ["python#knowledge"])',
  'assert.deepEqual(contextValue.issues, [])',
  'assert.deepEqual(contextValue.entries.map((entry) => entry.title), ["def greet", "module docstring", "class Greeter", "async def main"])',
  'const greet = contextValue.entries[0]',
  'assert.equal(greet.providerId, "python#knowledge")',
  'assert.deepEqual(greet.source, { kind: "file", uri: "src/app.py" })',
  'assert.equal(greet.uri, "src/app.py")',
  'assert.equal(greet.kind, "context")',
  'assert.deepEqual(greet.range, { start: { line: 8, character: 0 }, end: { line: 10, character: 26 } })',
  'const docstring = contextValue.entries[1]',
  'assert.equal(docstring.title, "module docstring")',
  'assert.deepEqual(docstring.range, { start: { line: 0, character: 0 }, end: { line: 4, character: 3 } })',
  '// 多根：同一工具调用按 Agent 会话 cwd 读取第二个工作区的同名 URI（内容互不串）',
  'const agent2 = { id: "w6-real-agent-2", session: { header: { id: "w6-session-2", cwd: workspace2 } } }',
  'const contextResult2 = await dispatch("call-context-2", "language_knowledge_query", { kind: "context", languageId: "python", uri: "src/app.py" }, agent2)',
  'assert.equal(contextResult2.isError, false, JSON.stringify(contextResult2.error))',
  'const contextValue2 = contextResult2.value',
  'assert.equal(contextValue2.ok, true)',
  'assert.deepEqual(contextValue2.issues, [])',
  'assert.deepEqual(contextValue2.entries.map((entry) => entry.title), ["module docstring", "def second_only"])',
  'assert.equal(contextValue2.entries[0].content, "Second workspace module.")',
  'assert.ok(contextValue2.entries.every((entry) => entry.source.kind === "file" && entry.source.uri === "src/app.py"))',
  'assert.ok(!contextValue2.entries.some((entry) => entry.title === "def greet"))',
  '// 越界 uri 与未知语言：安静空结果，不读工作区外文件',
  'const escapeResult = await dispatch("call-escape", "language_knowledge_query", { kind: "context", languageId: "python", uri: "../secret.py" })',
  'assert.equal(escapeResult.isError, false)',
  'assert.deepEqual(escapeResult.value.entries, [])',
  'const unknownLanguage = await dispatch("call-unknown-language", "language_knowledge_query", { kind: "docs", languageId: "no-such-language" })',
  'assert.equal(unknownLanguage.isError, false)',
  'assert.deepEqual(unknownLanguage.value, { ok: true, entries: [], providers: [], issues: [] })',
  '// 真实工具流水线校验参数与未知工具',
  'const invalid = await dispatch("call-invalid", "language_knowledge_query", { kind: "bogus" })',
  'assert.equal(invalid.isError, true)',
  'assert.equal(invalid.error.info.code, "INVALID_ARGS")',
  'const missingTool = await dispatch("call-missing", "no_such_tool", {})',
  'assert.equal(missingTool.isError, true)',
  'assert.equal(missingTool.error.info.code, "UNKNOWN_TOOL")',
  '// 工具只读：工作区与隔离 DSH_HOME 均未新增 / 改写文件',
  'assert.equal(readFileSync(join(workspace, "src", "app.py"), "utf8"), sourceBefore)',
  'assert.equal(JSON.stringify([readdirSync(workspace).sort(), readdirSync(join(workspace, "src")).sort()]), workspaceBefore)',
  'assert.equal(readFileSync(join(workspace2, "src", "app.py"), "utf8"), source2Before)',
  'assert.equal(JSON.stringify([readdirSync(workspace2).sort(), readdirSync(join(workspace2, "src")).sort()]), workspace2Before)',
  'assert.equal(JSON.stringify(readdirSync(isolatedHome).sort()), homeBefore)',
  'registration.dispose()',
  'await ideFiber.dispose()',
  'await new Promise((resolve) => setTimeout(resolve, 20))',
  'assert.deepEqual(ctx.tools.getAll().map((entry) => entry.name), [])',
  'assert.equal(ctx.get("devtoolsKnowledge"), undefined)',
  'console.log("W6_RESULT " + JSON.stringify({',
  '  ok: true,',
  '  dshHome: process.env.DSH_HOME,',
  '  cwd: process.cwd(),',
  '  tools: ALL_LANGUAGE_TOOLS,',
  '  docs: { providerId: docEntry.providerId, source: docEntry.source, title: docEntry.title },',
  '  context: { providerId: greet.providerId, source: greet.source, range: greet.range },',
  '  multiRoot: { titles: contextValue2.entries.map((entry) => entry.title), docstring: contextValue2.entries[0].content },',
  '  homeFiles: readdirSync(isolatedHome).length,',
  '}))',
  'if (typeof ctx.dispose === "function") await ctx.dispose()',
].join('\n')

test(
  'W6 真实 DSH Agent 工具面：真实 Cordis + ToolsService 分发 knowledge 工具（隔离 DSH_HOME）',
  { skip },
  () => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-w6-knowledge-e2e-')))
    try {
      const workspace = join(tempRoot, 'workspace')
      const srcDir = join(workspace, 'src')
      const workspace2 = join(tempRoot, 'workspace2')
      const srcDir2 = join(workspace2, 'src')
      const isolatedHome = join(tempRoot, 'home')
      const dshHome = join(tempRoot, 'dsh-home')
      mkdirSync(srcDir, { recursive: true })
      mkdirSync(srcDir2, { recursive: true })
      mkdirSync(isolatedHome, { recursive: true })
      mkdirSync(dshHome, { recursive: true })
      const source = [
        '"""Sample module summary.',
        'continues on line two.',
        '',
        'Second paragraph ignored.',
        '"""',
        '',
        'import os',
        '',
        'def greet(name):',
        '    """Say hello."""',
        '    return f"hello {name}"',
        '',
        'class Greeter:',
        '    def hello(self):',
        '        return "hi"',
        '',
        'async def main():',
        '    return 1',
        '',
      ].join('\n')
      writeFileSync(join(srcDir, 'app.py'), source)
      const source2 = [
        '"""Second workspace module."""',
        '',
        'def second_only():',
        '    return 2',
        '',
      ].join('\n')
      writeFileSync(join(srcDir2, 'app.py'), source2)
      // 工作区外的秘密文件：knowledge context 的越界 uri 不得读到它
      writeFileSync(join(tempRoot, 'secret.py'), '"""SECRET"""\n\ndef leak():\n    return 1\n')
      const script = join(tempRoot, 'run.mjs')
      writeFileSync(script, CHILD_SCRIPT)

      // 最小环境：不继承可能存在的用户密钥 / profile 配置，HOME 与 DSH_HOME 都指向临时目录
      const env = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: isolatedHome,
        DSH_HOME: dshHome,
        TMPDIR: tmpdir(),
        LANG: process.env.LANG ?? 'C.UTF-8',
        W6_REPO: ROOT,
        W6_RUNTIME_MODULES: runtimeModules,
        W6_WORKSPACE: workspace,
        W6_WORKSPACE2: workspace2,
        W6_HOME: isolatedHome,
        W6_DSH_HOME: dshHome,
      }
      const result = spawnSync(process.execPath, [script], {
        cwd: workspace,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      })
      assert.equal(
        result.status,
        0,
        `real DSH smoke failed (status=${String(result.status)}, signal=${String(result.signal)})\n` +
          `cwd=${workspace}\nDSH_HOME=${dshHome}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      )
      const line = result.stdout.split('\n').find((item) => item.startsWith('W6_RESULT '))
      assert.ok(line !== undefined, `missing W6_RESULT marker\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
      const summary = JSON.parse(line.slice('W6_RESULT '.length))
      assert.equal(summary.ok, true)
      assert.equal(realpathSync(summary.dshHome), realpathSync(dshHome))
      assert.equal(realpathSync(summary.cwd), realpathSync(workspace))
      assert.deepEqual(summary.tools, [
        'ide_build_cancel',
        'ide_build_classpath',
        'ide_build_compile',
        'ide_build_modules',
        'ide_build_status',
        'ide_code_actions',
        'ide_definition',
        'ide_diagnostics',
        'ide_document_symbols',
        'ide_language_service_action',
        'ide_language_services',
        'ide_references',
        'language_knowledge_query',
      ])
      assert.equal(summary.docs.providerId, 'python#knowledge')
      assert.deepEqual(summary.docs.source, {
        kind: 'external',
        url: 'https://docs.python.org/3/library/pdb.html',
      })
      assert.equal(summary.context.providerId, 'python#knowledge')
      assert.deepEqual(summary.context.source, { kind: 'file', uri: 'src/app.py' })
      assert.deepEqual(summary.context.range, {
        start: { line: 8, character: 0 },
        end: { line: 10, character: 26 },
      })
      assert.deepEqual(summary.multiRoot, {
        titles: ['module docstring', 'def second_only'],
        docstring: 'Second workspace module.',
      })
      assert.equal(summary.homeFiles, 0)
      // 清理前再确认隔离目录未被写入
      assert.deepEqual(readdirSync(dshHome), [])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  },
)
