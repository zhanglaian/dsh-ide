/**
 * **真实 Volar 2.x 重构 / 代码动作验收（env-gated）**。
 *
 * 链路：真实 LanguagePlatform → attachLspEngine → 真实 `vue-language-server` 2.x →
 * `registerVueV2` 注册的 `vue#language-server` 声明 `codeActions` →
 * `platform.requestFeature({ feature: 'codeActions', ... })`：
 *
 * - 握手后 `codeActions` 保留在有效能力里，server `codeActionProvider` 含
 *   refactor / source.organizeImports 等 kind，`resolveProvider: true`；
 * - script 选区 `refactor` → 真实返回 Extract to constant / Extract to function
 *   （带 WorkspaceEdit 的 edit），不改磁盘（仅验证 v2 结果里的真实编辑）；
 * - script 导入行 `source.organizeImports` → Organize Imports 未解析动作（带 data），
 *   经 `codeActions` 的 `resolve`（LSP codeAction/resolve）得到真实 edit（去掉未使用
 *   import）；
 * - template 选区 `refactor` → `refactor.move.newFile.dumb`（Extract into new dumb
 *   component），resolve 后返回多文件 WorkspaceEdit；
 * - `only: ['refactor.change.signature']`（jdtls 的 Java 专属流程）在 Volar 上为空；
 *   `only: ['refactor.inline']` 若有返回也只允许 refactor.inline.* kind（不虚报）。
 *
 * 客户端命令提示（已在 files 公共层处理）：
 * - Extract to constant/function 动作同时带 `command: editor.action.rename` 客户端
 *   rename 提示（Volar 行为，参数是虚拟文档 URI）；本测试保留对它的断言以记录 Volar
 *   行为。共享编辑器 `packages/base/dsh-ide-files/src/client/editor/v2-features.ts` 的
 *   `runCodeAction` 已改为在有 `edit` 时忽略 `editor.action.*` 客户端 UI 命令，不再发到
 *   `workspace/executeCommand` 导致失败（files `test/v2-refactor.test.mjs` 回归测试）；
 *   语言服务自己的命令仍必须成功。
 * - `refactor.move.newFile`（Move to a new file）在 Volar 2.2.12 上 resolve 后没有 edit；
 *   `source.fixAll` 在无可修项时也没有 edit。本包不伪造这些动作的结果。
 *
 * 环境变量与 `real-v2-vue.test.mjs` 相同：`DSH_REAL_VUE=1`（必需）、
 * `DSH_REAL_VUE_PATH`（可选）、`DSH_REAL_VUE_TIMEOUT_MS`（可选，默认 60000）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_VUE=1 node --test packages/languages/dsh-ide-lang-vue/test/real-v2-vue-refactor.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_VUE === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const TIMEOUT_MS = Number(process.env.DSH_REAL_VUE_TIMEOUT_MS ?? 60_000)

function serverCandidates() {
  return [
    process.env.DSH_REAL_VUE_PATH,
    `${HOME}/.dsh/dshIDE/language-servers-vue2/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/vue-language-server`,
  ].filter((path) => typeof path === 'string' && path !== '')
}

function versionOf(command) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (text) => {
      if (settled) return
      settled = true
      resolve(text)
    }
    const child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => out.push(chunk))
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出
      }
      finish('')
    }, 5_000)
    timer.unref?.()
    child.on('error', () => {
      clearTimeout(timer)
      finish('')
    })
    child.on('close', () => {
      clearTimeout(timer)
      finish(Buffer.concat(out).toString('utf8'))
    })
  })
}

async function locateVue2Server() {
  for (const candidate of serverCandidates()) {
    try {
      await access(candidate)
    } catch {
      continue
    }
    const text = await versionOf(candidate)
    if (/^2\./mu.test(text)) return candidate
  }
  return undefined
}

async function eventually(fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      const value = await fn()
      if (value !== undefined) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() > deadline) {
      throw new Error(
        `condition was not met before ${String(timeoutMs)}ms${options.label ? ` (${options.label})` : ''}` +
          (lastError === undefined
            ? ''
            : `; last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`),
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

/**
 * 测试用最小 ExecutionPort（仅测试使用 node:child_process；生产代码不 spawn）。
 * 与 `real-v2-vue.test.mjs` 的 fixture 等价（start 句柄供 LspSession 使用）。
 */
