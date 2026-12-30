// Language Platform v2 通用 Provider 设置表单（W4 设置 Schema 的 UI 面）的前端回归。
//
// 仓库没有 jsdom，所以分三层取证（与「语言服务设置」「环境设置」同一取舍）：
//
//   1. **纯模型**：`buildProviderSettingsModel`（扁平化/来源/校验归属/schema 非法
//      降级）、`patchSettingsLayer`（不可变深拷贝与删除）、`valueFromInput` /
//      `validateFieldInput`（number/boolean/string/enum/array 解析与校验）、
//      `fieldInputTextOf`、`schemaSettingsErrorKeyOf`；
//   2. **SSR 纯视图**：`SchemaSettingsForm` / `SchemaSettingsPanel` 对模型的可观察
//      标记（控件类型、来源徽标、默认值、必填、问题汇总、字段错误、外部错误、
//      作用域切换、保存态、清除覆盖、文案覆盖、空态）；
//   3. **交互语义的纯函数验证**：控件变化 = `valueFromInput` → `patchSettingsLayer`
//      → 新的层对象（与组件 `onChange` 的实现同一链路；事件级点击没有通道）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const model = await import('../../.scratch/client/client/schema-settings-model.js')
const view = await import('../../.scratch/client/client/schema-settings-form.js')

/** 一个覆盖全部控件类型的 Schema（不含任何具体 provider / 语言假设）。 */
function fullSchema() {
  return {
    type: 'object',
    required: ['command'],
    properties: {
      command: {
        type: 'string',
        title: 'Command',
        description: 'Executable or task to run',
        default: 'demo',
      },
      retries: { type: 'number', default: 3 },
      enabled: { type: 'boolean', default: true },
      mode: { type: 'string', enum: ['fast', 'full'], default: 'fast' },
      args: { type: 'array', items: { type: 'string' }, default: ['--quiet'] },
      nested: {
        type: 'object',
        title: 'Advanced',
        required: ['depth'],
        properties: {
          depth: { type: 'number', default: 2 },
          leaf: { type: 'string', description: 'Leaf value' },
        },
      },
    },
  }
}

/** 默认 provider（id / 名称 / 描述 / Schema 全来自入参）。 */
function provider(overrides = {}) {
  return {
    providerId: 'kit#lint',
    name: 'Lint toolkit',
    description: 'Generic provider used by the tests',
    schema: fullSchema(),
    ...overrides,
  }
}

/** 建模一个 provider。 */
function modelOf(input = {}) {
  return model.buildProviderSettingsModel(provider(input))
}

/** 按路径取字段。 */
function fieldOf(settingsModel, path) {
  const field = settingsModel.fields.find((item) => item.path === path)
  assert.ok(field !== undefined, `字段 ${path} 应存在`)
  return field
}

/** 渲染表单（SSR）。 */
function renderForm(overrides = {}) {
  return renderToStaticMarkup(
    createElement(view.SchemaSettingsForm, {
      providers: [provider()],
      onChange() {},
      ...overrides,
    }),
  )
}

/** 把 HTML 实体还原成文本，便于断言输入值/文本。 */
function unescapeHtml(html) {
  return html
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** 取某字段控件的开始标签（input / select / textarea）。 */
function controlTag(html, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`<(?:input|select|textarea)[^>]*data-field-input="${escaped}"[^>]*>`, 'u').exec(html)?.[0] ?? ''
}

/** 取某字段的外层容器开始标签。 */
function fieldTag(html, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`<div[^>]*data-field-path="${escaped}"[^>]*>`, 'u').exec(html)?.[0] ?? ''
}

/** 取某字段下方某个标记的文本（<p data-...="...">text</p>）。 */
function paragraphText(html, attribute, value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const match = new RegExp(`<p[^>]*${attribute}="${escaped}"[^>]*>([^<]*)</p>`, 'u').exec(html)
  return match?.[1] ?? ''
}

// ───────────────────────── 1. 纯模型：字段与来源 ─────────────────────────

test('★ 模型：扁平化对象/嵌套/数组/枚举字段，标注类型、必填、层级与默认值', () => {
  const settings = modelOf()
  assert.equal(settings.providerId, 'kit#lint')
  assert.equal(settings.name, 'Lint toolkit')
  assert.equal(settings.description, 'Generic provider used by the tests')
  assert.deepEqual(settings.schemaIssues, [])
  assert.deepEqual(settings.issues, [])
  assert.deepEqual(
    settings.fields.map((field) => field.path),
    ['command', 'retries', 'enabled', 'mode', 'args', 'nested.depth', 'nested.leaf'],
  )
  // 对象是容器：不把 nested 当字段，只出叶子。
  assert.equal(settings.fields.some((field) => field.path === 'nested'), false)

  const command = fieldOf(settings, 'command')
  assert.equal(command.key, 'command')
  assert.deepEqual(command.segments, ['command'])
  assert.equal(command.label, 'Command')
  assert.equal(command.title, 'Command')
  assert.equal(command.description, 'Executable or task to run')
  assert.equal(command.type, 'string')
  assert.equal(command.required, true)
  assert.equal(command.level, 0)
  assert.equal(command.value, 'demo')
  assert.equal(command.default, 'demo')
  assert.equal(command.global, undefined)
  assert.equal(command.project, undefined)
  assert.equal(command.source, 'default')
  assert.equal('enum' in command, false)
  assert.equal('options' in command, false)

  const retries = fieldOf(settings, 'retries')
  assert.equal(retries.type, 'number')
  assert.equal(retries.required, false)
  assert.equal(retries.default, 3)
  assert.equal(retries.value, 3)

  const enabled = fieldOf(settings, 'enabled')
  assert.equal(enabled.type, 'boolean')
  assert.equal(enabled.default, true)
  assert.equal(enabled.value, true)

  const mode = fieldOf(settings, 'mode')
  assert.equal(mode.type, 'string')
  assert.deepEqual(mode.enum, ['fast', 'full'])
  assert.deepEqual(mode.options, [
    { value: 'fast', label: 'fast' },
    { value: 'full', label: 'full' },
  ])

  const args = fieldOf(settings, 'args')
  assert.equal(args.type, 'array')
  assert.deepEqual(args.default, ['--quiet'])
  assert.deepEqual(args.value, ['--quiet'])
  assert.equal(args.schema.items.type, 'string')
  assert.equal('enum' in args, false)

  const depth = fieldOf(settings, 'nested.depth')
  assert.deepEqual(depth.segments, ['nested', 'depth'])
  assert.equal(depth.key, 'depth')
  assert.equal(depth.label, 'depth')
  assert.equal(depth.title, undefined)
  assert.equal(depth.level, 1)
  assert.equal(depth.required, true)
  assert.equal(depth.type, 'number')
  assert.equal(depth.default, 2)
  assert.equal(depth.value, 2)
  assert.equal(depth.source, 'default')

  const leaf = fieldOf(settings, 'nested.leaf')
  assert.equal(leaf.level, 1)
  assert.equal(leaf.required, false)
  assert.equal(leaf.description, 'Leaf value')
  assert.equal(leaf.value, undefined)
  assert.equal(leaf.default, undefined)
  assert.equal(leaf.source, 'unset')

  assert.deepEqual(settings.layers, {
    defaults: {
      command: 'demo',
      retries: 3,
      enabled: true,
      mode: 'fast',
      args: ['--quiet'],
      nested: { depth: 2 },
    },
    global: {},
    project: {},
  })
  assert.deepEqual(settings.effective, settings.layers.defaults)
})

