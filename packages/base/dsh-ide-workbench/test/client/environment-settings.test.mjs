// **票 02：设置页「环境与工具链」= 一张表** 的回归。
//
// 仓库没有 jsdom / react-test-renderer，所以分四层取证：
//
//   1. **纯模型**：`toolchainSettingsModelOf`（目录 kinds → 行、当前值 / 未配置、
//      草稿 → 可保存、校验反馈挂到哪一行、一个 kind 只出一行）；
//   2. **纯映射**：`toolchainValidationFeedbackOf` / `toolchainTargetOf`（ok + 版本、
//      路径无效、跑不起来 + 原始输出首行、不认识的原因）；
//   3. **动作编排**：`saveToolchainValue`（**先校验、失败不落盘**、无端点降级为直接写）、
//      `clearToolchainValue`（不校验）、`loadEnvironmentSettings`、`runEnvironmentSettingsAction`
//      真的按结构调 `remote.runs`；
//   4. **SSR 纯视图**：表头 / 每行名称 / 未配置 / 版本号 / 可读原因 / 保存-清除按钮，
//      以及「候选、检测、导入这些旧 UI 不再出现」。
//
// 事件级点击没有通道（没有 jsdom），所以"点保存之后发生什么"由第 3 层钉住，
// "点完之后行里显示什么"由第 1、4 层钉住（同一份模型 + 同一份反馈）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

const settings = await import('../../.scratch/client/client/environment-settings.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

// 绑定 locale：`{p1}` 要真的被替换，否则断言的是模板。
locale.installLocale({
  bind: () => (key, params) => {
    const text = locale.zh[key] ?? key
    if (params === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? `{${name}}`))
  },
})

settings.configureEnvironmentSettings(undefined)

/**
 * 老形状的全局设置视图。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 视图。
 */
function settingsView(overrides = {}) {
  return {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    values: {},
    legacy: {},
    diagnostics: [],
    ...overrides,
  }
}

/** 一个 path 字段。 */
function pathField(key, label, value, overrides = {}) {
  return { key, label, type: 'path', value, ...overrides }
}

/** 一个工具链 kind。 */
function kindView(kind, label, fields) {
  return { kind, label, fields }
}

/**
 * 设置目录视图（默认 JDK / Maven / Gradle 三组，和宿主内置描述符一致）。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 目录。
 */
function catalogView(overrides = {}) {
  return {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    values: { 'jdk.path': '/jdks/21', 'maven.command': '' },
    legacy: {},
    diagnostics: [],
    kinds: [
      kindView('jdk', 'JDK', [pathField('path', 'toolchain.jdk.path', '/jdks/21')]),
      kindView('maven', 'Maven', [pathField('command', 'toolchain.maven.command', '')]),
      kindView('gradle', 'Gradle', [pathField('command', 'toolchain.gradle.command', '/opt/gradle/bin/gradle')]),
    ],
    ...overrides,
  }
}

/**
 * 目录 → 模型。
 * @param {object} catalog - 目录。
 * @param {object} [drafts] - 草稿。
 * @param {object} [feedback] - 反馈。
 * @returns {object|undefined} 模型。
 */
function modelOf(catalog, drafts, feedback, kind) {
  return settings.toolchainSettingsModelOf(catalog, drafts, feedback, kind)
}

/**
 * 按落盘键找一行。
 * @param {object} model - 模型。
 * @param {string} storageKey - 落盘键。
 * @returns {object|undefined} 行。
 */
function rowOf(model, storageKey) {
  return model?.rows.find((row) => row.storageKey === storageKey)
}

/**
 * 渲染纯视图。
 * @param {object} overrides - 覆盖 props。
 * @returns {string} HTML。
 */
function renderView(overrides) {
  return renderToStaticMarkup(
    createElement(settings.EnvironmentSettingsView, {
      available: true,
      model: undefined,
      onDraftChange() {},
      onSave() {},
      onClear() {},
      ...overrides,
    }),
  )
}

/**
 * 从 HTML 里取一个动作按钮的整段标签。
 * @param {string} html - HTML。
 * @param {string} marker - data 属性片段（含 `="value"`）。
 * @returns {string|undefined} 标签。
 */
function buttonTag(html, marker) {
  return new RegExp(`<button[^>]*${marker}[^>]*>`, 'u').exec(html)?.[0]
}

/**
 * 假 `remote.runs` 面（记录调用顺序；选项可覆盖返回值 / 删掉端点）。
 * @param {object} [options] - 覆盖。
 * @returns {object} face。
 */
function fakeFace(options = {}) {
  const calls = []
  const view = options.view ?? settingsView()
  const catalog = options.catalog ?? catalogView()
  const face = {
    calls,
    async globalSettings() {
      calls.push('globalSettings')
      return options.load ?? { ok: true, value: view }
    },
    async globalSettingsCatalog() {
      calls.push('globalSettingsCatalog')
      return options.catalogResult ?? { ok: true, value: catalog }
    },
    async globalSettingsApply(patch) {
      calls.push({ action: 'apply', patch })
      return options.apply ?? { ok: true, value: view }
    },
    async globalSettingsReset(keys) {
      calls.push({ action: 'reset', keys })
      return options.reset ?? { ok: true, value: view }
    },
    async validateToolchain(session, kind, path) {
      calls.push({ action: 'validate', session, kind, path })
      return options.validate ?? { ok: true, value: { ok: true, version: '21.0.5' } }
    },
  }
  return face
}

