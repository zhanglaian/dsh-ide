// 「能不能发到 npm 装进 dsh」的仓库级回归。
//
// 本地 `link:` 开发掩盖了一整类失败：包能跑，但**发出去就装不上**——
//   · `private: true` 直接拒绝发布；
//   · 没有 `files` → npm 按 .gitignore 之外的规则收文件，产物/资源漏了就漏了；
//   · 少声明一个 `@deepseek-ai/*` peer → 换台机器 import 直接 ERR_MODULE_NOT_FOUND；
//   · peer 的版本区间不满足本机 dsh → 安装被平台的兼容性门拒掉
//     （`dsh-app-boot` 的 `evaluatePluginCompatibility`，只认 `@deepseek-ai/dsh` /
//     `@deepseek-ai/dsh-*` 这两类 peer）。
//
// 这四条都是"静默"的：装不上时报的是 pnpm / 平台的错，看不出是清单写漏了。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { ROOT, PACKAGES, packagePathOf } from './packages.mjs'

/** 发布用的 scope。换 scope 时只改这里 + 每个 package.json。 */
const SCOPE = '@zhangzhian/'

/**
 * 递归收集一个包 host 半的源码文件（`src/client/` 是客户端半，不算）。
 * @param dir - 包目录名。
 * @returns 绝对路径列表。
 */
function hostSources(dir) {
  const out = []
  const root = new URL(`packages/${packagePathOf(dir)}/src/`, ROOT)
  if (!existsSync(root)) return out
  const walk = (url) => {
    for (const entry of readdirSync(url, { withFileTypes: true })) {
      if (entry.name === 'client') continue
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, url)
      if (entry.isDirectory()) walk(child)
      else if (/\.tsx?$/.test(entry.name)) out.push(child)
    }
  }
  walk(root)
  return out
}

/**
 * 源码里 import 的裸 `@deepseek-ai/*` 包名（去子路径、去类型专用）。
 * @param dir - 包目录名。
 * @returns 包名集合。
 */
function importedScopedPackages(dir) {
  const names = new Set()
  for (const file of hostSources(dir)) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/from\s+['"](@deepseek-ai\/[^'"]+)['"]/g)) {
      const parts = match[1].split('/')
      names.add(parts.slice(0, 2).join('/'))
    }
  }
  return names
}

/**
 * `files` 是否覆盖包内相对路径 `relative`（npm 永远带上 package.json / README / LICENSE）。
 * @param files - manifest 的 files 字段。
 * @param relative - 形如 `lib/index.js` 的包内相对路径。
 * @returns 覆盖了就是 true。
 */
function filesCover(files, relative) {
  if (relative === 'package.json') return true
  return files.some((entry) => relative === entry || relative.startsWith(`${entry}/`))
}

/**
 * 展开一个 exports 值里的产物路径（字符串，或 `{ types, default }`）。
 * @param value - exports 里的一项。
 * @returns 包内相对路径列表。
 */
function exportPaths(value) {
  if (typeof value === 'string') return [value]
  return Object.values(value ?? {}).filter((item) => typeof item === 'string')
}

/**
 * 定位本机 dsh 安装目录（含 package.json 的那一层）。
 * @returns 绝对路径，或 undefined（没装 dsh 的机器上跳过兼容性断言）。
 */
function findDshInstall() {
  if (process.env.DSH_INSTALL !== undefined && process.env.DSH_INSTALL.length > 0) return process.env.DSH_INSTALL
  try {
    const binary = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
    if (binary.length === 0) return undefined
    let dir = dirname(execFileSync('node', ['-e', `process.stdout.write(require('node:fs').realpathSync(${JSON.stringify(binary)}))`], { encoding: 'utf8' }))
    for (let i = 0; i < 6; i += 1) {
      if (existsSync(join(dir, 'package.json'))) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    /* 没装 dsh：调用方跳过 */
  }
  return undefined
}

test('每个包都按「可发布」配好了（scope / 非 private / license / files / publishConfig）', () => {
  assert.ok(PACKAGES.length >= 4, `包太少了（${String(PACKAGES.length)}）—— packages/ 下应该每个目录一个包`)
  for (const { dir, name, manifest } of PACKAGES) {
    assert.ok(name.startsWith(SCOPE), `${dir} 的包名 ${name} 不在 ${SCOPE} 下（npm 上不带 scope 的名字会被占）`)
    assert.notEqual(manifest.private, true, `${dir} 还是 private: true，pnpm publish 会直接拒绝`)
    assert.equal(typeof manifest.license, 'string', `${dir} 没有 license 字段`)
    assert.equal(manifest.publishConfig?.access, 'public', `${dir} 的 publishConfig.access 必须是 public（scoped 包默认 restricted）`)
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, `${dir} 没有 files 字段 —— 发出去的文件就不可控了`)
    assert.equal(typeof manifest.repository?.url, 'string', `${dir} 没有 repository.url`)
  }
})

