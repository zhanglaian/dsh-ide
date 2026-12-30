// 可移植名字规则的回归。
//
// 这些规则**故意比本机操作系统严**：macOS/Linux 上 `CON.txt`、`a.`、`aux` 都能
// 建出来，但一旦提交、被 Windows 同事拉下去，那个文件就再也签不出来 —— 而且
// 问题出现在别人机器上、跟"我刚才做了什么"隔了好几天。所以这里的每个用例
// 都对应一次"别人半天查不出来的故障"。
import assert from 'node:assert/strict'
import test from 'node:test'
import { nameProblem, pathNameProblem } from '../lib/contract.js'

test('普通名字放行（含中文、空格、括号、emoji）', () => {
  for (const name of ['a.ts', 'README.md', '我的 文件(1).ts', '🎉.md', '.gitignore', 'a-b_c.d']) {
    assert.equal(nameProblem(name), null, `${name} 应该能用`)
  }
})

test('空 / `.` / `..` 被拒', () => {
  assert.notEqual(nameProblem(''), null)
  assert.notEqual(nameProblem('.'), null)
  assert.notEqual(nameProblem('..'), null)
})

test('路径分隔符被拒（这一层只管单段名字）', () => {
  assert.notEqual(nameProblem('a/b'), null)
  assert.notEqual(nameProblem('a\\b'), null)
})

test('★ Windows 非法字符被拒', () => {
  for (const name of ['a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b']) {
    assert.notEqual(nameProblem(name), null, `${name} 在 Windows 上建不出来`)
  }
})

test('★ 控制字符被拒（含 DEL，且不会拆坏 astral 字符）', () => {
  assert.notEqual(nameProblem('a\u0000b'), null)
  assert.notEqual(nameProblem('a\nb'), null)
  assert.notEqual(nameProblem('a\u007fb'), null)
  // astral 字符（代理对）本身是合法的，不能被误判成控制字符。
  assert.equal(nameProblem('a\u{1f389}b'), null)
})

test('★ 结尾的点和空格被拒（Windows 会悄悄去掉，两个名字会变成同一个文件）', () => {
  assert.notEqual(nameProblem('a.'), null)
  assert.notEqual(nameProblem('a '), null)
  assert.equal(nameProblem('a.b'), null, '中间的点是正常的')
})

test('★ 保留设备名被拒，而且比较的是**第一个点之前**的主名', () => {
  for (const name of ['CON', 'con', 'Con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
    assert.notEqual(nameProblem(name), null, `${name} 是保留名`)
  }
  // 带扩展名的同样是保留名（Windows 比较主名）。
  assert.notEqual(nameProblem('CON.txt'), null)
  assert.notEqual(nameProblem('nul.json'), null)
  // 但"包含"保留名不算：`console.ts` / `com10` 都是正常名字。
  assert.equal(nameProblem('console.ts'), null)
  assert.equal(nameProblem('com10'), null)
  assert.equal(nameProblem('null.ts'), null)
})

test('pathNameProblem 逐段校验（任一段不行就整条不行）', () => {
  assert.equal(pathNameProblem('src/a/b.ts'), null)
  assert.notEqual(pathNameProblem('src/CON/b.ts'), null)
  assert.notEqual(pathNameProblem('src/a./b.ts'), null)
})