/** 一次保存的入参（默认 JDK 行）。 */
function saveInput(overrides = {}) {
  return {
    session: 'session-1',
    kind: 'jdk',
    title: 'JDK',
    type: 'path',
    storageKey: 'jdk.path',
    value: '/jdks/21',
    ...overrides,
  }
}

// ───────────────────────────── 纯模型：一张表 ─────────────────────────────

test('★ 模型：没有目录 → undefined；一行一个 kind，落盘键 / 标题 / 本地化键', () => {
  assert.equal(modelOf(undefined), undefined)

  const model = modelOf(catalogView())
  assert.ok(model !== undefined)
  assert.equal(model.filePath, '/home/user/.dsh/dshIDE/settings.json')
  assert.equal(model.exists, true)
  assert.deepEqual(
    model.rows.map((row) => row.kind),
    ['jdk', 'maven', 'gradle'],
  )
  assert.deepEqual(
    model.rows.map((row) => row.storageKey),
    ['jdk.path', 'maven.command', 'gradle.command'],
  )
  assert.deepEqual(
    model.rows.map((row) => row.titleKey),
    ['environmentSettings.kind.jdk', 'environmentSettings.kind.maven', 'environmentSettings.kind.gradle'],
    '已知 kind 的名称走本地化键',
  )

  const jdk = rowOf(model, 'jdk.path')
  assert.ok(jdk !== undefined)
  assert.equal(jdk.fieldKey, 'path')
  assert.equal(jdk.type, 'path')
  assert.equal(jdk.labelKey, 'environmentSettings.field.toolchain.jdk.path')
  assert.equal(jdk.value, '/jdks/21')
  assert.equal(jdk.draft, '/jdks/21')
  assert.equal(jdk.configured, true)
  assert.equal(jdk.canSave, false, '没改动时保存按钮不可点')
  assert.equal(jdk.feedback, undefined)
})

test('★ 模型：当前值为空 → 未配置；草稿非空且有改动才可保存', () => {
  const model = modelOf(catalogView())
  const maven = rowOf(model, 'maven.command')
  assert.ok(maven !== undefined)
  assert.equal(maven.value, '')
  assert.equal(maven.configured, false, '空值 = 未配置（视图显示「未配置」）')
  assert.equal(maven.canSave, false, '空草稿不能保存（清空走「清除」）')

  const dirty = modelOf(catalogView(), { 'maven.command': '/opt/maven/bin/mvn' })
  assert.equal(rowOf(dirty, 'maven.command')?.canSave, true)
  assert.equal(rowOf(dirty, 'maven.command')?.draft, '/opt/maven/bin/mvn')
  assert.equal(rowOf(dirty, 'jdk.path')?.canSave, false, '别的行不受影响')

  const cleared = modelOf(catalogView(), { 'jdk.path': '' })
  assert.equal(rowOf(cleared, 'jdk.path')?.canSave, false, '有值时清空草稿也不算可保存的改动')
})

test('★ 模型：未知 kind / 未知字段 label 退回 catalog 文案', () => {
  const catalog = catalogView({
    kinds: [...catalogView().kinds, kindView('zig', 'Zig', [pathField('path', 'zig.path', '')])],
  })
  const zig = rowOf(modelOf(catalog), 'zig.path')
  assert.ok(zig !== undefined)
  assert.equal(zig.kind, 'zig')
  assert.equal(zig.titleKey, undefined)
  assert.equal(zig.title, 'Zig')
  assert.equal(zig.labelKey, undefined)
  assert.equal(zig.label, 'zig.path')
})

test('★ 模型：一个 kind 只出一行 —— 多字段 kind 取路径字段', () => {
  const catalog = catalogView({
    kinds: [
      kindView('python', 'Python', [
        pathField('path', 'toolchain.python.path', '/usr/bin/python3'),
        pathField('venv', 'toolchain.python.venv', '/proj/.venv'),
        { key: 'packageManager', label: 'toolchain.python.packageManager', type: 'enum', options: [{ value: 'uv', label: 'uv' }], value: 'uv' },
      ]),
    ],
  })
  const model = modelOf(catalog)
  assert.equal(model.rows.length, 1, '一个 kind 一行')
  assert.equal(model.rows[0].storageKey, 'python.path')
  assert.equal(model.rows[0].type, 'path')
})

test('★ 模型：校验 / 保存反馈挂到对应行，不串行', () => {
  const model = modelOf(catalogView(), { 'maven.command': '/opt/maven/bin/mvn' }, {
    'maven.command': { status: 'ok', version: '3.9.6' },
  })
  assert.equal(rowOf(model, 'jdk.path')?.feedback, undefined)
  assert.deepEqual(rowOf(model, 'maven.command')?.feedback, { status: 'ok', version: '3.9.6' })
})

test('★ 模型：诊断映射保持宿主顺序', () => {
  const model = modelOf(catalogView({ diagnostics: ['invalid-json', 'invalid-key:Bad Key', 'mystery'] }))
  assert.deepEqual(
    model?.diagnostics.map((item) => item.key),
    [
      'environmentSettings.diagnostic.invalidJson',
      'environmentSettings.diagnostic.invalidKey',
      'environmentSettings.diagnostic.other',
    ],
  )
  assert.deepEqual(model?.diagnostics[1].params, { p1: 'Bad Key' })
})

