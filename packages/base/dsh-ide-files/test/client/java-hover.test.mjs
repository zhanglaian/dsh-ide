// Java 悬停（票 14）：位置识别 / 请求闸门 / LSP 文本解析 / 可见状态机 / 降级渲染。
//
// 用户症状：把鼠标停在 Java 符号上想看一眼类型和签名，现在什么都没有；而调试暂停时
// 同一行已经有一个 JDI 取值气泡 —— 再加一套悬停不能变成两个气泡打架，也不能在语言
// 服务没起好时闪一个空框 / 报 console 错。
//
// 为什么测这些纯函数 + 假语言服务而不是真的建 EditorView：仓库测试零依赖，没有 jsdom
// 布局，`posAtCoords` / 真实鼠标派发在 Node 里拿不到坐标。所以把「指针在哪个符号上」
// 「该不该请求」「请求结果怎么变成卡片内容」「Esc 之后状态怎么走」都做成纯函数
// （代码里也是这么拆的），组件层只剩事件翻译。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { register } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

/*
 * 平台 primitives 在浏览器里是种子模块；本机 node_modules 里那份只有产物、不带
 * 传递依赖（clsx 等），裸 Node import 会 ERR_MODULE_NOT_FOUND。SSR 只需要导出名
 * 存在，所以把**这一个**说明符桩掉（和 problems.test.mjs 同一套做法）。
 */
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const HoverCard = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const {
  HOVER_DELAY_MS,
  javaHoverReducer,
  hoverKeyOf,
  hoverTargetAt,
  parseJavaHover,
  debugHoverOwns,
  shouldRequestHover,
  lookupJavaHover,
  JAVA_HOVER_IDLE,
} = await import('../../.scratch/client/client/editor/java-hover.js')
const { HoverBody, documentationBlocks } = await import('../../.scratch/client/client/editor/language-hover-card.js')
const { placeHoverCard } = await import('../../.scratch/client/client/editor/hover-model.js')

const TARGET = { line: 4, character: 6, from: 106, to: 109, word: 'foo' }

/** 一个"语言服务已就绪、hover 返回给定文本"的假面（记录调用参数，断言请求映射）。 */
function fakeService(text, { status = { phase: 'ready' }, statusError = false, hoverError = false } = {}) {
  const calls = { status: 0, hover: 0, hoverArgs: undefined }
  return {
    calls,
    status: async (sessionId) => {
      calls.status += 1
      calls.statusSession = sessionId
      if (statusError) throw new Error('host down')
      return status
    },
    hover: async (...args) => {
      calls.hover += 1
      calls.hoverArgs = args
      if (hoverError) throw new Error('lsp timeout')
      return text
    },
  }
}

/** 一次正常悬停请求。 */
function request(overrides = {}) {
  return { sessionId: 's-1', path: 'src/A.java', target: TARGET, paused: undefined, ...overrides }
}

// ───────────────────────────── 位置识别 ─────────────────────────────

test('★ 只有标识符触发悬停：关键字 / 数字 / 标点 / 空白都不算', () => {
  const line = '  return user.getName();'
  // `user`：行内偏移 9（0-based）；整行从文档偏移 100 开始。
  assert.deepEqual(hoverTargetAt(100, 2, line, 9), {
    line: 2,
    character: 9,
    from: 109,
    to: 113,
    word: 'user',
  })
  // 点在词中间也算（`getName` 的 `N` 上）。
  assert.equal(hoverTargetAt(100, 2, line, 16)?.word, 'getName')
  // 关键字 `return` 不请求（问也是空，白耗一次 round trip）。
  assert.equal(hoverTargetAt(100, 2, line, 3), undefined)
  // 标点 / 空白 / 越界。
  assert.equal(hoverTargetAt(100, 2, line, 8), undefined)
  assert.equal(hoverTargetAt(100, 2, line, 0), undefined)
  assert.equal(hoverTargetAt(100, 2, line, line.length + 4), undefined)
  // 数字字面量不是符号。
  assert.equal(hoverTargetAt(0, 0, 'int x = 42;', 8), undefined)
})