test('★ 模型：项目层显式空串覆盖全局手动路径（source=project），未写字段仍继承全局', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      binary: {
        type: 'object',
        properties: { path: { type: 'string', default: '' } },
      },
      jdkPath: { type: 'string', default: '' },
    },
  }
  const reset = model.buildProviderSettingsModel({
    providerId: 'lang#server',
    name: 'Lang server',
    schema,
    global: { binary: { path: '/global/server' }, jdkPath: '/global/jdk' },
    project: { binary: { path: '' }, jdkPath: '' },
  })
  assert.deepEqual(reset.issues, [])
  assert.equal(reset.effective.binary.path, '')
  assert.equal(reset.effective.jdkPath, '')
  const pathField = fieldOf(reset, 'binary.path')
  assert.equal(pathField.project, '')
  assert.equal(pathField.global, '/global/server')
  assert.equal(pathField.value, '')
  assert.equal(pathField.source, 'project')
  assert.equal(model.fieldInputTextOf(pathField, pathField.project), '')

  const selective = model.buildProviderSettingsModel({
    providerId: 'lang#server',
    name: 'Lang server',
    schema,
    global: { binary: { path: '/global/server' }, jdkPath: '/global/jdk' },
    project: { binary: { path: '' } },
  })
  const jdkField = fieldOf(selective, 'jdkPath')
  assert.equal(jdkField.project, undefined)
  assert.equal(jdkField.value, '/global/jdk')
  assert.equal(jdkField.source, 'global')
  assert.equal(fieldOf(selective, 'binary.path').source, 'project')
})

test('★ 模型：默认值 → 全局 → 项目，按层标注来源与生效值', () => {
  const globalInput = {
    command: 'from-global',
    retries: 5,
    mode: 'fast',
    nested: { depth: 4 },
  }
  const projectInput = {
    command: 'from-project',
    args: ['--verbose'],
    nested: { depth: 7 },
  }
  const settings = modelOf({ global: globalInput, project: projectInput })
  assert.deepEqual(settings.issues, [])

  const summary = Object.fromEntries(
    settings.fields.map((field) => [
      field.path,
      [field.value, field.source, field.default, field.global, field.project],
    ]),
  )
  assert.deepEqual(summary.command, ['from-project', 'project', 'demo', 'from-global', 'from-project'])
  assert.deepEqual(summary.retries, [5, 'global', 3, 5, undefined])
  assert.deepEqual(summary.enabled, [true, 'default', true, undefined, undefined])
  // 全局层写了与默认值相同的值也算来源 global（存在覆盖，不是 default）。
  assert.deepEqual(summary.mode, ['fast', 'global', 'fast', 'fast', undefined])
  assert.deepEqual(summary.args, [['--verbose'], 'project', ['--quiet'], undefined, ['--verbose']])
  assert.deepEqual(summary['nested.depth'], [7, 'project', 2, 4, 7])
  assert.deepEqual(summary['nested.leaf'], [undefined, 'unset', undefined, undefined, undefined])

  // 对象深合并：项目的 nested 不吞掉全局/默认；数组整体覆盖。
  assert.deepEqual(settings.effective, {
    command: 'from-project',
    retries: 5,
    enabled: true,
    mode: 'fast',
    args: ['--verbose'],
    nested: { depth: 7 },
  })
  assert.deepEqual(settings.layers.defaults, {
    command: 'demo',
    retries: 3,
    enabled: true,
    mode: 'fast',
    args: ['--quiet'],
    nested: { depth: 2 },
  })
  assert.deepEqual(settings.layers.global, globalInput)
  assert.deepEqual(settings.layers.project, projectInput)

  // 只读默认值时项目覆盖来源优先于全局。
  const projectOnly = modelOf({ global: { nested: { depth: 4 } }, project: { nested: { depth: 9 } } })
  assert.equal(fieldOf(projectOnly, 'nested.depth').source, 'project')
  assert.equal(fieldOf(projectOnly, 'nested.depth').value, 9)
  assert.equal(fieldOf(projectOnly, 'nested.depth').global, 4)
})

test('★ 模型：非法 Schema 产生 schemaIssues 不崩，仍尽量渲染可识别字段', () => {
  const schema = {
    type: 'object',
    mysteryKeyword: true,
    properties: {
      good: { type: 'string', default: 'ok' },
      bad: { type: 'integer' },
      empty: { type: 'object', properties: {} },
      broken: null,
    },
  }
  const settings = model.buildProviderSettingsModel({ providerId: 'kit#bad', name: 'Bad schema', schema })
  assert.ok(settings.schemaIssues.length >= 3, 'should report unsupported keyword / bad type / null child')
  const schemaIssuePaths = settings.schemaIssues.map((issue) => issue.path)
  assert.ok(schemaIssuePaths.includes('$.mysteryKeyword'))
  assert.ok(schemaIssuePaths.includes('$.properties.bad.type'))
  assert.ok(schemaIssuePaths.includes('$.properties.broken'))
  // 可识别字段仍渲染：good/bad 是叶子；empty 是空对象容器；broken 非对象被跳过。
  assert.deepEqual(
    settings.fields.map((field) => field.path),
    ['good', 'bad'],
  )
  // 清洗畸形子项后，合法子项的默认值仍生效（尽量渲染）。
  assert.equal(fieldOf(settings, 'good').default, 'ok')
  assert.equal(fieldOf(settings, 'good').value, 'ok')
  assert.equal(fieldOf(settings, 'good').source, 'default')
  assert.equal(fieldOf(settings, 'bad').source, 'unset')
  assert.equal(fieldOf(settings, 'bad').type, 'string')
  assert.deepEqual(settings.effective, { good: 'ok' })

  // 完全不是对象的 Schema：只报 schemaIssues、不崩、层仍合并。
  const nullSchema = model.buildProviderSettingsModel({
    providerId: 'kit#null',
    name: 'Null schema',
    schema: null,
    global: { a: 1 },
    project: { b: 2 },
  })
  assert.equal(nullSchema.fields.length, 0)
  assert.equal(nullSchema.schemaIssues.length > 0, true)
  assert.equal(nullSchema.schemaIssues[0].path, '$')
  assert.deepEqual(nullSchema.effective, { a: 1, b: 2 })
  assert.deepEqual(nullSchema.layers, { defaults: {}, global: { a: 1 }, project: { b: 2 } })

  // 数组形式的 Schema 同样不崩。
  const arraySchema = model.buildProviderSettingsModel({ providerId: 'kit#array', name: 'Array schema', schema: [] })
  assert.equal(arraySchema.fields.length, 0)
  assert.equal(arraySchema.schemaIssues.length > 0, true)
})

