/**
 * 重构菜单与通用 code action 解析 / 服务端命令的客户端测试（纯 Node + 结构替身）。
 *
 * 覆盖：
 * - `resolveCodeActionViaV2`：把带 data 的未解析动作经 codeActions Feature 的
 *   `resolve` 字段送回；解析结果归一；失败 / 空结果 / 缺 data 给出可读原因；
 * - `runCodeAction`：data-only 动作先解析再执行；解析抛错 / 无 edit 的行为；
 *   命令执行器收到来源 providerId；
 * - `executeLspCommandViaV2` / HTTP 桥 executeCommand：请求体 / 结果 / 失败归一；
 * - `openV2RefactorMenu`：只请求 refactor 动作、列真实动作、点击 resolve + 本地应用
 *   + 保存；文档在菜单打开后变化时拒绝应用；空动作 / 服务失败有可读提示。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const clientBase = (() => {
  const raw = process.env.DSH_IDE_FILES_CLIENT_LIB
  if (raw === undefined || raw === '') return new URL('../.scratch/client/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return new URL(raw.endsWith('/') ? raw : `${raw}/`, `file://${process.cwd()}/`).href
})()

const v2 = await import(`${clientBase}client/editor/v2-features.js`)
const refactor = await import(`${clientBase}client/editor/v2-refactor.js`)

const RANGE = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
const PARAMS = { root: '/w', fileName: 'a.java', languageId: 'java', uri: 'a.java', sessionId: 's1' }

function fakeView(initial, options = {}) {
  let text = initial
  const dispatches = []
  const appended = []
  const view = {
    dispatches,
    appended,
    dom: {
      isConnected: true,
      querySelectorAll: () => [],
      querySelector: () => null,
      append(node) {
        appended.push(node)
      },
      addEventListener() {},
      removeEventListener() {},
    },
    get text() {
      return text
    },
    get state() {
      return {
        get doc() {
          return {
            toString: () => text,
            length: text.length,
            lineAt(offset) {
              const before = text.slice(0, offset)
              return { number: before.split('\n').length, from: before.lastIndexOf('\n') + 1 }
            },
          }
        },
        get readOnly() {
          return options.readOnly === true
        },
        selection: { main: options.selection ?? { from: 0, to: 0 } },
      }
    },
    dispatch(spec) {
      dispatches.push(spec)
      const change = spec.changes
      if (change !== undefined && typeof change.from === 'number') {
        text = text.slice(0, change.from) + (change.insert ?? '') + text.slice(change.to ?? change.from)
      } else if (Array.isArray(change)) {
        let next = text
        for (const item of [...change].sort((a, b) => (b.from ?? 0) - (a.from ?? 0))) {
          next = next.slice(0, item.from ?? 0) + (item.insert ?? '') + next.slice(item.to ?? item.from ?? 0)
        }
        text = next
      }
    },
    focus() {},
  }
  return view
}

/** 给菜单 / 提示条用的最小 DOM（记录创建的元素；按钮可 click）。 */
function installDom() {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const created = []
  const createElement = (tag) => {
    const listeners = new Map()
    const element = {
      tagName: String(tag).toUpperCase(),
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      disabled: false,
      textContent: '',
      title: '',
      className: '',
      setAttribute(name, value) {
        element.attributes[name] = String(value)
      },
      addEventListener(name, handler) {
        const list = listeners.get(name) ?? []
        list.push(handler)
        listeners.set(name, list)
      },
      removeEventListener() {},
      append(...nodes) {
        element.children.push(...nodes)
      },
      remove() {},
      contains(target) {
        return target === element || element.children.some((child) => child === target || child.contains?.(target))
      },
      focus() {},
      click() {
        for (const handler of listeners.get('click') ?? []) {
          handler({ target: element, preventDefault() {}, stopPropagation() {} })
        }
      },
    }
    created.push(element)
    return element
  }
  globalThis.document = { createElement, activeElement: null }
  globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms) }
  return {
    created,
    restore() {
      globalThis.document = previousDocument
      globalThis.window = previousWindow
    },
  }
}

