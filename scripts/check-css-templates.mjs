// **CSS 模板字面量的预检** —— 在 `pnpm build` 之前跑，把一类"很难看懂"的报错变简单。
//
// ## 它防的是什么
//
// 客户端样式是**一个大模板字面量**（`const CSS = \`...\``）。只要在它**内部**的注释里
// 写了一个反引号，模板就在那里**提前闭合**，后面的注释变成代码 —— 报错长这样：
//
//     [PARSE_ERROR] Expected a semicolon or an implicit semicolon after a statement
//
// 这句话完全指不到"你注释里有个反引号"。这个坑在本仓库里踩了 **10 次**，每次都花时间
// 重新定位。所以这里在构建前先扫一遍，直接说清楚哪个文件、哪个块、哪一行。
//
// ## 判据
//
// 收尾定界符在本仓库里**永远独占一行**，所以用 `\n` + 反引号 + `\n` 精确定位每个模板的
// 结尾 —— 不能用"找第一个反引号"，注释里的反引号就在它前面。
import { readFileSync } from 'node:fs'

/** 样式文件里的 CSS 块名（顺序无所谓，全部都要查）。 */
const BLOCKS = ['CSS', 'PANEL_CSS', 'GROUP_CSS', 'VIEW_CSS', 'DEBUG_CSS', 'HOVER_CSS', 'NAV_CSS', 'KEYMAP_SETTINGS_CSS']

/**
 * 扫一个文件里的 CSS 模板。
 *
 * @param path - 文件绝对路径。
 * @returns 问题列表（空数组 = 干净）。
 */
export function checkCssTemplates(path) {
  const source = readFileSync(path, 'utf8')
  const problems = []
  for (const name of BLOCKS) {
    const open = `const ${name} = \``

    
    const from = source.indexOf(open)
    if (from === -1) continue
    const bodyStart = from + open.length
    const close = source.indexOf('\n`\n', bodyStart)
    if (close === -1) {
      problems.push({ block: name, line: 0, reason: '收尾定界符不见了（模板没闭合，或者被误删）' })
      continue
    }
    const body = source.slice(bodyStart, close)
    if (!body.includes('`')) continue
    const offset = body.slice(0, body.indexOf('`')).split('\n').length
    problems.push({
      block: name,
      line: source.slice(0, bodyStart + body.indexOf('`')).split('\n').length,
      reason: `模板体里出现了反引号（第 ${String(offset)} 行）—— 模板会在这里提前闭合`,
    })
  }
  return problems
}

/**
 * 直接跑（`node scripts/check-css-templates.mjs <文件...>`）。
 *
 * @param argv - 命令行参数。
 * @returns 进程退出码。
 */
export function main(argv) {
  const files = argv.slice(2)
  if (files.length === 0) {
    console.error('用法: node scripts/check-css-templates.mjs <样式文件...>')
    return 2
  }
  let failed = false
  for (const file of files) {
    for (const problem of checkCssTemplates(file)) {
      failed = true
      console.error(`✖ ${file} 的 ${problem.block}: ${problem.reason}`)
    }
  }
  if (failed) {
    console.error('\nCSS 模板字面量**内部**的注释里不要写反引号 —— 换成普通文字，或者把代码名放进')
    console.error('CSS 自己的注释语法里（`/* ... */` 里不要出现反引号）。')
    return 1
  }
  return 0
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  process.exit(main(process.argv))
}