test('★ 初始草稿表：每行一个落盘键 → 当前值', () => {
  assert.deepEqual(settings.environmentSettingsDraftsOf(catalogView()), {
    'jdk.path': '/jdks/21',
    'maven.command': '',
    'gradle.command': '/opt/gradle/bin/gradle',
  })
  assert.deepEqual(settings.environmentSettingsDraftsOf(undefined), {})
  assert.equal(settings.toolchainSettingKeyOf('jdk', 'path'), 'jdk.path')
})

// ───────────────────────────── 纯映射：校验 → 文案 ─────────────────────────────

test('★ 校验映射：通过 → 版本（`21.0.5`）；没有版本时只算通过', () => {
  assert.deepEqual(
    settings.toolchainValidationFeedbackOf({ ok: true, version: '21.0.5' }, { kind: 'jdk', title: 'JDK' }),
    { status: 'ok', version: '21.0.5' },
  )
  const noVersion = settings.toolchainValidationFeedbackOf({ ok: true }, { kind: 'maven', title: 'Maven' })
  assert.equal(noVersion.status, 'ok')
  assert.equal(noVersion.version, undefined, '裸命令名读不出版本 → 不给版本号')
  assert.deepEqual(
    settings.toolchainValidationFeedbackOf({ ok: true, version: '  ' }, { kind: 'jdk', title: 'JDK' }),
    { status: 'ok' },
  )
})

test('★ 校验映射：路径无效 → 具体缺哪个可执行文件', () => {
  const jdk = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.pathInvalid' },
    { kind: 'jdk', title: 'JDK' },
  )
  assert.equal(jdk.status, 'invalid')
  assert.equal(jdk.reason, 'toolchain.pathInvalid')
  assert.equal(jdk.message.key, 'environmentSettings.validate.pathInvalid')
  assert.deepEqual(jdk.message.params, { p1: 'bin/java' })

  const maven = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.pathInvalid' },
    { kind: 'maven', title: 'Maven' },
  )
  assert.deepEqual(maven.message.params, { p1: 'bin/mvn' })

  const unknown = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.pathInvalid' },
    { kind: 'python', title: 'Python' },
  )
  assert.deepEqual(unknown.message.params, { p1: 'Python' }, '不认识的 kind 用显示名兜底')
  assert.equal(settings.toolchainTargetOf('gradle', 'Gradle'), 'bin/gradle')
})

test('★ 校验映射：跑不起来 → 原始输出首行；没有输出 → 固定一句', () => {
  const withDetail = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.notRunnable', detail: 'Error: could not open `jvm.cfg`\nsecond line' },
    { kind: 'jdk', title: 'JDK' },
  )
  assert.equal(withDetail.status, 'invalid')
  assert.equal(withDetail.reason, 'toolchain.notRunnable')
  assert.equal(withDetail.message.key, 'environmentSettings.validate.notRunnable')
  assert.deepEqual(withDetail.message.params, { p1: 'Error: could not open `jvm.cfg`' }, '只取首行')

  const noDetail = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.notRunnable', detail: '   \n' },
    { kind: 'jdk', title: 'JDK' },
  )
  assert.equal(noDetail.message.key, 'environmentSettings.validate.notRunnableNoDetail')
  assert.equal(noDetail.message.params, undefined)
})

test('★ 校验映射：不认识的原因按「跑不起来」处理，并保留原因', () => {
  const unknown = settings.toolchainValidationFeedbackOf(
    { ok: false, reason: 'toolchain.exploded', detail: 'boom' },
    { kind: 'jdk', title: 'JDK' },
  )
  assert.equal(unknown.status, 'invalid')
  assert.equal(unknown.reason, 'toolchain.exploded')
  assert.deepEqual(unknown.message, { key: 'environmentSettings.validate.notRunnable', params: { p1: 'boom' } })
})

// ───────────────────────────── 加载：catalog 优先 / 退回 JDK 一行 ─────────────────────────────

test('★ 加载：有 catalog 端点 → 直接用它，不调 globalSettings', async () => {
  const face = fakeFace()
  const loaded = await settings.loadEnvironmentSettings(face)
  assert.equal(loaded.mode, 'loaded')
  assert.equal(loaded.catalog.kinds.length, 3)
  assert.equal(loaded.note, undefined)
  assert.deepEqual(face.calls, ['globalSettingsCatalog'])
})

test('★ 加载：旧宿主没有 catalog 端点 → 退回 JDK 一行（值来自 values）', async () => {
  const face = fakeFace({ view: settingsView({ values: { 'jdk.path': '/jdks/17' } }) })
  delete face.globalSettingsCatalog
  const loaded = await settings.loadEnvironmentSettings(face)
  assert.equal(loaded.mode, 'loaded')
  assert.equal(loaded.note, undefined)
  assert.deepEqual(
    loaded.catalog.kinds.map((kind) => kind.kind),
    ['jdk'],
  )
  assert.equal(loaded.catalog.kinds[0].fields[0].value, '/jdks/17')
  assert.deepEqual(face.calls, ['globalSettings'])
})