test('★ files 覆盖 exports 指向的每一个产物（否则装上去就是"指向空气"）', () => {
  for (const { dir, manifest } of PACKAGES) {
    const files = manifest.files
    for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
      for (const target of exportPaths(value)) {
        const relative = target.replace(/^\.\//, '')
        assert.ok(
          filesCover(files, relative),
          `${dir} 的 exports["${subpath}"] 指向 ${target}，但 files ${JSON.stringify(files)} 没把它带进包里`,
        )
        // 通配（`./locale/*.json`）查目录；具体文件查文件。
        const probe = relative.includes('*') ? relative.slice(0, relative.indexOf('*')) : relative
        assert.ok(existsSync(new URL(`packages/${packagePathOf(dir)}/${probe}`, ROOT)), `${dir} 的 ${probe} 不存在`)
      }
    }
    // 客户端半是单独一条出口，漏了就是插件页上永远加载不出来。
    if (manifest.dsh?.client !== undefined) {
      assert.ok(filesCover(files, 'client'), `${dir} 声明了 dsh.client，但 files 没带 client/`)
    }
  }
})

test('★ 每个包把 host 半 import 的 @deepseek-ai 包都写进了 peerDependencies', () => {
  for (const { dir, manifest } of PACKAGES) {
    const declared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ])
    for (const name of importedScopedPackages(dir)) {
      assert.ok(
        declared.has(name),
        `${dir} 的 host 半 import 了 ${name}，但 package.json 里既没有 dependencies 也没有 peerDependencies —— ` +
          '换台机器装上去就是 ERR_MODULE_NOT_FOUND',
      )
    }
  }
})

test('★ 不限制 DSH 版本：所有包声明 engines.dsh = "*" 且 DSH peer 区间统一为 "*"', (t) => {
  /*
   * 平台的兼容性门（`dsh-app-boot` 的 `evaluatePluginCompatibility`）把每条
   * `@deepseek-ai/dsh-*` peer 的区间和运行中的 dsh 版本比对；只要清单里有
   * `engines.dsh`，就只看它、忽略所有 DSH peer。
   *
   * 现在的策略是**完全不限制 DSH 版本**：每个包的 `engines.dsh` 都是 `"*"`，
   * 所有 `@deepseek-ai/dsh-*` peer 的区间也统一为 `"*"`。peer 仍保留，只表达
   * 「这个包由宿主提供，不要重复安装」，不再表达版本边界。任何一条写回窄区间，
   * 都会让 DSH 升级后重新被兼容性门拒装（`incompatible-version`），这里先红。
   */
  let peerCount = 0
  for (const { dir, manifest } of PACKAGES) {
    assert.equal(
      manifest.engines?.dsh,
      '*',
      `${dir} 的 engines.dsh 应为 "*"（不限制 DSH 版本）`,
    )
    for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
      if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
      peerCount += 1
      assert.equal(
        range,
        '*',
        `${dir} 的 ${name} peer 区间是 ${range}，应为 "*"（不限制 DSH 版本）`,
      )
    }
  }
  assert.ok(peerCount > 0, '一个 @deepseek-ai/dsh-* peer 都没有？平台的兼容性门就废了')

  const install = findDshInstall()
  if (install === undefined) {
    t.skip('本机没有可定位的 dsh 安装（也没设 DSH_INSTALL），跳过版本区间校验')
    return
  }
  // 平台算兼容性用的是 app-boot 自己的版本号（evaluatePluginCompatibility 的默认值）。
  const require = createRequire(join(install, 'package.json'))
  const runtime = require('@deepseek-ai/dsh-app-boot/package.json').version
  const semver = require('semver')
  for (const { dir, manifest } of PACKAGES) {
    assert.ok(
      semver.satisfies(runtime, manifest.engines.dsh, { includePrerelease: true }),
      `${dir} 的 engines.dsh ${manifest.engines.dsh} 不满足本机 dsh ${runtime} —— 安装会被平台的兼容性门拒掉（incompatible-version）`,
    )
  }
})

