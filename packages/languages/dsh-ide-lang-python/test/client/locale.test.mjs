/**
 * **Python 插件客户端文案**（票 07 产物名 × 8 语言）。
 *
 * 跑法：`pnpm test`（脚本先把客户端编译到 `.scratch/client/`）。
 *
 * 为什么要测：配置页按声明渲染，产物名走插件文案键
 * `languageService.python.artifact.<id>.label`（spec §7）；`tOptional()` 查不到键时
 * 会静默退回英文 label，8 语言里少一条就是一处 untranslated —— 靠类型（`SameKeySet`）
 * 只能保证键集合，保证不了值非空、也保证不了键与适配器声明一致。这里两者都钉住。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const locale = await import('../../.scratch/client/client/locale/index.js')
const { PythonLanguageServiceHost } = await import('../../lib/language-service/definition.js')

/** 8 种宿主内置语言的字典（zh 是键位联合的来源；en 在 index，其余六个分文件）。 */
const DICTIONARIES = [
  ['zh', locale.zh],
  ['en', locale.en],
  ['ja', locale.ja],
  ['es', locale.es],
  ['fr', locale.fr],
  ['de', locale.de],
  ['ru', locale.ru],
  ['pt', locale.pt],
]

const ARTIFACT_LABEL_KEYS = [
  'languageService.python.artifact.server.label',
  'languageService.python.artifact.python.label',
]

test('★ 票 07：Python 插件 8 语言字典都有产物名键，且值非空', () => {
  assert.equal(DICTIONARIES.length, 8, '必须覆盖宿主内置的 8 种语言')
  for (const [language, dictionary] of DICTIONARIES) {
    for (const key of ARTIFACT_LABEL_KEYS) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
      assert.ok(dictionary[key].trim() !== '', `${language} 的 ${key} 是空串`)
    }
  }
  // 产物名键是"插件给"的（spec §7）：中文与英文不能相同，否则等于没翻译。
  assert.notEqual(locale.zh[ARTIFACT_LABEL_KEYS[0]], locale.en[ARTIFACT_LABEL_KEYS[0]])
})

test('★ 票 07：适配器声明的 labelKey 都在插件字典里（否则 UI 静默退回英文 label）', () => {
  const definition = new PythonLanguageServiceHost().definition()
  assert.deepEqual(
    definition.artifacts.map((artifact) => artifact.labelKey),
    ARTIFACT_LABEL_KEYS,
    '产物声明顺序与文案键要和配置页行一一对应',
  )
  for (const artifact of definition.artifacts) {
    for (const [language, dictionary] of DICTIONARIES) {
      assert.ok(
        Object.hasOwn(dictionary, artifact.labelKey),
        `${language} 缺产物 ${artifact.id} 的 labelKey：${artifact.labelKey}`,
      )
    }
  }
})
