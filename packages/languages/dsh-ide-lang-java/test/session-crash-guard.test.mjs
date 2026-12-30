// **「保存 → 热更新」这条链不许把宿主进程带走**。
//
// 现场：在编辑器里改一个 Java 文件、`Ctrl+S`，几秒后 DSH 的窗口显示「重新连接中…」
// 并且一直转下去。根因不在编辑器：宿主进程（`dsh web`）重启了，而重启之后鉴权
// token 是新的 —— 老页面重连永远是 401，所以它再也回不来。
//
// 这次先把**我们自己**能造成"宿主退出"的那一类写法钉死：Node 对未处理的 Promise
// rejection 的默认处置是**让进程退出**。而 `session.ts` 里原本有两处
// 「裸 void 一个会 reject 的编译 Promise」—— 保存触发的编译只要链路上任何一步抛了
// （工具链解析、快照扫描、JDI 连接、devtools 触发文件……），宿主就当场没了。
//
// 这断言看着"只查源码"，但它守的是一个**进程级**契约：行为测试里"进程没退出"
// 是测不出来的（测出来了也说明已经晚了），所以只能把写法本身钉死 ——
// 这个仓库里同类守卫都是这么做的（见 `read-face.test.mjs` 的游标断言）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/** 去掉注释：文档里为了解释"别这么写"会把危险写法原样引用一遍，断言不能被它命中。 */
const source = readFileSync(new URL('../src/dev/session.ts', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '')

test('★ 保存触发的编译必须带 catch —— 裸 void 一个会 reject 的 Promise 会杀掉宿主进程', () => {
  // 允许 `void this.compileAndReload(...).catch(...)`；只禁止**没有 catch** 的那种。
  for (const match of source.matchAll(/void\s+this\.compileAndReload\(/g)) {
    const after = source.slice(match.index, match.index + 400)
    assert.match(
      after,
      /\.catch\(/,
      '不许出现裸 `void this.compileAndReload(...)`：编译链抛错会变成 unhandledRejection，Node 默认因此退出进程',
    )
  }
  assert.match(source, /private startCompile\(/, '编译必须统一走 startCompile（它带 catch）')
  assert.match(
    source,
    /this\.compileAndReload\(module\)\.catch\(/,
    'startCompile 必须真的 catch 住编译异常',
  )
  // 两处入口（watcher 变化 / 积压合并）都得走同一道闸。
  const calls = source.match(/this\.startCompile\(/g) ?? []
  assert.ok(calls.length >= 2, `handleChange / drainPending 都要走 startCompile（实际 ${String(calls.length)} 处调用）`)
})

test('编译异常落成**可恢复状态**（failed + warning），而不是悄悄消失', () => {
  assert.match(source, /addWarning\('hot-reload-crashed'/, '异常要留一条 warning，用户要知道热更新为什么停了')
  assert.match(source, /phase: 'failed'/, '异常后状态要落到 failed，不能停在 compiling')
  assert.match(source, /this\.busy = false/, '异常后必须释放 busy，否则后续保存永远不会再触发编译')
  assert.match(source, /this\.drainPending\(\)/, '异常后要跑积压的下一次编译')
})