function bridgeWith(handlers = {}) {
  return {
    requestFeature: handlers.requestFeature ?? (async () => undefined),
    applyWorkspaceEdit: handlers.applyWorkspaceEdit,
    executeCommand: handlers.executeCommand,
    serverOperation: handlers.serverOperation,
  }
}

test('resolveCodeActionViaV2：把 data 动作经 codeActions resolve 字段送回并归一结果', async () => {
  const calls = []
  const bridge = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      return {
        ok: true,
        feature: 'codeActions',
        value: [
          {
            title: 'Extract to method',
            kind: 'refactor.extract.function',
            edit: { changes: [{ uri: 'a.java', edits: [{ range: RANGE(0, 0, 0, 4), newText: 'beta' }] }] },
          },
        ],
      }
    },
  })
  const action = v2.normalizeCodeAction({
    title: 'Extract to method',
    kind: 'refactor.extract.function',
    data: { pid: '4', rid: '1' },
    providerId: 'java#jdtls',
  })
  const resolved = await v2.resolveCodeActionViaV2(
    bridge,
    { ...PARAMS, range: RANGE(0, 0, 0, 4), document: { uri: 'a.java', text: 'alpha\n' } },
    action,
  )
  assert.equal(resolved.ok, true)
  assert.equal(resolved.action.edit.changes[0].edits[0].newText, 'beta')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'codeActions')
  assert.deepEqual(calls[0].request.resolve, {
    title: 'Extract to method',
    kind: 'refactor.extract.function',
    isPreferred: false,
    data: { pid: '4', rid: '1' },
  })
  assert.equal('providerId' in calls[0].request.resolve, false)
  assert.equal(calls[0].request.resolve.only, undefined)
  assert.deepEqual(calls[0].document, { uri: 'a.java', text: 'alpha\n' })
})

test('resolveCodeActionViaV2：缺 data / 业务失败 / 空结果都给可读失败', async () => {
  const noData = await v2.resolveCodeActionViaV2(bridgeWith(), { ...PARAMS, range: RANGE(0, 0, 0, 1) }, { title: 'x', hasEdit: false })
  assert.equal(noData.ok, false)
  assert.match(noData.message, /did not provide enough data/u)

  const failed = await v2.resolveCodeActionViaV2(
    bridgeWith({
      requestFeature: async () => ({
        ok: false,
        feature: 'codeActions',
        failure: { code: 'timeout', message: 'provider timed out' },
      }),
    }),
    { ...PARAMS, range: RANGE(0, 0, 0, 1) },
    { title: 'x', data: { id: 1 }, hasEdit: false },
  )
  assert.equal(failed.ok, false)
  assert.match(failed.message, /provider timed out/u)

  const empty = await v2.resolveCodeActionViaV2(
    bridgeWith({ requestFeature: async () => ({ ok: true, feature: 'codeActions', value: [] }) }),
    { ...PARAMS, range: RANGE(0, 0, 0, 1) },
    { title: 'Extract', data: { id: 1 }, hasEdit: false },
  )
  assert.equal(empty.ok, false)
  assert.match(empty.message, /no result when resolving "Extract"/u)

  const noResponse = await v2.resolveCodeActionViaV2(
    bridgeWith({ requestFeature: async () => undefined }),
    { ...PARAMS, range: RANGE(0, 0, 0, 1) },
    { title: 'Extract', data: { id: 1 }, hasEdit: false },
  )
  assert.equal(noResponse.ok, false)
  assert.match(noResponse.message, /did not respond/u)
})