test('★ 标识符字符集覆盖 Java 的 `_` / `$` 与 Unicode 字母', () => {
  assert.equal(hoverTargetAt(0, 0, 'var _hidden = value$1;', 4)?.word, '_hidden')
  assert.equal(hoverTargetAt(0, 0, 'var _hidden = value$1;', 19)?.word, 'value$1')
  assert.equal(hoverTargetAt(0, 0, 'String 名字 = "x";', 8)?.word, '名字')
})

test('★ 同一符号的稳定键只由行 / 列 / 词决定（用来判断"还是刚才那个符号吗"）', () => {
  assert.equal(hoverKeyOf(TARGET), '4:6:foo')
  assert.equal(hoverKeyOf({ ...TARGET, from: 999, to: 1002 }), '4:6:foo')
})

// ───────────────────────────── 解析 ─────────────────────────────

test('★ jdtls 形状：围栏 / --- / markdown 标记都消化成多行可读文本', () => {
  const raw = [
    'public class Foo',
    '```',
    '',
    '---',
    '',
    '**Foo** 是一个演示类，见 [文档](https://example.com/foo)。',
    '带 `inline code` 的段落。',
    '',
    '第二段。',
  ].join('\n')
  assert.deepEqual(parseJavaHover(raw), {
    signature: ['public class Foo'],
    documentation: [
      'Foo 是一个演示类，见 文档。',
      '带 inline code 的段落。',
      '',
      '第二段。',
    ],
  })
})

test('★ 多行签名（泛型 / 重载）保留成多行；只有签名没有文档也显示', () => {
  assert.deepEqual(parseJavaHover('Map<String,\n List<Integer>> cache\n```'), {
    signature: ['Map<String,', 'List<Integer>> cache'],
    documentation: [],
  })
})

test('★ 空悬停一律 undefined：不显示空卡（票 14 降级要求）', () => {
  assert.equal(parseJavaHover(undefined), undefined)
  assert.equal(parseJavaHover(null), undefined)
  assert.equal(parseJavaHover(''), undefined)
  assert.equal(parseJavaHover('   \n\t\n'), undefined)
  // 只有围栏 / 分隔线：剥完什么都不剩。
  assert.equal(parseJavaHover('```java\n```\n---\n```'), undefined)
})

// ───────────────────────────── 闸门 / 降级 ─────────────────────────────

test('★ 闸门：没符号 / 语言服务缺席 / 没就绪 / 调试暂停 都不发', () => {
  const base = { target: TARGET, servicePresent: true, serviceUsable: true, debugPausedHere: false }
  assert.equal(shouldRequestHover(base), true)
  assert.equal(shouldRequestHover({ ...base, target: undefined }), false)
  assert.equal(shouldRequestHover({ ...base, servicePresent: false }), false)
  assert.equal(shouldRequestHover({ ...base, serviceUsable: false }), false)
  assert.equal(shouldRequestHover({ ...base, debugPausedHere: true }), false)
})

test('★ 假服务：正常返回 → 解析出签名与文档（显示内容）', async () => {
  const service = fakeService('int getFoo()\n```\n---\n返回 foo。')
  const content = await lookupJavaHover(service, request())
  assert.deepEqual(content, { signature: ['int getFoo()'], documentation: ['返回 foo。'] })
  assert.equal(service.calls.status, 1)
  assert.equal(service.calls.hover, 1)
  // 请求映射：会话 / 文件 / 0-based 行 / 符号起始列，一个都不能错位。
  assert.deepEqual(service.calls.hoverArgs, ['s-1', 'src/A.java', TARGET.line, TARGET.character])
  assert.equal(service.calls.statusSession, 's-1')
})

test('★ 假服务：空结果 / hover 抛错 / status 抛错 → undefined（不抛、不显示）', async () => {
  assert.equal(await lookupJavaHover(fakeService(undefined), request()), undefined)
  assert.equal(await lookupJavaHover(fakeService('  \n '), request()), undefined)
  const failed = fakeService('ignored', { hoverError: true })
  assert.equal(await lookupJavaHover(failed, request()), undefined)
  const down = fakeService('ignored', { statusError: true })
  assert.equal(await lookupJavaHover(down, request()), undefined)
  assert.equal(down.calls.hover, 0, 'status 都失败了还去发 hover')
})

