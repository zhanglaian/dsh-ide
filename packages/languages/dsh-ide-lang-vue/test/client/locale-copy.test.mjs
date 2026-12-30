/**
 * Tax-04 插件侧：Vue 客户端半的**8 语言文案 + 语言服务状态文案**验收。
 *
 * 判据（不渲染组件，只验注册面与纯 helper）：
 * - 7 份字典（zh/en 内联 + ja/es/fr/de/ru/pt）键集与 zh 完全一致，键都落在
 *   `languageService.vue.` 前缀下（`LanguageServiceCopy` 契约的 label/phase/
 *   capability/failure 完整键面）；
 * - `EXTRA_LOCALES` 顺序 = ja,es,fr,de,ru,pt，`t()` 未绑定时兜底 zh；
 * - 向 `LanguageServiceCopyRegistry` 注册 `statusLabelKey = languageService.vue` 后，
 *   外壳 `textOf()` 能取到 Vue 自己的文案（label/阶段/能力名/失败码），未知键回退；
 * - 卡片文案口径：叫「Vue 单文件组件（SFC）语言服务」，不叫「Vue 编程语言」。
 *
 * 跑法：本包 `npm test`（先 tsc 出 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
const localeModule = await import(new URL('../../.scratch/client/client/locale/index.js', import.meta.url).href)
/**
 * 最小语言服务文案注册面（与外壳 workbench 的注册语义一致；测试自包含，
 * 不依赖已删除的 v1 shared language-service 模块）。
 */
class LanguageServiceCopyRegistry {
  #copies = new Map()
  register(copy) {
    const key = copy.statusLabelKey.trim()
    if (key === '') throw new Error('language service copy needs a non-empty statusLabelKey')
    if (this.#copies.has(key)) throw new Error(`language service copy "${key}" is already registered`)
    this.#copies.set(key, copy)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.#copies.get(key) !== copy) return
      this.#copies.delete(key)
    }
  }
  get(statusLabelKey) {
    return this.#copies.get(statusLabelKey)
  }
  textOf(statusLabelKey, key, fallback) {
    if (statusLabelKey === undefined) return fallback
    const copy = this.#copies.get(statusLabelKey)
    if (copy === undefined) return fallback
    const text = copy.translate(`${statusLabelKey}.${key}`)
    return text === undefined || text.trim() === '' ? fallback : text
  }
  isEmpty() {
    return this.#copies.size === 0
  }
}

/** 服务 id / `statusLabelKey` 前缀（与宿主 `LanguageServiceDefinition` 逐字一致）。 */
const SERVICE_ID = 'vue'
const STATUS_LABEL_KEY = `languageService.${SERVICE_ID}`

/** 8 种宿主内置语言（顺序 = 语言列表）。 */
const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

/** 全部字典。 */
const DICTIONARIES = {
  zh: localeModule.zh,
  en: localeModule.en,
  ja: localeModule.ja,
  es: localeModule.es,
  fr: localeModule.fr,
  de: localeModule.de,
  ru: localeModule.ru,
  pt: localeModule.pt,
}

/** 按契约要求的最小键面（label + 6 阶段 + 11 能力位 + 7 失败码 + 2 产物名 = 27）。 */
const REQUIRED_KEYS = [
  `${STATUS_LABEL_KEY}.label`,
  `${STATUS_LABEL_KEY}.artifact.server.label`,
  `${STATUS_LABEL_KEY}.artifact.typescript.label`,
  ...['stopped', 'starting', 'installing', 'indexing', 'ready', 'failed'].map((phase) => `${STATUS_LABEL_KEY}.phase.${phase}`),
  ...[
    'definition',
    'declaration',
    'typeDefinition',
    'references',
    'implementation',
    'hover',
    'completion',
    'documentSymbols',
    'workspaceSymbols',
    'diagnostics',
    'rename',
  ].map((capability) => `${STATUS_LABEL_KEY}.capability.${capability}`),
  ...[
    'spawn-failed',
    'initialize-failed',
    'server-exited',
    'timeout',
    'unsupported-method',
    'install-failed',
    'not-installed',
  ].map((code) => `${STATUS_LABEL_KEY}.failure.${code}`),
]

