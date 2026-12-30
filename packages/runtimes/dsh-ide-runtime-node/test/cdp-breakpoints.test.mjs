/**
 * CDP 断点增强（condition / hitCondition / logMessage）的编译与运行语义单测。
 *
 * 这里不启动 Node / Chrome：把 `compileBreakpointCondition` 生成的表达式放进
 * `node:vm` 沙箱里，用假的 `globalThis` 绑定回调收集输出，逐条验证：
 * - 命中次数操作符（裸整数 = `>= N`，`% N` = N 的倍数）与条件优先计数；
 * - 日志点 `{expr}` 插值、`{{` / `}}` 转义、不暂停；
 * - 条件 / 模板求值错误变成可读 error 输出（条件错误暂停、模板错误继续）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import {
  compileBreakpointCondition,
  createDebugBindingName,
  normalizeBreakpointSpec,
  parseHitCondition,
  parseLogTemplate,
  sameBreakpointSpec,
} from '../lib/debug/cdp-breakpoints.js'

const BINDING = '__dshTestBinding'

/** 归一化 + 编译一个 spec，返回可在 vm 里反复求值的表达式与输出收集器。 */
function harness(spec, { bindingName = BINDING, counterKey = '__dshTestCounter' } = {}) {
  const normalized = normalizeBreakpointSpec(spec)
  assert.equal(normalized.ok, true, normalized.error)
  const expression = compileBreakpointCondition(normalized.spec, {
    bindingName,
    ...(normalized.spec.hitCondition === undefined ? {} : { counterKey }),
    location: 'app.js:4',
  })
  assert.equal(typeof expression, 'string', 'enhanced spec must compile to a condition')
  const outputs = []
  const sandbox = {
    i: 0,
    total: 0,
    obj: { a: 1 },
    [bindingName]: (payload) => {
      outputs.push(JSON.parse(payload))
    },
  }
  vm.createContext(sandbox)
  const run = (vars) => {
    Object.assign(sandbox, vars)
    return vm.runInContext(expression, sandbox)
  }
  return { expression, run, outputs, sandbox }
}

// ─────────────────────────── 归一化 / 校验 ───────────────────────────

test('归一化：trim condition / hitCondition，保留日志模板空白；空字段省略', () => {
  assert.deepEqual(normalizeBreakpointSpec({}), { ok: true, spec: {} })
  assert.deepEqual(
    normalizeBreakpointSpec({ condition: '  i > 1  ', hitCondition: '  == 2 ', logMessage: '   ' }),
    { ok: true, spec: { condition: 'i > 1', hitCondition: '== 2' } },
  )
  assert.deepEqual(normalizeBreakpointSpec({ logMessage: '  indented {i}  ' }), {
    ok: true,
    spec: { logMessage: '  indented {i}  ' },
  })
  const a = normalizeBreakpointSpec({ condition: 'i', logMessage: 'x={i}' })
  const b = normalizeBreakpointSpec({ condition: ' i ', logMessage: 'x={i}' })
  assert.equal(a.ok && b.ok && sameBreakpointSpec(a.spec, b.spec), true)
  const c = normalizeBreakpointSpec({ condition: 'i', logMessage: 'y={i}' })
  assert.equal(a.ok && c.ok && sameBreakpointSpec(a.spec, c.spec), false)
})

test('命中次数解析：支持全部操作符与裸整数（裸整数等价 >= N，= N 同 == N）', () => {
  const cases = [
    ['3', '>=', 3],
    ['>= 3', '>=', 3],
    ['> 3', '>', 3],
    ['== 3', '==', 3],
    ['= 3', '==', 3],
    ['<= 3', '<=', 3],
    ['< 3', '<', 3],
    ['!= 3', '!=', 3],
    ['% 3', '%', 3],
    ['  >=   07  ', '>=', 7],
  ]
  for (const [raw, op, value] of cases) {
    const parsed = parseHitCondition(raw)
    assert.equal(parsed.ok, true, `${raw}: ${parsed.error ?? ''}`)
    assert.deepEqual(parsed.hit, { op, value }, raw)
  }
  for (const bad of ['0', '-1', 'abc', '% 0', '>= 1.5', '>= nope', '+2', '1e3', '>=', '%', '== 0']) {
    const parsed = parseHitCondition(bad)
    assert.equal(parsed.ok, false, `非法命中次数必须被拒绝: ${bad}`)
    assert.match(parsed.error, /invalid hit condition/u)
    assert.match(parsed.error, /expected N or >= N, > N, == N, <= N, < N, != N, % N/u)
    const normalized = normalizeBreakpointSpec({ hitCondition: bad })
    assert.equal(normalized.ok, false, `normalize 也必须拒绝: ${bad}`)
    assert.match(normalized.error, /invalid hit condition/u)
  }
})