test('模型：无属性空 schema 返回空 fields；非对象层输入被忽略', () => {
  for (const schema of [{}, { type: 'object' }, { type: 'object', properties: {} }]) {
    const settings = model.buildProviderSettingsModel({ providerId: 'kit#empty', name: 'Empty', schema })
    assert.deepEqual(settings.fields, [])
    assert.deepEqual(settings.schemaIssues, [])
    assert.deepEqual(settings.issues, [])
  }
  const merged = model.buildProviderSettingsModel({
    providerId: 'kit#empty',
    name: 'Empty',
    schema: {},
    global: { a: 1, nested: { x: 1 } },
    project: { nested: { y: 2 } },
  })
  assert.deepEqual(merged.fields, [])
  assert.deepEqual(merged.effective, { a: 1, nested: { x: 1, y: 2 } })
  const weird = model.buildProviderSettingsModel({
    providerId: 'kit#weird',
    name: 'Weird layers',
    schema: fullSchema(),
    global: undefined,
    project: null,
  })
  assert.deepEqual(weird.layers.global, {})
  assert.deepEqual(weird.layers.project, {})
  assert.equal(fieldOf(weird, 'command').value, 'demo')
})

// ───────────────────────── 2. 纯模型：校验归属 ─────────────────────────

test('★ 模型：校验问题按路径归属到顶层/嵌套/数组字段，未知属性只留在汇总', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['mode'],
    properties: {
      retries: { type: 'number' },
      mode: { type: 'string', enum: ['fast', 'full'] },
      args: { type: 'array', items: { type: 'number' } },
      nested: { type: 'object', properties: { depth: { type: 'number' }, label: { type: 'string' } } },
    },
  }
  const settings = model.buildProviderSettingsModel({
    providerId: 'kit#check',
    name: 'Check',
    schema,
    project: { retries: 'many', mode: 'turbo', args: [1, 'x', 3], nested: { depth: 'deep' }, mystery: true },
  })
  assert.deepEqual(
    settings.issues.map((issue) => issue.path),
    ['$.retries', '$.mode', '$.args[1]', '$.nested.depth', '$.mystery'],
  )

  const retries = fieldOf(settings, 'retries')
  assert.deepEqual(retries.issues, [{ path: '$.retries', message: 'expected number' }])
  const mode = fieldOf(settings, 'mode')
  assert.deepEqual(mode.issues, [{ path: '$.mode', message: 'expected one of fast, full' }])
  const args = fieldOf(settings, 'args')
  assert.deepEqual(args.issues, [{ path: '$.args[1]', message: 'expected number' }])
  const depth = fieldOf(settings, 'nested.depth')
  assert.deepEqual(depth.issues, [{ path: '$.nested.depth', message: 'expected number' }])
  // 同对象里的兄弟字段不沾问题；根级未知属性不属于任何字段，只在 model.issues 汇总。
  assert.deepEqual(fieldOf(settings, 'nested.label').issues, [])
  const allFieldIssuePaths = settings.fields.flatMap((field) => field.issues.map((issue) => issue.path))
  assert.equal(allFieldIssuePaths.includes('$.mystery'), false)
  // 生效值仍是合并后的原始值（校验不拦截展示）。
  assert.equal(retries.value, 'many')
  assert.equal(mode.value, 'turbo')
  assert.deepEqual(args.value, [1, 'x', 3])
  assert.equal(depth.value, 'deep')
})

test('模型：required 缺失问题（顶层与嵌套）归属到对应字段', () => {
  const schema = {
    type: 'object',
    required: ['command'],
    properties: {
      command: { type: 'string' },
      nested: { type: 'object', required: ['depth'], properties: { depth: { type: 'number' } } },
    },
  }
  const settings = model.buildProviderSettingsModel({
    providerId: 'kit#required',
    name: 'Required',
    schema,
    global: { nested: {} },
  })
  assert.deepEqual(
    settings.issues.map((issue) => [issue.path, issue.message]),
    [
      ['$.command', 'required property "command" is missing'],
      ['$.nested.depth', 'required property "depth" is missing'],
    ],
  )
  const command = fieldOf(settings, 'command')
  assert.equal(command.required, true)
  assert.deepEqual(command.issues, [{ path: '$.command', message: 'required property "command" is missing' }])
  const depth = fieldOf(settings, 'nested.depth')
  assert.equal(depth.required, true)
  assert.deepEqual(depth.issues, [{ path: '$.nested.depth', message: 'required property "depth" is missing' }])
  assert.equal(depth.source, 'unset')
})

// ───────────────────────── 3. 纯模型：不可变 patch ─────────────────────────

test('★ patchSettingsLayer：嵌套路径、深拷贝不可变、数组整体替换、删除裁剪', () => {
  const original = {
    nested: { depth: 1, keep: [1, { x: 2 }] },
    other: { a: 1 },
  }
  const patched = model.patchSettingsLayer(original, ['nested', 'depth'], 4)
  assert.deepEqual(patched, { nested: { depth: 4, keep: [1, { x: 2 }] }, other: { a: 1 } })
  assert.notEqual(patched, original)
  assert.notEqual(patched.nested, original.nested)
  assert.notEqual(patched.nested.keep, original.nested.keep)
  assert.notEqual(patched.nested.keep[1], original.nested.keep[1])
  assert.notEqual(patched.other, original.other)
  assert.deepEqual(original, { nested: { depth: 1, keep: [1, { x: 2 }] }, other: { a: 1 } })

  // 缺失的中间对象自动创建。
  assert.deepEqual(model.patchSettingsLayer({}, ['a', 'b', 'c'], true), { a: { b: { c: true } } })
  // 中间是标量/数组时替换为对象，不修改原值。
  assert.deepEqual(model.patchSettingsLayer({ a: 5 }, ['a', 'b'], 1), { a: { b: 1 } })

  // 数组作为字段值整体写入：深拷贝，且后续改返回值不影响入参对象。
  const list = ['x', { y: 1 }]
  const withList = model.patchSettingsLayer({}, ['list'], list)
  assert.deepEqual(withList, { list: ['x', { y: 1 }] })
  assert.notEqual(withList.list, list)
  withList.list.push('z')
  withList.list[1].y = 2
  assert.deepEqual(list, ['x', { y: 1 }])

  // 已有数组被整体替换（不按索引合并）。
  assert.deepEqual(model.patchSettingsLayer({ list: [1, 2, 3] }, ['list'], [9]), { list: [9] })

  // undefined = 删除覆盖：叶子删除；父对象变空则向上清理；兄弟保留。
  assert.deepEqual(model.patchSettingsLayer({ a: { b: 1, c: 2 } }, ['a', 'b'], undefined), { a: { c: 2 } })
  assert.deepEqual(model.patchSettingsLayer({ a: { b: 1 } }, ['a', 'b'], undefined), {})
  assert.deepEqual(model.patchSettingsLayer({ a: { b: 1 }, d: 2 }, ['a', 'b'], undefined), { d: 2 })
  assert.deepEqual(model.patchSettingsLayer({}, ['missing', 'path'], undefined), {})

  // 空路径是无操作（返回深拷贝）；undefined 层按空对象处理。
  const cloned = model.patchSettingsLayer(original, [], 5)
  assert.deepEqual(cloned, original)
  assert.notEqual(cloned, original)
  assert.notEqual(cloned.nested, original.nested)
  assert.deepEqual(model.patchSettingsLayer(undefined, ['a'], 1), { a: 1 })

  // 路径分段是对象 key（含点号的 key 不拆）。
  assert.deepEqual(model.patchSettingsLayer({}, ['a.b', 'c'], 2), { 'a.b': { c: 2 } })

  // 原型安全：__proto__ 作为自有 key 写入，不污染原型。
  const safe = model.patchSettingsLayer({}, ['__proto__'], { polluted: true })
  assert.equal(Object.getPrototypeOf(safe), Object.prototype)
  assert.deepEqual(Object.keys(safe), ['__proto__'])
  assert.equal({}.polluted, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(safe, '__proto__'), true)
})