test('★ 假服务：语言服务未就绪 → 根本不请求 hover（不闪空框、不报错）', async () => {
  for (const status of [{ phase: 'starting' }, { phase: 'failed' }, { phase: 'stopped' }]) {
    const service = fakeService('ignored', { status })
    assert.equal(await lookupJavaHover(service, request()), undefined)
    assert.equal(service.calls.hover, 0, `phase=${status.phase} 时不该发 hover`)
  }
})

test('★ 旧版 runs 客户端没有 hover 面 → undefined（不猜、不报错）', async () => {
  const calls = { status: 0 }
  const legacy = {
    status: async () => {
      calls.status += 1
      return { phase: 'ready' }
    },
  }
  assert.equal(await lookupJavaHover(legacy, request()), undefined)
  assert.equal(calls.status, 0, '没有 hover 能力就不该先发 status')
})

// ───────────────────────────── 调试悬停让路 ─────────────────────────────

test('★ 调试暂停在同一文件同一行 → 让给 JDI（不请求语言服务）', async () => {
  assert.equal(debugHoverOwns({ paused: { path: 'src/A.java', line: 5 }, path: 'src/A.java', line: 4 }), true)
  // 暂停行是 1-based，悬停行是 0-based。
  assert.equal(debugHoverOwns({ paused: { path: 'src/A.java', line: 4 }, path: 'src/A.java', line: 4 }), false)
  // 别的文件 / 别的行 / 没暂停：语言服务照常回答。
  assert.equal(debugHoverOwns({ paused: { path: 'src/B.java', line: 5 }, path: 'src/A.java', line: 4 }), false)
  assert.equal(debugHoverOwns({ paused: { path: 'src/A.java', line: 9 }, path: 'src/A.java', line: 4 }), false)
  assert.equal(debugHoverOwns({ paused: undefined, path: 'src/A.java', line: 4 }), false)

  const service = fakeService('int getFoo()')
  const paused = await lookupJavaHover(service, request({ paused: { path: 'src/A.java', line: 5 } }))
  assert.equal(paused, undefined)
  assert.equal(service.calls.hover, 0, '调试暂停时不该和 JDI 抢同一行')
  const elsewhere = await lookupJavaHover(service, request({ paused: { path: 'src/A.java', line: 9 } }))
  assert.deepEqual(elsewhere, { signature: ['int getFoo()'], documentation: [] })
})

// ───────────────────────────── 可见状态机 ─────────────────────────────

test('★ 状态机：probe 进入 pending，loaded 才显示（延迟内不弹卡）', () => {
  const pending = javaHoverReducer(JAVA_HOVER_IDLE, { type: 'probe', target: TARGET })
  assert.deepEqual(pending, { phase: 'pending', key: '4:6:foo' })
  const anchor = { left: 120, top: 40 }
  const content = { signature: ['int foo()'], documentation: [] }
  const visible = javaHoverReducer(pending, {
    type: 'loaded',
    key: '4:6:foo',
    target: TARGET,
    anchor,
    content,
  })
  assert.deepEqual(visible, { phase: 'visible', key: '4:6:foo', target: TARGET, anchor, content })
})

test('★ 状态机：空结果 / 陈旧结果都不会弹卡', () => {
  const pending = javaHoverReducer(JAVA_HOVER_IDLE, { type: 'probe', target: TARGET })
  // 空结果：回到 idle（"没有信息"不等于"显示空卡"）。
  assert.equal(
    javaHoverReducer(pending, { type: 'loaded', key: '4:6:foo', target: TARGET, anchor: { left: 0, top: 0 }, content: undefined }),
    JAVA_HOVER_IDLE,
  )
  // 用户已经移到别的符号：迟到的结果直接丢掉。
  const moved = javaHoverReducer(pending, { type: 'probe', target: { ...TARGET, word: 'bar' } })
  const stale = javaHoverReducer(moved, {
    type: 'loaded',
    key: '4:6:foo',
    target: TARGET,
    anchor: { left: 0, top: 0 },
    content: { signature: ['int foo()'], documentation: [] },
  })
  assert.equal(stale, moved)
  // 同一个符号上反复 probe 不重置状态（指针在词里移动不该重新计时）。
  assert.equal(javaHoverReducer(pending, { type: 'probe', target: TARGET }), pending)
})