function createChildProcessExecutionPort() {
  const starts = []
  const execs = []
  return {
    port: {
      async exec(request) {
        execs.push(request)
        return await new Promise((resolve) => {
          const startedAt = Date.now()
          const child = spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env: { ...process.env, ...(request.env ?? {}) },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const out = []
          const err = []
          child.stdout.on('data', (chunk) => out.push(chunk))
          child.stderr.on('data', (chunk) => err.push(chunk))
          let settled = false
          const finish = (exitCode, exitSignal, extraError) => {
            if (settled) return
            settled = true
            resolve({
              exitCode,
              ...(exitSignal ? { signal: exitSignal } : {}),
              stdout: Buffer.concat(out).toString('utf8'),
              stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
              durationMs: Date.now() - startedAt,
            })
          }
          child.on('error', (error) => finish(1, undefined, error))
          child.on('close', (code, exitSignal) => finish(code, exitSignal))
        })
      },
      async start(request) {
        const startedAt = Date.now()
        const child = spawn(request.command, request.args ?? [], {
          cwd: request.cwd,
          env: { ...process.env, ...(request.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        starts.push({ request, pid: child.pid, startedAt })
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        const stdoutListeners = new Set()
        const stderrListeners = new Set()
        let stdout = ''
        let stderr = ''
        let settled = false
        let resolveResult
        const result = new Promise((resolve) => {
          resolveResult = resolve
        })
        const finish = (exitCode, exitSignal, extraError) => {
          if (settled) return
          settled = true
          const outRest = stdoutDecoder.end()
          const errRest = stderrDecoder.end()
          if (outRest !== '') {
            stdout += outRest
            for (const listener of [...stdoutListeners]) listener(outRest)
          }
          if (errRest !== '') stderr += errRest
          resolveResult({
            exitCode,
            stdout,
            stderr: `${stderr}${extraError === undefined ? '' : `\n${String(extraError)}`}`,
            durationMs: Date.now() - startedAt,
            ...(exitSignal ? { signal: exitSignal } : {}),
          })
        }
        child.stdout.on('data', (chunk) => {
          const text = stdoutDecoder.write(chunk)
          stdout += text
          for (const listener of [...stdoutListeners]) listener(text)
        })
        child.stderr.on('data', (chunk) => {
          const text = stderrDecoder.write(chunk)
          stderr += text
          for (const listener of [...stderrListeners]) listener(text)
        })
        child.on('error', (error) => finish(1, undefined, error))
        child.on('close', (code, exitSignal) => finish(code, exitSignal ?? undefined))
        child.stdin.on('error', () => {})

        return {
          pid: child.pid,
          result,
          write: (data) =>
            new Promise((resolve, reject) => {
              if (child.stdin.destroyed || !child.stdin.writable) {
                reject(new Error('stdin is closed'))
                return
              }
              child.stdin.write(data, (error) => {
                if (error) reject(error)
                else resolve()
              })
            }),
          close: async () => {
            if (!child.stdin.destroyed) child.stdin.end()
          },
          cancel: () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM')
              const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
              }, 500)
              timer.unref?.()
            }
          },
          onStdout: (listener) => {
            stdoutListeners.add(listener)
            return () => stdoutListeners.delete(listener)
          },
          onStderr: (listener) => {
            stderrListeners.add(listener)
            return () => stderrListeners.delete(listener)
          },
        }
      },
    },
    starts,
    execs,
  }
}

function settingsPortOf(path) {
  return {
    effective: async () => ({
      path: { value: path, source: 'global' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: path, source: 'global' } }
        : { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } },
  }
}