test('★ 加载：catalog 失败 / 抛错 → 退回 JDK 一行并带可读说明', async () => {
  const failed = fakeFace({ catalogResult: { ok: false, error: { message: 'rpc down' } } })
  const first = await settings.loadEnvironmentSettings(failed)
  assert.equal(first.mode, 'loaded')
  assert.equal(first.note, 'rpc down')
  assert.deepEqual(failed.calls, ['globalSettingsCatalog', 'globalSettings'])

  const thrown = fakeFace()
  thrown.globalSettingsCatalog = async () => {
    throw new Error('boom')
  }
  const second = await settings.loadEnvironmentSettings(thrown)
  assert.equal(second.mode, 'loaded')
  assert.equal(second.note, 'boom')

  const empty = fakeFace({ catalog: catalogView({ kinds: [] }) })
  assert.equal((await settings.loadEnvironmentSettings(empty)).catalog.kinds[0].kind, 'jdk')
})

test('★ 加载：没有 catalog 且 globalSettings 失败 / 没有面 → failed', async () => {
  const broken = fakeFace({ load: { ok: false, error: { message: 'nope' } } })
  delete broken.globalSettingsCatalog
  const failed = await settings.loadEnvironmentSettings(broken)
  assert.equal(failed.mode, 'failed')
  assert.equal(failed.error, 'nope')

  const noFace = await settings.loadEnvironmentSettings(undefined)
  assert.equal(noFace.mode, 'failed')
  assert.match(noFace.error, /当前宿主没有全局设置端点/)
})

// ───────────────────────────── 动作到 face ─────────────────────────────

test('★ 动作：apply → globalSettingsApply(patch)（key 带 kind 前缀）', async () => {
  const view = settingsView({ values: { 'maven.command': '/opt/maven/bin/mvn' } })
  const face = fakeFace({ view })
  const outcome = await settings.runEnvironmentSettingsAction(face, {
    kind: 'apply',
    patch: { set: { 'maven.command': '/opt/maven/bin/mvn' } },
  })
  assert.deepEqual(face.calls, [{ action: 'apply', patch: { set: { 'maven.command': '/opt/maven/bin/mvn' } } }])
  assert.equal(outcome.view, view)
  assert.equal(outcome.error, undefined)
})

test('★ 动作：reset → globalSettingsReset(["<kind>.<field>"])', async () => {
  const face = fakeFace()
  await settings.runEnvironmentSettingsAction(face, { kind: 'reset', keys: ['gradle.command'] })
  assert.deepEqual(face.calls, [{ action: 'reset', keys: ['gradle.command'] }])
})

test('★ 动作：validate → validateToolchain(session, kind, path)', async () => {
  const face = fakeFace({ validate: { ok: true, value: { ok: true, version: '17.0.9' } } })
  const outcome = await settings.runEnvironmentSettingsAction(face, {
    kind: 'validate',
    session: 'session-7',
    toolchain: 'jdk',
    path: '/jdks/17',
  })
  assert.deepEqual(face.calls, [{ action: 'validate', session: 'session-7', kind: 'jdk', path: '/jdks/17' }])
  assert.deepEqual(outcome.validation, { ok: true, version: '17.0.9' })
  assert.equal(outcome.error, undefined)
})

test('★ 动作：RPC 失败取 error.message；异常取 message —— 都不抛', async () => {
  const rejected = await settings.runEnvironmentSettingsAction(
    fakeFace({ validate: { ok: false, error: { message: 'permission denied' } } }),
    { kind: 'validate', session: 's', toolchain: 'jdk', path: '/x' },
  )
  assert.equal(rejected.error, 'permission denied')
  assert.equal(rejected.validation, undefined)

  const throwing = fakeFace()
  throwing.globalSettingsApply = async () => {
    throw new Error('disk full')
  }
  const thrown = await settings.runEnvironmentSettingsAction(throwing, {
    kind: 'apply',
    patch: { set: { 'jdk.path': '/x' } },
  })
  assert.equal(thrown.error, 'disk full')
})

test('★ 动作：端点缺失 → 可读降级，不抛', async () => {
  const noFace = await settings.runEnvironmentSettingsAction(undefined, { kind: 'load' })
  assert.match(noFace.error ?? '', /当前宿主没有全局设置端点/)

  const partial = { globalSettings: async () => ({ ok: true, value: settingsView() }) }
  assert.match(
    (await settings.runEnvironmentSettingsAction(partial, { kind: 'apply', patch: { set: {} } })).error ?? '',
    /当前宿主没有/,
  )
  assert.match(
    (await settings.runEnvironmentSettingsAction(partial, { kind: 'reset', keys: [] })).error ?? '',
    /当前宿主没有/,
  )
  assert.match(
    (
      await settings.runEnvironmentSettingsAction(partial, {
        kind: 'validate',
        session: 's',
        toolchain: 'jdk',
        path: '/x',
      })
    ).error ?? '',
    /当前宿主没有/,
  )
})

// ───────────────────────────── 保存：先校验、失败不落盘 ─────────────────────────────

test('★ 保存：校验通过才写盘，并带回版本（顺序：validate → apply）', async () => {
  const face = fakeFace({ validate: { ok: true, value: { ok: true, version: '21.0.5' } } })
  const outcome = await settings.saveToolchainValue(face, saveInput())
  assert.equal(outcome.applied, true)
  assert.deepEqual(
    face.calls.map((call) => (typeof call === 'string' ? call : call.action)),
    ['validate', 'apply'],
    '先校验，通过了才写',
  )
  assert.deepEqual(face.calls[1], { action: 'apply', patch: { set: { 'jdk.path': '/jdks/21' } } })
  assert.deepEqual(outcome.feedback, { status: 'ok', version: '21.0.5' })
})