test('日志模板解析：{expr} 插值、{{/}} 转义、字符串里的花括号与可读错误', () => {
  const plain = parseLogTemplate('just text')
  assert.deepEqual(plain, { ok: true, parts: [{ kind: 'literal', text: 'just text' }] })

  const mixed = parseLogTemplate('i={i}, obj={{a:1}}, s={"}"+i}, t={ `x${i}` }')
  assert.equal(mixed.ok, true, mixed.error)
  assert.deepEqual(
    mixed.parts.filter((part) => part.kind === 'expression').map((part) => part.source),
    ['i', '"}"+i', '`x${i}`'],
  )
  assert.equal(
    mixed.parts
      .filter((part) => part.kind === 'literal')
      .map((part) => part.text)
      .join(''),
    'i=, obj={a:1}, s=, t=',
  )

  assert.deepEqual(parseLogTemplate('broken {'), { ok: false, error: "unclosed '{' in log message" })
  assert.deepEqual(parseLogTemplate('empty {}'), { ok: false, error: 'empty expression in log message' })
  assert.deepEqual(parseLogTemplate('empty {   }'), {
    ok: false,
    error: 'empty expression in log message',
  })
  const invalid = parseLogTemplate('bad {i +}')
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /invalid expression in log message \{i \+\}/u)

  const normalized = normalizeBreakpointSpec({ logMessage: 'broken {' })
  assert.equal(normalized.ok, false)
  assert.match(normalized.error, /unclosed '\{' in log message/u)
})

test('条件表达式安装时校验语法：语法错误可读失败，引用未知变量 / 运行时抛错仍交给 V8', () => {
  for (const bad of ['i >', 'if (i) {}', 'i ===']) {
    const normalized = normalizeBreakpointSpec({ condition: bad })
    assert.equal(normalized.ok, false, `非法条件语法必须被拒绝: ${bad}`)
    assert.match(normalized.error, /invalid condition expression/u)
  }
  // 语法合法但命中时才会报错的表达式（未知变量）必须能安装，由运行期 error 输出 / 暂停处理。
  assert.deepEqual(normalizeBreakpointSpec({ condition: 'missing > 0' }), {
    ok: true,
    spec: { condition: 'missing > 0' },
  })
})

// ─────────────────────────── 编译形状 ───────────────────────────

test('编译：普通断点不产生 condition；日志点以 return false 结尾，条件/计数/日志按顺序组合', () => {
  assert.equal(
    compileBreakpointCondition(
      normalizeBreakpointSpec({}).spec,
      { bindingName: BINDING, location: 'app.js:1' },
    ),
    undefined,
  )

  const conditionOnly = harness({ condition: 'i > 2' })
  assert.match(conditionOnly.expression, /if\(!\(/u)
  assert.match(conditionOnly.expression, /i > 2/u)
  assert.match(conditionOnly.expression, /return true;\s*\}\)\(\)\s*$/u)
  assert.equal(conditionOnly.expression.includes('c.n+=1'), false)

  const all = harness({ condition: 'i >= 2', hitCondition: '% 3', logMessage: 'i={i}' })
  const condAt = all.expression.indexOf('i >= 2')
  const countAt = all.expression.indexOf('c.n+=1')
  const logAt = all.expression.indexOf('category:"log"')
  assert.ok(condAt >= 0 && countAt > condAt, '条件必须在计数之前')
  assert.ok(logAt > countAt, '日志必须在命中计数通过之后')
  assert.match(all.expression, /globalThis\["__dshTestCounter"\]/u)
  assert.match(all.expression, /return false;\s*\}\)\(\)\s*$/u)

  const logOnly = harness({ logMessage: 'i={i}' })
  assert.match(logOnly.expression, /return false;\s*\}\)\(\)\s*$/u)

  // 不同 counterKey 生成不同计数器访问（替换断点后从 1 重计）。
  const other = harness({ hitCondition: '== 2' }, { counterKey: '__dshOtherCounter' })
  assert.match(other.expression, /globalThis\["__dshOtherCounter"\]/u)
  assert.equal(other.expression.includes('__dshTestCounter'), false)
})

// ─────────────────────────── 运行语义（vm 沙箱） ───────────────────────────

test('条件断点：表达式为真才返回 true（暂停）；抛错写 error 输出并返回 true', () => {
  const cond = harness({ condition: 'i >= 3' })
  const results = [1, 2, 3, 4, 5].map((i) => cond.run({ i }))
  assert.deepEqual(results, [false, false, true, true, true])
  assert.deepEqual(cond.outputs, [])

  const error = harness({ condition: 'missing > 0' })
  assert.equal(error.run({ i: 1 }), true, '条件求值错误必须暂停（不静默误过）')
  assert.deepEqual(error.outputs, [
    { category: 'error', text: 'app.js:4 condition error: missing is not defined' },
  ])

  const errorWithLog = harness({ condition: 'missing > 0', logMessage: 'i={i}' })
  assert.equal(errorWithLog.run({ i: 1 }), true)
  assert.deepEqual(errorWithLog.outputs.map((entry) => entry.category), ['error'])
})

