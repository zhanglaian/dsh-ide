/**
 * 宿主内核测试共用的小工厂（不是测试文件；node --test test/*.test.mjs 不会收集它）。
 * 只用纯数据与纯函数，不依赖内核实现细节。
 */

export const POSITION = { line: 0, character: 0 }
export const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
export const HOVER = { contents: { kind: 'plaintext', value: 'hover' } }

/** 构造语言描述符（shared v2 的 `LanguageDescriptor` 形状）。 */
export function makeLanguage({ id = 'fake', name = 'Fake', extensions, fileNames, firstLine } = {}) {
  return {
    id,
    name,
    fileMatch: {
      extensions: extensions ?? [`.${id}`],
      ...(fileNames === undefined ? {} : { fileNames }),
      ...(firstLine === undefined ? {} : { firstLine }),
    },
  }
}

/** 构造 Feature 型 provider 描述符（language scope，默认语言 `fake`）。 */
export function makeFeatureDescriptor({ id, role = 'native-semantic', features = ['hover'], ...rest }) {
  return {
    id,
    role,
    name: id,
    scope: 'language',
    languages: ['fake'],
    features: features.map((feature) =>
      typeof feature === 'string' ? { id: feature, version: 1 } : feature,
    ),
    ...rest,
  }
}

/** 构造角色型 provider 描述符（language scope 默认语言 `fake`；其它 scope 不带 languages）。 */
export function makeRoleDescriptor({ id, role, capabilities, ...rest }) {
  const scope = rest.scope ?? 'language'
  return {
    id,
    role,
    name: id,
    scope,
    ...(scope === 'language' ? { languages: ['fake'] } : {}),
    capabilities,
    ...rest,
  }
}

/** 实现对象通常就是描述符 + 方法（与 ProviderImplementation 的契约一致）。 */
export function makeImplementation(descriptor, methods = {}) {
  return { ...descriptor, ...methods }
}

export function hoverRequest(uri = 'a.fake') {
  return { uri, position: POSITION }
}

export function diagnostic(message = 'lint', extra = {}) {
  return { uri: 'a.fake', range: RANGE, severity: 'error', code: 'X', message, ...extra }
}

export function codeActionsRequest(uri = 'a.fake') {
  return { uri, range: RANGE, context: { diagnostics: [] } }
}

export function formattingRequest(uri = 'a.fake') {
  return { uri, options: { tabSize: 2, insertSpaces: true } }
}

export function rangeFormattingRequest(uri = 'a.fake') {
  return { uri, range: RANGE, options: { tabSize: 2, insertSpaces: true } }
}

/** 四个端口的桩（只用于检查裁剪结果，不真正调用）。 */
export function fakePorts() {
  return {
    execution: {
      async exec() {
        throw new Error('not used')
      },
      async start() {
        throw new Error('not used')
      },
    },
    workspace: {
      async list() {
        return []
      },
      async readFile() {
        return undefined
      },
      async exists() {
        return false
      },
      async search() {
        return []
      },
    },
    external: {
      async readFile() {
        return undefined
      },
      async list() {
        return []
      },
    },
    network: {
      async fetch() {
        return { status: 200, body: '' }
      },
    },
  }
}
