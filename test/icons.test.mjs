/**
 * **图标与 UI 基础件守卫**（票 10）。
 *
 * 这三条规矩是"图标债不会再长回来"的闸门：
 *
 * 1. **原生 `<svg>` 只允许出现在图标模块里** —— 页面/组件里手写 SVG 就是又一套
 *    图标体系；平台 `dsh-client-ui-primitives` 没有的才自绘，而且集中在一个模块。
 * 2. **描边/画布只允许平台权重** —— 16 网格（1 或 1.3 描边）、rail 的 24 网格
 *    （2 描边，18px 渲染下视觉重量与 Medium 一致）；混进 1.5/1.4/12 网格就是漂移。
 * 3. **本地化文案里的控件字形只允许写在 prose allowlist 里** —— 按钮/状态用图标
 *    组件，不许再出现 `✓ ✕ ▶ ⚠ 🤖` 这类字符当图标（历史遗留的 3 条提示语是
 *    prose，列在这里，改文案时顺手清掉）。
 *
 * 另外把 pane 图标契约钉在源码上：只剩组件形态，旧渲染函数必须删干净。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// Windows 上 `URL.pathname` 给出的是 `/D:/...`（带前导斜杠、正斜杠），
// 再被 `join()` 拼成 `\D:\...` / `D:\D:\...`，readFileSync 直接 ENOENT。
// 统一用 fileURLToPath 转成本机文件路径（与 test/css-namespace.test.mjs 一致）。
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 四个本批收口的包（Git 的 SCM 面板在本批范围外，不在这里扫）。 */
const PACKAGES = [
  'packages/base/dsh-ide-workbench',
  'packages/base/dsh-ide-runs',
  'packages/builds/dsh-ide-build-maven',
  'packages/base/dsh-ide-files',
  'packages/builds/dsh-ide-build-gradle',
]

/**
 * 允许出现原生 `<svg>` 的模块（相对仓库根）。
 *
 * 为什么是白名单而不是"全部禁止"：平台图标没有覆盖终端/服务/Maven/调试等专有
 * 字形，自绘是必要的；但必须集中在**图标模块**里，且 props 与平台同形。
 */
const SVG_MODULES = new Set([
  'packages/base/dsh-ide-workbench/src/client/icons.tsx',
  'packages/base/dsh-ide-runs/src/client/services-icons.tsx',
  'packages/builds/dsh-ide-build-maven/src/client/icons.tsx',
  'packages/base/dsh-ide-files/src/client/view/icons.tsx',
])

/**
 * **官方字形**模块（不是自绘）：整份图标是 IDEA 的 SVG 原样内联。
 *
 * 为什么单列：这些字形是 JetBrains 画的（16 网格、按路径填充、明/暗两套调色板），
 * 硬套「currentColor + 1/1.3 描边」会把它改得既不像 IDEA、也和原图标不一致。
 * 规矩换成：画布 16、颜色只走类名（`dsh-gradle-glyph__*`，由样式表给明暗两套值）、
 * 文件头保留来源与许可证。自绘图标仍然只允许在 {@link SVG_MODULES} 里。
 */
const VENDORED_SVG_MODULES = new Set([
  'packages/builds/dsh-ide-build-gradle/src/client/icons.tsx',
  'packages/builds/dsh-ide-build-maven/src/client/icons-idea.tsx',
])

/** prose（提示语里提到按钮）允许出现的历史控件字形 → 只允许这些键。 */
const PROSE_GLYPH_KEYS = new Set(['live.aboveLaunchableRow', 'logs.memoryWindowAlready', 'rc.empty'])

/** 控件字形（当图标用就该换成组件）。 */
const CONTROL_GLYPH = /[✓✕✔✖▶◀■●🔍🤖✨]/u

/** 允许的描边权重（平台 Regular=1 / Medium=1.3 / rail 24 网格=2）。 */
const STROKE_WEIGHTS = new Set(['1', '1.3', '2'])

/**
 * 递归列出文本文件（跳过 node_modules / 构建产物）。
 *
 * @param dir - 目录。
 * @param out - 收集数组。
 * @returns 文件相对路径。
 */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'client' || entry.name === '.scratch') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
      continue
    }
    if (/\.(tsx?|mjs|jsx?)$/u.test(entry.name)) out.push(full)
  }
  return out
}

test('原生 <svg> 只允许出现在图标模块里', () => {
  const offenders = []
  for (const pkg of PACKAGES) {
    const src = join(ROOT, pkg, 'src')
    if (!existsSync(src)) continue
    for (const file of walk(src)) {
      const text = readFileSync(file, 'utf8')
      // 注释里写 "<svg>" 不算（只匹配真正带属性的标签）。
      if (!/<svg\s/u.test(text)) continue
      const rel = file.slice(ROOT.length)
      if (!SVG_MODULES.has(rel)) offenders.push(rel)
    }
  }
  assert.deepEqual(offenders, [], `这些文件手写了 <svg>，应移到图标模块或改用平台图标：\n${offenders.join('\n')}`)
})

