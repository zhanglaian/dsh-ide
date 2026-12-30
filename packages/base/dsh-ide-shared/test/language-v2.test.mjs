/**
 * Language Platform v2 共享契约单测（ADR-0035 / W0）。
 *
 * 覆盖：Feature Catalog v1、provider 描述符校验、manifest 校验/版本协商/对账、
 * 权限矩阵、Feature/角色/调试适配器解析器、WorkspaceEdit v2 事务、设置 Schema、
 * 统一错误封装与去重规则。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const v2 = await import('../lib/language-v2/index.js')

const ROOT = '/workspace'
const signal = new AbortController().signal
const ctx = (providerId) => ({ root: ROOT, providerId, signal, log: () => {} })

function featureProvider(id, features, extra = {}) {
  return {
    id,
    role: 'language-server',
    name: id,
    scope: 'language',
    languages: ['fake'],
    features: features.map((feature) => ({ id: feature, version: 1 })),
    ...extra,
  }
}

function validManifest(extra = {}) {
  return {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'fake-pack',
    languages: [
      { id: 'fake', name: 'Fake', extensions: ['.fake', '.fk'] },
      { id: 'fake-alt', name: 'Fake Alt', extensions: ['.falt'] },
    ],
    editor: [{ id: 'fake-editor', languageId: 'fake' }],
    providers: [
      {
        id: 'server',
        role: 'language-server',
        scope: 'language',
        languages: ['fake'],
        features: [
          { id: 'definition', version: 1 },
          { id: 'hover', version: 1 },
          { id: 'diagnostics', version: 1 },
        ],
      },
      {
        id: 'formatter',
        role: 'formatter',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'formatting', version: 1 }],
      },
      {
        id: 'test',
        role: 'test',
        scope: 'language',
        languages: ['fake'],
        capabilities: ['discover', 'run', 'rerunFailed'],
      },
    ],
    permissions: ['project.read', 'process.exec'],
    ...extra,
  }
}

// ─────────────────────────── Catalog ───────────────────────────

test('Feature Catalog v1：26 个 feature、版本 1、策略与角色符合目录口径', () => {
  assert.equal(v2.FEATURE_CATALOG_VERSION, 1)
  assert.equal(v2.FEATURE_IDS.length, 26)
  const expected = [
    'definition', 'declaration', 'typeDefinition', 'implementation', 'references',
    'hover', 'completion', 'documentSymbols', 'workspaceSymbols', 'signatureHelp',
    'rename', 'formatting', 'rangeFormatting', 'codeActions', 'diagnostics',
    'documentHighlight', 'foldingRange', 'selectionRange', 'semanticTokens', 'inlayHints',
    'callHierarchyPrepare', 'callHierarchyIncomingCalls', 'callHierarchyOutgoingCalls',
    'typeHierarchyPrepare', 'typeHierarchySupertypes', 'typeHierarchySubtypes',
  ]
  assert.deepEqual([...v2.FEATURE_IDS].sort(), [...expected].sort())
  for (const id of expected) {
    const def = v2.featureDefinition(id, 1)
    assert.notEqual(def, undefined, id)
    assert.equal(def.id, id)
    assert.equal(def.version, 1)
    assert.equal(def.strategy, id === 'diagnostics' || id === 'codeActions' ? 'aggregate' : 'primary')
    assert.ok(def.providerRoles.length > 0)
    assert.equal(def.cancellation, 'required')
    assert.ok(def.errorCodes.includes('unsupported'))
  }
  assert.deepEqual([...v2.featureDefinition('formatting', 1).providerRoles].sort(), ['formatter', 'language-server'])
  assert.deepEqual([...v2.featureDefinition('codeActions', 1).providerRoles].sort(), ['language-server', 'linter', 'native-semantic'])
  assert.deepEqual([...v2.featureDefinition('diagnostics', 1).providerRoles].sort(), ['language-server', 'linter'])
  for (const id of [
    'callHierarchyPrepare',
    'callHierarchyIncomingCalls',
    'callHierarchyOutgoingCalls',
    'typeHierarchyPrepare',
    'typeHierarchySupertypes',
    'typeHierarchySubtypes',
  ]) {
    const def = v2.featureDefinition(id, 1)
    assert.equal(def.version, 1, id)
    assert.equal(def.strategy, 'primary', id)
    assert.deepEqual([...def.providerRoles].sort(), ['language-server', 'native-semantic'], id)
    assert.deepEqual([...def.consumers].sort(), ['navigation', 'panel'], id)
    assert.equal(def.cancellation, 'required', id)
    for (const code of ['unsupported', 'cancelled', 'timeout', 'provider-failed', 'invalid-request', 'invalid-response']) {
      assert.ok(def.errorCodes.includes(code), `${id} errorCodes missing ${code}`)
    }
  }
  assert.equal(v2.featureDefinition('definition', 2), undefined)
  assert.equal(v2.featureDefinition('nope', 1), undefined)
  assert.equal(v2.featureRefProblem({ id: 'hover', version: 1 }), undefined)
  assert.match(v2.featureRefProblem({ id: 'hover', version: 2 }), /not supported/)
  assert.match(v2.featureRefProblem({ id: 'nope', version: 1 }), /unknown feature/)
  assert.equal(v2.isFeatureId('diagnostics'), true)
  assert.equal(v2.isFeatureId('nope'), false)
})

test('Feature 请求/响应边界校验：合法通过、未知版本或错误形状拒绝', () => {
  assert.equal(v2.validateFeatureRequest('definition', 1, { uri: 'a.fake', position: { line: 0, character: 1 } }), undefined)
  assert.match(v2.validateFeatureRequest('definition', 1, { uri: '', position: { line: 0, character: 1 } }), /uri/)
  assert.match(v2.validateFeatureRequest('definition', 1, { uri: 'a.fake', position: { line: -1, character: 0 } }), /position/)
  assert.match(v2.validateFeatureRequest('definition', 2, { uri: 'a.fake', position: { line: 0, character: 0 } }), /not in the catalog/)
  assert.equal(v2.validateFeatureRequest('formatting', 1, { uri: 'a.fake', options: { tabSize: 2, insertSpaces: true } }), undefined)
  assert.match(v2.validateFeatureRequest('formatting', 1, { uri: 'a.fake', options: { tabSize: -1, insertSpaces: true } }), /tabSize/)
  assert.equal(v2.validateFeatureResponse('definition', 1, [{ uri: 'a.fake', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]), undefined)
  assert.match(v2.validateFeatureResponse('definition', 1, [{ uri: 'a.fake' }]), /response\[0\]/)
  assert.equal(v2.validateFeatureResponse('hover', 1, null), undefined)
  assert.equal(v2.validateFeatureResponse('hover', 1, { contents: { kind: 'markdown', value: 'hi' } }), undefined)
  assert.match(v2.validateFeatureResponse('hover', 1, { contents: 'bad' }), /hover/)
  assert.match(v2.validateFeatureResponse('completion', 1, { isIncomplete: 'no', items: [] }), /completion list/)
  assert.equal(v2.validateFeatureResponse('rename', 1, null), undefined)
  assert.match(v2.validateFeatureResponse('rename', 1, { changes: 'bad' }), /workspace edit/)
})

test('调用层次 / 类型层次 DTO 与边界校验：item 形状、请求/响应与可读错误', () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
  const position = { line: 0, character: 1 }
  const callItem = {
    name: 'runTask',
    kind: 'function',
    detail: 'detail',
    uri: 'src/a.fake',
    range,
    selectionRange: range,
    data: { id: 'call-1' },
  }
  const typeItem = { name: 'Base', kind: 'class', uri: 'src/base.fake', range, selectionRange: range }

  // 形状守卫：合法条目通过；缺必填字段 / 字段类型不对拒绝
  assert.equal(v2.isCallHierarchyItem(callItem), true)
  assert.equal(v2.isTypeHierarchyItem(typeItem), true)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, name: '' }), false)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, kind: ' ' }), false)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, uri: '' }), false)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, range: undefined }), false)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, selectionRange: undefined }), false)
  assert.equal(v2.isCallHierarchyItem({ ...callItem, detail: 7 }), false)
  assert.equal(v2.isTypeHierarchyItem(null), false)
  assert.equal(v2.hierarchyItemProblem(callItem, 'request.item'), undefined)
  assert.match(v2.hierarchyItemProblem({ ...callItem, name: ' ' }, 'request.item'), /request\.item\.name/)
  assert.match(v2.hierarchyItemProblem({ ...callItem, kind: 3 }, 'request.item'), /request\.item\.kind/)
  assert.match(v2.hierarchyItemProblem({ ...callItem, uri: '' }, 'request.item'), /request\.item\.uri/)
  assert.match(v2.hierarchyItemProblem({ ...callItem, range: 'bad' }, 'request.item'), /request\.item\.range/)
  assert.match(
    v2.hierarchyItemProblem({ ...callItem, selectionRange: 'bad' }, 'request.item'),
    /request\.item\.selectionRange/,
  )
  assert.equal(v2.isCallHierarchyIncomingCall({ from: callItem, fromRanges: [range] }), true)
  assert.equal(v2.isCallHierarchyIncomingCall({ from: callItem, fromRanges: 'bad' }), false)
  assert.equal(v2.isCallHierarchyIncomingCall({ from: { name: 'x' }, fromRanges: [] }), false)
  assert.equal(v2.isCallHierarchyOutgoingCall({ to: callItem, fromRanges: [] }), true)
  assert.equal(v2.isCallHierarchyOutgoingCall({ to: callItem, fromRanges: [{ start: { line: 0 } }] }), false)

  // prepare 请求：光标位置（与 definition 同形状）
  for (const feature of ['callHierarchyPrepare', 'typeHierarchyPrepare']) {
    assert.equal(v2.validateFeatureRequest(feature, 1, { uri: 'src/a.fake', position }), undefined, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, { uri: 'src/a.fake' }), /position/, feature)
  }
  // 查询请求：{ item }（prepare 拿到的条目原样回传）
  for (const feature of ['callHierarchyIncomingCalls', 'callHierarchyOutgoingCalls', 'typeHierarchySupertypes', 'typeHierarchySubtypes']) {
    assert.equal(v2.validateFeatureRequest(feature, 1, { item: callItem }), undefined, feature)
    assert.match(v2.validateFeatureRequest(feature, 2, { item: callItem }), /not in the catalog/, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, {}), /request\.item must be an object/, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, { item: { ...callItem, name: '' } }), /request\.item\.name/, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, { item: { ...callItem, kind: '' } }), /request\.item\.kind/, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, { item: { ...callItem, uri: '' } }), /request\.item\.uri/, feature)
    assert.match(v2.validateFeatureRequest(feature, 1, { item: { ...callItem, range: null } }), /request\.item\.range/, feature)
    assert.match(
      v2.validateFeatureRequest(feature, 1, { item: { ...callItem, selectionRange: null } }),
      /request\.item\.selectionRange/,
      feature,
    )
  }

  // 响应：prepare 各自返回条目数组；incoming / outgoing 带 from/to + fromRanges
  assert.equal(v2.validateFeatureResponse('callHierarchyPrepare', 1, [callItem]), undefined)
  assert.equal(v2.validateFeatureResponse('callHierarchyPrepare', 1, []), undefined)
  assert.match(v2.validateFeatureResponse('callHierarchyPrepare', 1, [{ uri: 'src/a.fake' }]), /response\[0\]/)
  assert.match(v2.validateFeatureResponse('callHierarchyPrepare', 1, { name: 'x' }), /must be an array/)
  assert.equal(
    v2.validateFeatureResponse('callHierarchyIncomingCalls', 1, [{ from: callItem, fromRanges: [range] }]),
    undefined,
  )
  assert.match(v2.validateFeatureResponse('callHierarchyIncomingCalls', 1, [{ from: callItem }]), /response\[0\]/)
  assert.match(
    v2.validateFeatureResponse('callHierarchyIncomingCalls', 1, [{ from: callItem, fromRanges: 'bad' }]),
    /response\[0\]/,
  )
  assert.equal(
    v2.validateFeatureResponse('callHierarchyOutgoingCalls', 1, [{ to: callItem, fromRanges: [range] }]),
    undefined,
  )
  assert.match(v2.validateFeatureResponse('callHierarchyOutgoingCalls', 1, [{ fromRanges: [] }]), /response\[0\]/)
  for (const feature of ['typeHierarchyPrepare', 'typeHierarchySupertypes', 'typeHierarchySubtypes']) {
    assert.equal(v2.validateFeatureResponse(feature, 1, [typeItem]), undefined, feature)
    assert.match(v2.validateFeatureResponse(feature, 1, null), /must be an array/, feature)
    assert.match(v2.validateFeatureResponse(feature, 1, [{ name: 'x' }]), /response\[0\]/, feature)
    assert.match(v2.validateFeatureResponse(feature, 1, 'bad'), /must be an array/, feature)
    assert.equal(v2.validateFeatureResponse(feature, 2, []), `feature "${feature}" version 2 is not in the catalog`)
  }
})

test('ADR-0037 SemanticTokens legend：可选加法字段；data 五元组不变；非法/半截 legend 拒绝', () => {
  const data = [0, 0, 4, 0, 0, 0, 5, 3, 1, 1]
  const legend = { tokenTypes: ['keyword', 'function'], tokenModifiers: ['declaration', 'readonly'] }
  // 无 legend：旧响应保持兼容（data 仍是有限数字数组）
  assert.equal(v2.isSemanticTokens({ data }), true)
  assert.equal(v2.validateFeatureResponse('semanticTokens', 1, { data }), undefined)
  assert.equal(v2.validateFeatureResponse('semanticTokens', 1, { resultId: 'r-1', data }), undefined)
  // 带 legend：合法
  assert.equal(v2.isSemanticTokensLegend(legend), true)
  assert.equal(v2.isSemanticTokens({ resultId: 'r-2', data, legend }), true)
  assert.equal(v2.validateFeatureResponse('semanticTokens', 1, { resultId: 'r-2', data, legend }), undefined)
  // legend 允许空名字数组，但两个字段必须都在且全是字符串
  assert.equal(v2.isSemanticTokens({ data: [], legend: { tokenTypes: [], tokenModifiers: [] } }), true)
  assert.equal(v2.isSemanticTokensLegend({ tokenTypes: ['keyword'] }), false)
  assert.equal(v2.isSemanticTokensLegend({ tokenTypes: ['keyword'], tokenModifiers: [1] }), false)
  assert.equal(v2.isSemanticTokensLegend({ tokenTypes: 'keyword', tokenModifiers: [] }), false)
  assert.equal(v2.isSemanticTokensLegend(null), false)
  // 非法 legend、data 混入非数字都拒绝
  for (const bad of [
    { data, legend: 'keyword' },
    { data, legend: { tokenTypes: ['keyword'] } },
    { data, legend: { tokenTypes: ['keyword'], tokenModifiers: ['declaration', 2] } },
    { data, legend: { tokenTypes: [null], tokenModifiers: [] } },
    { data: [0, 0, 'x'], legend },
    { data: 'nope', legend },
    null,
    [],
  ]) {
    assert.equal(v2.isSemanticTokens(bad), false, JSON.stringify(bad))
    assert.match(v2.validateFeatureResponse('semanticTokens', 1, bad), /semantic tokens/)
  }
  // 既有 feature 的校验口径不变：semanticTokens 仍只要求 data 字段形状
  assert.equal(v2.validateFeatureResponse('semanticTokens', 2, { data }), 'feature "semanticTokens" version 2 is not in the catalog')
})

test('ADR-0037 签名帮助契约形状未变：signatureHelp 响应允许 null 或归一签名', () => {
  assert.equal(v2.validateFeatureResponse('signatureHelp', 1, null), undefined)
  assert.equal(
    v2.validateFeatureResponse('signatureHelp', 1, {
      signatures: [
        {
          label: 'f(a: number)',
          parameters: [{ label: [2, 3] }, { label: 'a: number' }],
        },
      ],
      activeSignature: 0,
      activeParameter: 1,
    }),
    undefined,
  )
  assert.match(v2.validateFeatureResponse('signatureHelp', 1, { signatures: [{ label: 1 }] }), /signature help/)
  assert.match(v2.validateFeatureRequest('signatureHelp', 1, { uri: 'a.fake', position: { line: 0, character: 3 }, context: 'bad' }), /context/)
})

test('去重规则：诊断精确重复去重不跨来源，代码动作按来源+标题+命令+编辑', () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
  const a = { providerId: 'pack#a', uri: 'a.fake', range, severity: 'error', code: 'E1', message: 'bad' }
  const b = { providerId: 'pack#b', uri: 'a.fake', range, severity: 'error', code: 'E1', message: 'bad' }
  const duplicate = { ...a }
  assert.equal(v2.dedupeDiagnostics([a, duplicate, b]).length, 2)
  assert.equal(new Set(v2.dedupeDiagnostics([a, duplicate, b]).map((item) => item.providerId)).size, 2)
  const action = { providerId: 'pack#a', title: 'Fix', kind: 'quickfix', command: { title: 'Fix', command: 'fix.run' } }
  assert.equal(v2.dedupeCodeActions([action, { ...action }]).length, 1)
  assert.equal(v2.dedupeCodeActions([action, { ...action, providerId: 'pack#b' }]).length, 2)
  // 默认目录去重函数走同一条规则
  assert.equal(v2.dedupeFeatureResponse('diagnostics', 1, [a, duplicate]).length, 1)
  assert.equal(v2.dedupeFeatureResponse('codeActions', 1, [action, { ...action }]).length, 1)
})

// ─────────────────────────── ids / descriptors ───────────────────────────

test('ProviderId 构造/解析与角色能力词表冻结', () => {
  assert.equal(v2.makeProviderId('python', 'pyright'), 'python#pyright')
  assert.equal(v2.isProviderId('python#pyright'), true)
  assert.equal(v2.isProviderId('pythonpyright'), false)
  assert.equal(v2.isProviderId('python#'), false)
  assert.equal(v2.isProviderId('#pyright'), false)
  assert.deepEqual(v2.parseProviderId('python#pyright'), { packId: 'python', localId: 'pyright' })
  assert.throws(() => v2.makeProviderId('', 'x'))
  assert.throws(() => v2.makeProviderId('pack', ''))
  assert.throws(() => v2.makeProviderId('pa#ck', 'x'))
  assert.deepEqual([...v2.ROLE_CAPABILITIES['debug-adapter']], [
    'attach', 'launch', 'conditionalBreakpoints', 'hitCondition', 'logPoints',
    'evaluate', 'setVariable', 'exceptionBreakpoints', 'hotSwap',
  ])
  assert.deepEqual([...v2.ROLE_CAPABILITIES.test], ['discover', 'run', 'rerunFailed'])
  assert.deepEqual([...v2.ROLE_CAPABILITIES.knowledge], ['docs', 'context'])
  assert.equal(v2.ROLE_CAPABILITIES.formatter, undefined)
  assert.equal(v2.isFeatureProviderRole('formatter'), true)
  assert.equal(v2.isRoleProviderRole('formatter'), false)
  assert.equal(v2.isProviderRole('nope'), false)
})

test('provider 描述符校验：Feature 型与角色型各自的必填/非法形状', () => {
  assert.equal(v2.providerDescriptorProblem(featureProvider('pack#server', ['definition'])), undefined)
  assert.match(v2.providerDescriptorProblem(featureProvider('nohash', ['definition'])), /canonical/)
  assert.match(v2.providerDescriptorProblem(featureProvider('pack#server', [])), /at least one feature/)
  assert.match(v2.providerDescriptorProblem({ ...featureProvider('pack#server', ['definition']), languages: [] }), /at least one language/)
  assert.match(v2.providerDescriptorProblem({ ...featureProvider('pack#server', ['definition']), availability: 'maybe' }), /availability/)
  assert.match(v2.providerDescriptorProblem({ ...featureProvider('pack#server', ['definition']), settingsSchema: '../x.json' }), /settingsSchema/)
  assert.match(v2.providerDescriptorProblem({ ...featureProvider('pack#server', ['definition']), features: [{ id: 'definition', version: 1 }, { id: 'definition', version: 1 }] }), /twice/)
  const role = { id: 'pack#tests', role: 'test', name: 'Tests', scope: 'language', languages: ['fake'], capabilities: ['discover', 'run'] }
  assert.match(v2.providerDescriptorProblem({ id: 'pack#nocaps', role: 'test', name: 'No caps', scope: 'language', languages: ['fake'] }), /capabilities/)
  assert.match(v2.providerDescriptorProblem({ ...featureProvider('pack#caps', ['definition']), capabilities: ['run'] }), /must not declare role capabilities/)
  assert.equal(v2.providerDescriptorProblem(role), undefined)
  assert.match(v2.providerDescriptorProblem({ ...role, capabilities: ['discover', 'nope'] }), /unknown capability/)
  assert.match(v2.providerDescriptorProblem({ ...role, features: [] }), /feature/)
  assert.equal(v2.isFeatureProviderDescriptor(featureProvider('pack#server', ['definition'])), true)
  assert.equal(v2.isRoleProviderDescriptor(role), true)
})

// ─────────────────────────── resolver ───────────────────────────

test('Feature Resolver：用户顺序 > priority 降序 > canonical id；不依赖注册顺序', () => {
  const a = featureProvider('z#a', ['definition'], { priority: 10 })
  const b = featureProvider('a#b', ['definition'], { priority: 10 })
  const c = featureProvider('m#c', ['definition'], { priority: 50 })
  const candidates = [a, b, c].map((descriptor) => ({ descriptor }))
  const prefs = { languageId: 'fake', featureId: 'definition', version: 1 }
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, prefs).map((item) => item.descriptor.id),
    ['m#c', 'a#b', 'z#a'],
  )
  // 改变候选输入顺序结果不变
  assert.deepEqual(
    v2.resolveFeatureCandidates([...candidates].reverse(), prefs).map((item) => item.descriptor.id),
    ['m#c', 'a#b', 'z#a'],
  )
  // 用户显式顺序优先于 priority
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, { ...prefs, userOrder: ['z#a'] }).map((item) => item.descriptor.id),
    ['z#a', 'm#c', 'a#b'],
  )
  const primary = v2.resolveFeatureProviders(candidates, prefs, 'primary')
  assert.deepEqual(primary.map((item) => item.descriptor.id), ['m#c'])
  const aggregate = v2.resolveFeatureProviders(candidates, prefs, 'aggregate')
  assert.deepEqual(aggregate.map((item) => item.descriptor.id), ['m#c', 'a#b', 'z#a'])
})

test('Feature Resolver：optIn/禁用/健康/有效能力收窄与语言/feature/版本过滤', () => {
  const auto = featureProvider('pack#auto', ['definition', 'hover'])
  const optIn = featureProvider('pack#optin', ['definition'], { availability: 'optIn', priority: 100 })
  const unhealthy = featureProvider('pack#unhealthy', ['definition'], { priority: 90 })
  const narrowed = featureProvider('pack#narrowed', ['definition', 'hover'], { priority: 80 })
  const wrongLanguage = featureProvider('pack#wrong', ['definition'], { languages: ['other'], priority: 200 })
  const wrongVersion = { ...featureProvider('pack#v2', ['definition']), features: [{ id: 'definition', version: 2 }] }
  const formatter = featureProvider('pack#fmt', ['formatting'], { role: 'formatter' })
  const candidates = [
    { descriptor: auto },
    { descriptor: optIn },
    { descriptor: unhealthy, state: { providerId: 'pack#unhealthy', enabled: true, healthy: false } },
    { descriptor: narrowed, state: { providerId: 'pack#narrowed', enabled: true, healthy: true, effectiveFeatures: [{ id: 'hover', version: 1 }] } },
    { descriptor: wrongLanguage },
    { descriptor: wrongVersion },
    { descriptor: formatter },
  ]
  const prefs = { languageId: 'fake', featureId: 'definition', version: 1 }
  assert.deepEqual(v2.resolveFeatureCandidates(candidates, prefs).map((item) => item.descriptor.id), ['pack#auto'])
  // optIn 显式启用后参与，且按 priority 排在前
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, { ...prefs, enabledOptIn: ['pack#optin'] }).map((item) => item.descriptor.id),
    ['pack#optin', 'pack#auto'],
  )
  // 禁用掉 auto → 无候选
  assert.deepEqual(v2.resolveFeatureCandidates(candidates, { ...prefs, disabled: ['pack#auto'] }), [])
  // formatting 只允许 formatter / language-server；formatter 声明了该 feature
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, { languageId: 'fake', featureId: 'formatting', version: 1 }).map((item) => item.descriptor.id),
    ['pack#fmt'],
  )
  // 运行时 effectiveFeatures 收窄：只保留了 hover，因此 definition 不再由 narrowed 提供
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, { languageId: 'fake', featureId: 'definition', version: 1 }).map((item) => item.descriptor.id),
    ['pack#auto'],
  )
  assert.deepEqual(
    v2.resolveFeatureCandidates(candidates, { languageId: 'fake', featureId: 'hover', version: 1 }).map((item) => item.descriptor.id),
    ['pack#narrowed', 'pack#auto'],
  )
})

test('角色解析器：语言作用域匹配、capability/targetKind 过滤、workspace/global 不参加 feature 解析', () => {
  const testAuto = { id: 'pack#t1', role: 'test', name: 't1', scope: 'language', languages: ['fake'], capabilities: ['discover', 'run'], priority: 1 }
  const testOptIn = { id: 'pack#t2', role: 'test', name: 't2', scope: 'language', languages: ['fake'], capabilities: ['discover'], availability: 'optIn', priority: 9 }
  const testGlobal = { id: 'pack#t3', role: 'test', name: 't3', scope: 'global', capabilities: ['discover'] }
  const adapter = { id: 'pack#dap', role: 'debug-adapter', name: 'dap', scope: 'language', languages: ['fake'], capabilities: ['launch'], targetKinds: ['process'] }
  const candidates = [testAuto, testOptIn, testGlobal, adapter].map((descriptor) => ({ descriptor }))
  const matches = v2.resolveRoleCandidates(candidates, { role: 'test', languageId: 'fake', capability: 'discover' })
  assert.deepEqual(matches.map((item) => item.descriptor.id), ['pack#t1', 'pack#t3'])
  // 语言 id 未给出的角色解析会排除语言作用域 provider
  const noLanguage = v2.resolveRoleCandidates(candidates, { role: 'test', capability: 'discover' })
  assert.deepEqual(noLanguage.map((item) => item.descriptor.id), ['pack#t3'])
  // targetKind 过滤 debug-adapter
  assert.equal(v2.resolveRoleCandidates(candidates, { role: 'debug-adapter', languageId: 'fake', targetKind: 'process' }).length, 1)
  assert.equal(v2.resolveRoleCandidates(candidates, { role: 'debug-adapter', languageId: 'fake', targetKind: 'browser' }).length, 0)
  // 运行时能力收窄
  const narrowed = [{ descriptor: testAuto, state: { providerId: 'pack#t1', enabled: true, healthy: true, effectiveCapabilities: ['run'] } }]
  assert.equal(v2.resolveRoleCandidates(narrowed, { role: 'test', languageId: 'fake', capability: 'discover' }).length, 0)
  assert.equal(v2.resolveRoleCandidates(narrowed, { role: 'test', languageId: 'fake', capability: 'run' }).length, 1)
  // Feature 解析不接受角色型 provider（即便它声明了 features）
  assert.equal(v2.resolveFeatureCandidates([{ descriptor: testAuto }], { languageId: 'fake', featureId: 'definition', version: 1 }).length, 0)
})

test('调试适配器选择：显式不可用报错不回退；默认；单一 auto；多个候选 ambiguous', () => {
  const a = { id: 'pack#a', role: 'debug-adapter', name: 'a', scope: 'language', languages: ['fake'], capabilities: ['launch'], targetKinds: ['process'], priority: 5 }
  const b = { id: 'pack#b', role: 'debug-adapter', name: 'b', scope: 'language', languages: ['fake'], capabilities: ['launch'], targetKinds: ['process'], priority: 1 }
  const browser = { id: 'pack#web', role: 'debug-adapter', name: 'web', scope: 'language', languages: ['fake'], capabilities: ['attach'], targetKinds: ['browser'] }
  const optIn = { id: 'pack#opt', role: 'debug-adapter', name: 'opt', scope: 'language', languages: ['fake'], capabilities: ['launch'], targetKinds: ['process'], availability: 'optIn' }
  const providers = [a, b, browser, optIn]
  // 多个 auto → ambiguous
  const ambiguous = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'process' })
  assert.equal(ambiguous.kind, 'ambiguous')
  assert.deepEqual(ambiguous.candidates.map((item) => item.id), ['pack#a', 'pack#b'])
  // 用户默认适配器
  const byDefault = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'process', defaultAdapter: 'pack#b' })
  assert.equal(byDefault.kind, 'selected')
  assert.equal(byDefault.provider.id, 'pack#b')
  assert.equal(byDefault.reason, 'default')
  // 只有一种目标类型时唯一可选
  const onlyBrowser = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'browser' })
  assert.equal(onlyBrowser.kind, 'selected')
  assert.equal(onlyBrowser.provider.id, 'pack#web')
  // 显式指定存在且可用
  const explicit = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'process', explicitAdapter: 'pack#b' })
  assert.equal(explicit.reason, 'explicit')
  // 显式指定未知 → error，不回退
  const missing = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'process', explicitAdapter: 'pack#nope' })
  assert.equal(missing.kind, 'error')
  assert.match(missing.reason, /not registered/)
  // 显式指定目标类型不支持的 → error，不回退
  const wrongKind = v2.selectDebugAdapter(providers, { languageId: 'fake', targetKind: 'browser', explicitAdapter: 'pack#a' })
  assert.equal(wrongKind.kind, 'error')
  // optIn 未启用不参与；启用后参与并影响候选数
  assert.equal(v2.selectDebugAdapter([optIn], { languageId: 'fake', targetKind: 'process' }).kind, 'none')
  assert.equal(v2.selectDebugAdapter([optIn], { languageId: 'fake', targetKind: 'process', enabledOptIn: ['pack#opt'] }).kind, 'selected')
  // 默认适配器不可用 → error 而不是悄悄换源
  const missingDefault = v2.selectDebugAdapter([a], { languageId: 'fake', targetKind: 'process', defaultAdapter: 'pack#nope' })
  assert.equal(missingDefault.kind, 'error')
  // 场景去重保留首次
  const scenario = (id, label) => ({ id, label, languageId: 'fake', targetKind: 'process', request: { kind: 'launch' }, target: { kind: 'process' } })
  const merged = v2.mergeDebugScenarios([scenario('s1', 'first'), scenario('s2', 'second'), scenario('s1', 'dup')])
  assert.deepEqual(merged.map((item) => item.label), ['first', 'second'])
})

// ─────────────────────────── manifest ───────────────────────────

test('manifest schema v1：合法通过；schema/平台版本/feature/角色/权限/扩展名/路径错误快速失败', () => {
  const ok = v2.validateManifest(validManifest())
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  const cases = [
    [{ ...validManifest(), schemaVersion: 2 }, 'schema-version-unsupported', /schemaVersion/],
    [{ ...validManifest(), minPlatformVersion: '9.0.0' }, 'platform-version-unsupported', /requires platform/],
    [{ ...validManifest(), minPlatformVersion: 'nope' }, 'invalid-platform-version', /semver/],
    [{ ...validManifest(), id: '' }, 'invalid-pack-id', /pack id/],
    [{ ...validManifest(), languages: [{ id: 'fake', name: 'Fake', extensions: ['.x'] }, { id: 'fake', name: 'Dup', extensions: ['.y'] }] }, 'duplicate-language-id', /declared twice/],
    [{ ...validManifest(), languages: [{ id: 'fake', name: 'Fake', extensions: ['.x'] }, { id: 'other', name: 'Other', extensions: ['.x'] }] }, 'duplicate-extension', /already claimed/],
    [{ ...validManifest(), languages: [{ id: 'fake', name: 'Fake', extensions: ['x'] }] }, 'invalid-extension', /lowercase/],
    [{ ...validManifest(), editor: [{ id: 'e', languageId: 'nope' }] }, 'unknown-editor-language', /not declared/],
    [{ ...validManifest(), editor: [{ id: 'e', languageId: 'fake', snippets: ['../s.json'] }] }, 'invalid-snippet-path', /safe relative/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'language-server', scope: 'language', languages: ['fake'], features: [{ id: 'nope', version: 1 }] }] }, 'feature-version-unsupported', /unknown feature/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'language-server', scope: 'language', languages: ['fake'], features: [{ id: 'definition', version: 2 }] }] }, 'feature-version-unsupported', /not supported/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'formatter', scope: 'language', languages: ['fake'], features: [{ id: 'definition', version: 1 }] }] }, 'feature-role-mismatch', /may not provide/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'test', scope: 'language', languages: ['fake'], capabilities: ['nope'] }] }, 'unknown-role-capability', /no capability/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'test', scope: 'language', capabilities: ['run'] }] }, 'missing-provider-languages', /at least one language/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'formatter', scope: 'language', languages: ['other'], features: [{ id: 'formatting', version: 1 }] }] }, 'unknown-provider-language', /not declared/],
    [{ ...validManifest(), providers: [{ id: 'p', role: 'formatter', scope: 'language', languages: ['fake'], features: [{ id: 'formatting', version: 1 }], settingsSchema: '/abs.json' }] }, 'invalid-schema-path', /safe relative/],
    [{ ...validManifest(), permissions: ['root'] }, 'unknown-permission', /unknown permission/],
    [{ ...validManifest(), permissions: ['network', 'network'] }, 'duplicate-permission', /twice/],
  ]
  for (const [manifest, code, pattern] of cases) {
    const result = v2.validateManifest(manifest)
    assert.equal(result.ok, false, `expected failure ${code}`)
    const issue = result.issues.find((item) => item.code === code)
    assert.notEqual(issue, undefined, `missing code ${code}: ${JSON.stringify(result.issues)}`)
    assert.match(issue.message, pattern)
  }
})

test('manifest 版本协商与运行时对账：id 集合一致、角色/语言/feature/能力匹配', () => {
  const manifest = validManifest()
  const negotiated = v2.negotiateManifest(manifest)
  assert.equal(negotiated.ok, true)
  assert.deepEqual(negotiated.providers.map((item) => [item.providerId, item.available]), [
    ['fake-pack#server', true],
    ['fake-pack#formatter', true],
    ['fake-pack#test', true],
  ])
  const descriptors = manifest.providers.map((provider) => v2.manifestProviderDescriptor(manifest, provider))
  assert.equal(v2.providerDescriptorProblem(descriptors[0]), undefined)
  assert.equal(descriptors[0].id, 'fake-pack#server')
  const runtime = {
    languages: [{ id: 'fake' }, { id: 'fake-alt' }],
    editors: [{ id: 'fake-editor', languageId: 'fake' }],
    providers: descriptors,
  }
  const reconciled = v2.reconcileManifest(manifest, runtime)
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled.issues))
  assert.equal(v2.providerMatchesManifest(manifest, descriptors[0]), undefined)
  // 缺运行时 provider
  const missing = v2.reconcileManifest(manifest, { ...runtime, providers: descriptors.slice(1) })
  assert.ok(missing.issues.some((issue) => issue.code === 'missing-runtime-provider'))
  // 未知运行时 provider
  const unknown = v2.manifestProviderDescriptor(manifest, { id: 'extra', role: 'formatter', scope: 'language', languages: ['fake'], features: [{ id: 'formatting', version: 1 }] })
  const extra = v2.reconcileManifest(manifest, { ...runtime, providers: [...descriptors, unknown] })
  assert.ok(extra.issues.some((issue) => issue.code === 'unknown-runtime-provider'))
  // 语言缺失 / 未知 / 编辑器语言不一致 / role/features mismatch
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, languages: [{ id: 'fake' }] }).issues.some((item) => item.code === 'missing-runtime-language'))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, languages: [...runtime.languages, { id: 'ghost' }] }).issues.some((item) => item.code === 'unknown-runtime-language'))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, editors: [{ id: 'fake-editor', languageId: 'fake-alt' }] }).issues.some((item) => item.code === 'editor-language-mismatch'))
  const badRole = descriptors.map((item, index) => (index === 0 ? { ...item, role: 'native-semantic' } : item))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, providers: badRole }).issues.some((item) => item.code === 'provider-role-mismatch'))
  const badFeatures = descriptors.map((item, index) => (index === 0 ? { ...item, features: [{ id: 'definition', version: 1 }] } : item))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, providers: badFeatures }).issues.some((item) => item.code === 'provider-features-mismatch'))
  // 重复运行时语言/编辑器/ provider
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, languages: [...runtime.languages, { id: 'fake' }] }).issues.some((item) => item.code === 'duplicate-runtime-language'))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, editors: [...runtime.editors, runtime.editors[0]] }).issues.some((item) => item.code === 'duplicate-runtime-editor'))
  assert.ok(v2.reconcileManifest(manifest, { ...runtime, providers: [...descriptors, descriptors[0]] }).issues.some((item) => item.code === 'duplicate-runtime-provider'))
  // 未知 manifest provider 时单条便捷入口报错
  assert.match(v2.providerMatchesManifest(manifest, unknown), /not declared/)
})

test('权限矩阵：manifest 权限与宿主端口一致', () => {
  assert.deepEqual([...v2.PERMISSIONS].sort(), ['external.read', 'network', 'process.exec', 'project.read'])
  assert.deepEqual([...v2.PERMISSION_PORTS['project.read']], ['WorkspaceReadPort'])
  assert.deepEqual([...v2.PERMISSION_PORTS['process.exec']], ['ExecutionPort'])
  assert.deepEqual([...v2.PERMISSION_PORTS['external.read']], ['ExternalReadPort'])
  assert.deepEqual([...v2.PERMISSION_PORTS.network], ['NetworkPort'])
  const manifest = validManifest()
  assert.equal(v2.hasPermission(manifest, 'project.read'), true)
  assert.equal(v2.hasPermission(manifest, 'network'), false)
  assert.deepEqual([...v2.permissionsOf(manifest)], ['project.read', 'process.exec'])
  assert.equal(v2.canUsePort(['project.read'], 'workspace'), true)
  assert.equal(v2.canUsePort(['project.read'], 'execution'), false)
  const ports = {
    execution: { exec: async () => { throw new Error('no') }, start: async () => { throw new Error('no') } },
    workspace: { list: async () => [], readFile: async () => undefined, exists: async () => false, search: async () => [] },
    network: { fetch: async () => ({ status: 200, body: '' }) },
  }
  const granted = v2.portsForPermissions(['project.read', 'network'], ports)
  assert.equal(granted.workspace, ports.workspace)
  assert.equal(granted.network, ports.network)
  assert.equal(granted.execution, undefined)
  assert.equal(granted.external, undefined)
  assert.deepEqual(v2.portsForPermission('external.read'), ['external'])
})

// ─────────────────────────── errors ───────────────────────────

test('统一错误封装：ProviderError / 普通 Error / 非 Error 归一为 ProviderFailure', () => {
  const original = v2.providerError({ domain: 'feature', code: 'provider-failed', message: 'boom', providerId: 'pack#a', logTail: 'tail' })
  const normalized = v2.failureOf(original, { domain: 'feature', code: 'provider-failed' })
  assert.deepEqual(normalized, { domain: 'feature', code: 'provider-failed', message: 'boom', providerId: 'pack#a', logTail: 'tail' })
  const plain = v2.failureOf(new Error('plain'), { domain: 'feature', code: 'provider-failed', providerId: 'pack#b' })
  assert.equal(plain.message, 'plain')
  assert.equal(plain.providerId, 'pack#b')
  assert.equal(plain.domain, 'feature')
  assert.equal(plain.code, 'provider-failed')
  const raw = v2.failureOf('raw string', { domain: 'lsp', code: 'timeout' })
  assert.equal(raw.message, 'raw string')
  assert.equal(v2.isProviderFailure(raw), true)
  assert.equal(v2.isProviderFailure({ nope: true }), false)
  assert.equal(v2.isCancellationFailure({ domain: 'x', code: 'cancelled', message: 'x' }), true)
  assert.equal(v2.isTimeoutFailure({ domain: 'x', code: 'timeout', message: 'x' }), true)
  assert.equal(v2.PROVIDER_ERROR_CODES.permissionDenied, 'permission-denied')
  assert.equal(ctx('pack#a').providerId, 'pack#a')
})

// ─────────────────────────── WorkspaceEdit v2 ───────────────────────────

function memoryWorkspace(files = {}) {
  const map = new Map(Object.entries(files))
  const writes = []
  const host = {
    files: map,
    writes,
    async readFile(uri) { return map.get(uri) },
    async exists(uri) { return map.has(uri) },
    async writeFile(uri, content) { writes.push(['write', uri]); map.set(uri, content) },
    async deleteFile(uri) { writes.push(['delete', uri]); map.delete(uri) },
    async rename(oldUri, newUri, overwrite) {
      if (map.has(newUri) && overwrite !== true) throw new Error(`target ${newUri} exists`)
      writes.push(['rename', oldUri, newUri])
      const content = map.get(oldUri)
      map.delete(oldUri)
      map.set(newUri, content ?? '')
    },
    async createFile(uri, overwrite) {
      if (map.has(uri) && overwrite !== true) throw new Error(`target ${uri} exists`)
      writes.push(['create', uri])
      map.set(uri, '')
    },
  }
  return host
}

const range = (line, start, end) => ({ start: { line, character: start }, end: { line, character: end } })

test('WorkspaceEdit v2 校验：URI 工作区相对、重叠文本编辑、资源操作冲突、删除/创建文件上的文本编辑', () => {
  assert.equal(v2.workspaceUriProblem('src/a.ts'), undefined)
  assert.match(v2.workspaceUriProblem('/abs/a.ts'), /workspace-relative/)
  assert.match(v2.workspaceUriProblem('../a.ts'), /\.\./)
  assert.match(v2.workspaceUriProblem('src\\a.ts'), /separators/)
  assert.match(v2.workspaceUriProblem('file:///a.ts'), /scheme/)
  assert.deepEqual([...v2.validateWorkspaceEdit({ changes: [{ uri: 'src/a.ts', edits: [{ range: range(0, 0, 5), newText: 'x' }] }] })], [])
  assert.ok(v2.validateWorkspaceEdit({ changes: [{ uri: '/abs', edits: [] }] }).some((item) => item.code === 'invalid-uri'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [{ uri: 'a.ts', edits: [{ range: range(0, 0, 5), newText: 'x' }, { range: range(0, 3, 7), newText: 'y' }] }] }).some((item) => item.code === 'overlapping-edits'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [{ uri: 'a.ts', edits: [{ range: { start: { line: 1, character: 0 }, end: { line: 0, character: 0 } }, newText: 'x' }] }] }).some((item) => item.code === 'invalid-text-edit'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [], resourceOperations: [{ kind: 'create', uri: 'a' }, { kind: 'rename', oldUri: 'b', newUri: 'a' }] }).some((item) => item.code === 'duplicate-resource-target'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [], resourceOperations: [{ kind: 'rename', oldUri: 'a', newUri: 'a' }] }).some((item) => item.code === 'invalid-resource-operation'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [{ uri: 'gone.ts', edits: [] }], resourceOperations: [{ kind: 'delete', uri: 'gone.ts' }] }).some((item) => item.code === 'edit-on-deleted-file'))
  assert.ok(v2.validateWorkspaceEdit({ changes: [{ uri: 'new.ts', edits: [] }], resourceOperations: [{ kind: 'create', uri: 'new.ts' }] }).some((item) => item.code === 'edit-on-created-file'))
})

test('WorkspaceEdit v2 预览/应用/回滚：文本编辑 + 资源操作（创建/改名/移动/删除）', async () => {
  const host = memoryWorkspace({
    'src/a.ts': 'const a = 1\nconst b = 2\n',
    'src/old.ts': 'old content\n',
    'src/move-me.ts': 'move\n',
    'src/delete-me.ts': 'bye\n',
  })
  const edit = {
    changes: [
      { uri: 'src/a.ts', edits: [{ range: range(0, 6, 7), newText: 'value' }] },
      { uri: 'src/old.ts', edits: [{ range: range(0, 0, 3), newText: 'new' }] },
    ],
    resourceOperations: [
      { kind: 'rename', oldUri: 'src/old.ts', newUri: 'src/renamed.ts' },
      { kind: 'move', oldUri: 'src/move-me.ts', newUri: 'lib/move-me.ts' },
      { kind: 'delete', uri: 'src/delete-me.ts' },
      { kind: 'create', uri: 'src/created.ts' },
    ],
  }
  const preview = await v2.previewWorkspaceEdit(edit, host)
  assert.equal(preview.ok, true, JSON.stringify(preview.issues))
  assert.deepEqual(preview.files.map((file) => [file.uri, file.kind]), [
    ['src/a.ts', 'modify'],
    ['src/old.ts', 'modify'],
    ['src/renamed.ts', 'rename'],
    ['lib/move-me.ts', 'move'],
    ['src/delete-me.ts', 'delete'],
    ['src/created.ts', 'create'],
  ])
  assert.ok(preview.files.find((file) => file.uri === 'src/a.ts').after.includes('value = 1'))
  assert.deepEqual(new Set(preview.affected), new Set([
    'src/a.ts', 'src/old.ts', 'src/renamed.ts', 'src/move-me.ts', 'lib/move-me.ts', 'src/delete-me.ts', 'src/created.ts',
  ]))
  // 预览不写盘
  assert.equal(host.files.get('src/a.ts'), 'const a = 1\nconst b = 2\n')
  const applied = await v2.applyWorkspaceEdit(edit, host)
  assert.equal(applied.ok, true, JSON.stringify(applied.issues))
  assert.equal(host.files.get('src/a.ts'), 'const value = 1\nconst b = 2\n')
  assert.equal(host.files.has('src/old.ts'), false)
  assert.equal(host.files.get('src/renamed.ts'), 'new content\n')
  assert.equal(host.files.get('lib/move-me.ts'), 'move\n')
  assert.equal(host.files.has('src/delete-me.ts'), false)
  assert.equal(host.files.get('src/created.ts'), '')
  // 回滚恢复文本与资源操作
  const reverted = await v2.revertWorkspaceEdit(applied.journal, host)
  assert.equal(reverted.ok, true)
  assert.equal(host.files.get('src/a.ts'), 'const a = 1\nconst b = 2\n')
  assert.equal(host.files.get('src/old.ts'), 'old content\n')
  assert.equal(host.files.has('src/renamed.ts'), false)
  assert.equal(host.files.get('src/move-me.ts'), 'move\n')
  assert.equal(host.files.has('lib/move-me.ts'), false)
  assert.equal(host.files.get('src/delete-me.ts'), 'bye\n')
  assert.equal(host.files.has('src/created.ts'), false)
})

test('WorkspaceEdit v2 冲突整体拒绝：缺文件/版本冲突/目标已存在/重叠不留下半截编辑', async () => {
  const host = memoryWorkspace({ 'a.ts': 'aaa\n', 'existing.md': 'exists\n' })
  const missingPreview = await v2.previewWorkspaceEdit({ changes: [{ uri: 'missing.ts', edits: [] }] }, host)
  assert.equal(missingPreview.ok, false)
  assert.ok(missingPreview.issues.some((item) => item.code === 'missing-file'))
  const versionHost = { ...host, async versionOf() { return 7 } }
  const conflictPreview = await v2.previewWorkspaceEdit({ changes: [{ uri: 'a.ts', version: 3, edits: [{ range: range(0, 0, 1), newText: 'b' }] }] }, versionHost)
  assert.equal(conflictPreview.ok, false)
  assert.ok(conflictPreview.issues.some((item) => item.code === 'version-conflict'))
  const existing = await v2.applyWorkspaceEdit({ changes: [], resourceOperations: [{ kind: 'create', uri: 'existing.md' }] }, host)
  assert.equal(existing.ok, false)
  assert.ok(existing.issues.some((item) => item.code === 'target-exists'))
  assert.equal(host.files.get('a.ts'), 'aaa\n')
  // 整体拒绝：一个冲突让另一个合法文本编辑也不落盘
  host.writes.length = 0
  const rejected = await v2.applyWorkspaceEdit({
    changes: [
      { uri: 'a.ts', edits: [{ range: range(0, 0, 1), newText: 'z' }] },
      { uri: 'nope.ts', edits: [] },
    ],
  }, host)
  assert.equal(rejected.ok, false)
  assert.equal(host.files.get('a.ts'), 'aaa\n')
  assert.deepEqual(host.writes, [])
  // 应用中途失败 → 回滚已写步骤
  const failingHost = memoryWorkspace({ 'a.ts': 'aaa\n', 'b.ts': 'bbb\n' })
  let writes = 0
  const originalWrite = failingHost.writeFile
  failingHost.writeFile = async (uri, content) => {
    writes += 1
    if (writes === 2) throw new Error('disk full')
    return originalWrite(uri, content)
  }
  const failed = await v2.applyWorkspaceEdit({
    changes: [
      { uri: 'a.ts', edits: [{ range: range(0, 0, 1), newText: 'z' }] },
      { uri: 'b.ts', edits: [{ range: range(0, 0, 1), newText: 'y' }] },
    ],
  }, failingHost)
  assert.equal(failed.ok, false)
  assert.equal(failed.rolledBack, true)
  assert.ok(failed.issues.some((item) => item.code === 'apply-failed'))
  assert.equal(failingHost.files.get('a.ts'), 'aaa\n')
  assert.equal(failingHost.files.get('b.ts'), 'bbb\n')
})

// ─────────────────────────── settings schema ───────────────────────────

test('设置 Schema：子集校验、默认值 → 全局 → 项目深合并、非法值带路径', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean', default: true, description: 'toggle' },
      mode: { type: 'string', enum: ['strict', 'loose'], default: 'strict' },
      tabsize: { type: 'number', default: 2 },
      tags: { type: 'array', items: { type: 'string' }, default: ['a'] },
      nested: {
        type: 'object',
        properties: {
          depth: { type: 'number', default: 1 },
          label: { type: 'string', default: 'x' },
        },
      },
    },
    required: ['enabled'],
  }
  assert.deepEqual([...v2.validateSettingsSchema(schema)], [])
  assert.ok(v2.validateSettingsSchema({ type: 'object', properties: { x: { type: 'wat' } } }).length > 0)
  assert.ok(v2.validateSettingsSchema({ type: 'string', pattern: 'x' }).some((item) => item.message.includes('unsupported schema keyword')))
  assert.ok(v2.validateSettingsSchema({ type: 'number', default: 'x' }).length > 0)
  assert.ok(v2.validateSettingsSchema({ type: 'object', required: ['missing'], properties: {} }).length > 0)
  assert.deepEqual(v2.defaultsOfSchema(schema), {
    enabled: true,
    mode: 'strict',
    tabsize: 2,
    tags: ['a'],
    nested: { depth: 1, label: 'x' },
  })
  const resolved = v2.resolveProviderSettings(schema, {
    global: { mode: 'loose', nested: { depth: 3 } },
    project: { tabsize: 4, nested: { label: 'project' } },
  })
  assert.deepEqual(resolved.issues, [])
  assert.deepEqual(resolved.value, {
    enabled: true,
    mode: 'loose',
    tabsize: 4,
    tags: ['a'],
    nested: { depth: 3, label: 'project' },
  })
  assert.deepEqual(resolved.layers.defaults, v2.defaultsOfSchema(schema))
  const invalid = v2.resolveProviderSettings(schema, { global: { mode: 'nope', extra: 1, tags: [1] } })
  assert.ok(invalid.issues.some((item) => item.path === '$.mode'))
  assert.ok(invalid.issues.some((item) => item.path === '$.extra'))
  assert.ok(invalid.issues.some((item) => item.path === '$.tags[0]'))
  // 合并层：数组后层整体覆盖、对象深合并、undefined 跳过
  assert.deepEqual(v2.mergeSettingsLayers([{ a: { x: 1, y: 2 }, list: [1, 2] }, undefined, { a: { y: 3 }, list: [9] }]), {
    a: { x: 1, y: 3 },
    list: [9],
  })
  // 显式空字符串同样覆盖前层（项目层重置为自动），只有缺省字段才继承全局。
  assert.deepEqual(v2.mergeSettingsLayers([{ binary: { path: '/global', arguments: ['--x'] } }, { binary: { path: '' } }]), {
    binary: { path: '', arguments: ['--x'] },
  })
  // schema 省略时只合并层、不报错
  assert.deepEqual(v2.resolveProviderSettings(undefined, { global: { a: 1 }, project: { b: 2 } }).value, { a: 1, b: 2 })
})

test('设置 Schema：项目层显式空串覆盖全局手动路径并回到 Schema 默认（自动），缺省字段才继承', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      binary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', default: '' },
          arguments: { type: 'array', items: { type: 'string' }, default: [] },
        },
      },
      jdkPath: { type: 'string', default: '' },
      typescriptPath: { type: 'string', default: '' },
    },
  }
  const globalPaths = {
    binary: { path: '/global/server', arguments: ['--global'] },
    jdkPath: '/global/jdk',
    typescriptPath: '/global/sdk',
  }
  const projectReset = { binary: { path: '' }, jdkPath: '', typescriptPath: '' }

  // 项目层值本身合法可序列化；显式空串不是缺省。
  assert.deepEqual(v2.validateSettingsSchema(schema), [])
  assert.deepEqual(v2.validateSettingsValue(schema, projectReset), [])
  assert.deepEqual(
    v2.resolveProviderSettings(schema, { global: globalPaths, project: projectReset }).issues,
    [],
  )
  const reset = v2.resolveProviderSettings(schema, { global: globalPaths, project: projectReset })
  assert.deepEqual(reset.value, {
    binary: { path: '', arguments: ['--global'] },
    jdkPath: '',
    typescriptPath: '',
  })
  assert.deepEqual(reset.layers.defaults, {
    binary: { path: '', arguments: [] },
    jdkPath: '',
    typescriptPath: '',
  })
  assert.deepEqual(reset.layers.global, globalPaths)
  assert.deepEqual(reset.layers.project, projectReset)

  // 缺省字段 / 父对象下未写的兄弟字段仍继承全局。
  const inherited = v2.resolveProviderSettings(schema, {
    global: globalPaths,
    project: { binary: { arguments: ['--only'] } },
  })
  assert.equal(inherited.value.binary.path, '/global/server')
  assert.deepEqual(inherited.value.binary.arguments, ['--only'])
  assert.equal(inherited.value.jdkPath, '/global/jdk')
  assert.equal(inherited.value.typescriptPath, '/global/sdk')

  // 只重置一个字段不影响其它字段继承；空白路径是合法字符串，由读取器 trim 后按空（自动）处理。
  const selective = v2.resolveProviderSettings(schema, {
    global: globalPaths,
    project: { jdkPath: '' },
  })
  assert.equal(selective.value.jdkPath, '')
  assert.equal(selective.value.binary.path, '/global/server')
  assert.equal(selective.value.typescriptPath, '/global/sdk')
  const whitespace = v2.resolveProviderSettings(schema, {
    global: globalPaths,
    project: { jdkPath: '   ' },
  })
  assert.deepEqual(whitespace.issues, [])
  assert.equal(whitespace.value.jdkPath, '   ')
})

test('设置 Schema：i18n 文案覆盖 + enumLabels 本地化；未知语言回退英文，原 Schema 不被修改', () => {
  const schema = {
    type: 'object',
    title: 'Java language server',
    description: 'English description',
    properties: {
      enabled: { type: 'boolean', title: 'Enable', default: true },
      mode: {
        type: 'string',
        enum: ['auto', 'manual'],
        title: 'Installation mode',
        enumLabels: { auto: 'auto', manual: 'manual' },
      },
      binary: {
        type: 'object',
        title: 'Binary',
        properties: {
          path: { type: 'string', title: 'Path' },
          env: { type: 'array', items: { type: 'string' }, title: 'Environment' },
        },
      },
    },
    i18n: {
      zh: {
        title: 'Java 语言服务',
        description: '中文说明',
        properties: {
          enabled: { title: '启用 Java 语言服务' },
          mode: { title: '安装方式', enumLabels: { auto: '自动', manual: '手动' } },
          binary: {
            title: '语言服务器',
            properties: { path: { title: '服务路径' }, env: { title: '环境变量' } },
          },
        },
      },
      'zh-CN': { title: 'Java 语言服务（简体）' },
    },
  }
  assert.deepEqual([...v2.validateSettingsSchema(schema)], [])
  const zh = v2.localizeSettingsSchema(schema, 'zh-CN')
  assert.equal(zh.title, 'Java 语言服务（简体）')
  assert.equal(zh.description, '中文说明', '地区变体只覆盖自己写出的字段，其余继承基础语言')
  assert.equal(zh.properties.enabled.title, '启用 Java 语言服务')
  assert.equal(zh.properties.mode.title, '安装方式')
  assert.deepEqual(zh.properties.mode.enumLabels, { auto: '自动', manual: '手动' })
  assert.equal(zh.properties.binary.title, '语言服务器')
  assert.equal(zh.properties.binary.properties.path.title, '服务路径')
  const zhOnly = v2.localizeSettingsSchema(schema, 'zh')
  assert.equal(zhOnly.title, 'Java 语言服务')
  assert.equal(zhOnly.properties.binary.properties.path.title, '服务路径')
  assert.equal(zhOnly.properties.binary.properties.env.title, '环境变量')
  assert.equal('i18n' in zhOnly, false, '本地化结果不携带 i18n')
  // 未知语言原样返回；原 Schema 不被修改。
  assert.equal(v2.localizeSettingsSchema(schema, 'en'), schema)
  assert.equal(schema.title, 'Java language server')
  assert.equal(schema.properties.enabled.title, 'Enable')
  // 非法多语言结构会在校验期给出可读路径。
  const bad = {
    type: 'object',
    i18n: {
      zh: { title: 1, extra: 'x', properties: { a: { description: 2, bad: 'y' } } },
      'not a locale': { title: 'x' },
    },
  }
  const issues = v2.validateSettingsSchema(bad)
  assert.ok(issues.some((issue) => issue.path === '$.i18n.zh.title'))
  assert.ok(issues.some((issue) => issue.path === '$.i18n.zh.extra'))
  assert.ok(issues.some((issue) => issue.path === '$.i18n.zh.properties.a.description'))
  assert.ok(issues.some((issue) => issue.path === '$.i18n.zh.properties.a.bad'))
  assert.ok(issues.some((issue) => issue.path === '$.i18n.not a locale'))
  assert.ok(v2.validateSettingsSchema({ type: 'string', enumLabels: { a: 1 } }).length > 0)
})

test('编辑器语言贡献契约：编辑元数据/语法/片段/结构/嵌入校验 + 客户端 manifest 对账', () => {
  assert.equal(v2.editorContributionProblem({ id: 'fake-editor', languageId: 'fake' }), undefined)
  assert.equal(v2.editorContributionProblem({
    id: 'fake-editor',
    languageId: 'fake',
    editing: {
      lineComments: ['//'],
      blockComment: { start: '/*', end: '*/' },
      brackets: [{ open: '(', close: ')' }],
      autoCloseBefore: ')]}',
      wordCharacters: 'abc',
      tabSize: 2,
      hardTabs: false,
      indent: { unit: 2, useTabs: false, indentOnInput: ['{'], dedentOnInput: ['}'], brackets: ['{'], continueLine: ['//'] },
    },
    syntax: { load: async () => ({ extension: [] }) },
    snippets: ['snippets/fake.json'],
    structure: { outline: () => [], fold: () => [], selection: () => undefined },
    embedded: { languageIds: ['fake'] },
  }), undefined)
  assert.match(v2.editorContributionProblem({ id: '', languageId: 'fake' }), /id/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: '' }), /languageId/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', editing: { tabSize: 0 } }), /tabSize/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', editing: { brackets: [{ open: '', close: ')' }] } }), /brackets/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', syntax: {} }), /load/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', snippets: ['../x.json'] }), /snippets/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', structure: { outline: 1 } }), /outline/)
  assert.match(v2.editorContributionProblem({ id: 'e', languageId: 'fake', embedded: { languageIds: [''] } }), /embedded/)
  const manifest = validManifest()
  assert.equal(v2.reconcileEditorManifest(manifest, [{ id: 'fake-editor', languageId: 'fake' }]).ok, true)
  const missing = v2.reconcileEditorManifest(manifest, [])
  assert.ok(missing.issues.some((item) => item.code === 'missing-runtime-editor'))
  const unknown = v2.reconcileEditorManifest(manifest, [{ id: 'fake-editor', languageId: 'fake' }, { id: 'ghost', languageId: 'fake' }])
  assert.ok(unknown.issues.some((item) => item.code === 'unknown-runtime-editor'))
  const mismatch = v2.reconcileEditorManifest(manifest, [{ id: 'fake-editor', languageId: 'fake-alt' }])
  assert.ok(mismatch.issues.some((item) => item.code === 'editor-language-mismatch'))
  const duplicate = v2.reconcileEditorManifest(manifest, [{ id: 'fake-editor', languageId: 'fake' }, { id: 'fake-editor', languageId: 'fake' }])
  assert.ok(duplicate.issues.some((item) => item.code === 'duplicate-runtime-editor'))
})