test('★ 状态机：Esc（dismiss）从显示 / 等待都回 idle（票 14 的 Esc 关闭）', () => {
  const pending = javaHoverReducer(JAVA_HOVER_IDLE, { type: 'probe', target: TARGET })
  assert.equal(javaHoverReducer(pending, { type: 'dismiss' }), JAVA_HOVER_IDLE)
  const visible = javaHoverReducer(pending, {
    type: 'loaded',
    key: '4:6:foo',
    target: TARGET,
    anchor: { left: 10, top: 20 },
    content: { signature: ['int foo()'], documentation: [] },
  })
  assert.equal(javaHoverReducer(visible, { type: 'dismiss' }), JAVA_HOVER_IDLE)
  // idle 上再 dismiss 是同一个对象（不触发多余渲染）。
  assert.equal(javaHoverReducer(JAVA_HOVER_IDLE, { type: 'dismiss' }), JAVA_HOVER_IDLE)
})

test('★ 悬停延迟是"短延迟"量级（不是一停就弹，也不至于等半秒以上）', () => {
  assert.ok(HOVER_DELAY_MS >= 200 && HOVER_DELAY_MS <= 500, `HOVER_DELAY_MS=${String(HOVER_DELAY_MS)}`)
})

// ───────────────────────────── 渲染 ─────────────────────────────

test('★ SSR：卡片正文把签名与文档渲染成多行可读文本', () => {
  const content = parseJavaHover('public class Foo\n```\n---\n**Foo** 演示。')
  const html = renderToStaticMarkup(createElement(HoverBody, { content }))
  assert.match(html, /data-language-hover=""/)
  assert.match(html, /data-language-hover-signature=""/)
  assert.match(html, /public class Foo/)
  assert.match(html, /data-language-hover-documentation=""/)
  assert.match(html, /Foo 演示。/)
  // 空段不渲染（不会出现只剩一个空框的正文）。
  const signatureOnly = renderToStaticMarkup(
    createElement(HoverBody, { content: { signature: ['int foo()'], documentation: [] } }),
  )
  assert.match(signatureOnly, /int foo\(\)/)
  assert.doesNotMatch(signatureOnly, /data-language-hover-documentation/)
})

// ───────────── 文档排版：JDT 链接 / 代码块 / 列表 ─────────────

