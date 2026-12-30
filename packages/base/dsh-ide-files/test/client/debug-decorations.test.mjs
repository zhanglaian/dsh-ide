/**
 * 调试装饰的**真装配**：用 `EditorState`（Node 里能跑，没有 DOM 布局）把
 * `debugExtensions` 装进去，再读两条 facet 的真实输出。
 *
 * 和 `debug-line-styles.test.mjs` 的分工：那个文件钉 CSS 与源码口径，这个文件钉
 * "暂停 / 断点真的落到哪一行、落到什么类上"。用户 2026-12-10 的两条要求都在这：
 * - 断点行有底色（`dsh-files-breakpoint-line`）；
 * - 暂停行有另一种底色（`dsh-files-debug-line`）。
 *
 * 只调 `api.paused()` / `api.breakpoints()` 的**初始**状态：`create` 走的路径和
 * 编辑器挂载时完全一样（事件到达后走 effect，这里测不了 DOM 派发，但 effect 与
 * `create` 用的是同一个 `Decoration` / marker 构造）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { EditorState } = await import('@codemirror/state')
const { EditorView, lineNumberMarkers } = await import('@codemirror/view')
const { debugExtensions } = await import('../../.scratch/client/client/editor/debug.js')

const FILE = 'src/main/java/com/example/demo/DemoApplication.java'
const DOC = [
  'package com.example.demo;',
  '',
  'public class DemoApplication {',
  '    public static void main(String[] args) {',
  '        System.out.println("hello world");',
  '    }',
  '}',
].join('\n')
/** 暂停在哪一行（1-based）：`System.out.println("hello world");`。 */
const PAUSED_LINE = 5
/** 断点在哪几行（1-based）：第 4 行 + 暂停行本身。 */
const BREAKPOINT_LINES = [4, PAUSED_LINE]

/** 一个够用的调试面。 */
function fakeApi(overrides = {}) {
  return {
    refresh: async () => undefined,
    toggleBreakpoint: async () => undefined,
    breakpoints: () => BREAKPOINT_LINES.map((line) => ({ line, applied: true })),
    muted: () => false,
    // 宿主回答「这个文件能不能打断点」（票 02：编辑器不再持有调试策略）。
    debuggable: () => true,
    subscribe: () => () => undefined,
    onPause: () => () => undefined,
    paused: () => ({ reason: 'step', path: FILE, line: PAUSED_LINE }),
    hover: async () => undefined,
    ...overrides,
  }
}

/** 把 facet 里的一条 provider 求值成集合（`decorations` 允许是函数或集合）。 */
function resolve(provider, state) {
  return typeof provider === 'function' ? provider({ state }) : provider
}

/** 收集一条 provider 上的行装饰类：行号 → class。 */
function lineClassesOf(state, facet, key) {
  const rows = []
  for (const provider of state.facet(facet)) {
    const set = resolve(provider, state)
    if (set === undefined || set === null) continue
    set.between(0, state.doc.length, (from, _to, value) => {
      const cls = key === undefined ? undefined : value.spec?.[key]
      if (cls !== undefined) rows.push({ line: state.doc.lineAt(from).number, cls })
    })
  }
  return rows
}

test('断点行有底色：每一行断点各一条 `dsh-files-breakpoint-line`', () => {
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(fakeApi(), 's1', FILE) })
  const rows = lineClassesOf(state, EditorView.decorations, 'class').filter(
    (row) => row.cls === 'dsh-files-breakpoint-line',
  )
  assert.deepEqual(
    rows.map((row) => row.line),
    BREAKPOINT_LINES,
    '断点行底色必须逐行落在断点上（不是一整块 / 也不是少一行）',
  )
})

test('暂停行只有正文那一层蓝底（行号栏不参与：用户要求点哪一行行号栏都不变色）', () => {
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(fakeApi(), 's1', FILE) })
  const paused = lineClassesOf(state, EditorView.decorations, 'class').filter(
    (row) => row.cls === 'dsh-files-debug-line',
  )
  assert.deepEqual(
    paused.map((row) => row.line),
    [PAUSED_LINE],
    '暂停行只能有一行（这一行同时也是断点行 —— 两个类都要在）',
  )
  const both = lineClassesOf(state, EditorView.decorations, 'class').filter((row) => row.line === PAUSED_LINE)
  assert.deepEqual(both.map((row) => row.cls).sort(), ['dsh-files-breakpoint-line', 'dsh-files-debug-line'])
})

test('断点圆点仍然画在行号格上（有断点的行不画数字）', () => {
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(fakeApi(), 's1', FILE) })
  const dots = []
  for (const provider of state.facet(lineNumberMarkers)) {
    const set = resolve(provider, state)
    if (set === undefined || set === null) continue
    set.between(0, state.doc.length, (from, _to, value) => {
      if (typeof value.toDOM === 'function') dots.push(state.doc.lineAt(from).number)
    })
  }
  assert.deepEqual(dots, BREAKPOINT_LINES, '每一行断点一个圆点标记（这些行由 CodeMirror 省掉数字）')
})

test('暂停位置不在这个文件里：一行底色都不画（页签之间不串数据）', () => {
  const api = fakeApi({ paused: () => ({ reason: 'breakpoint', path: 'other/File.java', line: 3 }) })
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(api, 's1', FILE) })
  const paused = lineClassesOf(state, EditorView.decorations, 'class').filter(
    (row) => row.cls === 'dsh-files-debug-line',
  )
  assert.deepEqual(paused, [], '别的文件停在断点上，这个文件不该有暂停底色')
})

test('没暂停（running / detached）：只有断点底色，没有暂停底色', () => {
  const api = fakeApi({ paused: () => undefined })
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(api, 's1', FILE) })
  const rows = lineClassesOf(state, EditorView.decorations, 'class')
  assert.deepEqual(rows.filter((row) => row.cls === 'dsh-files-debug-line'), [])
  assert.deepEqual(
    rows.filter((row) => row.cls === 'dsh-files-breakpoint-line').map((row) => row.line),
    BREAKPOINT_LINES,
  )
})