test('LanguageDescriptor 契约：fileMatch 形状、扩展名/正则校验与 manifest 转换', () => {
  const ok = { id: 'fake', name: 'Fake', aliases: ['fk'], fileMatch: { extensions: ['.fake', '.fk'], fileNames: ['Fakefile'], firstLine: '^#!fake' } }
  assert.equal(v2.languageDescriptorProblem(ok), undefined)
  assert.match(v2.languageDescriptorProblem({ ...ok, id: '' }), /id/)
  assert.match(v2.languageDescriptorProblem({ ...ok, name: '' }), /name/)
  assert.match(v2.languageDescriptorProblem({ ...ok, aliases: [''] }), /aliases/)
  assert.match(v2.languageDescriptorProblem({ ...ok, fileMatch: { extensions: [] } }), /extension/)
  assert.match(v2.languageDescriptorProblem({ ...ok, fileMatch: { extensions: ['fake'] } }), /lowercase/)
  assert.match(v2.languageDescriptorProblem({ ...ok, fileMatch: { extensions: ['.a', '.a'] } }), /repeat/)
  assert.match(v2.languageDescriptorProblem({ ...ok, fileMatch: { extensions: ['.a'], firstLine: '[' } }), /regular expression/)
  const manifestLanguage = { id: 'fake', name: 'Fake', aliases: ['fk'], extensions: ['.fake'], fileNames: ['Fakefile'], firstLine: '^#!fake' }
  assert.deepEqual(v2.languageDescriptorOf(manifestLanguage), {
    id: 'fake', name: 'Fake', aliases: ['fk'], fileMatch: { extensions: ['.fake'], fileNames: ['Fakefile'], firstLine: '^#!fake' },
  })
})