// ───────────────────────── 4. 纯模型：输入解析与字段校验 ─────────────────────────

test('★ valueFromInput：number 合法/非法/空与 boolean/string 行为', () => {
  const settings = modelOf()
  const retries = fieldOf(settings, 'retries')
  for (const [raw, expected] of [
    ['42', 42],
    [' -1.5e2 ', -150],
    ['0', 0],
    ['0.5', 0.5],
    ['.5', 0.5],
    ['1.', 1],
  ]) {
    assert.deepEqual(model.valueFromInput(retries, raw), { ok: true, value: expected }, raw)
  }
  for (const bad of ['', '   ', 'abc', '1px', '0x10', 'Infinity', 'NaN', '1,2']) {
    const result = model.valueFromInput(retries, bad)
    assert.equal(result.ok, false, `number 输入 ${JSON.stringify(bad)} 应失败`)
    assert.equal(result.message, 'expected number')
  }
  assert.deepEqual(model.valueFromInput(retries, true), { ok: false, message: 'expected number' })

  const enabled = fieldOf(settings, 'enabled')
  assert.deepEqual(model.valueFromInput(enabled, true), { ok: true, value: true })
  assert.deepEqual(model.valueFromInput(enabled, false), { ok: true, value: false })
  assert.deepEqual(model.valueFromInput(enabled, 'false'), { ok: true, value: false })
  assert.deepEqual(model.valueFromInput(enabled, ' TRUE '), { ok: true, value: true })
  assert.deepEqual(model.valueFromInput(enabled, 'off'), { ok: true, value: false })
  assert.deepEqual(model.valueFromInput(enabled, 'maybe'), { ok: false, message: 'expected boolean' })

  const command = fieldOf(settings, 'command')
  assert.deepEqual(model.valueFromInput(command, 'hello'), { ok: true, value: 'hello' })
  assert.deepEqual(model.valueFromInput(command, ''), { ok: true, value: '' })
  assert.deepEqual(model.valueFromInput(command, '  padded  '), { ok: true, value: '  padded  ' })
  assert.deepEqual(model.valueFromInput(command, true), { ok: false, message: 'expected string' })
})

test('★ valueFromInput：枚举按类型转回 string/number/boolean，非法值给 shared 风格消息', () => {
  const settings = modelOf()
  const mode = fieldOf(settings, 'mode')
  assert.deepEqual(model.valueFromInput(mode, 'fast'), { ok: true, value: 'fast' })
  assert.deepEqual(model.valueFromInput(mode, 'full'), { ok: true, value: 'full' })
  assert.deepEqual(model.valueFromInput(mode, 'turbo'), { ok: false, message: 'expected one of fast, full' })
  assert.equal(model.valueFromInput(mode, true).ok, false)

  const schema = {
    type: 'object',
    properties: {
      level: { type: 'number', enum: [1, 2, 4], default: 1 },
      flag: { type: 'boolean', enum: [true, false] },
      label: { enum: ['a', 'b'] },
    },
  }
  const enums = model.buildProviderSettingsModel({ providerId: 'kit#enums', name: 'Enums', schema })
  const level = fieldOf(enums, 'level')
  assert.equal(level.type, 'number')
  assert.deepEqual(model.valueFromInput(level, '2'), { ok: true, value: 2 })
  assert.equal(typeof model.valueFromInput(level, '2').value, 'number')
  assert.deepEqual(model.valueFromInput(level, '3'), { ok: false, message: 'expected one of 1, 2, 4' })
  assert.deepEqual(model.valueFromInput(level, 'abc'), { ok: false, message: 'expected number' })
  // 已经等于默认值的枚举成员也合法。
  assert.deepEqual(model.valueFromInput(level, '1'), { ok: true, value: 1 })

  const flag = fieldOf(enums, 'flag')
  assert.equal(flag.type, 'boolean')
  assert.deepEqual(model.valueFromInput(flag, 'false'), { ok: true, value: false })
  assert.deepEqual(model.valueFromInput(flag, true), { ok: true, value: true })
  assert.equal(model.valueFromInput(flag, 'maybe').ok, false)

  // 未声明 type 的纯字符串枚举：字段类型按首个成员推断，raw 字符串直接按枚举校验。
  const label = fieldOf(enums, 'label')
  assert.equal(label.type, 'string')
  assert.deepEqual(model.valueFromInput(label, 'a'), { ok: true, value: 'a' })
  assert.deepEqual(model.valueFromInput(label, 'z'), { ok: false, message: 'expected one of a, b' })
})

test('★ valueFromInput：数组按逗号/换行分隔或 JSON 数组解析，并按 items 校验', () => {
  const settings = modelOf()
  const args = fieldOf(settings, 'args')
  assert.deepEqual(model.valueFromInput(args, 'a, b\nc'), { ok: true, value: ['a', 'b', 'c'] })
  assert.deepEqual(model.valueFromInput(args, ' a ,, b ,\n\n c '), { ok: true, value: ['a', 'b', 'c'] })
  assert.deepEqual(model.valueFromInput(args, ''), { ok: true, value: [] })
  assert.deepEqual(model.valueFromInput(args, '   '), { ok: true, value: [] })
  assert.deepEqual(model.valueFromInput(args, '["a", "b,c"]'), { ok: true, value: ['a', 'b,c'] })
  assert.deepEqual(model.valueFromInput(args, '  ["a", "b"]  '), { ok: true, value: ['a', 'b'] })
  assert.deepEqual(model.valueFromInput(args, '[bad'), { ok: false, message: 'expected a JSON array' })
  assert.deepEqual(model.valueFromInput(args, '["a", 3]'), { ok: false, message: '[1]: expected string' })
  assert.deepEqual(model.valueFromInput(args, true), { ok: false, message: 'expected array' })

  const schema = {
    type: 'object',
    properties: {
      ports: { type: 'array', items: { type: 'number' } },
      flags: { type: 'array', items: { type: 'boolean' } },
      modes: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
    },
  }
  const arrays = model.buildProviderSettingsModel({ providerId: 'kit#arrays', name: 'Arrays', schema })
  const ports = fieldOf(arrays, 'ports')
  assert.deepEqual(model.valueFromInput(ports, '1, 2, 3'), { ok: true, value: [1, 2, 3] })
  assert.deepEqual(model.valueFromInput(ports, '1, x'), { ok: false, message: 'item 2: expected number' })
  assert.deepEqual(model.valueFromInput(ports, '[1, "2"]'), { ok: false, message: '[1]: expected number' })

  const flags = fieldOf(arrays, 'flags')
  assert.deepEqual(model.valueFromInput(flags, 'true, false\non'), { ok: true, value: [true, false, true] })
  assert.deepEqual(model.valueFromInput(flags, 'true, nope'), { ok: false, message: 'item 2: expected boolean' })

  // 文本模式逐项 string → items.enum 校验：不合法的项由字段校验返回消息。
  const modes = fieldOf(arrays, 'modes')
  assert.deepEqual(model.valueFromInput(modes, 'a, b'), { ok: true, value: ['a', 'b'] })
  assert.equal(model.valueFromInput(modes, 'a, z').ok, false)
  assert.match(model.valueFromInput(modes, 'a, z').message, /expected one of a, b/u)
})