test('基础清单包的 dependencies / peerDependencies 覆盖其 patch 的每一行（行名用的是发布包名）', () => {
  // 基础包各个 patch 文件的「谁来提供」不同，所以 dependencies / peerDependencies 都算数：
  //   · `cordis.patch.yml` 的行 = 本仓库的组件包，`remote.patch.yml` = 独立仓库的 npm 包 → dependencies；
  //   · `picker.patch.yml` 等平台层的行 = dsh 安装自带的平台包 → peerDependencies
  //     （写进 dependencies 会让 pnpm 从 npm 拉一份副本，和本机 dsh 的版本漂移）。
  // 不管是哪一种，漏声明都会在换台机器时变成 ERR_MODULE_NOT_FOUND。
  const entry = PACKAGES.find((pkg) => pkg.dir === 'dsh-ide')
  assert.ok(entry !== undefined, '没有找到基础组合包 dsh-ide')
  const { dir, manifest } = entry
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ])
  const files = typeof manifest.dsh.bundle.patch === 'string' ? [manifest.dsh.bundle.patch] : manifest.dsh.bundle.patch
  const rowNames = files.flatMap((file) => {
    const patch = readFileSync(new URL(`packages/${packagePathOf(dir)}/${file.replace(/^\.\//, '')}`, ROOT), 'utf8')
    return [...patch.matchAll(/^\s+name:\s*(\S+)\s*$/gm)].map((match) => match[1].replace(/^['"]|['"]$/g, ''))
  })
  assert.ok(rowNames.length >= 2, `清单 patch 应该有 2 行以上，实际 ${String(rowNames.length)}`)
  for (const name of rowNames) {
    assert.ok(
      declared.has(name),
      `patch 行 ${name} 既不在 ${dir} 的 dependencies 也不在 peerDependencies 里 —— 装一个清单包拉不齐组件`,
    )
  }
})

test('★ 每个包目录里有中英两份 README，而且是"给 npm 页面看的短文档"', () => {
  // npm 只会自动带上**包目录里**的 README —— 仓库根那份 2000 多行的开发日志
  // 不会被打进包里（这是好事：它是给改这个插件的人看的，不是给装它的人看的）。
  // 但也因此：包目录里没有 README 的话，npm 页面上就只有一行 description。
  //
  // 中文正文写在 `README.md`（npm 默认显示的那份）；英文正文写在 `README.en.md`，
  // 再由 `pnpm readme:sync` 整段复制进 `README.md` 的 `## English` 之后。
  // 为什么要复制而不是链接：npm 只渲染 registry 的 readme 字段（= README.md），
  // 相对链接 `./README.en.md` 在 npmjs.com 上必然 404 —— npm 只用 repository
  // 字段改写相对链接，而我们的仓库在 codeup，不在它认识的 github/gitlab/bitbucket
  // 之列（发布后实测：点"English"拿到 registry 的 404 JSON）。改成绝对 URL 也不
  // 行：jsDelivr 能把文件吐出来，但 content-type 是 text/markdown，浏览器只会显示
  // 一堆没渲染的原文。所以英文版必须**出现在 README.md 里**，切换走页内锚点。
  for (const { dir, manifest } of PACKAGES) {
    for (const [file, language] of [
      ['README.md', '中文'],
      ['README.en.md', '英文'],
    ]) {
      const path = new URL(`packages/${packagePathOf(dir)}/${file}`, ROOT)
      assert.ok(existsSync(path), `${dir} 没有 ${file} —— ${language}版说明缺失`)
      // ⚠️ 归一 CRLF：下面用 `\n# 包名\n`、`\n## English\n` 这样的字面量定位标题，
      // Windows 上 `core.autocrlf=true` 的 checkout 是 CRLF —— 不归一就"文件明明有
      // 一级标题却报没有"（实测红过）。
      const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
      const lines = text.split('\n')
      assert.ok(text.includes(`\n# ${manifest.name}\n`), `${dir} 的 ${file} 里没有一级标题（或没写自己的包名）`)
      // 这是"给装它的人看的"文档，不是设计文档：太长就又变成没人看的仓库 README 了。
      // （README.md 现在装两种语言，所以上限比单语言时宽松一档。）
      assert.ok(text.length < 12288, `${dir} 的 ${file} 有 ${String(text.length)} 字节 —— 太长了，精简一下`)

      // ★ 语言切换链接必须在**第一行**：照 arco-design / ant-design / vant 的写法 ——
      // 当前语言是纯文本、另一种语言是链接。放在正文中间等于没有（英文读者看不到）。
      const switcher = lines[0]
      assert.match(switcher, /English|简体中文/, `${dir} 的 ${file} 第一行看不出是语言切换：「${switcher}」`)
      assert.ok(switcher.length < 60, `${dir} 的 ${file} 第一行太长，不像语言切换：「${switcher}」`)
      if (file === 'README.md') {
        // 必须跳页内锚点，不能跳 ./README.en.md —— 后者在 npm 页面上是 404。
        assert.equal(
          switcher,
          '[English](#english) | 简体中文',
          `${dir} 的 README.md 第一行应该跳页内锚点 #english（npm 上 ./README.en.md 是死链），实际「${switcher}」`,
        )
        assert.ok(
          text.includes('\n## English\n'),
          `${dir} 的 README.md 没有 "## English" —— #english 这个锚点就没有落脚点（锚点由标题生成）`,
        )
      } else {
        // README.en.md 只给仓库读者看（npm 不渲染它），相对链接在这里是有效的。
        assert.match(
          switcher,
          /\]\(\.\/README\.md\)/,
          `${dir} 的 README.en.md 第一行不是指回 ./README.md 的语言切换链接，而是「${switcher}」`,
        )
      }
    }
  }
})