test('★ 保存：校验不过 → **不写盘**，只给可读原因（输入框里的值由调用方保留）', async () => {
  const face = fakeFace({ validate: { ok: true, value: { ok: false, reason: 'toolchain.pathInvalid' } } })
  const outcome = await settings.saveToolchainValue(face, saveInput({ value: '/nope' }))
  assert.equal(outcome.applied, false)
  assert.deepEqual(
    face.calls.map((call) => call.action),
    ['validate'],
    '校验不过绝不落盘',
  )
  assert.equal(outcome.feedback.status, 'invalid')
  assert.deepEqual(outcome.feedback.message, {
    key: 'environmentSettings.validate.pathInvalid',
    params: { p1: 'bin/java' },
  })
  assert.equal(outcome.view, undefined)
})

test('★ 保存：跑不起来 → 不写盘，原因带原始输出首行', async () => {
  const face = fakeFace({
    validate: { ok: true, value: { ok: false, reason: 'toolchain.notRunnable', detail: 'not a JDK\nextra' } },
  })
  const outcome = await settings.saveToolchainValue(face, saveInput())
  assert.equal(outcome.applied, false)
  assert.deepEqual(outcome.feedback.message, { key: 'environmentSettings.validate.notRunnable', params: { p1: 'not a JDK' } })
})

test('★ 保存：校验 RPC 失败 → 不写盘，行内说校验失败', async () => {
  const face = fakeFace({ validate: { ok: false, error: { message: 'rpc down' } } })
  const outcome = await settings.saveToolchainValue(face, saveInput())
  assert.equal(outcome.applied, false)
  assert.deepEqual(
    face.calls.map((call) => call.action),
    ['validate'],
  )
  assert.equal(outcome.feedback.status, 'error')
  assert.equal(outcome.feedback.message.key, 'environmentSettings.error.validate')
  assert.deepEqual(outcome.feedback.message.params, { p1: 'rpc down' })
})

test('★ 保存降级：没有 validateToolchain 端点 → 直接写、不显示版本', async () => {
  const face = fakeFace()
  delete face.validateToolchain
  const outcome = await settings.saveToolchainValue(face, saveInput())
  assert.equal(outcome.applied, true)
  assert.deepEqual(
    face.calls.map((call) => call.action),
    ['apply'],
    '没有校验端点就不校验',
  )
  assert.equal(outcome.feedback, undefined, '不显示版本')
})

test('★ 保存降级：拿不到会话 → 直接写、不显示版本', async () => {
  const face = fakeFace()
  const outcome = await settings.saveToolchainValue(face, saveInput({ session: undefined }))
  assert.equal(outcome.applied, true)
  assert.deepEqual(
    face.calls.map((call) => call.action),
    ['apply'],
  )
  assert.equal(outcome.feedback, undefined)
})

test('★ 保存：非路径字段（enum）不校验，直接写', async () => {
  const face = fakeFace()
  const outcome = await settings.saveToolchainValue(
    face,
    saveInput({ kind: 'python', title: 'Python', type: 'enum', storageKey: 'python.packageManager', value: 'uv' }),
  )
  assert.equal(outcome.applied, true)
  assert.deepEqual(
    face.calls.map((call) => call.action),
    ['apply'],
  )
})

test('★ 保存：写盘失败 → applied=false + 保存失败原因；没有远端 → 同一句降级', async () => {
  const face = fakeFace({ apply: { ok: false, error: { message: 'disk full' } } })
  const failed = await settings.saveToolchainValue(face, saveInput())
  assert.equal(failed.applied, false)
  assert.equal(failed.feedback.message.key, 'environmentSettings.error.save')
  assert.deepEqual(failed.feedback.message.params, { p1: 'disk full' })

  const noFace = await settings.saveToolchainValue(undefined, saveInput())
  assert.equal(noFace.applied, false)
  assert.equal(noFace.feedback.status, 'error')
  assert.match(noFace.feedback.message.params.p1, /当前宿主没有全局设置端点/)
})

// ───────────────────────────── 清除：不校验、直接 reset ─────────────────────────────

test('★ 清除：直接 reset 那个键，不校验', async () => {
  const face = fakeFace()
  const outcome = await settings.clearToolchainValue(face, 'jdk.path')
  assert.equal(outcome.applied, true)
  assert.deepEqual(face.calls, [{ action: 'reset', keys: ['jdk.path'] }], '清除不校验、不二次确认')
  assert.equal(outcome.feedback, undefined)
})

test('★ 清除：失败 → 行内可读原因；没有远端 → 同一句降级', async () => {
  const face = fakeFace({ reset: { ok: false, error: { message: 'permission denied' } } })
  const failed = await settings.clearToolchainValue(face, 'jdk.path')
  assert.equal(failed.applied, false)
  assert.equal(failed.feedback.message.key, 'environmentSettings.error.clear')
  assert.deepEqual(failed.feedback.message.params, { p1: 'permission denied' })

  const noFace = await settings.clearToolchainValue(undefined, 'jdk.path')
  assert.equal(noFace.applied, false)
  assert.equal(noFace.feedback.status, 'error')
})

// ───────────────────────────── 读取 face ─────────────────────────────

