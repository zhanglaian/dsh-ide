// 文件树的 Git 状态采用 IDEA 习惯：直接给文件名着色，不画行尾圆点。
// 明暗两套都从平台语义色派生；这里锁住 DOM 挂载点与调色板，避免静默退回普通文字色。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { stubPrimitives } from './primitives-stub.mjs'

stubPrimitives()
const { FileTree } = await import('../../.scratch/client/client/tree/FileTree.js')

const STATUSES = ['added', 'modified', 'deleted', 'untracked', 'renamed', 'conflicted']

/**
 * 造一条文件行。
 *
 * @param path - 路径。
 * @param git - Git 状态。
 * @returns 行。
 */
function row(path, git) {
  return {
    path,
    name: path,
    kind: 'file',
    depth: 0,
    expanded: false,
    loading: false,
    error: undefined,
    git,
  }
}

const ROWS = [...STATUSES.map((status) => row(`${status}.java`, status)), row('Clean.java', undefined)]
const html = renderToStaticMarkup(
  createElement(FileTree, {
    rows: ROWS,
    selected: new Set(),
    focused: undefined,
    previewPath: undefined,
    onActivate() {},
    onToggle() {},
    onRowContextMenu() {},
    onBackgroundContextMenu() {},
    onFocusRow() {},
  }),
)

const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')

/**
 * 取一行的开始标签。
 *
 * @param path - 行的 data-path。
 * @returns 标签文本。
 */
function rowTag(path) {
  const match = html.match(new RegExp(`<div[^>]*data-path="${path}"[^>]*>`))
  assert.ok(match, `没有渲染 ${path} 的行`)
  return match[0]
}

/**
 * 取一条规则的颜色声明。
 *
 * @param selector - 完整选择器。
 * @returns 声明文本。
 */
function colorDeclarations(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = styles.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `styles.ts 缺少规则：${selector}`)
  return match[1]
    .split(';')
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.startsWith('color:'))
    .map((declaration) => declaration.slice('color:'.length).trim())
}

test('★ 六种 Git 状态挂在行上，提示同时保留路径和状态', () => {
  for (const status of STATUSES) {
    const path = `${status}.java`
    const tag = rowTag(path)
    assert.match(tag, new RegExp(`data-git="${status}"`), `${path} 的行没有带 data-git`)
    assert.match(tag, new RegExp(`title="${path} · ${status}"`), `${path} 的悬停提示没有同时给出路径和状态`)
  }
  const clean = rowTag('Clean.java')
  assert.doesNotMatch(clean, /data-git=/, '没有 Git 状态的行不该带 data-git')
  assert.match(clean, /title="Clean\.java"/, '普通行的提示仍应只是路径')
})

test('★★ 行尾不再渲染状态圆点', () => {
  assert.doesNotMatch(html, /dsh-files-tree-status/, 'FileTree 仍在渲染行尾状态圆点')
  assert.doesNotMatch(styles, /dsh-files-tree-status/, 'styles.ts 仍保留状态圆点规则')
})

test('★★ 明暗主题按 IDEA 语义给文件名着色，颜色全部来自 DSH 令牌', () => {
  const light = {
    added: ['var(--dsw-static-green-900)', 'oklch(from var(--dsw-alias-state-success-primary) .50 c h)'],
    modified: ['var(--dsw-static-blue-900)', 'oklch(from var(--dsw-alias-state-business-primary) .376 .18 h)'],
    deleted: ['var(--dsw-static-neutral-bluish-700)'],
    untracked: ['var(--dsw-static-red-900)', 'oklch(from var(--dsw-alias-state-error-primary) .45 .12 46deg)'],
    renamed: ['var(--dsw-static-blue-800)', 'oklch(from var(--dsw-alias-state-business-primary) .53 .09 195deg)'],
    conflicted: ['var(--dsw-alias-state-error-primary)'],
  }
  const dark = {
    added: ['var(--dsw-static-green-400)', 'oklch(from var(--dsw-alias-state-success-primary) .70 .10 h)'],
    modified: ['var(--dsw-static-blue-300)', 'oklch(from var(--dsw-alias-state-business-primary) .66 .075 h)'],
    deleted: ['var(--dsw-static-neutral-bluish-500)'],
    untracked: ['var(--dsw-static-red-400)', 'oklch(from var(--dsw-alias-state-error-primary) .67 .125 h)'],
    renamed: ['var(--dsw-static-blue-300)', 'oklch(from var(--dsw-alias-state-business-primary) .68 .075 195deg)'],
    conflicted: ['var(--dsw-static-red-400)', 'oklch(from var(--dsw-alias-state-error-primary) .68 .12 h)'],
  }
  for (const status of STATUSES) {
    const selector = `.dsh-files-tree-row[data-git="${status}"] .dsh-files-tree-name`
    assert.deepEqual(colorDeclarations(selector), light[status], `${status} 的浅色文字色不对`)
    assert.deepEqual(
      colorDeclarations(`body[data-ds-dark-theme] ${selector}`),
      dark[status],
      `${status} 的深色文字色不对`,
    )
  }
  for (const declaration of [...Object.values(light).flat(), ...Object.values(dark).flat()]) {
    assert.match(
      declaration,
      /^(?:var\(--dsw-[a-z0-9-]+\)|oklch\(from var\(--dsw-alias-[a-z0-9-]+\) .+\))$/,
      '状态色必须是 DSH 令牌或由语义令牌派生的相对色',
    )
  }
})
