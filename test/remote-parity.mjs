// 「手写客户端描述符 ↔ host `@Remote` 方法」的一一对应分析器。
//
// 为什么需要这一层：客户端半是**手写**的（平台的 session controller 是工具生成的），
// 所以「host 加了 `@Remote` 方法、客户端忘了描述符」不会有任何编译期报错 ——
// 只在浏览器里点下去那一刻变成"端点不存在"。反过来更阴：描述符多了 / 参数个数
// 对不上，参数会被**静默丢掉或错位**（`prepareInvocation` 按参数表装配实参），
// 表现是"点了没反应"，日志里一句错话都没有。
//
// 三个组件包（git / runs / files）都是这个形状，所以解析逻辑放在这里共用：
// 每加一个组件包，就少一份"复制粘贴的解析器"。
//
// ⚠️ 参数名比对是**必须**的：host 侧走 SRC 从源码抠名字，客户端的 wire 名是
// 手写的字符串。名字错了就是参数丢了 —— 这是最容易犯、最难查的一类错。
import { readFileSync } from 'node:fs'
import { packagePathOf } from './packages.mjs'

/**
 * 去掉注释。
 *
 * ⚠️ 必须去掉：这些源码里的注释**本身就在讲反例**（"不能写成 `cancellation`"），
 * 不去注释的断言会被自己的文档绊倒。
 * @param text - 源码片段。
 * @returns 只剩代码的文本。
 */
export function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/**
 * 从 `open` 位置开始做括号配对，返回括号内文本。
 * @param text - 全文。
 * @param open - `(` / `[` / `{` 的下标。
 * @param pair - 配对的收尾字符。
 * @returns 括号内的文本。
 */
export function inside(text, open, pair) {
  const close = pair === ')' ? '(' : pair === ']' ? '[' : '{'
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === close) depth += 1
    else if (char === pair) {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, index)
    }
  }
  throw new Error(`括号没有闭合：${text.slice(open, open + 60)}`)
}

/**
 * 按顶层逗号切分（忽略 `<>`、`{}`、`[]`、`()` 里的逗号）。
 * @param text - 逗号分隔的文本。
 * @returns 各段。
 */
export function splitTop(text) {
  const parts = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if ('<{[('.includes(char)) depth += 1
    else if ('>}])'.includes(char)) depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') parts.push(current)
  return parts
}

/**
 * 抠出 host 侧每个 `@Remote` 方法的**线上**参数名。
 *
 * 函数类型的可选参数是进程内回调（例如安装进度），不能过 wire，也不该出现在客户端
 * 描述符里；它们不参与 wire 对齐。除此之外每个参数都必须在描述符里有同名 wire ——
 * 少一个就是 SRC 按名字绑定时的静默丢参。
 *
 * @param serviceSource - `src/service.ts` 的内容。
 * @returns 名字 → `{ params, stream }`。
 */
export function hostMethods(serviceSource) {
  const found = new Map()
  const marker =
    /@Remote(?:\(\s*\{[^}]*\}\s*\))?\s*\n\s*(?:async\s+)?(\*?)\s*([A-Za-z_$][\w$]*)\s*\(/g
  let match
  while ((match = marker.exec(serviceSource)) !== null) {
    const params = splitTop(codeOf(inside(serviceSource, marker.lastIndex - 1, ')')))
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .filter((part) => {
        const colon = part.indexOf(':')
        const type = colon < 0 ? '' : part.slice(colon + 1)
        return !(part.includes('?') && type.includes('=>'))
      })
      .map((part) => part.split(':')[0].replace(/[?=].*$/, '').trim())
    found.set(match[2], { params, stream: match[1] === '*' })
  }
  return found
}

/**
 * 抠出客户端描述符表。
 *
 * @param remoteSource - `src/client/remote.ts` 的内容。
 * @param descriptorName - 描述符工厂函数名（`gitDescriptor` / `filesDescriptor`…）。
 * @param scopeWire - `SCOPE_PARAMETER` 对应的 host 参数名。
 * @param assertFn - 断言函数（`node:assert/strict` 的 `notEqual`）。
 * @returns 名字 → `{ parameters, wires, endpoints, cancellation, stream }`。
 */
