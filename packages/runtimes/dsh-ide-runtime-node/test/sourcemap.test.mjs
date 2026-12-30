/**
 * Source Map v3 最小值解析（票 14）。
 *
 * 不依赖真浏览器：用手写的 mappings（标准 VLQ 段）钉住跨行状态、多 source、
 * 未映射段与两个方向的查询。浏览器链路的真实证据在票 Comments 的 spike 里。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  generatedPositionFor,
  originalPositionFor,
  parseSourceMap,
} from '../lib/debug/sourcemap.js'

test('VLQ：标准 AAAA 段解出 0,0,0,0；跨行 original line 增量累计', () => {
  const map = parseSourceMap({
    version: 3,
    sources: ['a.ts'],
    names: [],
    mappings: 'AAAA;AACA;AACA',
  })
  assert.ok(map)
  assert.deepEqual(map.mappings, [
    { generatedLine: 0, generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0 },
    { generatedLine: 1, generatedColumn: 0, sourceIndex: 0, originalLine: 1, originalColumn: 0 },
    { generatedLine: 2, generatedColumn: 0, sourceIndex: 0, originalLine: 2, originalColumn: 0 },
  ])
  assert.deepEqual(originalPositionFor(map, { line: 1, column: 0 }), {
    sourceIndex: 0,
    source: 'a.ts',
    line: 1,
    column: 0,
  })
})

test('多段 / 多 source：generated column 每行归零，source 与 original 增量跨行累计', () => {
  const map = parseSourceMap({
    version: 3,
    sources: ['a.ts', 'b.ts'],
    mappings: 'AAAA,SAASA;ACAA',
  })
  assert.ok(map)
  assert.deepEqual(map.mappings, [
    { generatedLine: 0, generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0 },
    { generatedLine: 0, generatedColumn: 9, sourceIndex: 0, originalLine: 0, originalColumn: 9 },
    // originalColumn 状态跨行累计（上一段是 9，delta 0 保持 9）。
    { generatedLine: 1, generatedColumn: 0, sourceIndex: 1, originalLine: 0, originalColumn: 9 },
  ])

  // 同一生成行取「列号不超过查询列」的最近一段。
  assert.deepEqual(originalPositionFor(map, { line: 0, column: 0 }), {
    sourceIndex: 0,
    source: 'a.ts',
    line: 0,
    column: 0,
  })
  assert.deepEqual(originalPositionFor(map, { line: 0, column: 10 }), {
    sourceIndex: 0,
    source: 'a.ts',
    line: 0,
    column: 9,
  })
  assert.deepEqual(originalPositionFor(map, { line: 1, column: 0 }), {
    sourceIndex: 1,
    source: 'b.ts',
    line: 0,
    column: 9,
  })

  // 原始 → 生成：按映射顺序取第一个「同行、原始列 >= 请求列」的段。
  assert.deepEqual(generatedPositionFor(map, 1, { line: 0, column: 0 }), { line: 1, column: 0 })
  assert.deepEqual(generatedPositionFor(map, 1, { line: 0, column: 9 }), { line: 1, column: 0 })
  assert.deepEqual(generatedPositionFor(map, 0, { line: 0, column: 9 }), { line: 0, column: 9 })
  assert.equal(generatedPositionFor(map, 0, { line: 0, column: 10 }), undefined)
  assert.equal(generatedPositionFor(map, 1, { line: 0, column: 10 }), undefined)
  assert.equal(generatedPositionFor(map, 0, { line: 2, column: 0 }), undefined)
})

test('未映射段：只有 generated 列，不产生 original 位置', () => {
  const map = parseSourceMap({
    version: 3,
    sources: ['a.ts'],
    mappings: 'AAAA;E',
  })
  assert.ok(map)
  assert.deepEqual(map.mappings, [
    { generatedLine: 0, generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0 },
    { generatedLine: 1, generatedColumn: 2 },
  ])
  assert.equal(originalPositionFor(map, { line: 1, column: 2 }), undefined)
  assert.equal(originalPositionFor(map, { line: 1, column: 99 }), undefined)
})

test('原始行没有映射 / 位置越界 / sourceIndex 越界：返回 undefined', () => {
  const map = parseSourceMap({
    version: 3,
    sources: ['a.ts'],
    mappings: 'AAAA',
  })
  assert.ok(map)
  assert.equal(originalPositionFor(map, { line: 1, column: 0 }), undefined)
  assert.equal(generatedPositionFor(map, 0, { line: 1, column: 0 }), undefined)

  const broken = parseSourceMap({ version: 3, sources: [], mappings: 'ACAA' })
  assert.ok(broken)
  assert.equal(originalPositionFor(broken, { line: 0, column: 0 }), undefined)
})

test('坏 map（版本 / mappings / VLQ / 续位）统一返回 undefined，不抛', () => {
  assert.equal(parseSourceMap({ version: 2, sources: [], mappings: '' }), undefined)
  assert.equal(parseSourceMap({ version: 3, sources: [] }), undefined)
  assert.equal(parseSourceMap({ version: 3, sources: [], mappings: '!!!!' }), undefined)
  assert.equal(parseSourceMap({ version: 3, sources: [], mappings: 'g' }), undefined)
  assert.equal(parseSourceMap(null), undefined)
  assert.equal(parseSourceMap('{}'), undefined)
})

test('sourceRoot 原样保留（解析 source URL 是后端的职责）', () => {
  const map = parseSourceMap({
    version: 3,
    sourceRoot: '../src',
    sources: ['App.vue'],
    mappings: 'AAAA',
  })
  assert.ok(map)
  assert.equal(map.sourceRoot, '../src')
  assert.deepEqual(map.sources, ['App.vue'])
})
