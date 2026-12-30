/**
 * ★ 跨包的 CSS 类名不许打架。
 *
 * ## 为什么要有这条
 *
 * 每个插件的客户端半身都往 `<head>` 里**注入自己的 `<style>`**。注入顺序取决于
 * 插件加载顺序 —— 而加载顺序不是我们能控制的。于是：
 *
 * - 两个包各自定义 `.dsh-wb-pane`，一个写 `flex: 1 1 auto`，另一个写
 *   `position: absolute; inset: 0`；
 * - 谁生效取决于谁先装样式；
 * - 症状离现场很远：终端视图右侧的列表被终端面板整个盖住，而 CSS 源码里
 *   两条规则**各自都是对的**，本地看哪一条都找不出毛病。
 *
 * 实测踩过一次：`dsh-ide-files` 里有一整段从 `dsh-ide-workbench`
 * 复制过来的死代码（本包一个类名都没用到），把 `.dsh-wb-pane` 变成了绝对定位层。
 *
 * 所以规则很简单：**同一个 `.dsh-*` 类名只允许在一个包里定义。**
 * 要跨包共用就放到 `dsh-ide-shared`，别复制。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { PACKAGES } from './packages.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 递归找出所有客户端样式文件。 */
function styleFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...styleFiles(path))
    // Node 在 Windows 上给的是反斜杠路径；先归一成 `/` 再判目录段，
    // 否则一个文件都扫不到（症状是"扫到的类名太少（0）"这条兜底断言红）。
    else if (/\.tsx?$/.test(entry) && path.replaceAll('\\', '/').includes('/src/client/')) out.push(path)
  }
  return out
}

/**
 * 从源码里抠出 CSS 模板字符串里的类名定义。
 *
 * 只认"选择器位置"上的 `.dsh-xxx`（行首 / `,` / `{` 之后），避免把注释、
 * `getElementById('dsh-...')`、`className="dsh-..."` 当成定义。
 *
 * @param source - 文件内容。
 * @returns 类名 → 出现处。
 */
function definitions(source) {
  const found = new Map()
  /*
   * ★ 先剥注释，**再**抠模板字符串。
   *
   * 反过来的话，JSDoc 里那些"用反引号引起来的样式片段"会被当成真的 CSS ——
   * 实测误报过两条：`dsh-ide-runs` 的注释里写着 git 包的
   * `.dsh-scm-body { flex: 1 1 auto; ... }`，看着像第二个定义，其实只是文档。
   */
  const bareSource = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
  // 把所有反引号模板字符串都当成"可能是 CSS"，再从里面挑选择器形态的类名。
  for (const block of bareSource.matchAll(/`([^`]*)`/gs)) {
    const css = block[1]
    if (!css.includes('{')) continue
    for (const line of css.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('//')) continue
      // 选择器行：以 `.`、`[`、`:`、字母开头，且含 `{` 或 `,`（多选择器）。
      for (const match of trimmed.matchAll(/(?:^|[\s,>+~])\.dsh-[a-z0-9-]+/g)) {
        const name = match[0].trim()
        if (!found.has(name)) found.set(name, trimmed.slice(0, 60))
      }
    }
  }
  return found
}

test('★ 同一个 .dsh-* 类名不许在两个包里各定义一次（样式注入顺序不可控）', () => {
  const packages = PACKAGES.map((pkg) => pkg.path)
  const owners = new Map()
  for (const pkg of packages) {
    const dir = join(ROOT, 'packages', pkg, 'src', 'client')
    let files
    try {
      files = styleFiles(join(ROOT, 'packages', pkg))
    } catch {
      continue
    }
    void dir
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const [name, where] of definitions(source)) {
        const list = owners.get(name) ?? []
        list.push({ pkg, where })
        owners.set(name, list)
      }
    }
  }
  const clashes = [...owners.entries()].filter(([, list]) => new Set(list.map((entry) => entry.pkg)).size > 1)
  assert.deepEqual(
    clashes.map(([name, list]) => `${name} → ${[...new Set(list.map((e) => e.pkg))].join(' / ')}`),
    [],
    '同一个类名被多个包定义：谁生效取决于插件加载顺序，症状会离现场很远',
  )
  // 兜底：确认真的扫到了东西（正则写挂了会"零冲突"通过）。
  assert.ok(owners.size > 40, `扫到的类名太少（${String(owners.size)}），正则大概写挂了`)
})

test('★ 每个包自己的类名要有自己的前缀（不许拿 workbench 的 dsh-wb- 当自己的）', () => {
  const files = styleFiles(join(ROOT, 'packages', 'base', 'dsh-ide-files'))
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    for (const [name] of definitions(source)) {
      assert.doesNotMatch(name, /^\.dsh-wb-/, `${file} 里不该定义 workbench 的 ${name}（那是跨包复制留下的死代码）`)
    }
  }
})
