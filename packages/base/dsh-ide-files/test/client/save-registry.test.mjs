// **关页签"保存并关闭"的保存入口登记表**回归。
//
// 这个表把「保存」从 `useFileDoc`（有 React、有宿主 API）解耦成一张纯 `Map`，
// 好让 `FileTabView` 的对话框能在不 import 文档状态机的前提下拿到保存入口。
// 失败方式是**静默**的：登记错了，对话框就只剩"丢弃"和"继续编辑"两条路，
// 或者更糟 —— 先挂上的视图卸载时把后来者的入口一起删掉，点"保存并关闭"
// 什么都没发生（文件没写，页签也不关）。
//
// 被测代码是 `package.json` 的 test 脚本用 `tsc` 编译到 `.scratch/client/` 的产物。
import assert from 'node:assert/strict'
import test from 'node:test'

const { canSavePath, registerSaver, savePath } = await import('../../.scratch/client/client/view/save-registry.js')

/** 每个用例用不同会话，避免共享的模块级 Map 互相干扰。 */
let session = 0
const fresh = () => {
  session += 1
  return `sess-${String(session)}`
}

test('登记后能查到，未登记的文件查不到', () => {
  const id = fresh()
  assert.equal(canSavePath(id, 'a.ts'), false)
  const off = registerSaver(id, 'a.ts', async () => true)
  assert.equal(canSavePath(id, 'a.ts'), true, '登记完应当能查到保存入口')
  off()
  assert.equal(canSavePath(id, 'a.ts'), false, '注销后应当查不到')
})

test('★ savePath 调用的就是登记的那份保存函数，并把成功/失败原样返回', async () => {
  const id = fresh()
  let calls = 0
  registerSaver(id, 'a.ts', async () => {
    calls += 1
    return true
  })
  assert.equal(await savePath(id, 'a.ts'), true)
  assert.equal(calls, 1, 'savePath 应当真的走到登记的那份 save')

  // 保存失败（版本冲突 / 宿主报错）→ false：关页签那条路靠它决定"别关"。
  const id2 = fresh()
  registerSaver(id2, 'b.ts', async () => false)
  assert.equal(await savePath(id2, 'b.ts'), false)
})

test('没有保存入口时 savePath 返回 false（对话框据此不显示"保存并关闭"）', async () => {
  const id = fresh()
  assert.equal(await savePath(id, 'ghost.ts'), false)
  registerSaver(id, 'other.ts', async () => true)
  assert.equal(await savePath(id, 'ghost.ts'), false, '别的文件的入口不能串过来')
})

test('★ 同一个文件挂了两个视图：先挂的卸载不能删掉后挂的入口', async () => {
  const id = fresh()
  let saved = ''
  const first = registerSaver(id, 'a.ts', async () => {
    saved = 'first'
    return true
  })
  const second = registerSaver(id, 'a.ts', async () => {
    saved = 'second'
    return true
  })
  // 后登记的生效（关页签时该保存最新挂上来的那份）。
  await savePath(id, 'a.ts')
  assert.equal(saved, 'second')

  // 先挂的那个视图卸载：它用的是自己的身份比对，不该把 second 删掉。
  first()
  assert.equal(canSavePath(id, 'a.ts'), true, '先挂的视图卸载后，后挂的入口应当还在')
  await savePath(id, 'a.ts')
  assert.equal(saved, 'second')

  // 后挂的也卸载：这才真的没有了。
  second()
  assert.equal(canSavePath(id, 'a.ts'), false)
  assert.equal(await savePath(id, 'a.ts'), false)
})