test('runCodeAction：data-only 动作先 resolve 再应用；解析抛错 / 解析后仍无 edit 回 stage:resolve', async () => {
  const dataOnly = v2.normalizeCodeAction({ title: 'Extract', kind: 'refactor', data: { id: 1 } })
  const edit = { changes: [{ uri: 'a.java', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'X' }] }] }
  const timeline = []
  const resolved = await v2.runCodeAction(dataOnly, {
    resolveAction: async (action) => {
      timeline.push(`resolve:${action.title}`)
      return { ...action, edit }
    },
    applyEdit: async (applied) => {
      timeline.push('apply')
      assert.equal(applied, edit)
      return true
    },
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.appliedEdit, true)
  assert.equal(resolved.action.edit, edit)
  assert.deepEqual(timeline, ['resolve:Extract', 'apply'])

  const resolveThrew = await v2.runCodeAction(dataOnly, {
    resolveAction: async () => {
      throw new Error('language server exploded')
    },
  })
  assert.equal(resolveThrew.ok, false)
  assert.equal(resolveThrew.stage, 'resolve')
  assert.match(resolveThrew.message, /language server exploded/u)

  const resolveEmpty = await v2.runCodeAction(dataOnly, {
    resolveAction: async (action) => ({ ...action, data: undefined }),
  })
  assert.equal(resolveEmpty.ok, false)
  assert.equal(resolveEmpty.stage, 'resolve')
  assert.match(resolveEmpty.message, /did not produce an edit or command/u)
})

test('runCodeAction / codeActionSelectabilityOf：命令执行器收到来源 providerId', async () => {
  const action = v2.normalizeCodeAction({
    title: 'Refactor',
    kind: 'refactor.change.signature',
    providerId: 'java#jdtls',
    command: { title: 'Apply', command: 'java.action.applyRefactoringCommand', arguments: ['changeSignature', { a: 1 }] },
  })
  const seen = []
  const selectability = v2.codeActionSelectabilityOf(action, {
    executeCommand: async () => true,
    canExecuteCommand: (_command, _args, context) => {
      seen.push(context?.providerId)
      return context?.providerId === 'java#jdtls'
    },
  })
  assert.equal(selectability.selectable, true)
  assert.deepEqual(seen, ['java#jdtls'])
  const outcome = await v2.runCodeAction(action, {
    executeCommand: async (command, args, context) => {
      seen.push([command, args, context?.providerId])
      return true
    },
    canExecuteCommand: () => true,
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.executedCommand, true)
  assert.deepEqual(seen[1], ['java.action.applyRefactoringCommand', ['changeSignature', { a: 1 }], 'java#jdtls'])

  // data-only 的未解析动作：有 resolveAction 才可选（mode:'resolve'），否则不可选。
  const unresolved = v2.normalizeCodeAction({ title: 'Extract', kind: 'refactor', data: { id: 1 } })
  assert.equal(v2.codeActionSelectabilityOf(unresolved).selectable, false)
  const resolvable = v2.codeActionSelectabilityOf(unresolved, { resolveAction: async (action) => action })
  assert.equal(resolvable.selectable, true)
  assert.equal(resolvable.mode, 'resolve')
})

test('runCodeAction：带 edit 的 Volar 客户端提示命令 editor.action.rename 被忽略，真实编辑保留', async () => {
  const edit = { changes: [{ uri: 'src/App.vue', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'const newLocal = 1 + 2' }] }] }
  const action = v2.normalizeCodeAction({
    title: 'Extract to constant in enclosing scope',
    kind: 'refactor.extract.constant',
    providerId: 'vue#language-server',
    edit,
    command: { title: 'Rename extracted symbol', command: 'editor.action.rename', arguments: ['volar-embedded-content://x'] },
  })
  let executed = 0
  const outcome = await v2.runCodeAction(action, {
    executeCommand: async () => {
      executed += 1
      return true
    },
    canExecuteCommand: () => true,
    applyEdit: async (applied) => {
      assert.deepEqual(applied, edit)
      return true
    },
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.appliedEdit, true)
  assert.equal(outcome.executedCommand, false)
  assert.equal(executed, 0, 'client-side editor.action.* hint must not be sent through workspace/executeCommand')

  // 语言服务自己的命令必须继续执行；失败时仍会回滚 edit。
  let rolledBack = 0
  const failed = await v2.runCodeAction(
    v2.normalizeCodeAction({
      title: 'Extract',
      providerId: 'typescript#language-server',
      edit,
      command: { title: 'Apply', command: '_typescript.applyRefactoring', arguments: [] },
    }),
    {
      executeCommand: async () => {
        throw new Error('apply failed')
      },
      canExecuteCommand: () => true,
      applyEdit: async () => true,
      revertEdit: async () => {
        rolledBack += 1
        return true
      },
    },
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.stage, 'command')
  assert.equal(failed.rolledBack, true)
  assert.equal(rolledBack, 1)
})

