/**
 * 「客户端描述符 ↔ 宿主方法签名」的线上契约闸门。
 *
 * 背景（这条是真踩过的坑）：
 *   · 本包**没有**导出 `./typert` 严格清单，所以宿主网关走 **SRC 回退** ——
 *     线上参数名直接从**编译后函数源码**的参数名推导（见
 *     `dsh-api-gateway/lib/index.js` 的 `methodParameterNames()`）；
 *   · SRC 推导只认**裸标识符**：默认值、解构、rest 一律
 *     `gateway/signature-invalid`，整个端点直接不可用；
 *   · 客户端 `TYPERT_REMOTE` 里的 `wire` 名字必须和推导出来的逐字相同，
 *     多一个字段就是 `gateway/arguments-invalid: unexpected "xxx"`。
 *
 * 这两类错误都**只在跑起来点下去的时候**才暴露（`git/commit` 加 `flags` 那回就是
 * 这样），所以在这里用源码 + 编译产物做静态闸门。跑法：
 * `pnpm --filter @zhangzhian/dsh-ide-git test`
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { GitService } from '../lib/service.js'

const remoteSource = readFileSync(new URL('../src/client/remote.ts', import.meta.url), 'utf8')

/**
 * 按客户端贡献里的 `gitDescriptor('<method>'` 切块，切出每个端点自己的那段源码。
 *
 * 块边界就是下一个 `gitDescriptor(`：描述符之间没有嵌套，所以切出来的那段
 * 里的 `jsonParameter` 一定是这个端点自己的。
 * @returns 端点名 → 该端点的描述符源码。
 */
function endpointBlocks() {
  const blocks = new Map()
  const marker = "gitDescriptor('"
  for (const chunk of remoteSource.split(marker).slice(1)) {
    const end = chunk.indexOf("'")
    blocks.set(chunk.slice(0, end), chunk.slice(end))
  }
  return blocks
}

/**
 * 照抄网关 `methodParameterNames()` 的推导规则（`dsh-api-gateway/lib/index.js`）。
 *
 * 刻意**逐字复刻**而不是"宽松一点"：这里宽松了，线上就会在用户点提交的那一刻炸。
 * @param fn - 编译后的宿主方法。
 * @returns 参数名列表。
 * @throws 参数不是唯一裸标识符时抛错（和网关一样）。
 */
function parameterNames(fn) {
  const source = Function.prototype.toString.call(fn)
  const open = source.indexOf('(')
  const close = source.indexOf(')', open + 1)
  assert.ok(open >= 0 && close >= 0, `方法源码里找不到参数表：${source.slice(0, 60)}`)
  const body = source.slice(open + 1, close).trim()
  if (body === '') return []
  const names = []
  for (const part of body.split(',').map((item) => item.trim())) {
    assert.match(
      part,
      /^[$A-Z_a-z][$\w]*$/u,
      `参数 ${JSON.stringify(part)} 不是裸标识符 —— 网关 SRC 推导会判 ` +
        'gateway/signature-invalid（不能用默认值 / 解构 / rest）',
    )
    assert.ok(!names.includes(part), `参数名 ${part} 重复`)
    names.push(part)
  }
  return names
}

test('每个客户端端点都有宿主方法，且签名能被网关的 SRC 推导解析', () => {
  const blocks = endpointBlocks()
  assert.ok(blocks.size > 40, `客户端贡献里应该有一大批端点，实际只认出 ${blocks.size} 个`)
  for (const method of blocks.keys()) {
    const fn = GitService.prototype[method]
    assert.equal(typeof fn, 'function', `客户端挂着 git/${method}，宿主 GitService 上没有这个方法`)
    parameterNames(fn)
  }
})

test('客户端 wire 名字与宿主参数名逐字一致（多一个 = unexpected，少一个 = missing）', () => {
  for (const [method, block] of endpointBlocks()) {
    const names = parameterNames(GitService.prototype[method])
    const streamed = /cancellation:\s*\{\s*parameter:\s*'signal'/.test(block)
    if (streamed) {
      assert.ok(names.includes('signal'), `git/${method} 声明了 cancellation，宿主签名里却没有 signal`)
    }
    const business = streamed ? names.slice(0, -1) : names
    // 网关按 lookup 把 `workspaceFileScope` 解析出来，线上字段叫 workspaceFileScopeId；
    // 其余参数名就是线上字段名（`methodParameterNames()` 推 wire 的规则）。
    const usesScope = /SCOPE_PARAMETER/.test(block)
    const declared = [
      ...(usesScope ? ['workspaceFileScopeId'] : []),
      ...[...block.matchAll(/jsonParameter\(OWNER, '([^']+)'/g)].map((match) => match[1]),
    ].sort()
    if (business.length === 0) {
      // 设置页那几个端点本来就不要参数（`effectiveConfig` 一类）。
      assert.match(block, /parameters:\s*\[\s*\]/, `git/${method} 宿主没有参数，客户端描述符必须写 parameters: []`)
      assert.deepEqual(declared, [], `git/${method} 客户端凭空多声明了线上字段`)
      continue
    }
    assert.equal(
      business.includes('workspaceFileScope'),
      usesScope,
      `git/${method} 的 workspace scope 参数和客户端描述符对不上`,
    )
    const expected = business.map((name) => (name === 'workspaceFileScope' ? 'workspaceFileScopeId' : name)).sort()
    assert.deepEqual(declared, expected, `git/${method} 的 wire 名字和宿主参数名对不上`)
  }
})