test('★ validateFieldInput：复用 shared 单字段校验；undefined 仅必填字段非法', () => {
  const settings = modelOf()
  const retries = fieldOf(settings, 'retries')
  assert.equal(model.validateFieldInput(retries, '5'), 'expected number')
  assert.equal(model.validateFieldInput(retries, 5), undefined)
  assert.equal(model.validateFieldInput(retries, undefined), undefined)
  const command = fieldOf(settings, 'command')
  assert.equal(model.validateFieldInput(command, undefined), 'required property "command" is missing')
  assert.equal(model.validateFieldInput(command, 'x'), undefined)
  const mode = fieldOf(settings, 'mode')
  assert.equal(model.validateFieldInput(mode, 'turbo'), 'expected one of fast, full')
  assert.equal(model.validateFieldInput(mode, 'fast'), undefined)
  const args = fieldOf(settings, 'args')
  assert.equal(model.validateFieldInput(args, ['a', 'b']), undefined)
  assert.equal(model.validateFieldInput(args, ['a', 1]), '[1]: expected string')
  assert.equal(model.validateFieldInput(args, 'not-array'), 'expected array')
  const depth = fieldOf(settings, 'nested.depth')
  assert.equal(model.validateFieldInput(depth, undefined), 'required property "depth" is missing')
  assert.equal(model.validateFieldInput(depth, 'deep'), 'expected number')
  assert.equal(model.validateFieldInput(fieldOf(settings, 'nested.leaf'), undefined), undefined)
})

test('模型：fieldInputTextOf 格式化输入文本；控件种类映射', () => {
  const settings = modelOf()
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'command'), 'abc'), 'abc')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'command'), undefined), '')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'retries'), 3), '3')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'enabled'), true), 'true')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'mode'), 'fast'), 'fast')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'args'), ['a', 'b']), '["a","b"]')
  assert.equal(model.fieldInputTextOf(fieldOf(settings, 'args'), undefined), '')

  const kinds = Object.fromEntries(
    settings.fields.map((field) => [field.path, view.schemaSettingsControlKindOf(field)]),
  )
  assert.deepEqual(kinds, {
    command: 'text',
    retries: 'number',
    enabled: 'checkbox',
    mode: 'select',
    args: 'textarea',
    'nested.depth': 'number',
    'nested.leaf': 'text',
  })
})

test('模型：错误键约定（provider 级 = providerId，字段级 = providerId:path）', () => {
  assert.equal(model.schemaSettingsErrorKeyOf('kit#lint'), 'kit#lint')
  assert.equal(model.schemaSettingsErrorKeyOf('kit#lint', ''), 'kit#lint')
  assert.equal(model.schemaSettingsErrorKeyOf('kit#lint', 'nested.depth'), 'kit#lint:nested.depth')
})

test('★ 交互语义：控件输入 → valueFromInput → patchSettingsLayer → 新层对象（不修改旧层）', () => {
  const settings = modelOf({ global: { retries: 3 }, project: { command: 'old' } })
  const projectLayer = { command: 'old', nested: { depth: 2 } }
  const command = fieldOf(settings, 'command')
  const parsed = model.valueFromInput(command, 'new-command')
  assert.equal(parsed.ok, true)
  const nextCommand = model.patchSettingsLayer(projectLayer, command.segments, parsed.value)
  assert.deepEqual(nextCommand, { command: 'new-command', nested: { depth: 2 } })
  assert.deepEqual(projectLayer, { command: 'old', nested: { depth: 2 } })
  assert.notEqual(nextCommand, projectLayer)

  // 嵌套字段 patch：保持兄弟字段与其它顶层值。
  const depth = fieldOf(settings, 'nested.depth')
  const parsedDepth = model.valueFromInput(depth, '8')
  assert.deepEqual(parsedDepth, { ok: true, value: 8 })
  const nextDepth = model.patchSettingsLayer(nextCommand, depth.segments, parsedDepth.value)
  assert.deepEqual(nextDepth, { command: 'new-command', nested: { depth: 8 } })

  // 数组字段整体写入；非法 number 输入不产生新层。
  const args = fieldOf(settings, 'args')
  assert.deepEqual(model.valueFromInput(args, 'x, y'), { ok: true, value: ['x', 'y'] })
  assert.equal(model.valueFromInput(fieldOf(settings, 'retries'), 'oops').ok, false)

  // 清除覆盖：undefined 删除项目层字段 → 回退继承（新对象）。
  const cleared = model.patchSettingsLayer(nextDepth, command.segments, undefined)
  assert.deepEqual(cleared, { nested: { depth: 8 } })
})

// ───────────────────────── 5. SSR 纯视图 ─────────────────────────

