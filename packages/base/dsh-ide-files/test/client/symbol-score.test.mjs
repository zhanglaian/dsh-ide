// 符号打分的纯函数测试（附 A.3 的五条规则）。
//
// 规则错不会报错，只会「点 A 跳到 B」—— 所以每条分都要单独钉住。
import assert from 'node:assert/strict'
import test from 'node:test'

const { javaScoreContext, rankSymbols, sameModule, scoreSymbol, SYMBOL_SCORES } = await import(
  '../../.scratch/client/client/editor/symbol-score.js'
)

/** 造一个候选。 */
function hit(overrides = {}) {
  return {
    kind: 'method',
    name: 'find',
    container: 'com.shop.user.UserService',
    file: 'src/main/java/com/shop/user/UserService.java',
    line: 42,
    ...overrides,
  }
}

/** 基础上下文（同一文件）。 */
function context(overrides = {}) {
  return {
    path: 'src/main/java/com/shop/user/UserService.java',
    packageName: 'com.shop.user',
    container: 'UserService',
    imports: [],
    ...overrides,
  }
}

test('五条规则的分值固定（改分值必须同步改文档）', () => {
  assert.deepEqual(SYMBOL_SCORES, {
    sameFile: 100,
    sameContainer: 50,
    explicitImport: 30,
    samePackage: 20,
    sameModule: 10,
  })
})

test('★ 同文件 +100', () => {
  const score = scoreSymbol(hit(), context({ container: undefined, imports: [] }))
  assert.ok(score >= 100)
  assert.equal(scoreSymbol(hit({ file: 'src/main/java/other/B.java' }), context({ container: undefined, packageName: undefined, imports: [] })), 0)
})

test('★ 同类 / 外层类 +50（扫描器给 FQN，本地给链，两边都要认）', () => {
  const sameClass = scoreSymbol(hit(), context({ path: 'x/B.java', packageName: undefined, imports: [] }))
  // 同文件 0 + 同类 50 + 同 package 0（未给）+ 同模块 0
  assert.equal(sameClass, 50)
  const outer = scoreSymbol(
    hit({ container: 'com.shop.user.UserService', file: 'y/C.java' }),
    context({ path: 'x/B.java', packageName: undefined, container: 'UserService.Inner', imports: [] }),
  )
  assert.equal(outer, 50, '外层类的成员应当命中「同类或外层」')
  const unrelated = scoreSymbol(
    hit({ container: 'com.shop.other.OrderService', file: 'y/C.java' }),
    context({ path: 'x/B.java', packageName: undefined, imports: [] }),
  )
  assert.equal(unrelated, 0)
})

test('★ 显式 import +30（普通 / 通配 / static）', () => {
  const base = { path: 'x/B.java', packageName: undefined, container: undefined }
  assert.equal(scoreSymbol(hit(), context({ ...base, imports: ['com.shop.user.UserService'] })), 30)
  assert.equal(scoreSymbol(hit(), context({ ...base, imports: ['com.shop.user.*'] })), 30)
  assert.equal(scoreSymbol(hit(), context({ ...base, imports: ['com.shop.user.UserService.find'] })), 30)
  assert.equal(scoreSymbol(hit(), context({ ...base, imports: ['com.shop.other.*'] })), 0)
})

test('★ 同 package +20', () => {
  const base = { path: 'x/B.java', container: undefined, imports: [] }
  assert.equal(scoreSymbol(hit(), context({ ...base })), 20)
  assert.equal(scoreSymbol(hit(), context({ ...base, packageName: 'com.shop.order' })), 0)
})

test('★ 同模块 +10（Maven 多模块按 /src/ 前的目录判）', () => {
  assert.equal(sameModule('user-service/src/main/java/A.java', 'user-service/src/main/java/B.java'), true)
  assert.equal(sameModule('user-service/src/main/java/A.java', 'order-service/src/main/java/B.java'), false)
  assert.equal(sameModule('A.java', 'B.java'), false)
})

test('★ rankSymbols：唯一最高分直接给 best', () => {
  const hits = [
    hit({ file: 'src/main/java/com/shop/order/OrderService.java', line: 10 }),
    hit({ file: 'src/main/java/com/shop/user/UserService.java', line: 42 }),
  ]
  const ranked = rankSymbols(hits, context())
  assert.ok(ranked.best !== undefined)
  assert.equal(ranked.best.file, 'src/main/java/com/shop/user/UserService.java')
  assert.deepEqual(ranked.candidates, [])
})

test('★ rankSymbols：同分 → 弹候选（不偷偷挑一个）', () => {
  const fileA = 'src/main/java/com/shop/user/A.java'
  const fileB = 'src/main/java/com/shop/user/B.java'
  const hits = [
    hit({ file: fileA, line: 5, container: 'com.shop.user.A' }),
    hit({ file: fileB, line: 7, container: 'com.shop.user.B' }),
  ]
  const ranked = rankSymbols(hits, context({ path: 'src/main/java/com/shop/user/C.java' }))
  assert.equal(ranked.best, undefined)
  assert.equal(ranked.candidates.length, 2)
})

test('★ 0 个候选返回空（提示「未找到」由 UI 做）', () => {
  const ranked = rankSymbols([], context())
  assert.equal(ranked.best, undefined)
  assert.deepEqual(ranked.candidates, [])
})

test('★ javaScoreContext 从 Java 源码抽 package / import', () => {
  const text = [
    'package com.shop.user;',
    'import java.util.List;',
    'import static com.shop.common.Utils.isEmpty;',
    'import com.shop.order.*;',
    'class A {}',
  ].join('\n')
  const parsed = javaScoreContext(text, 'src/main/java/com/shop/user/A.java', 'A')
  assert.equal(parsed.packageName, 'com.shop.user')
  assert.deepEqual(parsed.imports, ['java.util.List', 'com.shop.common.Utils.isEmpty', 'com.shop.order.*'])
  assert.equal(parsed.container, 'A')
})