test('官方字形模块：16 网格、颜色只走类名、签名里有来源与许可证', () => {
  for (const rel of VENDORED_SVG_MODULES) {
    const text = readFileSync(join(ROOT, rel), 'utf8')
    assert.match(text, /viewBox="0 0 (16 16|17 16|24 24)"/u, `${rel}: 画布只允许 IDEA 的原图网格（16 / 17×16 / 24）`)
    assert.match(text, /JetBrains\/intellij-community/u, `${rel}: 要写明字形来源`)
    assert.match(text, /Apache-2\.0/u, `${rel}: 要写明许可证（Apache-2.0）`)
    assert.doesNotMatch(text, /(?:fill|stroke)="#[0-9A-Fa-f]{3,8}"/u, `${rel}: 颜色只允许走 dsh-gradle-glyph__* 类名`)
    assert.match(text, /aria-hidden="true"/u, `${rel}: 图标是装饰性的，读屏要跳过`)
  }
})

test('描边权重与画布只允许平台规格', () => {
  for (const rel of SVG_MODULES) {
    const text = readFileSync(join(ROOT, rel), 'utf8')
    assert.match(text, /stroke="currentColor"/u, `${rel}: 颜色只来自 currentColor`)
    assert.match(text, /viewBox="0 0 (16 16|24 24)"/u, `${rel}: 画布只允许 16 或 24 网格`)
    const strokes = [...text.matchAll(/strokeWidth="([^"]+)"/gu)].map((match) => match[1])
    assert.ok(strokes.length > 0, `${rel}: 应该是图标模块（没找到 strokeWidth）`)
    for (const stroke of strokes) {
      assert.ok(STROKE_WEIGHTS.has(stroke), `${rel}: 不允许的描边 ${stroke}（只允许 1 / 1.3 / 2）`)
    }
    // props 与平台同形：size/className 可选。
    assert.match(text, /size\?: number \| undefined/u, `${rel}: 图标要收 { size?, className? }`)
  }
})

test('pane 图标契约只剩组件形态（旧渲染函数已删除）', () => {
  const panes = readFileSync(join(ROOT, 'packages/base/dsh-ide-workbench/src/client/panes.tsx'), 'utf8')
  assert.match(panes, /export type WorkbenchIconComponent = ComponentType<WorkbenchIconProps>/u)
  assert.match(panes, /readonly icon: WorkbenchIconComponent/u, 'WorkbenchPane.icon 只接受组件')
  assert.doesNotMatch(panes, /WorkbenchIconRender/u, '旧渲染函数类型必须删除')
  assert.doesNotMatch(panes, /isValidElement|ICON_PROBE_SIZE/u, '旧形态探测代码必须删除')
})

test('平台图标是兄弟包的 peer 依赖（客户端直接 import）', () => {
  for (const pkg of ['packages/base/dsh-ide-workbench', 'packages/base/dsh-ide-runs', 'packages/builds/dsh-ide-build-maven', 'packages/base/dsh-ide-files']) {
    const manifest = JSON.parse(readFileSync(join(ROOT, pkg, 'package.json'), 'utf8'))
    assert.ok(
      manifest.peerDependencies?.['@deepseek-ai/dsh-client-ui-primitives'] !== undefined,
      `${pkg} 缺少 @deepseek-ai/dsh-client-ui-primitives peer 依赖`,
    )
  }
})

test('本地化文案不再用控件字形当图标（prose 白名单除外）', () => {
  const offenders = []
  for (const pkg of PACKAGES) {
    const localeDir = join(ROOT, pkg, 'src/client/locale')
    if (!existsSync(localeDir)) continue
    for (const entry of statSync(localeDir).isDirectory() ? readdirSync(localeDir) : []) {
      const file = join(localeDir, entry)
      if (!entry.endsWith('.ts')) continue
      const lines = readFileSync(file, 'utf8').split('\n')
      for (const [index, line] of lines.entries()) {
        const match = /^\s*['"]([^'"]+)['"]\s*:/u.exec(line)
        if (match === null) continue
        const key = match[1]
        const value = line.slice(match[0].length)
        if (!CONTROL_GLYPH.test(value)) continue
        if (PROSE_GLYPH_KEYS.has(key)) continue
        offenders.push(`${file.slice(ROOT.length)}:${String(index + 1)} ${key}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `这些文案把字形当图标用了（改文案或换图标组件）：\n${offenders.join('\n')}`)
})