test('★ 读取 face：按结构识别 remote.runs；缺 globalSettings 视为旧宿主；disposer 不误清后来者', () => {
  const face = fakeFace()
  const ctx = { get: (name) => (name === 'remote.runs' ? face : undefined) }
  const off = settings.configureEnvironmentSettings(ctx)
  assert.equal(settings.environmentSettingsFace(), face)

  const later = { get: () => undefined }
  const offLater = settings.configureEnvironmentSettings(later)
  off()
  assert.equal(settings.environmentSettingsFace(), undefined)
  offLater()

  settings.configureEnvironmentSettings({ get: () => ({ validateToolchain: async () => ({ ok: true, value: { ok: true } }) }) })
  assert.equal(settings.environmentSettingsFace(), undefined, '缺 globalSettings = 旧宿主')
  settings.configureEnvironmentSettings(undefined)
})

// ───────────────────────────── SSR：那张表 ─────────────────────────────

test('★ 视图：单 kind 面板只有一条扁平工具链设置，说明在标题下、地址全宽可选目录', () => {
  // 唯一生产形态：页面为每个工具链节各挂一块面板，模型按 kind 过滤到只剩这一行。
  const model = modelOf(catalogView(), undefined, undefined, 'jdk')
  const html = renderView({ model, onPickDirectory() {} })
  assert.match(html, /data-wb-env-settings=""/)
  assert.doesNotMatch(html, /环境与工具链/, '单节面板不再画整页标题（节标题由页面提供）')
  assert.doesNotMatch(html, /设置文件：/, '全局设置文件行归高级节，不按 kind 重复')
  assert.match(html, /data-wb-env-settings-table="single"/)
  assert.doesNotMatch(html, /<thead/, '单节面板不再画整表表头')
  assert.doesNotMatch(html, /<table/, '单节面板用扁平设置项，不用四列表格挤标签、路径和按钮')

  assert.match(html, /data-wb-env-settings-row="jdk"/)
  assert.match(html, /data-wb-env-settings-name="jdk"/)
  assert.match(html, /class="dsh-wb-env-settings-item"/, '扁平设置项：没有卡片容器')
  assert.match(html, /aria-label="JDK"/, '设置项保留可读的工具链名；可见标题只由页面节头承担')
  assert.doesNotMatch(html, /data-wb-env-settings-row="maven"/, '单节面板不能画别的工具链')
  assert.doesNotMatch(html, />JDK</, '面板不再重复一遍工具链名')
  assert.match(html, />JDK 路径</)

  assert.match(html, /<div class="dsh-wb-env-settings-main"><label class="dsh-wb-env-settings-label" for="dsh-wb-env-settings-jdk-path">JDK 路径<\/label><p id="dsh-wb-env-settings-jdk-path-hint" class="dsh-wb-env-settings-context">选择本机 JDK 的安装目录。保存时会先校验路径。/, '小字说明在标题下方独立成行，不挤压右栏')
  assert.doesNotMatch(html, /已配置|未配置|dsh-wb-env-settings-state/, '不再挂多余的小字状态徽标')
  assert.match(html, /<input[^>]*class="dsh-wb-env-settings-input has-picker"[^>]*title="\/jdks\/21"[^>]*aria-describedby="dsh-wb-env-settings-jdk-path-hint"[^>]*value="\/jdks\/21"/, '带目录按钮的宽输入框展示完整值，并由说明文字描述')
  assert.match(html, /<label[^>]*for="dsh-wb-env-settings-jdk-path"[^>]*>JDK 路径<\/label>/)
  const pickerTag = buttonTag(html, 'data-wb-env-settings-pick="jdk\\.path"') ?? ''
  assert.match(pickerTag, /class="dsh-wb-env-settings-icon-btn"/, '目录按钮嵌在输入框右侧')
  assert.match(pickerTag, /title="选择目录"/)
  assert.doesNotMatch(pickerTag, /disabled=""/, '有选择器时按钮可用')
  assert.match(pickerTag, /aria-label="选择目录：JDK 路径"/)
  assert.match(html, /<button[^>]*data-wb-env-settings-pick="jdk\.path"[^>]*><svg[^>]*aria-hidden="true"/, '目录按钮用真实文件夹图标')
  assert.doesNotMatch(html, /data-wb-env-settings-save="jdk\.path"/, '没有改动时不出现保存按钮，减少噪音')
  assert.match(buttonTag(html, 'data-wb-env-settings-clear="jdk\.path"') ?? '', /is-quiet/, '已配置的路径保留低存在感的清除')
  assert.doesNotMatch(buttonTag(html, 'data-wb-env-settings-clear="jdk\.path"') ?? '', /disabled=""/, '有值才能清除')
})