test('8 份字典键集一致：都在 languageService.vue.* 下，27 条契约键一条不少', () => {
  assert.equal(localeModule.NS, 'devtools-lang-vue')
  assert.equal(REQUIRED_KEYS.length, 27)
  const expected = [...REQUIRED_KEYS].sort()
  for (const language of LOCALES) {
    const dictionary = DICTIONARIES[language]
    assert.equal(typeof dictionary, 'object', `${language} 字典不存在`)
    const keys = Object.keys(dictionary)
    assert.equal(keys.length, REQUIRED_KEYS.length, `${language} 字典条数不是 ${String(REQUIRED_KEYS.length)}`)
    assert.deepEqual([...keys].sort(), expected, `${language} 字典键集与契约不一致`)
    for (const key of keys) {
      assert.ok(key.startsWith(`${STATUS_LABEL_KEY}.`), `${language} 的键 ${key} 不在 ${STATUS_LABEL_KEY} 前缀下`)
      assert.equal(typeof dictionary[key], 'string')
      assert.ok(dictionary[key].trim() !== '', `${language} 的 ${key} 是空串`)
    }
  }
  // 两件产物的本地化名都在（spec §7：产物名归插件字典）。
  assert.match(localeModule.zh[`${STATUS_LABEL_KEY}.artifact.server.label`], /@vue\/language-server/u)
  assert.match(localeModule.zh[`${STATUS_LABEL_KEY}.artifact.typescript.label`], /TypeScript SDK/u)
  // zh 是兜底：label 必须是文件语言口径（不是「Vue 编程语言」）。
  assert.match(localeModule.zh[`${STATUS_LABEL_KEY}.label`], /Vue 单文件组件（SFC）语言服务/u)
  assert.doesNotMatch(localeModule.zh[`${STATUS_LABEL_KEY}.label`], /编程语言|语言支持/u)
  assert.match(localeModule.en[`${STATUS_LABEL_KEY}.label`], /Vue single-file component \(SFC\) language service/u)
  // 25 条键里阶段/能力/失败码的键名与 ADR-0023 冻结枚举一致（抽查代表项）。
  assert.ok(Object.hasOwn(localeModule.zh, `${STATUS_LABEL_KEY}.phase.ready`))
  assert.ok(Object.hasOwn(localeModule.zh, `${STATUS_LABEL_KEY}.capability.workspaceSymbols`))
  assert.ok(Object.hasOwn(localeModule.zh, `${STATUS_LABEL_KEY}.failure.not-installed`))
})

test('EXTRA_LOCALES：ja,es,fr,de,ru,pt 顺序固定，共 8 份字典（zh/en + 6）', () => {
  assert.deepEqual(
    localeModule.EXTRA_LOCALES.map(([language]) => language),
    ['ja', 'es', 'fr', 'de', 'ru', 'pt'],
  )
  // 客户端入口逐语言 register：zh/en 一次 + EXTRA_LOCALES 一次 = 7 份字典。
  assert.equal(localeModule.EXTRA_LOCALES.length + 2, LOCALES.length)
})

test('t()/tOptional()：未绑定 locale 时兜底 zh；动态键安全查询', () => {
  // 测试进程内没有安装 locale 服务：t() 必须退回 zh（不能空白/键名）。
  assert.equal(localeModule.t(`${STATUS_LABEL_KEY}.label`), localeModule.zh[`${STATUS_LABEL_KEY}.label`])
  assert.equal(localeModule.t(`${STATUS_LABEL_KEY}.phase.ready`), localeModule.zh[`${STATUS_LABEL_KEY}.phase.ready`])
  assert.equal(localeModule.tOptional(`${STATUS_LABEL_KEY}.label`), localeModule.zh[`${STATUS_LABEL_KEY}.label`])
  assert.equal(localeModule.tOptional('languageService.unknown.label'), undefined)
  assert.equal(localeModule.tOptional('not.a.key'), undefined)
})