test('★ README.md 的英文半和 README.en.md 逐字一致（改完跑 pnpm readme:sync）', () => {
  // 复制一份内容最怕的就是两边慢慢跑偏。这里把"复制"这件事变成可验证的：
  // 手改了 README.en.md 却忘了同步，测试直接红。
  const bodyOf = (text) => text.split('\n').slice(1).join('\n').replace(/^\n+/, '')
  for (const { dir } of PACKAGES) {
    // 归一 CRLF（见上一条测试的说明）：两份文件在同一平台上比，逐字一致仍然成立。
    const md = readFileSync(new URL(`packages/${packagePathOf(dir)}/README.md`, ROOT), 'utf8').replaceAll('\r\n', '\n')
    const en = readFileSync(new URL(`packages/${packagePathOf(dir)}/README.en.md`, ROOT), 'utf8').replaceAll('\r\n', '\n')
    const at = md.indexOf('\n## English\n')
    assert.notEqual(at, -1, `${dir} 的 README.md 里没有 "## English"`)
    const englishHalf = md.slice(at + '\n## English\n'.length).replace(/^\n+/, '')
    assert.equal(
      englishHalf,
      bodyOf(en),
      `${dir} 的 README.md 英文半和 README.en.md 对不上 —— 跑 \`pnpm readme:sync\` 重新生成`,
    )
  }
})