test('ADR-0036 调试适配器契约增补：createBackend 是可选实现属性；manifest 形状不变，仅 createBackend 的 provider 可参与选择', () => {
  const backendProvider = {
    id: 'pack#jdi',
    role: 'debug-adapter',
    name: 'jdi',
    scope: 'language',
    languages: ['fake'],
    capabilities: ['attach'],
    targetKinds: ['process'],
    createBackend: async () => ({ dispose() {} }),
  }
  const selected = v2.selectDebugAdapter([backendProvider], { languageId: 'fake', targetKind: 'process' })
  assert.equal(selected.kind, 'selected')
  assert.equal(selected.provider.id, 'pack#jdi')
  assert.equal(typeof selected.provider.createBackend, 'function')
  assert.equal(selected.provider.resolveAdapter, undefined)

  // manifest 仍只声明角色元数据（没有 createBackend / resolveAdapter 字段），校验通过。
  const base = validManifest()
  const manifest = validManifest({
    providers: [
      ...base.providers,
      {
        id: 'jdi',
        role: 'debug-adapter',
        scope: 'language',
        languages: ['fake'],
        capabilities: ['attach'],
        targetKinds: ['process'],
      },
    ],
  })
  const validation = v2.validateManifest(manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  const declared = manifest.providers.at(-1)
  assert.equal('createBackend' in declared, false)
  assert.equal('resolveAdapter' in declared, false)
  const descriptor = v2.manifestProviderDescriptor(manifest, declared)
  assert.equal(descriptor.role, 'debug-adapter')
  assert.equal('createBackend' in descriptor, false)
  assert.equal('targetKinds' in descriptor, false, 'targetKinds 仍由角色描述符 / 运行时补，不属于 manifestProviderDescriptor 的字段')
})