test('★ SSR：每个 provider 一节，按类型渲染控件/枚举/数组/来源徽标/默认值/必填', () => {
  const global = { command: 'from-global', retries: 5, mode: 'fast', nested: { depth: 4 } }
  const project = { command: 'from-project', args: ['--verbose'], nested: { depth: 7 } }
  const html = renderForm({
    providers: [provider({ global, project })],
    layer: 'project',
  })
  const decoded = unescapeHtml(html)

  assert.match(html, /<style>/u)
  assert.ok(html.includes('dsh-wb-schema-settings{'), '注入样式表')
  assert.ok(html.includes('data-schema-settings=""'), '表单根标记')
  assert.ok(html.includes('data-layer="project"'))
  assert.ok(html.includes('data-provider-id="kit#lint"'))
  assert.ok(html.includes('<h3 class="dsh-wb-schema-provider-title">Lint toolkit</h3>'))
  assert.ok(html.includes('Generic provider used by the tests'))
  // 受控 layer + 未传 onLayerChange：默认不显示作用域切换（父组件控制）。
  assert.equal(html.includes('data-layer-switch='), false)

  // 字段顺序：声明顺序、对象嵌套深度优先。
  const order = ['command', 'retries', 'enabled', 'mode', 'args', 'nested.depth', 'nested.leaf']
  let cursor = -1
  for (const path of order) {
    const index = html.indexOf(`data-field-input="${path}"`)
    assert.ok(index > cursor, `${path} 应按声明顺序出现在前一个字段之后`)
    cursor = index
  }

  // 文本/数字输入、复选框、下拉、textarea。
  const commandTag = controlTag(html, 'command')
  assert.ok(commandTag.startsWith('<input'))
  assert.ok(commandTag.includes('value="from-project"'))
  assert.equal(fieldTag(html, 'command').includes('data-inherited="false"'), true)
  assert.equal(fieldTag(html, 'command').includes('data-source="project"'), true)

  const retriesTag = controlTag(html, 'retries')
  assert.ok(retriesTag.startsWith('<input'))
  assert.ok(retriesTag.includes('value="5"'), '项目层未覆盖时显示从全局继承的值')
  assert.match(retriesTag, /inputmode="decimal"/iu)
  assert.equal(fieldTag(html, 'retries').includes('data-inherited="true"'), true)
  assert.equal(fieldTag(html, 'retries').includes('data-source="global"'), true)

  const enabledTag = controlTag(html, 'enabled')
  assert.ok(enabledTag.startsWith('<input'))
  assert.ok(enabledTag.includes('type="checkbox"'))
  assert.ok(enabledTag.includes('checked=""'), '默认值 true 勾选')
  assert.equal(fieldTag(html, 'enabled').includes('data-source="default"'), true)

  const modeTag = controlTag(html, 'mode')
  assert.ok(modeTag.startsWith('<select'))
  assert.match(decoded, /<option value="fast"[^>]*>fast<\/option>/u)
  assert.match(decoded, /<option value="full"[^>]*>full<\/option>/u)
  assert.equal(fieldTag(html, 'mode').includes('data-field-control="select"'), true)

  const argsTag = controlTag(html, 'args')
  assert.ok(argsTag.startsWith('<textarea'))
  assert.ok(decoded.includes('["--verbose"]'), '数组以 JSON 形式回填，可被 JSON 模式读回')
  assert.ok(decoded.includes('以逗号或换行分隔'), '数组输入提示')
  assert.equal(fieldTag(html, 'args').includes('data-field-control="textarea"'), true)

  // nested.leaf 未设置：无默认值、无值 → 空输入 + unset 来源。
  const leafTag = controlTag(html, 'nested.leaf')
  assert.ok(leafTag.startsWith('<input'))
  assert.ok(leafTag.includes('value=""'))
  assert.equal(fieldTag(html, 'nested.leaf').includes('data-source="unset"'), true)

  // 来源徽标四种都有。
  for (const source of ['project', 'global', 'default', 'unset']) {
    assert.ok(html.includes(`data-source-badge="${source}"`), `来源徽标 ${source}`)
  }
  // 默认值展示与必填标记。
  assert.ok(decoded.includes('data-default-value="demo"'))
  assert.ok(decoded.includes('默认值: demo'))
  assert.ok(decoded.includes('data-default-value="3"'))
  assert.ok(html.includes('data-required-tag=""'))
  assert.equal(fieldTag(html, 'command').includes('data-required="true"'), true)
  assert.equal(fieldTag(html, 'nested.depth').includes('data-level="1"'), true)
  assert.equal(fieldTag(html, 'nested.depth').includes('data-required="true"'), true)
  assert.equal(fieldTag(html, 'nested.leaf').includes('data-required="false"'), true)
  assert.ok(decoded.includes('>nested.depth</code>'), '嵌套字段展示路径')
  // 校验通过时没有错误汇总 / 字段错误。
  assert.equal(html.includes('data-issues=""'), false)
  assert.equal(html.includes('data-schema-issues=""'), false)
  assert.equal(html.includes('data-field-issue-path='), false)
})

test('★ SSR：校验问题汇总 + 字段下方 messages + 外部错误', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['mode'],
    properties: {
      retries: { type: 'number' },
      mode: { type: 'string', enum: ['fast', 'full'] },
      args: { type: 'array', items: { type: 'number' } },
      nested: { type: 'object', properties: { depth: { type: 'number' }, label: { type: 'string' } } },
    },
  }
  const errors = {
    'kit#lint': 'Save failed on server',
    [model.schemaSettingsErrorKeyOf('kit#lint', 'retries')]: 'Server rejected retries',
  }
  const html = renderForm({
    providers: [
      provider({
        schema,
        project: { retries: 'many', mode: 'turbo', args: [1, 'x', 3], nested: { depth: 'deep' }, mystery: true },
      }),
    ],
    layer: 'project',
    errors,
  })
  const decoded = unescapeHtml(html)

  // 汇总：全部问题（含 root 级未知属性）。
  assert.ok(html.includes('data-issues=""'))
  for (const path of ['$.retries', '$.mode', '$.args[1]', '$.nested.depth', '$.mystery']) {
    assert.ok(html.includes(`data-issue-path="${path}"`), `汇总包含 ${path}`)
  }
  assert.ok(html.includes('$.args[1]: expected number'))
  assert.ok(decoded.includes('$.mystery: unknown property "mystery"'))
  // 未知属性不归属到字段；数组/嵌套问题出现在对应字段下方。
  assert.equal(html.includes('data-field-issue-path="$.mystery"'), false)
  assert.equal(html.includes('data-field-issue-path="$.retries"'), true)
  assert.equal(html.includes('data-field-issue-path="$.mode"'), true)
  assert.equal(html.includes('data-field-issue-path="$.args[1]"'), true)
  assert.equal(html.includes('data-field-issue-path="$.nested.depth"'), true)
  assert.equal(html.includes('data-field-issue-path="$.nested.label"'), false)
  assert.equal(paragraphText(html, 'data-field-issue-path', '$.retries'), 'expected number')
  assert.equal(paragraphText(html, 'data-field-issue-path', '$.mode'), 'expected one of fast, full')
  assert.equal(paragraphText(html, 'data-field-issue-path', '$.args[1]'), '[1]: expected number')
  assert.equal(paragraphText(html, 'data-field-issue-path', '$.nested.depth'), 'expected number')
  // 外部错误：provider 级 + 字段级。
  assert.equal(paragraphText(html, 'data-provider-error', 'kit#lint'), 'Save failed on server')
  assert.equal(paragraphText(html, 'data-field-external-error', 'retries'), 'Server rejected retries')

  // required 缺失的嵌套字段同样显示在字段下方。
  const requiredSchema = {
    type: 'object',
    required: ['command'],
    properties: {
      command: { type: 'string' },
      nested: { type: 'object', required: ['depth'], properties: { depth: { type: 'number' } } },
    },
  }
  const requiredHtml = renderForm({
    providers: [provider({ schema: requiredSchema, global: { nested: {} } })],
    layer: 'global',
  })
  assert.ok(requiredHtml.includes('data-issue-path="$.command"'))
  assert.ok(requiredHtml.includes('data-issue-path="$.nested.depth"'))
  assert.equal(
    unescapeHtml(paragraphText(requiredHtml, 'data-field-issue-path', '$.nested.depth')),
    'required property "depth" is missing',
  )
})

