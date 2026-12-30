/**
 * LSP 引擎 / 端到端测试共用的小工具（非测试文件；node --test test/*.test.mjs 不收集 fixtures）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FEATURE_IDS } from '@zhangzhian/dsh-ide-shared/language-v2'

export { FEATURE_IDS }

export const SERVER_PATH = fileURLToPath(new URL('./fake-lsp-server.mjs', import.meta.url))

/** 建一个真实临时工作区目录 + 日志路径；cleanup 递归删目录。 */
export function makeTempWorkspace(prefix = 'dsh-lsp-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return {
    root,
    logPath: path.join(root, '.fake-lsp', 'server.jsonl'),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 轮询等待 predicate 返回真值；超时抛带 label 的错误。 */
export async function waitFor(predicate, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/** 读假 server 的 JSONL 日志（文件不存在为空数组）。 */
export function readLog(logPath) {
  if (!fs.existsSync(logPath)) return []
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { malformed: line }
      }
    })
}

/** 等待日志里出现满足 predicate 的一行。 */
export function waitForLog(logPath, predicate, options = {}) {
  return waitFor(() => readLog(logPath).find(predicate), { label: 'server log entry', ...options })
}

/** 日志里收到的请求（按方法过滤）。 */
export function requestsOf(logPath, method) {
  return readLog(logPath)
    .filter((line) => line.dir === 'recv' && line.message?.method !== undefined && line.message.id !== undefined)
    .filter((line) => method === undefined || line.message.method === method)
    .map((line) => line.message)
}

/** 日志里收到的通知（按方法过滤）。 */
export function notificationsOf(logPath, method) {
  return readLog(logPath)
    .filter((line) => line.dir === 'recv' && line.message?.method !== undefined && (line.message.id === undefined || line.message.id === null))
    .filter((line) => method === undefined || line.message.method === method)
    .map((line) => line.message)
}

/** 日志里服务端发出的通知（按方法过滤）。 */
export function sentNotificationsOf(logPath, method) {
  return readLog(logPath)
    .filter((line) => line.dir === 'send' && line.message?.method !== undefined && (line.message.id === undefined || line.message.id === null))
    .filter((line) => method === undefined || line.message.method === method)
    .map((line) => line.message)
}

/** 日志里客户端对服务端主动请求的响应（id 9001..9005 等）。 */
export function responsesOf(logPath, id) {
  return readLog(logPath)
    .filter((line) => line.dir === 'recv' && line.message?.method === undefined && line.message?.id === id)
    .map((line) => line.message)
}

/** 构造一个 language-server provider（descriptor + 实现），可选参数全部可覆盖。 */
export function makeFakeLspProvider(options = {}) {
  const {
    packId = 'fake-lsp-pack',
    localId = 'server',
    languageId = 'fakelang',
    features = FEATURE_IDS,
    logPath,
    args = [],
    env = {},
    settings,
    languageIdMap = { [languageId]: 'fake-lsp-lang' },
    initializationOptions = { token: 'init-token' },
    resolveServer,
    recoverStartupFailure,
  } = options
  const descriptor = {
    id: `${packId}#${localId}`,
    role: 'language-server',
    name: 'Fake LSP server',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    features: features.map((id) => ({ id, version: 1 })),
  }
  const resolveContexts = []
  const settingsContexts = []
  const implementation = {
    ...descriptor,
    async resolveServer(context) {
      resolveContexts.push(context)
      if (resolveServer !== undefined) return resolveServer(context)
      return {
        command: process.execPath,
        args: [SERVER_PATH, `--log=${logPath}`, ...args],
        env: { ...env },
        languageIdMap,
        initializationOptions,
      }
    },
    ...(settings === undefined
      ? {}
      : {
          async settingsFor(context) {
            settingsContexts.push(context)
            return typeof settings === 'function' ? await settings(context) : settings
          },
        }),
    ...(recoverStartupFailure === undefined
      ? {}
      : {
          async recoverStartupFailure(context) {
            return await recoverStartupFailure(context)
          },
        }),
  }
  return {
    providerId: descriptor.id,
    descriptor,
    implementation,
    resolveContexts,
    settingsContexts,
    packId,
    languageId,
  }
}

/** 语言描述符。 */
export function makeLanguage(languageId = 'fakelang') {
  return { id: languageId, name: 'Fake Lang', fileMatch: { extensions: [`.${languageId}`] } }
}