export function clientDescriptors(remoteSource, descriptorName, scopeWire, assertFn) {
  const found = new Map()
  const marker = new RegExp(`${descriptorName}\\(\\s*'([\\w$]+)'\\s*,\\s*\\{`, 'g')
  let match
  while ((match = marker.exec(remoteSource)) !== null) {
    const body = codeOf(inside(remoteSource, marker.lastIndex - 1, '}'))
    const arrayAt = body.search(/parameters\s*:\s*\[/)
    assertFn.notEqual(arrayAt, -1, `描述符 ${match[1]} 没有 parameters`)
    const arrayOpen = body.indexOf('[', arrayAt)
    const entries = splitTop(inside(body, arrayOpen, ']')).map((part) => part.trim())
    const wires = []
    const endpoints = []
    for (const entry of entries) {
      if (entry.startsWith('SCOPE_PARAMETER')) {
        // 工作区作用域参数：wire 由网关按 lookup 换掉，name 仍是 host 的第一个参数名。
        wires.push(scopeWire)
        continue
      }
      const json = /^jsonParameter\(\s*[^,]+,\s*'([^']+)'\s*,\s*'([^']+)'\s*\)$/.exec(entry)
      assertFn.notEqual(json, null, `描述符 ${match[1]} 里有认不出的参数写法：${entry}`)
      wires.push(json[1])
      endpoints.push(json[2])
    }
    found.set(match[1], {
      parameters: entries.length,
      wires,
      endpoints,
      cancellation: /\bcancellation\s*:/.test(body),
      stream: /\bmode\s*:\s*'stream'/.test(body),
    })
  }
  return found
}

/**
 * 读一个组件包两半的源码并做全部分析。
 *
 * @param options - 包目录名 + 描述符函数名 + 命名空间。
 * @returns `{ host, client, namespace }`。
 */
export function analyzePackage({ dir, descriptorName, namespace }) {
  const serviceSource = readFileSync(new URL(`packages/${packagePathOf(dir)}/src/service.ts`, root), 'utf8')
  const remoteSource = readFileSync(new URL(`packages/${packagePathOf(dir)}/src/client/remote.ts`, root), 'utf8')
  // 这里的 assert 是分析期的内部校验（"认不出的写法"必须炸），不是被测断言。
  return {
    host: hostMethods(serviceSource),
    client: clientDescriptors(remoteSource, descriptorName, 'workspaceFileScope', {
      notEqual: (actual, expected, message) => {
        if (actual === expected) throw new Error(message ?? '分析器内部断言失败')
      },
    }),
    namespace,
  }
}

const root = new URL('../', import.meta.url)

/**
 * 通用断言组：两个半身一一对应。
 *
 * @param options - `analyzePackage` 的入参 + 最少方法数。
 * @param assert - `node:assert/strict`。
 * @param test - `node:test`。
 */
export function registerParityTests({ dir, descriptorName, namespace, minMethods }, assert, test) {
  const { host, client } = analyzePackage({ dir, descriptorName, namespace })

  test(`${namespace}：host 侧每个 @Remote 方法都有客户端描述符，反之亦然`, () => {
    assert.ok(host.size >= minMethods, `host 侧只找到 ${String(host.size)} 个 @Remote 方法，解析坏了`)
    assert.ok(client.size >= minMethods, `客户端只找到 ${String(client.size)} 个描述符，解析坏了`)
    const missing = [...host.keys()].filter((name) => !client.has(name))
    const extra = [...client.keys()].filter((name) => !host.has(name))
    assert.deepEqual(missing, [], `客户端缺这些描述符：${missing.join(', ')}`)
    assert.deepEqual(extra, [], `客户端多出这些描述符：${extra.join(', ')}`)
  })

  test(`${namespace}：★ 描述符的业务参数个数 = host 参数个数（末尾 signal 不算）`, () => {
    for (const [name, { params }] of host) {
      const descriptor = client.get(name)
      assert.ok(descriptor !== undefined, `${name} 没有描述符`)
      const business = params.at(-1) === 'signal' ? params.length - 1 : params.length
      assert.equal(
        descriptor.parameters,
        business,
        `${name}：host 有 ${String(params.length)} 个参数（${params.join(', ')}），` +
          `业务参数应为 ${String(business)}，描述符里写了 ${String(descriptor.parameters)}`,
      )
    }
  })

  test(`${namespace}：★★ 描述符的 wire 名 = host 的参数名（SRC 按名字绑定实参）`, () => {
    for (const [name, { params }] of host) {
      const descriptor = client.get(name)
      const business = params.at(-1) === 'signal' ? params.slice(0, -1) : params
      assert.deepEqual(
        descriptor.wires,
        business,
        `${name}：描述符的 wire 名 ${descriptor.wires.join(', ')} 和 host 的参数名 ${business.join(', ')} 对不上`,
      )
    }
  })

  test(`${namespace}：★ 每个 jsonParameter 的 endpoint 都是 ${namespace}/<方法名>`, () => {
    for (const [name, descriptor] of client) {
      for (const endpoint of descriptor.endpoints) {
        assert.equal(endpoint, `${namespace}/${name}`, `${name} 的参数用了别的 endpoint：${endpoint}`)
      }
    }
  })

  test(`${namespace}：★ 只有末尾是 signal 的方法才声明 cancellation`, () => {
    for (const [name, { params }] of host) {
      const descriptor = client.get(name)
      const trailing = params.at(-1) === 'signal'
      assert.equal(
        descriptor?.cancellation,
        trailing,
        trailing
          ? `${name} 末尾是 signal，描述符必须写 cancellation: { parameter: 'signal' }`
          : `${name} 没有末尾 signal，描述符不该声明 cancellation`,
      )
    }
  })

  test(`${namespace}：流式方法两边都是流（async * ↔ mode: 'stream'）`, () => {
    for (const [name, { stream }] of host) {
      assert.equal(client.get(name)?.stream, stream, `${name} 的流式标记两边不一致`)
    }
  })

  return { host, client }
}
