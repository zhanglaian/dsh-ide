/**
 * 票 06 插件侧：TypeScript 客户端半的**8 语言产物文案**验收。
 *
 * 判据（不渲染组件，只验注册面与纯 helper）：
 * - 7 份字典（zh/en 内联 + ja/es/fr/de/ru/pt）键集与 zh 完全一致；
 * - 两件产物都有本地化名：`languageService.typescript.artifact.server.label` /
 *   `languageService.typescript.artifact.typescript.label`（spec §7：产物名归插件字典）；
 * - 向 `LanguageServiceCopyRegistry` 注册 `statusLabelKey = languageService.typescript`
 *   后，外壳 `textOf()` 能按 `artifact.<id>.label` 取到产物名；
 * - `t()` 未绑定时兜底 zh、`tOptional()` 对未知键返回 undefined。
 *
 * 跑法：本包 `npm test`（先 tsc 出 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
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
const SERVICE_ID = 'typescript'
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

/** 两件产物各自的文案键（spec §7 的 `<statusLabelKey>.artifact.<id>.label`）。 */
const ARTIFACT_LABEL_KEYS = [
  `${STATUS_LABEL_KEY}.artifact.server.label`,
  `${STATUS_LABEL_KEY}.artifact.typescript.label`,
]

test('8 份字典键集一致：两件产物的 artifact 文案 8 语言一条不少', () => {
  assert.equal(localeModule.NS, 'devtools-lang-typescript')
  const zhKeys = Object.keys(localeModule.zh).sort()
  assert.ok(zhKeys.length >= ARTIFACT_LABEL_KEYS.length)
  for (const key of ARTIFACT_LABEL_KEYS) {
    assert.ok(Object.hasOwn(localeModule.zh, key), `zh 缺少 ${key}`)
    assert.ok(Object.hasOwn(localeModule.en, key), `en 缺少 ${key}`)
  }
  for (const language of LOCALES) {
    const dictionary = DICTIONARIES[language]
    assert.equal(typeof dictionary, 'object', `${language} 字典不存在`)
    assert.deepEqual(Object.keys(dictionary).sort(), zhKeys, `${language} 字典键集与 zh 不一致`)
    for (const key of ARTIFACT_LABEL_KEYS) {
      const text = dictionary[key]
      assert.equal(typeof text, 'string', `${language} 的 ${key} 不是字符串`)
      assert.ok(text.trim() !== '', `${language} 的 ${key} 是空串`)
    }
  }
  // zh 的产物体例子：服务本体是翻译过的「服务本体（…）」，runtime 是产品名。
  assert.match(localeModule.zh[ARTIFACT_LABEL_KEYS[0]], /服务本体/u)
  assert.match(localeModule.zh[ARTIFACT_LABEL_KEYS[1]], /TypeScript SDK/u)
})

test('EXTRA_LOCALES：ja,es,fr,de,ru,pt 顺序固定，共 8 份字典（zh/en + 6）', () => {
  assert.deepEqual(
    localeModule.EXTRA_LOCALES.map(([language]) => language),
    ['ja', 'es', 'fr', 'de', 'ru', 'pt'],
  )
  assert.equal(localeModule.EXTRA_LOCALES.length + 2, LOCALES.length)
})

test('t()/tOptional()：未绑定 locale 时兜底 zh；动态产物键可查询', () => {
  assert.equal(localeModule.t(`${STATUS_LABEL_KEY}.label`), localeModule.zh[`${STATUS_LABEL_KEY}.label`])
  for (const key of ARTIFACT_LABEL_KEYS) {
    assert.equal(localeModule.tOptional(key), localeModule.zh[key])
  }
  assert.equal(localeModule.tOptional('languageService.unknown.label'), undefined)
})

test('语言服务文案注册面：外壳按 statusLabelKey + artifact.<id>.label 取到产物名', () => {
  const registry = new LanguageServiceCopyRegistry()
  const dispose = registry.register({
    statusLabelKey: STATUS_LABEL_KEY,
    translate: (key) => localeModule.tOptional(key),
  })
  for (const key of ARTIFACT_LABEL_KEYS) {
    assert.equal(registry.textOf(STATUS_LABEL_KEY, key.slice(`${STATUS_LABEL_KEY}.`.length), 'fallback'), localeModule.zh[key])
  }
  // 未知产物 id：回退外壳通用文案（不出现技术键）。
  assert.equal(registry.textOf(STATUS_LABEL_KEY, 'artifact.unknown.label', '通用'), '通用')
  dispose()
  assert.equal(registry.isEmpty(), true)
})