test('★ 视图：非路径字段不出目录按钮；没有选择器时禁用并保留手动输入', () => {
  const unset = renderView({ model: modelOf(catalogView(), undefined, undefined, 'maven') })
  assert.doesNotMatch(unset, /已配置|未配置|dsh-wb-env-settings-state/)
  assert.match(unset, /<input[^>]*class="dsh-wb-env-settings-input has-picker"[^>]*value=""/)
  assert.doesNotMatch(unset, /data-wb-env-settings-save=|data-wb-env-settings-clear=/, '未配置且未改动时不显示任何动作按钮')
  assert.doesNotMatch(unset, /title=""/, '空值不挂空 tooltip')
  assert.match(unset, /placeholder="\/path\/to\/maven"/, '占位符按工具链生成，不再写含糊的 toolchain')
  assert.match(buttonTag(unset, 'data-wb-env-settings-pick="maven\\.command"') ?? '', /disabled=""/, '测试环境没有平台 picker 时禁用选择按钮')

  const enumCatalog = catalogView({
    kinds: [
      kindView('python', 'Python', [
        { key: 'packageManager', label: 'toolchain.python.packageManager', type: 'enum', options: [{ value: 'uv', label: 'uv' }], value: '' },
      ]),
    ],
  })
  const enumHtml = renderView({ model: modelOf(enumCatalog) })
  assert.doesNotMatch(enumHtml, /data-wb-env-settings-pick=/, '非路径类型不出目录选择按钮')
})

test('★ 视图：候选 / 检测 / 导入 / 来源徽标都不在这张表里', () => {
  const html = renderView({ model: modelOf(catalogView(), { 'maven.command': '/opt/maven/bin/mvn' }) })
  for (const marker of [
    'data-wb-env-settings-candidates',
    'data-wb-env-settings-candidate',
    'data-wb-env-settings-detect',
    'data-wb-env-settings-detection',
    'data-wb-env-settings-import',
    'data-wb-env-settings-legacy',
  ]) {
    assert.doesNotMatch(html, new RegExp(marker), `${marker} 应已删除`)
  }
  assert.doesNotMatch(html, /检测到的候选/)
  assert.doesNotMatch(html, /来源/)
})

test('★ 视图：未改动不出现保存；有改动才出现主操作；未配置的行没有清除', () => {
  const clean = renderView({ model: modelOf(catalogView()) })
  for (const key of ['jdk.path', 'maven.command', 'gradle.command']) {
    assert.equal(buttonTag(clean, `data-wb-env-settings-save="${key}"`), undefined, `${key} 无改动时不显示保存`)
  }
  assert.equal(buttonTag(clean, 'data-wb-env-settings-clear="maven.command"'), undefined, '没值就没有清除按钮')
  assert.match(buttonTag(clean, 'data-wb-env-settings-clear="jdk.path"') ?? '', /is-quiet/, '有值时清除是安静的次要操作')
  assert.doesNotMatch(buttonTag(clean, 'data-wb-env-settings-clear="jdk.path"') ?? '', /disabled=""/)

  const dirty = renderView({ model: modelOf(catalogView(), { 'maven.command': '/opt/maven/bin/mvn', 'jdk.path': '/opt/jdk' }) })
  assert.match(buttonTag(dirty, 'data-wb-env-settings-save="maven.command"') ?? '', /is-primary/)
  assert.doesNotMatch(buttonTag(dirty, 'data-wb-env-settings-save="maven.command"') ?? '', /disabled=""/)
  assert.match(buttonTag(dirty, 'data-wb-env-settings-save="jdk.path"') ?? '', /is-primary/, '改动后的 JDK 也显示保存')
  assert.equal(buttonTag(dirty, 'data-wb-env-settings-save="gradle.command"'), undefined, '没改动的行不出现保存')
})

test('★ 视图：校验通过显示版本（`21.0.5`；字形不做图标）', () => {
  const html = renderView({
    model: modelOf(catalogView(), {}, { 'jdk.path': { status: 'ok', version: '21.0.5' } }),
  })
  assert.match(html, /data-wb-env-settings-version="jdk\.path"/)
  assert.match(html, /21\.0\.5/)
  assert.doesNotMatch(html, /[✓✔]/) // 图标守卫：文案里不用控件字形当图标
})

test('★ 视图：校验不过显示可读原因（role=alert，带 reason 标记）', () => {
  const invalid = renderView({
    model: modelOf(catalogView(), { 'maven.command': '/nope' }, {
      'maven.command': {
        status: 'invalid',
        reason: 'toolchain.pathInvalid',
        message: { key: 'environmentSettings.validate.pathInvalid', params: { p1: 'bin/mvn' } },
      },
    }),
  })
  assert.match(invalid, /data-wb-env-settings-invalid="maven\.command"/)
  assert.match(invalid, /data-wb-env-settings-invalid-reason="toolchain\.pathInvalid"/)
  assert.match(invalid, /路径无效：这个路径下没有 bin\/mvn/)
  assert.match(invalid, /role="alert"/)
  assert.match(invalid, /value="\/nope"/, '输入框保留用户刚填的值')

  const notRunnable = renderView({
    model: modelOf(catalogView(), { 'jdk.path': '/nope' }, {
      'jdk.path': {
        status: 'invalid',
        reason: 'toolchain.notRunnable',
        message: { key: 'environmentSettings.validate.notRunnable', params: { p1: 'not a JDK' } },
      },
    }),
  })
  assert.match(notRunnable, /跑不起来：not a JDK/)
})

test('★ 视图：写盘 / 校验失败也走行内可读文案', () => {
  const html = renderView({
    model: modelOf(catalogView(), {}, {
      'jdk.path': { status: 'error', message: { key: 'environmentSettings.error.save', params: { p1: 'disk full' } } },
      'maven.command': { status: 'error', message: { key: 'environmentSettings.error.validate', params: { p1: 'rpc down' } } },
    }),
  })
  assert.match(html, /data-wb-env-settings-error="jdk\.path"/)
  assert.match(html, /保存失败：disk full/)
  assert.match(html, /data-wb-env-settings-error="maven\.command"/)
  assert.match(html, /校验失败：rpc down/)
})