/** 在文本里定位一段内容的起点与终点（0-based LSP 位置）。 */
function rangeOf(text, needle, offsetEnd = needle.length) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing "${needle}"`)
  const start = text.slice(0, index).split('\n')
  const end = text.slice(0, index + offsetEnd).split('\n')
  return {
    start: { line: start.length - 1, character: start[start.length - 1].length },
    end: { line: end.length - 1, character: end[end.length - 1].length },
  }
}

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      jsx: 'preserve',
    },
    include: ['src/**/*.ts', 'src/**/*.vue'],
  },
  null,
  2,
)

const HELPER_TS = `export interface User {
  name: string
  age: number
}

export function greet(user: User): string {
  return 'Hello ' + user.name
}

export function unusedHelper(): number {
  return 42
}
`

const APP_VUE = `<script setup lang="ts">
import { greet, type User, unusedHelper } from './helper'

const user: User = { name: 'Ada', age: 36 }
const message = greet(user)
const total = 1 + 2 + 3
const doubled = total * 2
</script>

<template>
  <div>{{ message }}</div>
  <section>
    <p>{{ user.name }}</p>
    <p>{{ user.age + 1 }}</p>
    <span>total: {{ total }}</span>
    <button @click="doubled++">inc</button>
  </section>
</template>
`

test(
  '★ 真实 Volar 2.x 重构：codeActions 握手、Extract constant/function（真实 edit）、Organize Imports resolve、模板提取组件 resolve、不虚报专属动作',
  { skip: ENABLED ? false : 'set DSH_REAL_VUE=1 to run the real Volar codeActions acceptance' },
  async (t) => {
    const serverPath = await locateVue2Server()
    if (serverPath === undefined) {
      t.skip('no real vue-language-server 2.x found (set DSH_REAL_VUE_PATH)')
      return
    }
    const repoTs = join(REPO_ROOT, 'node_modules', 'typescript')
    try {
      await access(join(repoTs, 'lib', 'tsserver.js'))
    } catch {
      t.skip('repo node_modules/typescript/lib/tsserver.js is not available')
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import(
      '../../../base/dsh-ide-languages/lib/host/ports.js'
    )
    const { registerVueV2 } = await import('../lib/v2/register.js')
    const { VueLanguageServiceHost } = await import('../lib/language-service/definition.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-vue-refactor-'))
    for (const [relative, text] of Object.entries({
      'tsconfig.json': TSCONFIG,
      'src/helper.ts': HELPER_TS,
      'src/App.vue': APP_VUE,
    })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(repoTs, join(root, 'node_modules', 'typescript'), 'dir')

    const host = new VueLanguageServiceHost({ settings: () => settingsPortOf(serverPath) })
    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerVueV2(platform, { host })
    const capabilityReports = []
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      requestTimeoutMs: 60_000,
      onCapabilities: (providerId, effective, serverCapabilities) => {
        capabilityReports.push({ providerId, effective, serverCapabilities })
      },
    })
    t.after(async () => {
      await engine.disposeAll()
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const providerId = 'vue#language-server'
    const requestCodeActions = (range, only, resolve) =>
      platform.requestFeature({
        root,
        feature: 'codeActions',
        languageId: 'vue',
        request: {
          uri: 'src/App.vue',
          range,
          context: { diagnostics: [], only },
          ...(resolve === undefined ? {} : { resolve }),
        },
        signal: new AbortController().signal,
      })

    // 0) 注册即声明 codeActions（不启动进程）。
    assert.equal(platform.reconcile('vue').ok, true)
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'vue'), [providerId])
    assert.equal(execution.starts.length, 0)

    // 1) script 选区 refactor：真实返回 Extract to constant / function（带 edit）。
    const scriptRefactorRange = rangeOf(APP_VUE, '1 + 2 + 3')
    const scriptActions = await eventually(
      async () => {
        const result = await requestCodeActions(scriptRefactorRange, ['refactor'])
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'Volar script refactor code actions' },
    )
    assert.deepEqual(scriptActions.providers, [providerId])
    const extractConstant = scriptActions.value.find((action) => action.kind === 'refactor.extract.constant')
    const extractFunction = scriptActions.value.find((action) => action.kind === 'refactor.extract.function')
    assert.notEqual(extractConstant, undefined, JSON.stringify(scriptActions.value.map((a) => [a.title, a.kind])))
    assert.notEqual(extractFunction, undefined)
    assert.match(extractConstant.title, /Extract to constant/u)
    assert.notEqual(extractConstant.edit, undefined, 'Volar 2.2.12 pre-resolves extract edits for this client capability set')
    const constantChanges = extractConstant.edit.changes
    assert.equal(constantChanges.length >= 1, true)
    assert.equal(constantChanges[0].uri, 'src/App.vue')
    assert.equal(
      constantChanges.some((change) =>
        change.edits.some((edit) => /newLocal/u.test(edit.newText)),
      ),
      true,
      JSON.stringify(constantChanges),
    )
    const functionChange = extractFunction.edit.changes.find((change) => change.uri === 'src/App.vue')
    assert.notEqual(functionChange, undefined)
    assert.equal(
      functionChange.edits.some((edit) => /newFunction/u.test(edit.newText)),
      true,
      JSON.stringify(functionChange.edits),
    )
    t.diagnostic(
      `script refactor actions: ${scriptActions.value
        .map((action) => `${action.kind}${action.command ? ` +${action.command.command}` : ''}${action.edit ? ' [edit]' : ''}`)
        .join(' | ')}`,
    )
    // Volar 给 Extract 动作附带客户端 rename 提示命令；files 公共层的 runCodeAction
    // 现在会在有 edit 时忽略 editor.action.* 客户端 UI 命令（见 files 回归测试），
    // 这里保留断言记录 Volar 行为，不把该提示当成失败。
    for (const action of [extractConstant, extractFunction]) {
      if (action.command !== undefined) {
        assert.equal(action.command.command, 'editor.action.rename')
      }
    }

    // 2) 握手：codeActions 在有效能力里，server 声明 kind / resolveProvider。
    assert.equal(capabilityReports.length, 1)
    assert.equal(capabilityReports[0].providerId, providerId)
    const codeActionProvider = capabilityReports[0].serverCapabilities.codeActionProvider
    assert.equal(typeof codeActionProvider, 'object')
    assert.equal(codeActionProvider.resolveProvider, true)
    assert.equal(
      Array.isArray(codeActionProvider.codeActionKinds) &&
        codeActionProvider.codeActionKinds.includes('refactor.extract') &&
        codeActionProvider.codeActionKinds.includes('source.organizeImports'),
      true,
      JSON.stringify(codeActionProvider),
    )
    assert.equal(
      capabilityReports[0].effective.some((ref) => ref.id === 'codeActions'),
      true,
      'codeActions must survive capability narrowing',
    )
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'vue'), [providerId])
    t.diagnostic(
      `Volar codeActionKinds: ${JSON.stringify(codeActionProvider.codeActionKinds)}; resolveProvider=${String(
        codeActionProvider.resolveProvider,
      )}`,
    )

    // 3) Organize Imports：未解析动作（带 data）→ resolve 得到真实 edit。
    const organizeRange = rangeOf(APP_VUE, 'unusedHelper } from', 0)
    const organizeActions = await eventually(
      async () => {
        const result = await requestCodeActions(organizeRange, ['source.organizeImports'])
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'Volar organize imports action' },
    )
    const organize = organizeActions.value.find((action) => action.kind === 'source.organizeImports')
    assert.notEqual(organize, undefined, JSON.stringify(organizeActions.value.map((a) => [a.title, a.kind])))
    assert.equal(organize.title, 'Organize Imports')
    assert.equal(organize.edit, undefined, 'Organize Imports arrives unresolved (data) for codeAction/resolve')
    assert.notEqual(organize.data, undefined)

    const resolvedOrganize = await requestCodeActions(organizeRange, ['source.organizeImports'], organize)
    assert.equal(resolvedOrganize.ok, true, JSON.stringify(resolvedOrganize.ok ? {} : resolvedOrganize.failure))
    assert.equal(resolvedOrganize.value.length, 1)
    const organizeResolved = resolvedOrganize.value[0]
    assert.equal(organizeResolved.kind, 'source.organizeImports')
    assert.notEqual(organizeResolved.edit, undefined, 'codeAction/resolve must return the Organize Imports edit')
    const organizeEdit = organizeResolved.edit.changes.find((change) => change.uri === 'src/App.vue')
    assert.notEqual(organizeEdit, undefined)
    assert.equal(
      organizeEdit.edits.some((edit) => /import\s*\{\s*greet,\s*type User\s*\}/u.test(edit.newText)),
      true,
      `expected unused import removal, got ${JSON.stringify(organizeEdit.edits)}`,
    )
    assert.equal(
      organizeEdit.edits.some((edit) => edit.newText.includes('unusedHelper')),
      false,
      'resolved edit should drop unusedHelper',
    )
    t.diagnostic(`organize imports resolved edit: ${JSON.stringify(organizeEdit.edits).slice(0, 300)}`)

    // 4) 模板选区 refactor：Extract into new dumb component → resolve 返回多文件 edit。
    const templateRange = rangeOf(APP_VUE, '{{ user.age + 1 }}')
    const templateActions = await eventually(
      async () => {
        const result = await requestCodeActions(templateRange, ['refactor'])
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some((action) => action.kind === 'refactor.move.newFile.dumb')
          ? result
          : undefined
      },
      { label: 'Volar template extract component action' },
    )
    const extractComponent = templateActions.value.find(
      (action) => action.kind === 'refactor.move.newFile.dumb',
    )
    assert.notEqual(extractComponent, undefined)
    assert.equal(extractComponent.title, 'Extract into new dumb component')
    assert.equal(extractComponent.edit, undefined, 'Volar template extract arrives unresolved (data)')
    assert.notEqual(extractComponent.data, undefined)
    const resolvedTemplate = await requestCodeActions(templateRange, ['refactor'], extractComponent)
    assert.equal(resolvedTemplate.ok, true, JSON.stringify(resolvedTemplate.ok ? {} : resolvedTemplate.failure))
    assert.equal(resolvedTemplate.value.length, 1)
    const templateResolved = resolvedTemplate.value[0]
    assert.equal(templateResolved.kind, 'refactor.move.newFile.dumb')
    assert.notEqual(templateResolved.edit, undefined, 'resolved template extract must include a WorkspaceEdit')
    const templateEditJson = JSON.stringify(templateResolved.edit)
    assert.match(templateEditJson, /NewComponent/u)
    assert.equal(
      templateResolved.edit.changes.some((change) => change.uri === 'src/App.vue'),
      true,
      JSON.stringify(templateResolved.edit.changes.map((change) => change.uri)),
    )
    t.diagnostic(
      `template extract resolved files: ${JSON.stringify(templateResolved.edit.changes.map((change) => change.uri))}`,
    )

    // 5) 不虚报：Java 专属 change.signature 在 Volar 上为空；refactor.inline 若返回
    //    也只能是 refactor.inline.*（服务端遵守 only 过滤）。
    const changeSignature = await requestCodeActions(rangeOf(APP_VUE, 'doubled', 3), [
      'refactor.change.signature',
    ])
    assert.equal(changeSignature.ok, true, JSON.stringify(changeSignature.ok ? {} : changeSignature.failure))
    assert.deepEqual(changeSignature.value, [])
    const inlineOnly = await requestCodeActions(rangeOf(APP_VUE, 'doubled', 3), ['refactor.inline'])
    assert.equal(inlineOnly.ok, true, JSON.stringify(inlineOnly.ok ? {} : inlineOnly.failure))
    assert.equal(
      inlineOnly.value.every((action) => (action.kind ?? '').startsWith('refactor.inline')),
      true,
      JSON.stringify(inlineOnly.value.map((action) => [action.title, action.kind])),
    )
    t.diagnostic(
      `only refactor.inline returned: ${JSON.stringify(inlineOnly.value.map((action) => [action.title, action.kind]))}`,
    )

    // 6) 真实进程只启动了一个 Volar 会话（懒启动 + 复用）。
    assert.equal(execution.starts.length, 1)
    assert.equal(execution.starts[0].pid, engine.sessionStatus(providerId, root)?.pid)
  },
)