test('命中次数：所有操作符按次数判断；裸整数 = >= N；% N = N 的倍数', () => {
  const cases = [
    ['>= 3', [1, 2, 3, 4, 5, 6], [3, 4, 5, 6]],
    ['> 3', [1, 2, 3, 4, 5, 6], [4, 5, 6]],
    ['== 3', [1, 2, 3, 4, 5, 6], [3]],
    ['= 3', [1, 2, 3, 4, 5, 6], [3]],
    ['<= 3', [1, 2, 3, 4, 5, 6], [1, 2, 3]],
    ['< 3', [1, 2, 3, 4, 5, 6], [1, 2]],
    ['!= 3', [1, 2, 3, 4, 5, 6], [1, 2, 4, 5, 6]],
    ['% 3', [1, 2, 3, 4, 5, 6, 7, 8, 9], [3, 6, 9]],
    ['3', [1, 2, 3, 4, 5, 6], [3, 4, 5, 6]],
  ]
  for (const [raw, hits, expected] of cases) {
    const hit = harness({ hitCondition: raw })
    const paused = hits.filter((hitNumber) => hit.run({ i: hitNumber }) === true)
    assert.deepEqual(paused, expected, `hitCondition "${raw}"`)
    assert.deepEqual(hit.outputs, [])
  }
})

test('条件 + 命中次数：条件先通过才计数（条件不成立的命中不占次数）', () => {
  const combined = harness({ condition: 'i >= 3', hitCondition: '== 2' })
  const paused = []
  for (let i = 1; i <= 7; i += 1) if (combined.run({ i }) === true) paused.push(i)
  assert.deepEqual(paused, [4], 'i=3 第一次通过条件（计数 1），i=4 第二次（暂停），i=5+ 计数 3+ 不再命中')

  // 条件过滤掉一半命中：只统计偶数次里条件通过的第 2 次（i=4）。
  const evens = harness({ condition: 'i % 2 === 0', hitCondition: '== 2' })
  const pausedEvens = []
  for (let i = 1; i <= 8; i += 1) if (evens.run({ i }) === true) pausedEvens.push(i)
  assert.deepEqual(pausedEvens, [4])

  // 日志点 + 条件 + 命中次数：条件先过、再计数、计数满足才输出日志且不暂停。
  const all = harness({ condition: 'i >= 2', hitCondition: '% 3', logMessage: 'i={i}' })
  const pausedAll = []
  for (let i = 1; i <= 8; i += 1) {
    if (all.run({ i }) === true) pausedAll.push(i)
  }
  assert.deepEqual(pausedAll, [], '日志点必须不暂停')
  assert.deepEqual(all.outputs, [
    { category: 'log', text: 'i=4' },
    { category: 'log', text: 'i=7' },
  ])
})

test('日志点：{expr} 格式化（字符串原样、对象 JSON）、转义、条件过滤、模板错误写 error 不暂停', () => {
  const log = harness({
    condition: 'i >= 2',
    logMessage: 'i={i}, obj={obj}, brace={{ok}}, total={total}',
  })
  assert.equal(log.run({ i: 1, total: 0, obj: { a: 1 } }), false)
  assert.deepEqual(log.outputs, [])
  assert.equal(log.run({ i: 2, total: 12, obj: { a: 1 } }), false)
  assert.deepEqual(log.outputs, [
    { category: 'log', text: 'i=2, obj={"a":1}, brace={ok}, total=12' },
  ])

  const templateError = harness({ logMessage: 'x={missing}' })
  assert.equal(templateError.run({ i: 1 }), false, '日志模板求值错误不暂停')
  assert.deepEqual(templateError.outputs, [
    { category: 'error', text: 'app.js:4 log message error: missing is not defined' },
  ])

  const hitLog = harness({ hitCondition: '% 3', logMessage: 'hit {i}' })
  const paused = []
  for (let i = 1; i <= 7; i += 1) if (hitLog.run({ i }) === true) paused.push(i)
  assert.deepEqual(paused, [])
  assert.deepEqual(
    hitLog.outputs.map((entry) => entry.text),
    ['hit 3', 'hit 6'],
  )
})

test('绑定名：合法 JS 标识符、默认唯一；绑定缺失时条件仍工作（错误不抛给目标）', () => {
  const a = createDebugBindingName()
  const b = createDebugBindingName()
  assert.match(a, /^__dshDebugBp_[A-Za-z0-9_]+$/u)
  assert.notEqual(a, b)
  assert.equal(createDebugBindingName('fixed'), '__dshDebugBp_fixed')

  // 绑定不存在：条件照常判断；日志点不会抛错到目标（保持不暂停）。
  const sandbox = { i: 2 }
  vm.createContext(sandbox)
  const spec = normalizeBreakpointSpec({ logMessage: 'i={i}' }).spec
  const expression = compileBreakpointCondition(spec, {
    bindingName: BINDING,
    location: 'app.js:4',
  })
  assert.equal(vm.runInContext(expression, sandbox), false)
  const condSpec = normalizeBreakpointSpec({ condition: 'i > 1' }).spec
  const condExpression = compileBreakpointCondition(condSpec, {
    bindingName: BINDING,
    location: 'app.js:4',
  })
  assert.equal(vm.runInContext(condExpression, sandbox), true)
})