test('★ 视图：动作进行中 → 输入与按钮禁用，当前动作显示进行中文案', () => {
  const html = renderView({
    model: modelOf(catalogView(), { 'maven.command': '/opt/maven/bin/mvn' }),
    busy: { scope: 'maven.command', action: 'save' },
  })
  assert.match(html, /保存中…/)
  assert.match(html, /<input[^>]*disabled=""/, 'busy 时输入框禁用')
  assert.equal(buttonTag(html, 'data-wb-env-settings-save="jdk.path"'), undefined, '没改动的行不出现保存')
  assert.match(buttonTag(html, 'data-wb-env-settings-save="maven.command"') ?? '', /disabled=""/, '进行中也不能重复提交')
  assert.match(buttonTag(html, 'data-wb-env-settings-clear="jdk.path"') ?? '', /disabled=""/, '进行中不能清除')

  const clearing = renderView({
    model: modelOf(catalogView()),
    busy: { scope: 'jdk.path', action: 'clear' },
  })
  assert.match(clearing, /清除中…/)
})

test('★ 视图：enum 字段用下拉（表里也能放非路径字段）', () => {
  const catalog = catalogView({
    kinds: [
      kindView('python', 'Python', [
        {
          key: 'packageManager',
          label: 'toolchain.python.packageManager',
          type: 'enum',
          options: [{ value: 'uv', label: 'uv' }],
          value: '',
        },
      ]),
    ],
  })
  const html = renderView({ model: modelOf(catalog) })
  assert.match(html, /data-wb-env-settings-control="enum"/)
  assert.match(html, /<option value=""[^>]*>未设置<\/option>/)
  assert.match(html, /<option value="uv"[^>]*>uv<\/option>/)
})

test('★ 视图：加载中 / 加载失败 / 无端点（诊断与文件状态归高级节，不在这块面板里）', () => {
  const loading = renderView({})
  assert.match(loading, /data-wb-env-settings-loading=""/)
  assert.match(loading, /正在读取全局设置/)

  const failed = renderView({ loadError: 'permission denied' })
  assert.match(failed, /data-wb-env-settings-error="load"/)
  assert.match(failed, /读取全局设置失败：permission denied/)

  const unavailable = renderView({ available: false })
  assert.match(unavailable, /data-wb-env-settings-unavailable=""/)
  assert.match(unavailable, /当前宿主没有全局设置端点/)
  assert.doesNotMatch(unavailable, /data-wb-env-settings-table/)

  // 旧整页形态的两块（文件状态行 / 诊断列表）已删除：现由 advanced-settings.tsx 承担。
  const single = renderView({ model: modelOf(catalogView({ diagnostics: ['invalid-json'], exists: false })) })
  assert.doesNotMatch(single, /data-wb-env-settings-diagnostics=""/, '单节面板又画了诊断')
  assert.doesNotMatch(single, /data-wb-env-settings-path=/, '单节面板又画了全局设置文件行')
})

// ───────────────────────────── 容器 / 文案键 ─────────────────────────────

test('★ 容器：没有远端时渲染降级提示、不抛（SSR）', () => {
  settings.configureEnvironmentSettings(undefined)
  const html = renderToStaticMarkup(createElement(settings.EnvironmentSettingsSection, { kind: 'jdk' }))
  assert.match(html, /data-wb-env-settings-unavailable=""/)
})

test('★ 容器：有远端时首屏是「正在读取」（SSR 不跑 effect）', () => {
  settings.configureEnvironmentSettings({ get: () => fakeFace() })
  const html = renderToStaticMarkup(createElement(settings.EnvironmentSettingsSection, { kind: 'jdk' }))
  assert.match(html, /data-wb-env-settings-loading=""/)
  settings.configureEnvironmentSettings(undefined)
})

test('★ 文案键：新表用到的键在 zh / en 都在；删掉的旧键不再留着', () => {
  for (const key of [
    'environmentSettings.column.name',
    'environmentSettings.column.current',
    'environmentSettings.column.input',
    'environmentSettings.column.actions',
    'environmentSettings.unset',
    'environmentSettings.hint',
    'environmentSettings.versionOk',
    'environmentSettings.validate.pathInvalid',
    'environmentSettings.validate.notRunnable',
    'environmentSettings.validate.notRunnableNoDetail',
    'environmentSettings.error.validate',
    'environmentSettings.kind.jdk',
    'environmentSettings.field.toolchain.jdk.path',
    'environmentSettings.enum.unset',
  ]) {
    assert.equal(typeof locale.zh[key], 'string', `zh.${key} 缺失`)
    assert.equal(typeof locale.en[key], 'string', `en.${key} 缺失`)
  }
  for (const key of [
    'environmentSettings.detect',
    'environmentSettings.detecting',
    'environmentSettings.candidatesTitle',
    'environmentSettings.candidateApply',
    'environmentSettings.error.candidates',
    'environmentSettings.import',
    'environmentSettings.legacy',
    'environmentSettings.detected',
    'environmentSettings.jdk.hint',
  ]) {
    assert.equal(locale.zh[key], undefined, `zh.${key} 应已删除`)
    assert.equal(locale.ja[key], undefined, `ja.${key} 应已删除`)
  }
})