test('executeLspCommandViaV2 / HTTP 桥：请求路径与 Body、成功预览、业务失败、网络失败归一', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      async json() {
        return { ok: true, value: { analytics: 1 }, appliedEdits: [{ ok: true, issues: [], files: [], affected: [] }] }
      },
    }
  }
  const bridge = v2.createHttpLanguageFeatureBridge({ fetchImpl, baseUrl: 'http://127.0.0.1:1' })
  const result = await v2.executeLspCommandViaV2(bridge, {
    root: '/w',
    sessionId: 's1',
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'java.action.demo',
    args: ['a', 2],
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:1/devtools-languages/execute-command')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    root: '/w',
    sessionId: 's1',
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'java.action.demo',
    arguments: ['a', 2],
  })

  const businessFailure = await v2.executeLspCommandViaV2(
    {
      executeCommand: async () => ({
        ok: false,
        failure: { code: 'unsupported', message: 'server does not advertise x' },
      }),
    },
    { root: '/w', languageId: 'java', providerId: 'java#jdtls', command: 'x' },
  )
  assert.equal(businessFailure.ok, false)
  assert.match(businessFailure.failure.message, /does not advertise x/u)

  const noPort = await v2.executeLspCommandViaV2({ requestFeature: async () => undefined }, {
    root: '/w',
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'x',
  })
  assert.equal(noPort.ok, false)
  assert.equal(noPort.failure.code, 'unsupported')

  const empty = await v2.executeLspCommandViaV2(
    {
      executeCommand: async () => {
        throw new Error('network down')
      },
    },
    { root: '/w', languageId: 'java', providerId: 'java#jdtls', command: 'x' },
  )
  assert.equal(empty.ok, false)
  assert.match(empty.failure.message, /network down/u)
})

test('openV2RefactorMenu：请求 refactor 动作 → resolve → 本地应用并保存', async () => {
  const dom = installDom()
  try {
    const requests = []
    const resolvedWires = []
    const bridge = bridgeWith({
      async requestFeature(input) {
        requests.push(input)
        if (input.request.resolve !== undefined) {
          resolvedWires.push(input.request.resolve)
          return {
            ok: true,
            feature: 'codeActions',
            value: [
              {
                title: 'Extract to method',
                kind: 'refactor.extract.function',
                edit: { changes: [{ uri: 'a.java', edits: [{ range: RANGE(0, 0, 0, 5), newText: 'beta' }] }] },
              },
            ],
          }
        }
        return {
          ok: true,
          feature: 'codeActions',
          value: [
            { title: 'Extract to method', kind: 'refactor.extract.function', data: { pid: 1, rid: 0 } },
            { title: 'Inline Method', kind: 'refactor.inline', command: { title: 'Inline', command: 'x.inline' } },
          ],
        }
      },
      executeCommand: async () => ({ ok: true, value: null, appliedEdits: [] }),
    })
    const view = fakeView('alpha\n')
    let saves = 0
    const outcome = await refactor.openV2RefactorMenu(view, {
      ...PARAMS,
      bridge,
      save: () => {
        saves += 1
        assert.equal(view.text, 'beta\n')
      },
    })
    assert.equal(outcome, 'shown')
    const actionsRequest = requests.find((request) => request.request.resolve === undefined)
    assert.equal(actionsRequest.feature, 'codeActions')
    assert.deepEqual(actionsRequest.request.context.only, ['refactor'])
    assert.deepEqual(actionsRequest.request.range, RANGE(0, 0, 0, 0))
    assert.deepEqual(actionsRequest.request.context, {
      diagnostics: [],
      triggerKind: 'invoked',
      only: ['refactor'],
    })
    assert.deepEqual(actionsRequest.document, { uri: 'a.java', text: 'alpha\n' })

    const buttons = dom.created.filter((element) => element.tagName === 'BUTTON')
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0].textContent, 'Extract to method')
    buttons[0].click()
    // 本地 dispatch 后留出一帧/一次 React 提交再保存（见 v2-refactor 的 saveAfterRefactor）。
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.deepEqual(resolvedWires, [
      { title: 'Extract to method', kind: 'refactor.extract.function', isPreferred: false, data: { pid: 1, rid: 0 } },
    ])
    assert.equal(view.text, 'beta\n')
    assert.equal(saves, 1)
    assert.equal(view.dispatches.length, 1)
  } finally {
    dom.restore()
  }
})

