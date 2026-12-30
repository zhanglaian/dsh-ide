/**
 * `/ide build` 命令单测：modules / classpath / compile / status / cancel 的
 * 作用域、路径校验、有界输出、服务失败与缺失、异常与取消信号。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IDE_BUILD_SERVICE_MISSING_MESSAGE,
  IDE_SERVICE_MISSING_MESSAGE,
  runIdeCommand,
} from '../lib/index.js'
import { AGENT, ROOT, SIGNAL, fakeBuildService, makeReader, runCommand } from './fixtures.mjs'

test('/ide build defaults to modules and passes the session scope', async () => {
  const { service, calls } = fakeBuildService()
  const result = await runCommand('build', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'success')
  assert.deepEqual(calls, [['modules', { root: ROOT, sessionId: 'session-1' }]])
  assert.match(result.text, /^Workspace root: \/workspace\/project$/m)
  assert.match(result.text, /Build provider: maven; units: 1 of 1\./)
  assert.match(result.text, /- app \(module\) name="app" dir=app sourceRoots=2 outputDirs=1/)
  assert.match(
    result.text,
    /Next: \/ide build classpath --unit <unit> \| --path <path>, or \/ide build compile --unit <unit> \| --path <path>\./,
  )
})

test('/ide build modules accepts a workspace-relative path', async () => {
  const { service, calls } = fakeBuildService()
  const result = await runCommand('build modules ./src/../src/App.java', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(result.kind, 'success')
  assert.deepEqual(calls[0], [
    'modules',
    { root: ROOT, sessionId: 'session-1', path: 'src/App.java' },
  ])

  const quoted = await runCommand('build modules "src/my file.java"', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(quoted.kind, 'success')
  assert.deepEqual(calls[1], [
    'modules',
    { root: ROOT, sessionId: 'session-1', path: 'src/my file.java' },
  ])
})

test('/ide build rejects paths outside the workspace or the workspace root itself', async () => {
  for (const rawPath of [
    '/workspace/project/src/App.java',
    '../outside.java',
    'src/../../outside.java',
    'C:\\workspace\\project\\src\\App.java',
    '.',
  ]) {
    const { service, calls } = fakeBuildService()
    const result = await runCommand(`build modules ${rawPath}`, {
      services: { devtoolsBuildAgent: service },
    })
    assert.equal(result.kind, 'error', rawPath)
    assert.match(
      result.text,
      /workspace-relative|outside the workspace root|must point to a file inside the workspace root/,
      rawPath,
    )
    assert.deepEqual(calls, [], rawPath)
  }
  for (const rawInput of [
    'build classpath --path /workspace/project/src/App.java',
    'build compile --path ../outside.java',
    'build classpath --path .',
  ]) {
    const { service, calls } = fakeBuildService()
    const result = await runCommand(rawInput, { services: { devtoolsBuildAgent: service } })
    assert.equal(result.kind, 'error', rawInput)
    assert.match(
      result.text,
      /workspace-relative|outside the workspace root|must point to a file inside the workspace root/,
      rawInput,
    )
    assert.deepEqual(calls, [], rawInput)
  }
})

test('/ide build bounds units and warnings and reports matched unit and truncation', async () => {
  const units = Array.from({ length: 25 }, (_, index) => ({
    id: `unit-${index + 1}`,
    name: index === 0 ? 'n'.repeat(300) : `unit-${index + 1}`,
    dir: `modules/unit-${index + 1}`,
    kind: 'module',
    sourceRoots: [],
    outputDirs: [],
    resourceDirs: [],
  }))
  const warnings = Array.from({ length: 7 }, (_, index) => ({
    code: `w${index + 1}`,
    message: `warning ${index + 1}`,
    unit: 'unit-1',
  }))
  const { service } = fakeBuildService({
    async modules() {
      return {
        ok: true,
        providerId: 'maven',
        units,
        matchedUnitId: 'unit-3',
        warnings,
        truncated: true,
        total: 30,
      }
    },
  })
  const result = await runCommand('build modules modules/unit-3/src/App.java', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Build provider: maven; units: 25 of 30 \(truncated\)\./)
  assert.match(result.text, /Matched unit for path: unit-3/)
  assert.match(result.text, /- unit-20 \(module\)/)
  assert.doesNotMatch(result.text, /- unit-21 \(module\)/)
  assert.match(result.text, /\.\.\. 5 more unit\(s\) in this response not shown\./)
  assert.match(result.text, /Warnings \(7\):/)
  assert.match(result.text, /- w5: warning 5 \[unit unit-1\]/)
  assert.doesNotMatch(result.text, /- w6:/)
  assert.match(result.text, /\.\.\. 2 more warning\(s\) not shown\./)
  assert.match(result.text, /Note: the build provider reported truncated results\./)
  assert.equal(result.text.includes('n'.repeat(121)), false)
})

test('/ide build maps modules failures and throws to readable errors', async () => {
  let { service } = fakeBuildService({
    async modules() {
      return {
        ok: false,
        failure: { code: 'no-build-provider', message: 'no build provider is available' },
      }
    },
  })
  let result = await runCommand('build', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'error')
  assert.match(
    result.text,
    /Could not list build units \[no-build-provider\]: no build provider is available/,
  )
  assert.match(result.text, /build provider is installed and enabled/)
  ;({ service } = fakeBuildService({
    async modules() {
      throw new Error('boom')
    },
  }))
  result = await runCommand('build', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not list build units: boom/)
})

test('/ide build classpath calls classpath with --unit or --path', async () => {
  const { service, calls } = fakeBuildService()
  const byUnit = await runCommand('build classpath --unit app', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(byUnit.kind, 'success')
  assert.deepEqual(calls[0], ['classpath', { root: ROOT, sessionId: 'session-1', unit: 'app' }])
  assert.match(byUnit.text, /Classpath for unit app \(name=app, dir=app\) from maven: 2 of 2\./)
  assert.match(byUnit.text, /^  lib\/a\.jar$/m)
  assert.match(byUnit.text, /System entries: 1 of 1/)
  assert.match(byUnit.text, /^  \/jdk\/lib$/m)

  const byPath = await runCommand('build classpath --path src/App.java', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(byPath.kind, 'success')
  assert.deepEqual(calls[1], [
    'classpath',
    { root: ROOT, sessionId: 'session-1', path: 'src/App.java' },
  ])
  assert.equal('unit' in calls[1][1], false)
})

test('/ide build classpath bounds entries, system entries, warnings, and clips long entries', async () => {
  const entries = Array.from({ length: 25 }, (_, index) =>
    index === 0 ? `entry-1-${'e'.repeat(600)}` : `entry-${index + 1}`,
  )
  const systemEntries = Array.from({ length: 12 }, (_, index) => `sys-${index + 1}`)
  const warnings = Array.from({ length: 7 }, (_, index) => ({
    code: `w${index + 1}`,
    message: `warn ${index + 1}`,
  }))
  const { service } = fakeBuildService({
    async classpath() {
      return {
        ok: true,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        entries,
        systemEntries,
        warnings,
        truncated: true,
        total: 30,
        systemTotal: 15,
      }
    },
  })
  const result = await runCommand('build classpath', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Classpath for unit app .* from maven: 25 of 30 \(truncated\)\./)
  assert.match(result.text, /^  entry-20$/m)
  assert.doesNotMatch(result.text, /^  entry-21$/m)
  assert.match(result.text, /\.\.\. 5 more entry\(s\) in this response not shown\./)
  assert.match(result.text, /System entries: 12 of 15 \(first 10 shown\)/)
  assert.match(result.text, /^  sys-10$/m)
  assert.doesNotMatch(result.text, /^  sys-11$/m)
  assert.match(result.text, /\.\.\. 2 more system entry\(s\) in this response not shown\./)
  assert.match(result.text, /\.\.\. 2 more warning\(s\) not shown\./)
  assert.match(result.text, /Note: the build provider reported truncated results\./)
  const entryLine = result.text.split('\n').find((line) => line.startsWith('  entry-1-'))
  assert.ok(entryLine)
  assert.ok(entryLine.length <= 502)
  assert.ok(entryLine.endsWith('…'))
})

test('/ide build classpath returns readable errors from failures and throws', async () => {
  let { service } = fakeBuildService({
    async classpath() {
      return {
        ok: false,
        failure: { code: 'unit-not-found', message: 'no build unit matches "ghost"' },
      }
    },
  })
  let result = await runCommand('build classpath --unit ghost', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(result.kind, 'error')
  assert.match(
    result.text,
    /Could not read the build classpath \[unit-not-found\]: no build unit matches "ghost"/,
  )
  assert.match(result.text, /run \/ide build modules to list build units/)
  ;({ service } = fakeBuildService({
    async classpath() {
      throw new Error('boom')
    },
  }))
  result = await runCommand('build classpath', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not read the build classpath: boom/)
})

test('/ide build compile starts a build and prints poll/cancel handles', async () => {
  const { service, calls } = fakeBuildService()
  const result = await runCommand('build compile --unit app', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(result.kind, 'success')
  assert.deepEqual(calls[0], ['compile', { root: ROOT, sessionId: 'session-1', unit: 'app' }])
  assert.match(
    result.text,
    /Compile started: buildId=build-1 \(provider=maven, unit=app, dir=app, status=running\)\./,
  )
  assert.match(
    result.text,
    /Check with \/ide build status build-1, or cancel with \/ide build cancel build-1\./,
  )

  const byPath = await runCommand('build compile --path src/App.java', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(byPath.kind, 'success')
  assert.deepEqual(calls[1], [
    'compile',
    { root: ROOT, sessionId: 'session-1', path: 'src/App.java' },
  ])

  const defaultSelector = await runCommand('build compile', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(defaultSelector.kind, 'success')
  assert.deepEqual(calls[2], ['compile', { root: ROOT, sessionId: 'session-1' }])

  const { service: failing } = fakeBuildService({
    async compile() {
      return { ok: false, failure: { code: 'unit-required', message: 'pass unit or path' } }
    },
  })
  const failed = await runCommand('build compile', { services: { devtoolsBuildAgent: failing } })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /Could not start a build compile \[unit-required\]: pass unit or path/)
  assert.match(failed.text, /run \/ide build modules to list build units/)

  const { service: throwing } = fakeBuildService({
    async compile() {
      throw new Error('boom')
    },
  })
  const thrown = await runCommand('build compile', { services: { devtoolsBuildAgent: throwing } })
  assert.equal(thrown.kind, 'error')
  assert.match(thrown.text, /Could not start a build compile: boom/)
})

test('/ide build status reports running/done states and passes the session handle', async () => {
  const { service, calls } = fakeBuildService()
  const running = await runCommand('build status build-1', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(running.kind, 'success')
  assert.deepEqual(calls[0], [
    'compileStatus',
    { sessionId: 'session-1', root: ROOT, buildId: 'build-1' },
  ])
  assert.match(running.text, /Build build-1: status=running \(provider=maven, unit=app, dir=app\)/)
  assert.match(
    running.text,
    /still running; check again with \/ide build status build-1 or cancel with \/ide build cancel build-1\./,
  )

  const diagnostics = Array.from({ length: 12 }, (_, index) => ({
    uri: 'file:///workspace/project/src/App.java',
    severity: 'error',
    message: `Cannot resolve symbol x${index + 1}`,
    range: { start: { line: 11, character: 5 }, end: { line: 11, character: 8 } },
    source: 'jdt',
    code: 'E1',
    providerId: 'java:jdtls',
  }))
  const longOutput = `HEAD\n${Array.from({ length: 60 }, (_, index) => `output-line-${index + 1}`).join('\n')}\nTAIL`
  const { service: doneService } = fakeBuildService({
    compileStatus(input) {
      return {
        ok: true,
        buildId: input.buildId,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'done',
        result: {
          ok: true,
          ms: 1234,
          output: longOutput,
          initialLog: Array.from({ length: 35 }, (_, index) => `init-${index + 1}`).join('\n'),
          reason: 'compile ok',
          command: { label: 'mvn', argv: ['-q', 'test'], exitCode: 0 },
          diagnostics,
          truncated: true,
          truncatedFields: ['output', 'initialLog'],
        },
      }
    },
  })
  const done = await runCommand('build status build-1', {
    services: { devtoolsBuildAgent: doneService },
  })
  assert.equal(done.kind, 'success')
  assert.match(done.text, /Build build-1: status=done/)
  assert.match(done.text, /Result: ok=true, ms=1234, truncated/)
  assert.match(done.text, /Command: mvn \[-q test\] exitCode=0/)
  assert.match(done.text, /Reason: compile ok/)
  assert.match(done.text, /Diagnostics \(12, first 10 shown; 1-based positions\):/)
  assert.match(
    done.text,
    /1\. src\/App\.java:12:6 error: Cannot resolve symbol x1 \(jdt E1 java:jdtls\)/,
  )
  assert.match(done.text, /\.\.\. 2 more diagnostic\(s\) not shown\./)
  assert.match(done.text, /Initial log \(last 30 lines\):/)
  assert.match(done.text, /^  init-35$/m)
  assert.doesNotMatch(done.text, /^  init-1$/m)
  assert.match(done.text, /\.\.\. 5 earlier line\(s\) not shown/)
  assert.match(done.text, /Output \(last 40 lines\):/)
  assert.match(done.text, /^  output-line-60$/m)
  assert.match(done.text, /^  TAIL$/m)
  assert.doesNotMatch(done.text, /^  HEAD$/m)
  assert.match(done.text, /\.\.\. 22 earlier line\(s\) not shown/)
  assert.match(done.text, /Truncated fields: output, initialLog/)
})

test('/ide build status maps failures and throws to readable errors', async () => {
  let { service } = fakeBuildService({
    compileStatus() {
      return {
        ok: false,
        failure: { code: 'not-found', message: 'no build with buildId "ghost" exists for this session and workspace root' },
      }
    },
  })
  let result = await runCommand('build status ghost', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not read build status \[not-found\]: no build with buildId "ghost"/)
  assert.match(result.text, /Start a build with \/ide build compile/)
  ;({ service } = fakeBuildService({
    compileStatus() {
      throw new Error('boom')
    },
  }))
  result = await runCommand('build status build-1', { services: { devtoolsBuildAgent: service } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not read build status for "build-1": boom/)

  const { service: noSessionService, calls } = fakeBuildService()
  const noSessionAgent = { session: { header: { cwd: ROOT } } }
  const noSession = await runCommand('build status build-1', {
    agent: noSessionAgent,
    services: { devtoolsBuildAgent: noSessionService },
  })
  assert.equal(noSession.kind, 'success')
  assert.deepEqual(calls[0], ['compileStatus', { sessionId: '', root: ROOT, buildId: 'build-1' }])
})

test('/ide build status bounds compile output chars and passes the calling session id', async () => {
  const calls = []
  const { service } = fakeBuildService({
    compileStatus(input) {
      calls.push(['compileStatus', input])
      if (input.sessionId !== 'session-1') {
        return { ok: false, failure: { code: 'not-found', message: 'no build for this session' } }
      }
      return {
        ok: true,
        buildId: input.buildId,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'failed',
        result: {
          ok: false,
          ms: 5,
          output: `HEAD-${'x'.repeat(3000)}-TAIL`,
          initialLog: `LOG-${'y'.repeat(2000)}-END`,
          truncated: true,
        },
      }
    },
  })
  const bounded = await runCommand('build status build-1', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(bounded.kind, 'success')
  assert.match(bounded.text, /Output \(last 2000 chars\):/)
  assert.match(bounded.text, /Initial log \(last 1000 chars\):/)
  assert.match(bounded.text, /TAIL/)
  assert.doesNotMatch(bounded.text, /HEAD-/)
  assert.match(bounded.text, /-END/)
  assert.doesNotMatch(bounded.text, /LOG-/)
  assert.ok(bounded.text.length <= 6200)

  const other = { session: { header: { id: 'session-2', cwd: ROOT } } }
  const isolated = await runCommand('build status build-1', {
    agent: other,
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(isolated.kind, 'error')
  assert.match(isolated.text, /Could not read build status \[not-found\]: no build for this session/)
  assert.deepEqual(calls, [
    ['compileStatus', { sessionId: 'session-1', root: ROOT, buildId: 'build-1' }],
    ['compileStatus', { sessionId: 'session-2', root: ROOT, buildId: 'build-1' }],
  ])
})

test('/ide build cancel reports requested/not-running/failures and throws', async () => {
  const { service, calls } = fakeBuildService()
  const requested = await runCommand('build cancel build-1', {
    services: { devtoolsBuildAgent: service },
  })
  assert.equal(requested.kind, 'success')
  assert.deepEqual(calls[0], [
    'compileCancel',
    { sessionId: 'session-1', root: ROOT, buildId: 'build-1' },
  ])
  assert.match(requested.text, /Cancellation requested for build build-1\./)
  assert.match(requested.text, /check \/ide build status build-1 for the final status\./)

  const { service: notRunning } = fakeBuildService({
    compileCancel() {
      return { ok: true, cancelled: false }
    },
  })
  const idle = await runCommand('build cancel build-1', {
    services: { devtoolsBuildAgent: notRunning },
  })
  assert.equal(idle.kind, 'success')
  assert.match(
    idle.text,
    /Build build-1 was not running \(already finished or cancelled\); nothing was cancelled\./,
  )

  const { service: failing } = fakeBuildService({
    compileCancel() {
      return { ok: false, failure: { code: 'not-found', message: 'unknown handle' } }
    },
  })
  const failed = await runCommand('build cancel ghost', {
    services: { devtoolsBuildAgent: failing },
  })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /Could not cancel build ghost \[not-found\]: unknown handle/)
  assert.match(failed.text, /Check \/ide build status ghost/)

  const { service: throwing } = fakeBuildService({
    compileCancel() {
      throw new Error('boom')
    },
  })
  const thrown = await runCommand('build cancel build-1', {
    services: { devtoolsBuildAgent: throwing },
  })
  assert.equal(thrown.kind, 'error')
  assert.match(thrown.text, /Could not cancel build "build-1": boom/)
})

test('/ide build commands return readable errors when devtoolsBuildAgent is missing or incomplete', async () => {
  for (const rawInput of [
    'build',
    'build modules',
    'build classpath',
    'build compile',
    'build status build-1',
    'build cancel build-1',
  ]) {
    const reader = makeReader({})
    const result = await runIdeCommand({
      rawInput,
      agent: AGENT,
      signal: SIGNAL,
      ctx: reader,
    })
    assert.equal(result.kind, 'error', rawInput)
    assert.equal(result.text, IDE_BUILD_SERVICE_MISSING_MESSAGE, rawInput)
    assert.deepEqual(reader.lookups, ['devtoolsBuildAgent'], rawInput)
  }
  const incomplete = await runCommand('build', {
    services: { devtoolsBuildAgent: { modules() {} } },
  })
  assert.equal(incomplete.kind, 'error')
  assert.equal(incomplete.text, IDE_BUILD_SERVICE_MISSING_MESSAGE)

  // 构建服务缺失不影响语言命令的错误口径，语言服务缺失也不影响构建命令。
  const language = await runCommand('status', { services: {} })
  assert.equal(language.kind, 'error')
  assert.equal(language.text, IDE_SERVICE_MISSING_MESSAGE)
  const buildOnly = await runCommand('build', {
    services: { devtoolsBuildAgent: fakeBuildService().service },
  })
  assert.equal(buildOnly.kind, 'success')
})

test('/ide build returns a readable error when the request is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = makeReader({})
  const result = await runIdeCommand({
    rawInput: 'build',
    agent: AGENT,
    signal: controller.signal,
    ctx: reader,
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cancelled/)
  assert.deepEqual(reader.lookups, [])
})
