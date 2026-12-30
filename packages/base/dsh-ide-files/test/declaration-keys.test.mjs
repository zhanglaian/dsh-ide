// 声明索引路径键归一（`lib/search/declaration-keys.js`）的单测。
//
// 索引的键是遍历器用目录项名字拼出来的规范形式（`a/b/c`），而线上路径允许
// `a//b`、`./a` 这类写法。两边不归一的话，同一个文件会有两个键：写路径更新
// 一份、校验更新另一份，用户看到的就是"改完有时搜得到有时搜不到"。
//
// 这份规整原先在 `service.ts` 与 `routes.ts` 各写了一遍 —— 本文件钉住唯一实现。
import assert from 'node:assert/strict'
import test from 'node:test'
import { declarationKeyOf } from '../lib/search/declaration-keys.js'

test('declarationKeyOf：空段与 `.` 段被压掉，同一个文件只有一种键', () => {
  assert.equal(declarationKeyOf('src/app/order.py'), 'src/app/order.py')
  assert.equal(declarationKeyOf('src//app///order.py'), 'src/app/order.py')
  assert.equal(declarationKeyOf('./src/app/order.py'), 'src/app/order.py')
  assert.equal(declarationKeyOf('src\\app\\order.py'), 'src/app/order.py', 'Windows 分隔符也要归一')
  assert.equal(declarationKeyOf(''), '', '工作区根就是空串')
})

test('declarationKeyOf：非法路径原样返回（围栏在更外层负责拒掉它）', () => {
  for (const raw of ['../escape.py', '/abs/order.py', 'C:/tmp/order.py']) {
    assert.equal(declarationKeyOf(raw), raw, `${raw} 不该被"规整"成一个看起来合法的键`)
  }
})