test('★ SSR：非法 Schema 警告 + 仍渲染可识别字段；空列表/无字段提示', () => {
  const schema = {
    type: 'object',
    mysteryKeyword: true,
    properties: {
      good: { type: 'string', default: 'ok' },
      bad: { type: 'integer' },
      empty: { type: 'object', properties: {} },
      broken: null,
    },
  }
  const html = renderForm({ providers: [provider({ schema })], layer: 'global' })
  assert.ok(html.includes('data-schema-issues=""'))
  assert.ok(html.includes('设置 Schema 无效'))
  assert.ok(html.includes('data-schema-issue-path="$.mysteryKeyword"'))
  assert.ok(html.includes('data-schema-issue-path="$.properties.bad.type"'))
  assert.ok(html.includes('data-schema-issue-path="$.properties.broken"'))
  // good/bad 仍渲染且 good 的默认值生效；坏子项被跳过，不产生字段。
  assert.ok(controlTag(html, 'good').includes('value="ok"'))
  assert.ok(controlTag(html, 'bad').startsWith('<input'))
  assert.equal((html.match(/data-field-path="/gu) ?? []).length, 2)
  assert.equal(html.includes('data-field-path="broken"'), false)
  assert.equal(html.includes('data-field-path="empty"'), false)

  const empty = renderForm({ providers: [] })
  assert.ok(empty.includes('data-empty=""'))
  assert.ok(empty.includes('没有可配置的设置。'))
  assert.equal(empty.includes('data-provider-id='), false)

  const noFields = renderForm({ providers: [provider({ providerId: 'kit#bare', name: 'Bare provider', schema: { type: 'object' } })] })
  assert.ok(noFields.includes('data-no-fields=""'))
  assert.ok(noFields.includes('这个提供方没有声明可配置的设置项。'))
  assert.ok(noFields.includes('data-provider-id="kit#bare"'))
  assert.equal(noFields.includes('data-field-path='), false)
})

test('★ SSR：provider 身份/名称/描述来自输入（无内置 provider 或语言分支）', () => {
  const first = provider({ providerId: 'vendor-a#alpha', name: 'Alpha provider', description: 'First description' })
  const second = provider({ providerId: 'vendor-b#beta', name: 'Beta provider', schema: { type: 'object' } })
  const html = renderForm({ providers: [first, second], layer: 'global' })
  assert.ok(html.includes('data-provider-id="vendor-a#alpha"'))
  assert.ok(html.includes('data-provider-id="vendor-b#beta"'))
  assert.equal((html.match(/data-provider-id="/gu) ?? []).length, 2)
  assert.ok(html.includes('<h3 class="dsh-wb-schema-provider-title">Alpha provider</h3>'))
  assert.ok(html.includes('<h3 class="dsh-wb-schema-provider-title">Beta provider</h3>'))
  assert.ok(html.includes('First description'))
  assert.ok(html.includes('data-no-fields=""'))
})

test('SSR：作用域切换（非受控/受控/隐藏）、保存态禁用与保存提示', () => {
  // 非受控：默认 global，两个切换按钮都在，global 为按下态。
  const uncontrolled = renderForm({ providers: [provider()] })
  assert.ok(uncontrolled.includes('data-layer="global"'))
  assert.match(uncontrolled, /<button[^>]*data-layer-switch="global"[^>]*aria-pressed="true"[^>]*>/u)
  assert.match(uncontrolled, /<button[^>]*data-layer-switch="project"[^>]*aria-pressed="false"[^>]*>/u)
  assert.ok(uncontrolled.includes('全局设置'))
  assert.ok(uncontrolled.includes('项目设置'))
  assert.ok(uncontrolled.includes('aria-label="设置作用域"'))

  // 受控 layer + onLayerChange：按传入层显示按下态。
  const controlled = renderForm({
    providers: [provider()],
    layer: 'project',
    onLayerChange() {},
  })
  assert.match(controlled, /<button[^>]*data-layer-switch="project"[^>]*aria-pressed="true"[^>]*>/u)
  assert.match(controlled, /<button[^>]*data-layer-switch="global"[^>]*aria-pressed="false"[^>]*>/u)

  // 受控但没给 onLayerChange：无法切层 → 默认隐藏切换。
  const lockedHidden = renderForm({ providers: [provider()], layer: 'project' })
  assert.equal(lockedHidden.includes('data-layer-switch='), false)
  // 显式 showLayerSwitch 强制显示时按钮禁用（不能改受控值）。
  const lockedShown = renderForm({ providers: [provider()], layer: 'project', showLayerSwitch: true })
  assert.match(lockedShown, /<button[^>]*data-layer-switch="global"[^>]*disabled=""[^>]*>/u)
  // 非受控可显式隐藏。
  const hidden = renderForm({ providers: [provider()], showLayerSwitch: false })
  assert.equal(hidden.includes('data-layer-switch='), false)

  // 保存态：aria-busy、保存提示、控件与清除按钮禁用。
  const saving = renderForm({
    providers: [provider({ project: { command: 'p' } })],
    layer: 'project',
    saving: true,
    onLayerChange() {},
  })
  assert.ok(saving.includes('aria-busy="true"'))
  assert.ok(saving.includes('data-saving=""'))
  assert.ok(saving.includes('保存中…'))
  assert.ok(controlTag(saving, 'command').includes('disabled=""'))
  assert.ok(controlTag(saving, 'enabled').includes('disabled=""'))
  assert.match(saving, /<button[^>]*data-action="clear-override"[^>]*disabled=""[^>]*>/u)
  assert.match(saving, /<button[^>]*data-layer-switch="project"[^>]*disabled=""[^>]*>/u)

  // 不保存时不禁用。
  const idle = renderForm({ providers: [provider({ project: { command: 'p' } })], layer: 'project' })
  assert.equal(idle.includes('aria-busy='), false)
  assert.equal(controlTag(idle, 'command').includes('disabled'), false)
})

test('SSR：清除覆盖只在所编辑层有显式值时出现；文案覆盖与英文预设；面板外壳', () => {
  // 项目层有 command 覆盖、无 retries 覆盖；嵌套 depth 有覆盖。
  const html = renderForm({
    providers: [provider({ project: { command: 'p', nested: { depth: 9 } } })],
    layer: 'project',
  })
  assert.ok(html.includes('data-action="clear-override"'))
  assert.match(html, /<button[^>]*data-field-reset="command"[^>]*>清除覆盖<\/button>/u)
  assert.match(html, /<button[^>]*data-field-reset="nested\.depth"[^>]*>清除覆盖<\/button>/u)
  assert.equal(html.includes('data-field-reset="retries"'), false, '未覆盖的字段没有清除按钮')
  assert.equal((html.match(/data-action="clear-override"/gu) ?? []).length, 2)

  // 全局层同理：编辑 global 时按 global 的显式值决定。
  const globalLayer = renderForm({
    providers: [provider({ global: { command: 'g' }, project: { retries: 9 } })],
    layer: 'global',
  })
  assert.equal((globalLayer.match(/data-action="clear-override"/gu) ?? []).length, 1)
  assert.equal(globalLayer.includes('data-field-reset="retries"'), false)
  assert.equal(controlTag(globalLayer, 'retries').includes('value="9"'), false, '编辑全局层不显示项目层的值')
  assert.ok(controlTag(globalLayer, 'retries').includes('value="3"'), '全局层未设置时回退默认值')
  assert.equal(fieldTag(globalLayer, 'retries').includes('data-source="project"'), true, '来源徽标仍反映生效值来源')

  // 局部文案覆盖。
  const overridden = renderForm({
    providers: [provider({ project: { command: 'p' } })],
    layer: 'project',
    labels: { reset: 'Reset override', sourceProject: 'Project override', defaultLabel: 'Default value' },
    onLayerChange() {},
  })
  assert.ok(overridden.includes('Reset override'))
  assert.ok(overridden.includes('Project override'))
  assert.ok(overridden.includes('Default value: demo'))
  assert.ok(overridden.includes('全局设置'), '未覆盖的文案仍是默认中文')

  // 英文预设整包可用。
  const english = renderForm({
    providers: [provider({ project: { command: 'p' } })],
    layer: 'project',
    labels: view.SCHEMA_SETTINGS_LABELS_EN,
    onLayerChange() {},
  })
  assert.ok(english.includes('Global settings'))
  assert.ok(english.includes('Project settings'))
  assert.ok(english.includes('Clear override'))
  assert.ok(english.includes('Default: demo'))
  assert.ok(english.includes('aria-label="Settings scope"'))
  assert.ok(english.includes('Default value') === false)

  const emptyEnglish = renderForm({ providers: [], labels: view.SCHEMA_SETTINGS_LABELS_EN })
  assert.ok(emptyEnglish.includes('No settings available.'))

  // 面板外壳：可选标题/说明 + 内部表单。
  const panel = renderToStaticMarkup(
    createElement(view.SchemaSettingsPanel, {
      providers: [provider()],
      layer: 'project',
      onChange() {},
      title: 'Provider settings',
      description: 'Schema-driven settings',
    }),
  )
  assert.ok(panel.includes('data-schema-settings-panel=""'))
  assert.ok(panel.includes('<h2 class="dsh-wb-schema-panel-title">Provider settings</h2>'))
  assert.ok(panel.includes('Schema-driven settings'))
  assert.ok(panel.includes('data-schema-settings=""'))
  assert.ok(panel.includes('data-provider-id="kit#lint"'))
})

test('★ SSR：项目层“重置为默认值”可显式覆盖继承的全局路径（空串=自动），与“清除覆盖”是不同操作', () => {
  const pathSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      binary: {
        type: 'object',
        title: 'Server binary',
        properties: { path: { type: 'string', title: 'Server path', default: '' } },
      },
      jdkPath: { type: 'string', title: 'JDK path', default: '' },
    },
  }
  const pathProvider = (overrides = {}) =>
    provider({
      providerId: 'lang#server',
      name: 'Lang server',
      schema: pathSchema,
      global: { binary: { path: '/global/server' }, jdkPath: '/global/jdk' },
      project: {},
      ...overrides,
    })

  // 项目层未覆盖、全局有手动路径：显示“重置为默认值”，不显示“清除覆盖”。
  const inherited = renderForm({
    providers: [pathProvider()],
    layer: 'project',
  })
  assert.equal(controlTag(inherited, 'binary.path').includes('value="/global/server"'), true)
  assert.equal(fieldTag(inherited, 'binary.path').includes('data-inherited="true"'), true)
  assert.equal(inherited.includes('data-action="reset-default"'), true)
  assert.match(
    inherited,
    /<button[^>]*data-action="reset-default"[^>]*data-field-reset-default="binary\.path"[^>]*>重置为默认值<\/button>/u,
  )
  assert.match(
    inherited,
    /<button[^>]*data-field-reset-default="jdkPath"[^>]*>重置为默认值<\/button>/u,
  )
  assert.equal(inherited.includes('data-action="clear-override"'), false)
  assert.equal(inherited.includes('data-field-reset="binary.path"'), false)

  // 项目层已显式空串：输入为空、来源为项目；只显示“清除覆盖”（删除 key 才回退继承）。
  const reset = renderForm({
    providers: [
      pathProvider({ project: { binary: { path: '' }, jdkPath: '' } }),
    ],
    layer: 'project',
  })
  assert.ok(controlTag(reset, 'binary.path').includes('value=""'))
  assert.equal(fieldTag(reset, 'binary.path').includes('data-inherited="false"'), true)
  assert.equal(fieldTag(reset, 'binary.path').includes('data-source="project"'), true)
  assert.match(
    reset,
    /<button[^>]*data-action="clear-override"[^>]*data-field-reset="binary\.path"[^>]*>清除覆盖<\/button>/u,
  )
  assert.match(
    reset,
    /<button[^>]*data-field-reset="jdkPath"[^>]*>清除覆盖<\/button>/u,
  )
  assert.equal(reset.includes('data-action="reset-default"'), false)

  // 全局层编辑：重置默认只针对项目覆盖层，不出现在全局层。
  const global = renderForm({ providers: [pathProvider()], layer: 'global' })
  assert.equal(global.includes('data-action="reset-default"'), false)

  // 一个字段已有非默认项目覆盖时，同时可“重置为默认值”或“清除覆盖”。
  const both = renderForm({
    providers: [pathProvider({ project: { binary: { path: '/project/server' } } })],
    layer: 'project',
  })
  assert.match(both, /<button[^>]*data-field-reset="binary\.path"[^>]*>清除覆盖<\/button>/u)
  assert.match(
    both,
    /<button[^>]*data-field-reset-default="binary\.path"[^>]*>重置为默认值<\/button>/u,
  )

  // 交互语义纯函数：重置 = patch 项目层写默认值 `""`；清除 = patch undefined 删除项目 key。
  const settings = model.buildProviderSettingsModel(pathProvider())
  const pathField = fieldOf(settings, 'binary.path')
  assert.equal(pathField.default, '')
  const resetLayer = model.patchSettingsLayer({}, pathField.segments, pathField.default)
  assert.deepEqual(resetLayer, { binary: { path: '' } })
  assert.deepEqual(model.patchSettingsLayer(resetLayer, pathField.segments, undefined), {})
  assert.deepEqual(model.valueFromInput(pathField, ''), { ok: true, value: '' })

  // 文案可覆盖。
  const labelled = renderForm({
    providers: [pathProvider()],
    layer: 'project',
    labels: { resetDefault: 'Restore default' },
  })
  assert.ok(labelled.includes('Restore default'))
})

test('★ 模型 / SSR：enumLabels 只改枚举展示文案，提交值与 enum 原值保持不变', () => {
  const schema = {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        title: '模式',
        enum: ['auto', 'manual'],
        enumLabels: { auto: '自动', manual: '手动', missing: '' },
        default: 'auto',
      },
      runner: {
        type: 'string',
        enum: ['auto', 'node-test'],
        enumLabels: { auto: '自动', 'node-test': '内置测试' },
        default: 'node-test',
      },
    },
  }
  const settingsModel = model.buildProviderSettingsModel({
    providerId: 'kit#lint',
    name: 'Kit',
    schema,
  })
  assert.deepEqual(settingsModel.fields[0].options, [
    { value: 'auto', label: '自动' },
    { value: 'manual', label: '手动' },
  ])
  assert.deepEqual(settingsModel.fields[0].enum, ['auto', 'manual'])
  // 缺 label 的枚举值回退到原值；valueFromInput 仍按原值解析。
  assert.deepEqual(model.valueFromInput(settingsModel.fields[1], 'auto'), { ok: true, value: 'auto' })
  assert.deepEqual(model.valueFromInput(settingsModel.fields[0], 'manual'), { ok: true, value: 'manual' })
  assert.equal(model.valueFromInput(settingsModel.fields[0], '自动').ok, false)
  const html = renderToStaticMarkup(
    createElement(view.SchemaSettingsForm, {
      providers: [{ providerId: 'kit#lint', name: 'Kit', schema }],
      layer: 'global',
    }),
  )
  assert.match(html, /<option value="auto"[^>]*>自动<\/option>/)
  assert.match(html, /<option value="manual"[^>]*>手动<\/option>/)
  assert.match(html, /<option value="node-test"[^>]*>内置测试<\/option>/)
  assert.equal(html.includes('>node-test</option>'), false)
})
