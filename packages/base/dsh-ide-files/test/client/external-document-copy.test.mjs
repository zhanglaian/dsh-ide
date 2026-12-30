// **工作区外只读文档：打不开时说得清楚**（ADR-0028 / 票 05）。
//
// 这一票只拆文案与失败分支，钉两类可读原因：
//   1. 语言服务给了外部目标但编辑器打不开 → 说明来源（自带存根 / 工具链源码）
//      与「本应是只读页签」的事实，且**不许**再出现 classpath；
//   2. 目标不在许可清单里（用户文本里的工作区外路径）→ 工作区外不打开的
//      设计边界，不能误报成「语言服务不支持」。
//
// 另外成功打开时的来源副标题优先用宿主算好的来源名（`pyright · typeshed`：
// 用户要知道这份存根是哪来的），只有来源名缺失时才退到通用分类
// （服务 / 工具链 / 依赖）。
import assert from 'node:assert/strict'
import test from 'node:test'

const copy = await import('../../.scratch/client/client/documents/document-copy.js')
const { zh, en, EXTRA_LOCALES } = await import('../../.scratch/client/client/locale/index.js')

/** 两类失败各自的文案键。 */
const FAILURE_KEYS = ['symbol.externalDocumentUnavailable', 'symbol.externalTargetNotAllowed']
/** 来源副标题的三个键（服务安装根 / 工具链 / 依赖）。 */
const ORIGIN_KEYS = ['document.origin.server', 'document.origin.toolchain', 'document.origin.dependency']

test('★ 语言服务给了外部目标但打不开：说来源 + 只读页签事实，不说 classpath', () => {
  const notice = copy.documentFailureNoticeOf({
    code: 'unavailable',
    reason: 'this host cannot read external documents',
  })
  assert.equal(notice.messageKey, 'symbol.externalDocumentUnavailable')
  // 端点答的 code + reason 原样进提示，不吞。
  assert.match(notice.detail, /unavailable/u)
  assert.match(notice.detail, /this host cannot read external documents/u)

  // 旧宿主没有 documentContent（没有 code/reason）时仍是同一类失败。
  const missing = copy.documentFailureNoticeOf()
  assert.equal(missing.messageKey, 'symbol.externalDocumentUnavailable')
  assert.equal(missing.detail, undefined)

  assert.doesNotMatch(zh['symbol.externalDocumentUnavailable'], /classpath|源码附件/iu)
  assert.match(zh['symbol.externalDocumentUnavailable'], /只读/u)
  assert.doesNotMatch(en['symbol.externalDocumentUnavailable'], /classpath|source attachment/iu)
  assert.match(en['symbol.externalDocumentUnavailable'], /read-only/u)
})

test('★ 许可清单外：工作区外不打开，是设计边界（不是语言服务不支持）', () => {
  const notice = copy.documentFailureNoticeOf({
    code: 'not-allowed',
    reason: '/etc/passwd is not allowed: it was not returned by a language service in this session',
  })
  assert.equal(notice.messageKey, 'symbol.externalTargetNotAllowed')
  assert.match(notice.detail, /not-allowed/u)
  assert.match(notice.detail, /\/etc\/passwd/u)

  assert.match(zh['symbol.externalTargetNotAllowed'], /工作区外/u)
  assert.match(zh['symbol.externalTargetNotAllowed'], /有意/u)
  assert.doesNotMatch(zh['symbol.externalTargetNotAllowed'], /classpath|源码附件/iu)
})

test('★ 两类失败与三个来源副标题在 8 个语言包里齐全且非空', () => {
  const dictionaries = [['zh', zh], ['en', en], ...EXTRA_LOCALES]
  assert.equal(dictionaries.length, 8, '宿主内置 8 种语言')
  for (const [language, dictionary] of dictionaries) {
    for (const key of [...FAILURE_KEYS, ...ORIGIN_KEYS]) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
      assert.ok(dictionary[key].length > 0, `${language} 的 ${key} 是空的`)
    }
  }
})

test('★ 旧键 symbol.outsideWorkspace 已退休：8 个语言包里都不再出现', () => {
  const dictionaries = [['zh', zh], ['en', en], ...EXTRA_LOCALES]
  for (const [language, dictionary] of dictionaries) {
    assert.equal(
      Object.hasOwn(dictionary, 'symbol.outsideWorkspace'),
      false,
      `${language} 仍有已退休的 symbol.outsideWorkspace（票 05 拆成两类失败，别把旧键加回来）`,
    )
  }
})

test('★ 成功打开：来源副标题先给宿主来源名，缺失时退到通用分类', () => {
  // 宿主按命中的可信根算出 `pyright · typeshed` 这类来源名（ADR-0028 D5：标题带来源）。
  assert.equal(
    copy.documentSourceDetailOf({ detail: 'pyright · typeshed', origin: 'server' }, 'From the language service'),
    'pyright · typeshed',
  )
  // 只靠「语言服务刚返回过」打开时没有来源名 → 通用分类兜底（不空、不崩）。
  assert.equal(
    copy.documentSourceDetailOf({ origin: 'server' }, 'From the language service'),
    'From the language service',
  )
  assert.equal(
    copy.documentSourceDetailOf({ detail: '   ', origin: 'toolchain' }, 'Bundled with the toolchain'),
    'Bundled with the toolchain',
    '空白来源名按缺失处理',
  )
  assert.equal(copy.documentSourceDetailOf({ origin: 'workspace' }, undefined), undefined)

  // 通用分类字典键仍然齐全（兜底文案，不写死语言名）。
  assert.equal(copy.originDetailKeyOf('server'), 'document.origin.server')
  assert.equal(copy.originDetailKeyOf('toolchain'), 'document.origin.toolchain')
  assert.equal(copy.originDetailKeyOf('dependency'), 'document.origin.dependency')
  assert.equal(copy.originDetailKeyOf('workspace'), undefined, '外部文档不走工作区副标题')
})