test('★ JDT 链接：嵌套方括号的 label 只留文字，jdt:// 目标一律丢掉', () => {
  const raw = [
    'org.springframework.boot.SpringApplication',
    '```',
    '---',
    'In most circumstances the static [run(Class, String \\[\\])](jdt://contents/x) method can be called.',
    'See [ApplicationContext](jdt://contents/y) instance.',
    '',
    '    public static void main(String[] args) {',
    '        SpringApplication.run(MyApplication.class, args);',
    '    }',
  ].join('\n')
  const content = parseJavaHover(raw)
  assert.deepEqual(content?.documentation, [
    'In most circumstances the static run(Class, String []) method can be called.',
    'See ApplicationContext instance.',
    '',
    '    public static void main(String[] args) {',
    '        SpringApplication.run(MyApplication.class, args);',
    '    }',
  ])
  assert.doesNotMatch(JSON.stringify(content), /jdt:\/\//u)
})

test('★ 文档分块：段落拼行、列表项折行、4 空格缩进成代码块', () => {
  assert.deepEqual(
    documentationBlocks([
      'A paragraph that wraps',
      'across two source lines.',
      '',
      '*  First item',
      '   continued on the next line',
      '*  Second item',
      '',
      '    @Configuration',
      '    public class MyApplication {',
      '',
      '    }',
    ]),
    [
      { kind: 'paragraph', text: 'A paragraph that wraps across two source lines.' },
      { kind: 'list', items: ['First item continued on the next line', 'Second item'] },
      { kind: 'code', lines: ['@Configuration', 'public class MyApplication {', '', '}'] },
    ],
  )
  assert.deepEqual(documentationBlocks([]), [])
})

// ───────────── 卡片落位：视口钳制 / 翻面 ─────────────

test('★ 悬停卡落位：默认右下，右 / 下越界翻面，小窗口钳进安全区', () => {
  const below = placeHoverCard({
    anchor: { left: 100, top: 100 },
    size: { width: 400, height: 200 },
    viewport: { width: 1200, height: 900 },
  })
  assert.deepEqual(below, { left: 114, top: 114, maxHeight: 200, side: 'below' })

  // 右边放不下：翻到锚点左侧。
  const right = placeHoverCard({
    anchor: { left: 1100, top: 100 },
    size: { width: 400, height: 200 },
    viewport: { width: 1200, height: 900 },
  })
  assert.equal(right.left, 686)
  assert.equal(right.side, 'below')

  // 下面放不下、上面够：翻到上方。
  const bottom = placeHoverCard({
    anchor: { left: 100, top: 800 },
    size: { width: 400, height: 200 },
    viewport: { width: 1200, height: 900 },
  })
  assert.equal(bottom.side, 'above')
  assert.equal(bottom.top, 586)

  // 320×240 的小窗口：宽度收到安全区，上下都不够时选空间大的一侧并限制高度。
  const tiny = placeHoverCard({
    anchor: { left: 50, top: 50 },
    size: { width: 400, height: 500 },
    viewport: { width: 320, height: 240 },
  })
  assert.equal(tiny.left, 12)
  assert.equal(tiny.side, 'below')
  assert.equal(tiny.top, 64)
  assert.equal(tiny.maxHeight, 164)
})

// ───────────── 有诊断的词不弹语言卡；卡片锚在鼠标指针上 ─────────────



const { diagnosticsTouchTarget } = await import('../../.scratch/client/client/editor/hover-model.js')

test('★★ 诊断覆盖指针下的词 → 不要再弹语言悬停卡', () => {
  const target = { line: 4, character: 6, word: 'foo' } // 第 6..9 列
  const lineText = 'xxxxx-foo!'
  // 同一行、与词相交：诊断区间在词内 / 跨词首 / 跨词尾都算覆盖。
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 6, endLine: 4, endCharacter: 9 }]), true)
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 4, endLine: 4, endCharacter: 7 }]), true)
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 8, endLine: 4, endCharacter: 12 }]), true)
  // 没有 end：按起点那一格算。
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 7 }], lineText), true)
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 3 }], lineText), false)
  // no-end 的兜底和正文波浪线一致：起点是标点 → 标到行尾，覆盖这个词。
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 5 }], lineText), true)
  // 不同行 / 同一行但不相交。
  assert.equal(diagnosticsTouchTarget(target, [{ line: 5, character: 6, endLine: 5, endCharacter: 9 }]), false)
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 0, endLine: 4, endCharacter: 3 }]), false)
  assert.equal(diagnosticsTouchTarget(target, [{ line: 4, character: 12, endLine: 4, endCharacter: 14 }]), false)
  assert.equal(diagnosticsTouchTarget(target, []), false)
})

test('★★ 悬停卡锚在鼠标指针上（往右下让 14px），且探测前就避开有诊断的词', () => {
  const source = readFileSync(new URL('../../src/client/editor/language-hover-card.tsx', import.meta.url), 'utf8')
  // 卡片位置：用最近一次 pointermove 的坐标，落位由 placeHoverCard 往右下让出 gap。
  assert.match(source, /pointer\.current = \{ x: event\.clientX, y: event\.clientY \}/u, '记录指针位置')
  assert.match(source, /anchor: \{ left: at\.x, top: at\.y \}/u, '锚点 = 指针位置')
  assert.match(source, /placeHoverCard\(/u, '落位走视口坐标的纯函数')
  assert.doesNotMatch(source, /coordsAtPos\(target\.from\)/u, '不再锚在符号下沿')
  // 诊断屏蔽：探测前 + 结果回来时各查一次。
  const hits = [...source.matchAll(/diagnosticsTouchTarget\(target, getFileDiagnostics\(/gu)]
  assert.equal(hits.length, 2, '探测前与异步结果回来时都要检查诊断')
})

test('★★ 悬停卡 portal 到 body：编辑器面板的 contain: paint 不再把 fixed 锚点带偏', () => {
  const source = readFileSync(new URL('../../src/client/editor/language-hover-card.tsx', import.meta.url), 'utf8')
  assert.match(source, /createPortal\(/u, '卡片必须 portal 到 body，按视口坐标定位')
  assert.doesNotMatch(source, /<HoverCard(?:\s|\/|>)/u, '不再用平台 HoverCard 的 fixed 锚点')
  assert.match(source, /className="dsh-files-language-hover-card"/u, '卡片用插件自己的不可透明样式')
})