test('★ README 只放一张主界面图：源文件用本地相对路径、位于最前面，资源随清单包发布', () => {
  // 仓库里的 README 使用本地相对路径，编辑器预览直接读 docs/images/dsh-ide-main.png；
  // scripts/publish.mjs 在打 tarball 前才临时改写成版本化 jsDelivr 绝对地址，
  // 让 npm 页面也能加载。要满足：
  //   1) 每个包只有这一张图，并且出现在标题下、正文第一节之前；
  //   2) 源文件路径指向仓库里真实存在的 docs/images/dsh-ide-main.png；
  //   3) 图片文件同时随清单包 images/ 发布（npm tarball 的 CDN 源）；
  //   4) 旧截图（git-panel / runs-panel）已被删除。
  const manifest = JSON.parse(readFileSync(new URL('packages/base/dsh-ide/package.json', ROOT), 'utf8'))
  assert.ok(manifest.files.includes('images'), '清单包的 files 里没有 images —— 截图不会被打进 tarball，CDN 上就是 404')

  assert.ok(
    existsSync(new URL('docs/images/dsh-ide-main.png', ROOT)),
    '仓库 docs/images/ 里没有 dsh-ide-main.png',
  )
  const HERO = '../../../docs/images/dsh-ide-main.png'
  assert.ok(
    existsSync(new URL('packages/base/dsh-ide/images/dsh-ide-main.png', ROOT)),
    '清单包 images/ 里没有 dsh-ide-main.png',
  )
  for (const old of ['git-panel.png', 'runs-panel.png']) {
    assert.equal(
      existsSync(new URL(`packages/base/dsh-ide/images/${old}`, ROOT)),
      false,
      `旧截图 images/${old} 应已删除`,
    )
  }

  for (const { dir, manifest: pkg } of PACKAGES) {
    for (const file of ['README.md', 'README.en.md']) {
      const text = readFileSync(new URL(`packages/${packagePathOf(dir)}/${file}`, ROOT), 'utf8').replaceAll('\r\n', '\n')
      assert.ok(
        text.includes(`\n# ${pkg.name}\n`),
        `${dir} 的 ${file} 缺一级标题`,
      )
      // README.md 含中英两半：每半各一张、都在该半正文第一节之前；
      // README.en.md 只有英文半。除此之外不允许任何图片。
      const halves =
        file === 'README.md'
          ? (() => {
              const at = text.indexOf('\n## English\n')
              assert.notEqual(at, -1, `${dir} 的 ${file} 缺 ## English`)
              return [text.slice(0, at), text.slice(at + '\n## English\n'.length)]
            })()
          : [text]
      for (const half of halves) {
        const images = [...half.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
        assert.equal(images.length, 1, `${dir} 的 ${file} 每半应只有一张主界面图，实际 ${String(images.length)} 张`)
        assert.equal(images[0][1], HERO, `${dir} 的 ${file} 主界面图 URL 不对：${images[0][1]}`)
        assert.ok(
          images[0].index < half.indexOf('\n## '),
          `${dir} 的 ${file} 主界面图不在正文第一节之前`,
        )
      }
    }
  }
  console.log('      README 主界面图：dsh-ide-main.png')
})

test('中英两份 README 的章节骨架一一对应（规范：同样的三段，同样的顺序）', () => {
  // "再写一份英文的"最容易变成两份慢慢跑偏的文档。所以把骨架钉死：
  // 三段、按同一顺序，第 n 段两边讲的是同一件事。
  // README.md 因为是两种语言拼起来的，二级标题 = 中文三段 + "English" + 英文三段。
  const SECTIONS = [
    ['安装', 'Install'],
    ['提供什么', 'What it provides'],
    ['要求', 'Requirements'],
  ]
  for (const { dir } of PACKAGES) {
    const headings = (file) =>
      [...readFileSync(new URL(`packages/${packagePathOf(dir)}/${file}`, ROOT), 'utf8').matchAll(/^## (.+)$/gm)].map((match) => match[1])
    const zh = headings('README.md')
    const en = headings('README.en.md')
    const wantZh = [...SECTIONS.map(([zhTitle]) => zhTitle), 'English', ...SECTIONS.map(([, enTitle]) => enTitle)]
    const wantEn = SECTIONS.map(([, enTitle]) => enTitle)
    assert.deepEqual(zh, wantZh, `${dir} 的 README.md 二级标题不对，实际：${zh.join(' / ')}`)
    assert.deepEqual(en, wantEn, `${dir} 的 README.en.md 二级标题不对，实际：${en.join(' / ')}`)
  }
})