test('openV2RefactorMenu：文档在菜单打开后变化 → 拒绝应用并提示；空结果 / 失败有提示', async () => {
  const dom = installDom()
  try {
    const bridge = bridgeWith({
      requestFeature: async () => ({
        ok: true,
        feature: 'codeActions',
        value: [{ title: 'Extract', kind: 'refactor.extract.function', data: { id: 1 } }],
      }),
    })
    const view = fakeView('alpha\n')
    await refactor.openV2RefactorMenu(view, { ...PARAMS, bridge })
    const button = dom.created.find((element) => element.tagName === 'BUTTON')
    view.dispatch({ changes: { from: 0, to: 1, insert: 'Z' } })
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(view.text, 'Zlpha\n', 'stale action must not touch the document')
    const notices = view.appended.map((node) => node.textContent)
    assert.ok(notices.some((text) => /document changed/u.test(text)), JSON.stringify(notices))

    const emptyView = fakeView('alpha\n')
    const empty = await refactor.openV2RefactorMenu(emptyView, {
      ...PARAMS,
      bridge: bridgeWith({ requestFeature: async () => ({ ok: true, feature: 'codeActions', value: [] }) }),
    })
    assert.equal(empty, 'empty')
    assert.ok(emptyView.appended.some((node) => /No refactorings/u.test(node.textContent)))

    const failed = await refactor.openV2RefactorMenu(fakeView('alpha\n'), {
      ...PARAMS,
      bridge: bridgeWith({
        requestFeature: async () => ({
          ok: false,
          feature: 'codeActions',
          failure: { code: 'timeout', message: 'language server timed out after 30000ms' },
        }),
      }),
    })
    assert.equal(failed, 'failed')
  } finally {
    dom.restore()
  }
})

test('callServerOperationViaV2 / HTTP 桥：请求路径与 Body、成功、业务失败、无端口归一', async () => {
  const calls = []
  const bridge = v2.createHttpLanguageFeatureBridge({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true, json: async () => ({ ok: true, value: { form: { title: 'T', fields: [] } } }) }
    },
  })
  const ok = await v2.callServerOperationViaV2(bridge, {
    root: '/w',
    sessionId: 's1',
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'dsh.refactor.prepareForm',
    input: { uri: 'a.java', range: RANGE(0, 0, 0, 1) },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value.form, { title: 'T', fields: [] })
  assert.equal(calls[0].url, 'http://127.0.0.1:1/devtools-languages/server-operation')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    root: '/w',
    sessionId: 's1',
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'dsh.refactor.prepareForm',
    input: { uri: 'a.java', range: RANGE(0, 0, 0, 1) },
  })

  const failed = await v2.callServerOperationViaV2(
    { serverOperation: async () => ({ ok: false, failure: { code: 'provider-failed', message: 'bad signature' } }) },
    { root: '/w', languageId: 'java', providerId: 'java#jdtls', operation: 'x' },
  )
  assert.equal(failed.ok, false)
  assert.match(failed.failure.message, /bad signature/u)

  const noPort = await v2.callServerOperationViaV2(
    { requestFeature: async () => undefined },
    { root: '/w', languageId: 'java', providerId: 'java#jdtls', operation: 'x' },
  )
  assert.equal(noPort.ok, false)
  assert.equal(noPort.failure.code, 'unsupported')

  const threw = await v2.callServerOperationViaV2(
    { serverOperation: async () => { throw new Error('bridge broke') } },
    { root: '/w', languageId: 'java', providerId: 'java#jdtls', operation: 'x' },
  )
  assert.equal(threw.ok, false)
  assert.match(threw.failure.message, /bridge broke/u)
})

