/**
 * **真实 jdtls 重构验收（env-gated）**：Extract Variable / Extract Method / Inline。
 *
 * 链路：真实 LanguagePlatform → attachLspEngine → 真实 jdtls 1.54 →
 * `codeActions`（未解析动作带 data）→ codeActions.resolve（`codeAction/resolve`
 * 返回真实 WorkspaceEdit）→ WorkspaceEditGateway 原子应用写盘 → 读取生成源码断言。
 *
 * 跑法（仓库根目录，先编译 languages / lang-java 的 lib）：
 *
 * ```bash
 * DSH_REAL_JDTLS=1 node --test packages/languages/dsh-ide-lang-java/test/real-v2-jdtls-refactor.test.mjs
 * ```
 *
 * 环境变量与 `real-v2-jdtls.test.mjs` 相同：DSH_JDTLS_PATH / DSH_REAL_JAVA_HOME 可选，
 * 默认使用 `~/.dsh/dshIDE/jdtls/1.54.0-202511200503` 与 `~/.dsh/toolchains/jdk-21`。
 * 没有真实 jdtls 时整个测试 skip，不假报 PASS。
 */
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_JDTLS === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const TIMEOUT_MS = Number(process.env.DSH_REAL_JDTLS_TIMEOUT_MS ?? 180_000)