test('语言服务文案注册面：外壳按 statusLabelKey 取到 Vue 文案，未知键回退通用词', () => {
  const registry = new LanguageServiceCopyRegistry()
  assert.equal(registry.isEmpty(), true)
  const dispose = registry.register({
    statusLabelKey: STATUS_LABEL_KEY,
    translate: (key) => localeModule.tOptional(key),
  })
  assert.equal(registry.isEmpty(), false)
  assert.equal(registry.get(STATUS_LABEL_KEY)?.statusLabelKey, STATUS_LABEL_KEY)

  // 外壳调用形状：textOf(statusLabelKey, '<phase|capability|failure>', 通用兜底)
  assert.equal(
    registry.textOf(STATUS_LABEL_KEY, 'label', 'fallback'),
    localeModule.zh[`${STATUS_LABEL_KEY}.label`],
  )
  assert.equal(
    registry.textOf(STATUS_LABEL_KEY, 'phase.ready', 'fallback'),
    localeModule.zh[`${STATUS_LABEL_KEY}.phase.ready`],
  )
  assert.equal(
    registry.textOf(STATUS_LABEL_KEY, 'capability.definition', 'fallback'),
    localeModule.zh[`${STATUS_LABEL_KEY}.capability.definition`],
  )
  assert.equal(
    registry.textOf(STATUS_LABEL_KEY, 'failure.not-installed', 'fallback'),
    localeModule.zh[`${STATUS_LABEL_KEY}.failure.not-installed`],
  )
  // 未知键 / 没注册的服务：回退外壳通用词（不出现技术 id）。
  assert.equal(registry.textOf(STATUS_LABEL_KEY, 'failure.unknown', '通用失败'), '通用失败')
  assert.equal(registry.textOf('languageService.other', 'label', '其他服务'), '其他服务')
  assert.equal(registry.textOf(undefined, 'label', '通用'), '通用')

  // 重复 statusLabelKey 在落表前抛；注销幂等。
  assert.throws(
    () => registry.register({ statusLabelKey: STATUS_LABEL_KEY, translate: () => undefined }),
    /already registered/u,
  )
  dispose()
  dispose()
  assert.equal(registry.isEmpty(), true)
})

test('插件卡片 meta：8 语言都有「Vue SFC 语言支持」口径，不称 Vue 编程语言', () => {
  const PACKAGE_NAME = '@zhangzhian/dsh-ide-lang-vue'
  const manifest = JSON.parse(readFileSync(new URL('package.json', new URL('../../', import.meta.url)), 'utf8'))
  assert.equal(manifest.name, PACKAGE_NAME)
  for (const language of LOCALES) {
    const meta = JSON.parse(
      readFileSync(new URL(`locale/${language}.json`, new URL('../../', import.meta.url)), 'utf8'),
    )
    assert.equal(typeof meta.meta.title, 'string')
    assert.ok(meta.meta.title.length > 0)
    assert.equal(typeof meta.meta.description, 'string')
    assert.doesNotMatch(meta.meta.title, /Vue 编程语言/u, `${language} 卡片标题把 Vue 写成编程语言`)
    assert.doesNotMatch(meta.meta.description, /Vue 编程语言/u, `${language} 卡片描述把 Vue 写成编程语言`)
  }
  const zhMeta = JSON.parse(readFileSync(new URL('locale/zh.json', new URL('../../', import.meta.url)), 'utf8'))
  assert.match(zhMeta.meta.title, /Vue SFC 语言支持/u)
  assert.match(zhMeta.meta.description, /Volar/u)
  assert.match(zhMeta.meta.description, /TypeScript/u)
})
