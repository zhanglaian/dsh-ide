/**
 * 通用 fs 监听的**事件入口闸门**（D-B4 现场事故的回归）。
 *
 * 现场：运行中 + 热更新 ON，在编辑器里保存 `.java` → Windows 的 `fs.watch` 把
 * DSH 原子写的事务目录名（`.X.java.<pid>.<uuid>.tmpdir`，还带 `\\?\` 前缀的整条
 * 绝对路径）每秒回报万次以上 → 旧实现对每条都 `path.join` + 重置防抖 + `fs.stat`
 * → 4 核满载、内存暴涨、WebSocket 被心跳掐死、页面永远重连。
 *
 * 这里钉住两点：
 * 1. 那种名字**根本不是目录项**，必须在入口被识别掉（不 join、不 stat、不计数）；
 * 2. 同一条重复回报必须被去重，批次不能因为一直重置防抖而永不落地。
 *
 * 跑法：`node test/dev-watcher.test.mjs`（已串进 package.json 的 test 脚本）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { classifyWatchEvent, createEventDedupe, isTempArtifact, startWatcher, watchEntryName } = await import('../lib/dev/watcher.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} label - 用例名。
 * @param {() => unknown} body - 断言体。
 */
function check(label, body) {
  try {
    body()
    passed += 1
    console.log(`  ok   ${label}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${label}\n       ${String(error?.message ?? error).split('\n')[0]}`)
  }
}

/** 现场那条名字（逐字来自 supervisor / watch 计数日志）。 */
const INCIDENT = String.raw`\\?\D:\codeData\dzprint\ruoyi-vue-pro\yudao-module-dzprint\src\main\java\cn\iocoder\yudao\module\print\controller\admin\hotupdate\.HotUpdateTestController.java.50628.57bfa708-efd2-46d4-898a-251408840acf.tmpdir`

console.log('watchEntryName / isTempArtifact')
check('现场的绝对路径不是目录项', () => {
  assert.equal(watchEntryName(INCIDENT), undefined)
})
check('普通源码文件是目录项', () => {
  assert.equal(watchEntryName('HotUpdateTestController.java'), 'HotUpdateTestController.java')
  assert.equal(watchEntryName('pom.xml'), 'pom.xml')
})
check('空串 = 目录级通知，null = 拿不到', () => {
  assert.equal(watchEntryName(''), '')
  assert.equal(watchEntryName(null), undefined)
})
check('临时产物一律不认', () => {
  for (const name of [
    '.X.java.1.2.tmpdir',
    'X.java.tmp',
    'X.java~RF12ab34.TMP',
    '.X.java.swp',
    '.X.java.swo',
    '.#X.java',
    '#X.java#',
  ]) {
    assert.equal(watchEntryName(name), undefined, `${name} 应被忽略`)
    assert.equal(isTempArtifact(name), true, `${name} 应判为临时产物`)
  }
})
check('名字里带分隔符（整条路径伪装）一律不认', () => {
  assert.equal(watchEntryName('sub/Foo.java'), undefined)
  assert.equal(watchEntryName(String.raw`sub\Foo.java`), undefined)
  assert.equal(watchEntryName('..'), undefined)
})

console.log('classifyWatchEvent')
check('现场事件被忽略，且不产出路径', () => {
  const outcome = classifyWatchEvent('D:\\w', 'rename', INCIDENT)
  assert.equal(outcome.kind, 'ignore')
})
check('真实文件产出绝对路径', () => {
  const outcome = classifyWatchEvent('D:\\w', 'change', 'Foo.java')
  assert.equal(outcome.kind, 'entry')
  assert.equal(outcome.file, path.join('D:\\w', 'Foo.java'))
})
check('目录级通知单独归类（不 join）', () => {
  assert.equal(classifyWatchEvent('D:\\w', 'change', '').kind, 'directory')
})

console.log('createEventDedupe')
check('同一条重复回报只算一次', () => {
  const gate = createEventDedupe(60_000)
  let accepted = 0
  for (let index = 0; index < 30_000; index += 1) {
    if (gate.accept('D:\\w', 'Foo.java')) accepted += 1
  }
  assert.equal(accepted, 1)
})
check('窗口为 0 时每次都是新事件', () => {
  const gate = createEventDedupe(0)
  assert.equal(gate.accept('D:\\w', 'Foo.java'), true)
  assert.equal(gate.accept('D:\\w', 'Foo.java'), true)
})
check('不同文件互不影响', () => {
  const gate = createEventDedupe(60_000)
  assert.equal(gate.accept('D:\\w', 'A.java'), true)
  assert.equal(gate.accept('D:\\w', 'B.java'), true)
})

console.log('洪水不产生一个可处理事件')
check('5 万条现场名字 → 0 条 entry', () => {
  const gate = createEventDedupe(500)
  let entries = 0
  for (let index = 0; index < 50_000; index += 1) {
    const outcome = classifyWatchEvent('D:\\w', 'rename', INCIDENT)
    if (outcome.kind === 'entry' && gate.accept('D:\\w', outcome.name)) entries += 1
  }
  assert.equal(entries, 0)
})

console.log('startWatcher 端到端（真实 fs）')
{
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-watch-'))
  const batches = []
  const watcher = await startWatcher({
    paths: [dir],
    debounceMs: 80,
    onChange: (paths) => batches.push(paths),
  })
  try {
    await writeFile(path.join(dir, 'A.java'), 'class A {}\n')
    await new Promise((resolve) => setTimeout(resolve, 400))
    check('真实文件变化回调一次', () => {
      assert.ok(batches.length >= 1, 'should observe at least one batch')
      const flat = batches.flat()
      assert.ok(flat.some((item) => item.endsWith('A.java')), JSON.stringify(flat))
    })
    batches.length = 0
    await writeFile(path.join(dir, '.A.java.1.2.tmpdir'), 'scratch\n')
    await new Promise((resolve) => setTimeout(resolve, 400))
    check('临时产物不产生批次', () => {
      const flat = batches.flat()
      assert.equal(flat.filter((item) => item.includes('.tmpdir')).length, 0, JSON.stringify(flat))
    })
  } finally {
    watcher.close()
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`\n${String(passed)} passed, ${String(failed)} failed`)
if (failed > 0) process.exitCode = 1