/** 与 provider 一一对应的 pack manifest。 */
export function makeManifest({
  packId = 'fake-lsp-pack',
  languageId = 'fakelang',
  localId = 'server',
  features = FEATURE_IDS,
  permissions = ['process.exec', 'project.read'],
} = {}) {
  return {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: packId,
    name: 'Fake LSP Pack',
    languages: [{ id: languageId, name: 'Fake Lang', extensions: [`.${languageId}`] }],
    editor: [{ id: `${languageId}-editor`, languageId }],
    providers: [
      {
        id: localId,
        role: 'language-server',
        name: 'Fake LSP server',
        scope: 'language',
        languages: [languageId],
        priority: 10,
        features: features.map((id) => ({ id, version: 1 })),
      },
    ],
    permissions,
  }
}

/** 可变文档源：docs/versions 供测试改写；write() 递增版本。 */
export function makeDocumentSource(initial = { 'a.fakelang': 'fake line\n' }, versions = {}) {
  const docs = new Map(Object.entries(initial))
  const knownVersions = new Map(Object.entries(versions))
  const calls = []
  return {
    docs,
    versions: knownVersions,
    calls,
    write(uri, content) {
      docs.set(uri, content)
      knownVersions.set(uri, (knownVersions.get(uri) ?? 1) + 1)
    },
    remove(uri) {
      docs.delete(uri)
    },
    documentSource: {
      async readFile(uri, root) {
        calls.push({ op: 'readFile', uri, ...(root === undefined ? {} : { root }) })
        return docs.get(uri)
      },
      async versionOf(uri, root) {
        calls.push({ op: 'versionOf', uri, ...(root === undefined ? {} : { root }) })
        return docs.has(uri) ? (knownVersions.get(uri) ?? 1) : undefined
      },
    },
  }
}

/** 每个 feature 一个合法请求（与 shared validateFeatureRequest 对齐）。 */
export function validRequest(feature, uri = 'a.fakelang') {
  const position = { line: 0, character: 0 }
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
  const options = {
    tabSize: 2,
    insertSpaces: true,
    trimTrailingWhitespace: false,
    insertFinalNewline: true,
    trimFinalNewlines: false,
  }
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'hover':
    case 'documentHighlight':
      return { uri, position }
    case 'references':
      return { uri, position, context: { includeDeclaration: true } }
    case 'completion':
      return { uri, position, context: { triggerKind: 'triggerCharacter', triggerCharacter: '.' } }
    case 'signatureHelp':
      return { uri, position, context: { triggerKind: 'triggerCharacter', triggerCharacter: '(', isRetrigger: false } }
    case 'documentSymbols':
    case 'foldingRange':
    case 'semanticTokens':
    case 'diagnostics':
      return { uri }
    case 'workspaceSymbols':
      return { query: 'Fake' }
    case 'rename':
      return { uri, position, newName: 'renamedThing' }
    case 'formatting':
      return { uri, options }
    case 'rangeFormatting':
      return { uri, range, options }
    case 'codeActions':
      return {
        uri,
        range,
        context: {
          diagnostics: [
            {
              uri,
              range,
              severity: 'error',
              code: 'E1',
              source: 'fake',
              message: 'diag',
              related: [{ location: { uri: 'related.fake', range }, message: 'more' }],
              tags: ['unnecessary'],
            },
          ],
          only: ['quickfix'],
          triggerKind: 'invoked',
        },
      }
    case 'selectionRange':
      return { uri, positions: [{ line: 0, character: 0 }, { line: 1, character: 2 }] }
    case 'inlayHints':
      return { uri, range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } } }
    case 'callHierarchyPrepare':
    case 'typeHierarchyPrepare':
      return { uri, position }
    case 'callHierarchyIncomingCalls':
    case 'callHierarchyOutgoingCalls':
    case 'typeHierarchySupertypes':
    case 'typeHierarchySubtypes':
      return {
        item: {
          name: 'fakeTarget',
          kind: 'function',
          detail: 'target detail',
          uri,
          range,
          selectionRange: range,
          data: { id: 'fake-target-1' },
        },
      }
    default:
      throw new Error(`unknown feature ${String(feature)}`)
  }
}

/** ProviderCallContext 测试桩：收集日志、可传入自定义 signal。 */
export function makeCallContext(providerId, root, options = {}) {
  const logs = []
  const controller = new AbortController()
  return {
    logs,
    controller,
    context: {
      root,
      languageId: options.languageId ?? 'fakelang',
      providerId,
      signal: options.signal ?? controller.signal,
      log: (level, message) => logs.push(`[${level}] ${message}`),
    },
  }
}

/** 从调用里取 ProviderError 的失败信息（断言用）。 */
export async function failureOfCall(promise) {
  try {
    await promise
  } catch (error) {
    return error?.failure ?? { thrown: error }
  }
  return { thrown: undefined, unexpectedSuccess: true }
}
