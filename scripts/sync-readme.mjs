#!/usr/bin/env node
// 把 README.en.md 同步进 README.md 的英文半。
//
// 为什么要有这个脚本：npm 只渲染 README.md（registry 的 readme 字段），
// 相对链接 `./README.en.md` 在 npmjs.com 上必然 404 —— npm 只会用 repository
// 字段改写相对链接，而我们的仓库在 codeup，不在它认识的 github/gitlab/bitbucket
// 之列。所以英文版必须**整段出现在 README.md 里**，用页内锚点跳转。
//
// README.en.md 仍然是英文的源文件（仓库读者直接打开它，内容更干净），
// README.md 的英文半由本脚本从它生成；test/publish-manifest.test.mjs 会断言两者一致。
//
//   pnpm readme:sync
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname

// ⚠️ 这里**自动发现**包，不写死列表。
// 写死过一次，代价是：新增一个包（`dsh-ide-files`）时脚本静静地跳过它，
// 打印"完成（改了 0 个文件）"，而 test/publish-manifest.test.mjs 又要求每个包
// 都有两份 README 且逐字一致 —— 于是测试红了，但红在一个和"我改了 README"
// 毫无关系的地方。发现规则和 `test/packages.mjs` 保持一致：packages/ 下的目录。
const PACKAGES = []
for (const group of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const entry of readdirSync(join(ROOT, 'packages', group.name), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (existsSync(join(ROOT, 'packages', group.name, entry.name, 'package.json'))) {
      PACKAGES.push(`${group.name}/${entry.name}`)
    }
  }
}
PACKAGES.sort()

const MARKER = '## English'
const SWITCHER = '[English](#english) | 简体中文'

/** README.en.md 去掉第 1 行语言切换后的正文。 */
function englishBody(text) {
  const lines = text.split('\n')
  if (!/^English \| \[简体中文\]/.test(lines[0])) {
    throw new Error('README.en.md 第 1 行不是语言切换行')
  }
  return lines.slice(1).join('\n').replace(/^\n+/, '')
}

/** README.md 里 `## English` 之前的半截（含结尾的 --- 分隔线）。 */
function chinesePart(text) {
  const at = text.indexOf(`\n${MARKER}\n`)
  if (at === -1) throw new Error(`README.md 里没有 "${MARKER}" 标记`)
  // 去掉结尾可能已经存在的 --- 分隔线（可能不止一条）和它周围的空白，
  // 否则每跑一次都会多攒一个空行
  return text
    .slice(0, at)
    .replace(/(\n-{3,}\s*)+$/, '')
    .replace(/\s+$/, '')
}

let changed = 0
for (const name of PACKAGES) {
  const dir = join(ROOT, 'packages', name)
  const mdPath = join(dir, 'README.md')
  const enPath = join(dir, 'README.en.md')

  const md = readFileSync(mdPath, 'utf8')
  const en = readFileSync(enPath, 'utf8')

  const next = `${chinesePart(md)}\n\n---\n\n${MARKER}\n\n${englishBody(en)}`
  if (next !== md) {
    writeFileSync(mdPath, next)
    changed++
    console.log(`readme:sync ✔ ${name}/README.md`)
  } else {
    console.log(`readme:sync · ${name}/README.md 已是最新`)
  }
}
console.log(`readme:sync 完成（改了 ${changed} 个文件）`)