test('openV2RefactorMenu：需要输入的动作 → prepareForm 表单 → applyForm 拿 WorkspaceEdit → 应用并保存', async () => {
  const dom = installDom()
  try {
    const operations = []
    const bridge = bridgeWith({
      requestFeature: async () => ({
        ok: true,
        feature: 'codeActions',
        value: [
          {
            title: "Change signature for 'compute'",
            kind: 'refactor.change.signature',
            providerId: 'java#jdtls',
            command: {
              title: 'Change signature',
              command: 'java.action.applyRefactoringCommand',
              arguments: ['changeSignature', { textDocument: { uri: 'file:///w/a.java' } }],
            },
          },
        ],
      }),
      serverOperation: async (params) => {
        operations.push(params)
        if (params.operation === 'dsh.refactor.prepareForm') {
          assert.equal(params.providerId, 'java#jdtls')
          assert.deepEqual(params.input.action.kind, 'refactor.change.signature')
          assert.deepEqual(params.input.action.command.command, 'java.action.applyRefactoringCommand')
          return {
            ok: true,
            value: {
              form: {
                title: 'Change Signature — compute',
                description: 'Edit the method signature.',
                fields: [
                  { id: 'methodName', label: 'Method name', kind: 'text', value: 'compute' },
                  { id: 'modifier', label: 'Visibility', kind: 'select', value: 'public', options: [{ value: 'public', label: 'public' }] },
                  { id: 'parameters', label: 'Parameters', kind: 'textarea', value: 'int a\nint b' },
                ],
                state: { info: { methodIdentifier: '=Sample#compute', methodName: 'compute' } },
              },
            },
          }
        }
        assert.equal(params.operation, 'dsh.refactor.applyForm')
        return {
          ok: true,
          value: {
            edit: {
              changes: [{ uri: 'a.java', edits: [{ range: RANGE(0, 0, 0, 7), newText: 'computeRenamed' }] }],
            },
          },
        }
      },
    })
    const view = fakeView('compute\n')
    let saves = 0
    const outcome = await refactor.openV2RefactorMenu(view, {
      ...PARAMS,
      bridge,
      save: () => {
        saves += 1
        assert.equal(view.text, 'computeRenamed\n')
      },
    })
    assert.equal(outcome, 'shown')
    const actionButton = dom.created.find((element) => element.tagName === 'BUTTON')
    actionButton.click()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(operations.length, 1)
    assert.equal(operations[0].operation, 'dsh.refactor.prepareForm')
    assert.equal(view.text, 'compute\n', 'form must not change the document before Apply')

    const field = (id) => dom.created.find((element) => element.dataset.v2RefactorField === id)
    field('methodName').value = 'computeRenamed'
    field('parameters').value = 'int a\nint b\nString tag = "x"'
    const apply = dom.created.find((element) => element.tagName === 'BUTTON' && element.textContent === 'Apply')
    assert.ok(apply !== undefined, 'form should have an Apply button')
    apply.click()
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(operations.length, 2)
    assert.equal(operations[1].operation, 'dsh.refactor.applyForm')
    assert.deepEqual(operations[1].input.values, {
      methodName: 'computeRenamed',
      modifier: 'public',
      parameters: 'int a\nint b\nString tag = "x"',
    })
    assert.deepEqual(operations[1].input.state, { info: { methodIdentifier: '=Sample#compute', methodName: 'compute' } })
    assert.equal(view.text, 'computeRenamed\n')
    assert.equal(saves, 1)
    assert.equal(view.dispatches.length, 1)
  } finally {
    dom.restore()
  }
})
