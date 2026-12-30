// 「打开并定位到某一行」的待办队列回归。
//
// 用户症状：Ctrl+点击后**文件对了、但没跳到方法**；Alt+← 回到同一个文件也不
// 定位。第一版只有一个一次性 pending 槽 —— 被别的编辑器实例取走就没了，或者
// 目标编辑器已经挂着（不重挂）时永远没人取。现在按「会话 + 文件」记账、应用完
// 才签收，并且支持挂载后订阅。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const { peekReveal, requestReveal, resetReveals, settleReveal, subscribeReveal } = await import(
  '../../.scratch/client/client/view/nav.js'
)

test('★ 登记后可按会话 + 文件查到；反斜杠归一（同一个文件一把键）', () => {
  resetReveals()
  const request = requestReveal('sess-a', 'src\\main\\A.java', 42)
  assert.equal(request.line, 42)
  assert.equal(peekReveal('sess-a', 'src/main/A.java')?.line, 42)
  assert.equal(peekReveal('sess-b', 'src/main/A.java'), undefined, '别的会话不是同一个文件')
})

test('★ 同一文件连续登记：后登记的生效（点完断点 A 又点 B）', () => {
  resetReveals()
  requestReveal('sess-a', 'src/A.java', 10)
  const second = requestReveal('sess-a', 'src/A.java', 99)
  assert.equal(peekReveal('sess-a', 'src/A.java')?.id, second.id)
  assert.equal(peekReveal('sess-a', 'src/A.java')?.line, 99)
})

test('★ 签收按 id：旧请求的 settle 不会把新请求抹掉', () => {
  resetReveals()
  const first = requestReveal('sess-a', 'src/A.java', 10)
  const second = requestReveal('sess-a', 'src/A.java', 20)
  settleReveal(first.id)
  assert.equal(peekReveal('sess-a', 'src/A.java')?.id, second.id, '新请求必须还在')
  settleReveal(second.id)
  assert.equal(peekReveal('sess-a', 'src/A.java'), undefined)
})

test('★ 订阅：编辑器已经挂着时，新请求也能送到（不会静默丢失）', () => {
  resetReveals()
  const seen = []
  const unsubscribe = subscribeReveal((request) => seen.push([request.sessionId, request.path, request.line]))
  requestReveal('sess-a', 'src/A.java', 7)
  assert.deepEqual(seen, [['sess-a', 'src/A.java', 7]])
  unsubscribe()
  requestReveal('sess-a', 'src/A.java', 8)
  assert.equal(seen.length, 1, '退订之后不再收到')
})

test('★ 非法行号被夹到 1（不把编辑器送到第 0 行）', () => {
  resetReveals()
  assert.equal(requestReveal('sess-a', 'src/A.java', 0).line, 1)
  assert.equal(requestReveal('sess-a', 'src/A.java', -5).line, 1)
})