async function isFile(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function jdtlsRootOf() {
  const explicit = process.env.DSH_JDTLS_PATH
  const candidates = []
  if (typeof explicit === 'string' && explicit !== '') candidates.push(explicit)
  candidates.push(`${HOME}/.dsh/dshIDE/jdtls/1.54.0-202511200503`)
  const base = `${HOME}/.dsh/dshIDE/jdtls`
  try {
    for (const version of (await readdir(base)).sort().reverse()) candidates.push(`${base}/${version}`)
  } catch {
    // 没有默认目录：只用显式候选
  }
  for (const candidate of candidates) {
    try {
      const entries = await readdir(candidate)
      if (entries.includes('plugins') && entries.some((name) => /^config_mac|^config_linux/u.test(name))) return candidate
    } catch {
      // 试下一个
    }
  }
  return undefined
}

async function jdkHomeOf() {
  const candidates = []
  if (typeof process.env.DSH_REAL_JAVA_HOME === 'string' && process.env.DSH_REAL_JAVA_HOME !== '') {
    candidates.push(process.env.DSH_REAL_JAVA_HOME)
  }
  candidates.push(`${HOME}/.dsh/toolchains/jdk-21/Contents/Home`, `${HOME}/.dsh/toolchains/jdk-21`)
  if (typeof process.env.JAVA_HOME === 'string' && process.env.JAVA_HOME !== '') candidates.push(process.env.JAVA_HOME)
  for (const candidate of candidates) {
    if (await isFile(join(candidate, 'bin', 'java'))) return candidate
  }
  return undefined
}

async function eventually(fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      const value = await fn()
      if (value !== undefined) return value
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline) {
      throw new Error(
        `condition not met before ${String(timeoutMs)}ms${options.label === undefined ? '' : ` (${options.label})`}` +
          (last === undefined ? '' : `; last error: ${last instanceof Error ? last.message : String(last)}`),
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

function artifactSettingsPort(jdtlsRoot, jdkHome) {
  const manual = (path) => ({
    mode: { value: 'manual', source: 'global' },
    path: { value: path, source: 'global' },
  })
  return {
    artifact: async (_serviceId, _root, artifactId) => {
      if (artifactId === 'server') return manual(jdtlsRoot)
      if (artifactId === 'jdk') return manual(jdkHome)
      return { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } }
    },
  }
}

/** 在文本里定位一段内容的起点（0-based）与覆盖它的 range。 */
function rangeOf(text, needle) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing "${needle}"`)
  const before = text.slice(0, index).split('\n')
  const endBefore = text.slice(0, index + needle.length).split('\n')
  return {
    start: { line: before.length - 1, character: before[before.length - 1].length },
    end: { line: endBefore.length - 1, character: endBefore[endBefore.length - 1].length },
  }
}

const EXTRACT_VARIABLE_SOURCE = `package demo;

public class ExtractVariableSample {
    public int compute(int a, int b) {
        int sum = a + b;
        return sum * 2;
    }
}
`
const EXTRACT_METHOD_SOURCE = `package demo;

public class ExtractMethodSample {
    public int compute(int a, int b) {
        int product = a * b;
        return product + 1;
    }
}
`
const INLINE_SOURCE = `package demo;

public class InlineSample {
    private int twice(int x) {
        return x * 2;
    }

    public int caller() {
        return twice(3) + twice(4);
    }
}
`
const CHANGE_SIGNATURE_SOURCE = `package demo;

public class ChangeSignatureSample {
    public int compute(int a, int b) throws java.io.IOException {
        return a + b;
    }

    public int caller() throws java.io.IOException {
        return compute(1, 2);
    }
}
`
const HIERARCHY_SOURCE = `package demo;

public class HierarchySample {
    int twice(int x) {
        return x * 2;
    }

    int callTwice() {
        return twice(3) + twice(4);
    }
}

interface Shape {
    double area();
}

class BaseShape implements Shape {
    public double area() {
        return 0;
    }
}

class DerivedShape extends BaseShape {
    public double area() {
        return 1;
    }
}
`

test(
  '★ 真实 jdtls 重构与层次：Extract Variable / Method / Inline / Change Signature（含异常编辑）+ 调用/类型层次',
  { skip: ENABLED ? false : 'set DSH_REAL_JDTLS=1 to run the real jdtls refactor acceptance', timeout: 300_000 },
  async (t) => {
    const jdtlsRoot = await jdtlsRootOf()
    if (jdtlsRoot === undefined) {
      t.skip('no real jdtls install root found (set DSH_JDTLS_PATH)')
      return
    }
    const jdkHome = await jdkHomeOf()
    if (jdkHome === undefined) {
      t.skip('no real JDK found (set DSH_REAL_JAVA_HOME)')
      return
    }
    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
    const { createNodeWorkspaceEditHost } = await import('../../../base/dsh-ide-languages/lib/host/remote.js')
    const { WorkspaceEditGateway } = await import('../../../base/dsh-ide-languages/lib/host/workspace-edit-gateway.js')
    const { registerJavaV2 } = await import('../lib/v2/register.js')
    const { JavaLanguageServiceHost } = await import('../lib/language-service/host.js')
    const { createChildProcessExecutionPort } = await import(
      '../../../base/dsh-ide-languages/test/fixtures/execution-port.mjs'
    )

    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-real-jdtls-refactor-'))
    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-real-jdtls-refactor-data-'))
    const files = {
      'src/main/java/demo/ExtractVariableSample.java': EXTRACT_VARIABLE_SOURCE,
      'src/main/java/demo/ExtractMethodSample.java': EXTRACT_METHOD_SOURCE,
      'src/main/java/demo/InlineSample.java': INLINE_SOURCE,
      'src/main/java/demo/ChangeSignatureSample.java': CHANGE_SIGNATURE_SOURCE,
      'src/main/java/demo/HierarchySample.java': HIERARCHY_SOURCE,
    }
    for (const [relative, text] of Object.entries(files)) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }

    const host = new JavaLanguageServiceHost({
      artifactSettings: () => artifactSettingsPort(jdtlsRoot, jdkHome),
      paths: { dataDirOf: () => dataDir },
    })
    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const disposeRegistration = registerJavaV2(platform, { service: host.definition() })
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      snippetSupport: true,
      requestTimeoutMs: 180_000,
      env: { ...process.env, JAVA_HOME: jdkHome },
    })
    t.after(async () => {
      await engine.disposeAll()
      disposeRegistration()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    })

    const gateway = new WorkspaceEditGateway(createNodeWorkspaceEditHost(root))
    const feature = (name, request, extra = {}) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'java',
        request,
        signal: new AbortController().signal,
        ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      })

    assert.equal(platform.reconcile('java').ok, true)
    assert.ok(
      platform.resolveFeatureProviders('codeActions', 1, 'java').includes('java#jdtls'),
      'java#jdtls should declare codeActions',
    )

    /**
     * 请求动作 → 选第一条匹配标题的未解析动作 → 轮询 resolve → 经网关应用写盘 → 返回最终文件。
     * 真实 jdtls 在项目索引未完成前可能返回空动作，所以列表与 resolve 都轮询。
     */
    const refactor = async ({ uri, text, range, only, title, label }) => {
      const actions = await eventually(
        async () => {
          const result = await feature(
            'codeActions',
            { uri, range, context: { diagnostics: [], triggerKind: 'invoked', only } },
            { timeoutMs: 120_000 },
          )
          assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
          const match = result.value.find((action) => action.title === title && action.kind !== undefined)
          return match === undefined ? undefined : { action: match, all: result.value }
        },
        { label: `${label} codeAction`, timeoutMs: 240_000 },
      )
      t.diagnostic(`[${label}] actions: ${JSON.stringify(actions.all.map((action) => `${action.title} (${action.kind ?? ''})`))}`)
      assert.equal(actions.action.edit, undefined, `${label}: jdtls should return an unresolved action first`)
      assert.ok(actions.action.data !== undefined, `${label}: unresolved action should carry data`)
      assert.equal(actions.action.providerId, 'java#jdtls')

      const resolved = await eventually(
        async () => {
          const result = await feature(
            'codeActions',
            {
              uri,
              range,
              context: { diagnostics: [], triggerKind: 'invoked', only },
              resolve: {
                title: actions.action.title,
                ...(actions.action.kind === undefined ? {} : { kind: actions.action.kind }),
                data: actions.action.data,
              },
            },
            { timeoutMs: 120_000 },
          )
          assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
          const first = result.value[0]
          return first !== undefined && first.edit !== undefined ? first : undefined
        },
        { label: `${label} resolved edit`, timeoutMs: 120_000 },
      )
      assert.ok(resolved.edit !== undefined)
      assert.ok(resolved.edit.changes.some((change) => change.uri === uri), `${label}: edit targets ${uri}`)
      const before = await readFile(join(root, uri), 'utf8')
      const applied = await gateway.apply(resolved.edit)
      assert.equal(applied.ok, true, JSON.stringify(applied.ok ? {} : applied))
      const after = await readFile(join(root, uri), 'utf8')
      t.diagnostic(`[${label}] before:\n${before}\n[${label}] after:\n${after}`)
      assert.notEqual(after, before, `${label}: source must change on disk`)
      return { before, after, resolved }
    }

    // 1) Extract Variable：选中 `a + b`，标题 "Extract to local variable"。
    const variableFile = 'src/main/java/demo/ExtractVariableSample.java'
    const variable = await refactor({
      uri: variableFile,
      text: EXTRACT_VARIABLE_SOURCE,
      range: rangeOf(EXTRACT_VARIABLE_SOURCE, 'a + b'),
      only: ['refactor.extract.variable'],
      title: 'Extract to local variable',
      label: 'extract-variable',
    })
    assert.match(variable.after, /int \w+ = a \+ b;/u, 'new local variable should hold a + b')
    assert.match(variable.after, /return \w+ \* 2;/u, 'return should use the extracted variable')

    // 2) Extract Method：选中 `int product = a * b;` 语句，标题 "Extract to method"。
    const methodFile = 'src/main/java/demo/ExtractMethodSample.java'
    const method = await refactor({
      uri: methodFile,
      text: EXTRACT_METHOD_SOURCE,
      range: rangeOf(EXTRACT_METHOD_SOURCE, 'int product = a * b;'),
      only: ['refactor.extract.function'],
      title: 'Extract to method',
      label: 'extract-method',
    })
    assert.match(method.after, /private .*\(int a, int b\)|int \w+\(int a, int b\)/u, 'new method should be added')
    assert.match(method.after, /return product \+ 1;/u, 'original method body should remain')
    assert.match(method.after, /\w+\(a, b\)/u, 'call site should call the extracted method')

    // 3) Inline：光标在方法声明名 `twice` 上，标题 "Inline Method"。
    const inlineFile = 'src/main/java/demo/InlineSample.java'
    const inline = await refactor({
      uri: inlineFile,
      text: INLINE_SOURCE,
      range: rangeOf(INLINE_SOURCE, 'twice'),
      only: ['refactor.inline'],
      title: 'Inline Method',
      label: 'inline-method',
    })
    assert.doesNotMatch(inline.after, /private int twice\(/u, 'inlined method declaration should be removed')
    assert.match(inline.after, /return 3 \* 2 \+ 4 \* 2;/u, 'call sites should be inlined')

    // 4) Change Signature：jdtls 1.54 不走标准 executeCommand；经 provider 声明的
    //    prepareForm / applyForm 扩展操作（java/getChangeSignatureInfo +
    //    java/getRefactorEdit）拿到真实 edit。
    const signatureFile = 'src/main/java/demo/ChangeSignatureSample.java'
    const signatureRange = rangeOf(CHANGE_SIGNATURE_SOURCE, 'compute')
    const signatureActions = await eventually(
      async () => {
        const result = await feature(
          'codeActions',
          { uri: signatureFile, range: signatureRange, context: { diagnostics: [], triggerKind: 'invoked', only: ['refactor.change.signature'] } },
          { timeoutMs: 120_000 },
        )
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.find((action) => action.kind === 'refactor.change.signature')
      },
      { label: 'change signature codeAction', timeoutMs: 240_000 },
    )
    t.diagnostic(`[change-signature] action: ${JSON.stringify(signatureActions)}`)
    assert.equal(signatureActions.command.command, 'java.action.applyRefactoringCommand')
    assert.deepEqual(signatureActions.command.arguments[0], 'changeSignature')

    // 记录 jdtls 1.54 标准 executeCommand 路径确实不可用（命令未在握手能力里）。
    const actor = platform.provider('java#jdtls').implementation
    const callContext = {
      root,
      languageId: 'java',
      providerId: 'java#jdtls',
      signal: new AbortController().signal,
      log: () => {},
    }
    const commandFailure = await engine
      .executeCommand(actor, signatureActions.command.command, signatureActions.command.arguments, callContext)
      .then(
        () => undefined,
        (error) => error?.failure ?? { message: String(error) },
      )
    assert.equal(commandFailure.code, 'unsupported')
    assert.match(commandFailure.message, /does not advertise command "java\.action\.applyRefactoringCommand"/u)

    const prepareInput = {
      uri: signatureFile,
      range: signatureRange,
      action: {
        title: signatureActions.title,
        kind: signatureActions.kind,
        command: signatureActions.command,
      },
    }
    const prepared = await engine.operation(actor, 'dsh.refactor.prepareForm', prepareInput, callContext)
    t.diagnostic(`[change-signature] prepare: ${JSON.stringify(prepared)}`)
    assert.ok(prepared !== null && typeof prepared === 'object' && prepared.form !== undefined, 'prepareForm should return a form')
    assert.equal(prepared.form.fields.find((field) => field.id === 'methodName').value, 'compute')
    assert.equal(prepared.form.fields.find((field) => field.id === 'returnType').value, 'int')
    assert.equal(prepared.form.fields.find((field) => field.id === 'parameters').value, 'int a\nint b')
    assert.equal(
      prepared.form.fields.find((field) => field.id === 'exceptions')?.value,
      'java.io.IOException',
      'prepareForm must expose the editable thrown-exceptions list',
    )
    const values = Object.fromEntries(prepared.form.fields.map((field) => [field.id, field.value]))
    values.methodName = 'computeRenamed'
    values.parameters = `${values.parameters}\nString tag = "x"`
    values.exceptions = 'java.sql.SQLException'
    const appliedEdit = await engine.operation(
      actor,
      'dsh.refactor.applyForm',
      {
        uri: signatureFile,
        range: signatureRange,
        action: { title: signatureActions.title, kind: signatureActions.kind },
        state: prepared.form.state,
        values,
        options: { tabSize: 4, insertSpaces: true },
      },
      callContext,
    )
    t.diagnostic(`[change-signature] edit: ${JSON.stringify(appliedEdit)}`)
    assert.ok(appliedEdit !== null && typeof appliedEdit === 'object' && appliedEdit.edit !== undefined)
    assert.ok(appliedEdit.edit.changes.some((change) => change.uri === signatureFile))
    const signatureBefore = await readFile(join(root, signatureFile), 'utf8')
    const signatureApplied = await gateway.apply(appliedEdit.edit)
    assert.equal(signatureApplied.ok, true, JSON.stringify(signatureApplied.ok ? {} : signatureApplied))
    const signatureAfter = await readFile(join(root, signatureFile), 'utf8')
    t.diagnostic(`[change-signature] before:\n${signatureBefore}\n[change-signature] after:\n${signatureAfter}`)
    assert.notEqual(signatureAfter, signatureBefore)
    assert.match(signatureAfter, /import java\.sql\.SQLException;/u, 'added exception should be imported')
    const changedDeclaration = signatureAfter.split('\n').find((line) => line.includes('computeRenamed(')) ?? ''
    assert.match(changedDeclaration, /public int computeRenamed\(int a, int b, String tag\) throws SQLException/u)
    assert.doesNotMatch(changedDeclaration, /IOException/u, 'removed exception must disappear from throws')
    assert.match(signatureAfter, /computeRenamed\(1, 2, "x"\)/u)

    // 不是 Change Signature 的动作：prepareForm 回可读 invalid-request（客户端据此回落普通执行）。
    const notSignature = await engine
      .operation(
        actor,
        'dsh.refactor.prepareForm',
        { uri: signatureFile, range: signatureRange, action: { title: 'Extract', kind: 'refactor.extract.variable' } },
        callContext,
      )
      .then(
        () => undefined,
        (error) => error?.failure ?? { message: String(error) },
      )
    assert.equal(notSignature.code, 'invalid-request')

    // 6) 调用层次 / 类型层次：真实 jdtls 的 prepare + incoming/outgoing + supertypes/subtypes。
    const hierarchyFile = 'src/main/java/demo/HierarchySample.java'
    const preparedCalls = await eventually(
      async () => {
        const result = await feature('callHierarchyPrepare', {
          uri: hierarchyFile,
          position: rangeOf(HIERARCHY_SOURCE, 'twice').start,
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length === 0 ? undefined : result.value
      },
      { label: 'call hierarchy prepare', timeoutMs: 120_000 },
    )
    const twiceItem = preparedCalls.find((item) => item.name.startsWith('twice'))
    assert.ok(twiceItem, `prepareCallHierarchy should resolve the twice method: ${JSON.stringify(preparedCalls)}`)
    assert.equal(twiceItem.uri, hierarchyFile)
    const incoming = await feature('callHierarchyIncomingCalls', { item: twiceItem })
    assert.equal(incoming.ok, true, JSON.stringify(incoming.ok ? {} : incoming.failure))
    const fromCaller = incoming.value.find((call) => call.from.name.startsWith('callTwice'))
    assert.ok(fromCaller, `incoming calls should include callTwice: ${JSON.stringify(incoming.value)}`)
    assert.ok(fromCaller.fromRanges.length > 0)
    const outgoing = await feature('callHierarchyOutgoingCalls', { item: fromCaller.from })
    assert.equal(outgoing.ok, true, JSON.stringify(outgoing.ok ? {} : outgoing.failure))
    assert.ok(
      outgoing.value.some((call) => call.to.name.startsWith('twice')),
      `outgoing calls should include twice: ${JSON.stringify(outgoing.value)}`,
    )

    const preparedTypes = await eventually(
      async () => {
        const classStart = rangeOf(HIERARCHY_SOURCE, 'class BaseShape').start
        const result = await feature('typeHierarchyPrepare', {
          uri: hierarchyFile,
          position: { line: classStart.line, character: classStart.character + 'class '.length },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length === 0 ? undefined : result.value
      },
      { label: 'type hierarchy prepare', timeoutMs: 120_000 },
    )
    const baseType = preparedTypes.find((item) => item.name === 'BaseShape')
    assert.ok(baseType, `prepareTypeHierarchy should resolve BaseShape: ${JSON.stringify(preparedTypes)}`)
    const supertypes = await feature('typeHierarchySupertypes', { item: baseType })
    assert.equal(supertypes.ok, true, JSON.stringify(supertypes.ok ? {} : supertypes.failure))
    assert.ok(
      supertypes.value.some((item) => item.name === 'Shape'),
      `supertypes should include Shape: ${JSON.stringify(supertypes.value)}`,
    )
    const subtypes = await feature('typeHierarchySubtypes', { item: baseType })
    assert.equal(subtypes.ok, true, JSON.stringify(subtypes.ok ? {} : subtypes.failure))
    assert.ok(
      subtypes.value.some((item) => item.name === 'DerivedShape'),
      `subtypes should include DerivedShape: ${JSON.stringify(subtypes.value)}`,
    )
  },
)
