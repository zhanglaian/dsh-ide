// 客户端设计令牌的仓库级回归（拆包后从 scm-ui.test.mjs 提上来的）。
//
// 拆包前这条断言只扫 `dsh-ide/src/client/`，拆包后客户端源码分成两个包，
// 留在单个包里就只覆盖一半 —— 所以挪到仓库级、扫全部组件包。
//
// 平台的主题表里查不到的令牌：写上去**不报错**，计算值是空的 —— 颜色、边框、
// 字体全都悄悄不对。所以这里用**白名单**（平台主题表），不是黑名单。
// 只查 `var(...)` 用法 —— 注释里提到错名字是允许的（那是在记录踩过的坑）。
import { readFileSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { PACKAGES as ALL, manifestOf } from './packages.mjs'

const root = new URL('../', import.meta.url)
/**
 * 组件包的**目录名**（读文件用；断言里要比的是 manifest 的包名）。
 *
 * ⚠️ 自动发现，不写死：写死过一次，新增 `dsh-ide-files` 时这个文件
 * **静静地少扫一个包**，而它守的是"令牌写错了不报错、颜色悄悄不对"这类
 * 静默失败 —— 测试还在绿着，覆盖已经掉了一半。
 *
 * 过滤条件是 `dsh.client`（只有带浏览器半的包才有客户端源码和 bundle）。
 */
const PACKAGES = ALL.filter((pkg) => pkg.manifest.dsh?.client !== undefined).map((pkg) => pkg.path)

/** 收集一个目录下所有客户端源码。 */
function collect(dir, sources) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
    if (entry.isDirectory()) collect(full, sources)
    else if (/\.tsx?$/.test(entry.name)) sources.push([full.pathname, readFileSync(full, 'utf8')])
  }
}

test('★ 每个组件包的客户端源码只能引用平台主题表里**真实存在**的令牌', () => {
  /*
   * ## 为什么从"黑名单"改成"白名单"
   *
   * 这条以前只黑名单了 3 个令牌。后果是**写错名字不报错、值解析成空**：
   *   · `background: var(--dsw-alias-bg-l2)` → 透明（正确的名字是 `bg-layer-2`）；
   *   · `border: 1px solid var(--dsw-alias-separator-primary)` → 整条声明作废
   *     （shorthand 在计算期失效会退回初始值 `border-style: none`，**边框直接没有**）；
   *   · `color: var(--dsw-alias-text-l3)` → 继承色。
   *
   * 实测踩过：内容区页签条是 `background: var(--dsw-alias-bg-l2)`，长文件一滚，
   * 正文就从**透明的**页签条后面透出来 —— 用户看到的是"中间一部分是空的"。
   * 当时一共 8 个不存在的令牌、40 处引用（`separator-primary` 一个就 21 处，
   * 也就是说**全部边框都不存在**）。
   *
   * 判据换成白名单：拿平台主题表当唯一真相，用到的每一个 `var(--dsw-*)` 都必须在里面。
   */
  const theme = platformTokens()
  assert.ok(theme.size > 300, `平台令牌表太小（${String(theme.size)}）——快照或主题包读错了`)

  const sources = []
  for (const name of PACKAGES) collect(new URL(`packages/${name}/src/client/`, root), sources)
  assert.ok(sources.length > 5, `应该扫到客户端源码，实际 ${String(sources.length)} 个文件`)

  const offenders = []
  for (const [file, source] of sources) {
    // 只看 `var(...)` 用法：注释里提到错名字是**允许**的（那是在记录踩过的坑）。
    for (const match of source.matchAll(/var\((--dsw-[a-z0-9-]+)/g)) {
      const token = match[1]
      if (!theme.has(token)) offenders.push(`${file.replace(root.pathname, '')}: ${token}`)
    }
  }
  assert.deepEqual(offenders, [], `这些令牌在平台主题表里不存在（值会解析成空）：\n  ${offenders.join('\n  ')}`)
})

/**
 * 平台主题表里的令牌集合。
 *
 * 优先读**装着的**主题包（平台升级后自动跟上）；读不到就退回仓库里的快照
 * `test/platform-tokens.json`（快照是"能跑测试"的底线，不是真相）。
 *
 * @returns 令牌集合。
 */
function platformTokens() {
  const theme = new URL('node_modules/@deepseek-ai/dsh-client-ui-theme/lib/client.js', root)
  const tokens = new Set()
  try {
    const source = readFileSync(theme, 'utf8')
    const found = [...new Set([...source.matchAll(/--dsw-[a-z0-9-]+(?=\s*:)/g)].map((match) => match[0]))]
    // 装着的主题包可能比目标平台老（dev-link 链的是本机某一份 dsh 安装），
    // 所以这里只往集合里加，不"拿到就返回"——下面还要并上快照。
    if (found.length > 300) for (const token of found) tokens.add(token)
  } catch {
    // 主题包不在（比如只装了发布产物）——走快照。
  }
  const snapshot = JSON.parse(readFileSync(new URL('test/platform-tokens.json', root), 'utf8'))
  // ★ 快照永远并进来：它是"最新已知平台"的令牌表，而 node_modules 里链的那份
  // dsh 可能更老（本机实测：链到全局 0.1.5-rc.1，运行中的宿主是 0.2.2-rc.3，
  // 0.2.2 才有的 `--dsw-radius-md` / `--dsw-alias-bg-document-*` 会被误报）。
  for (const token of snapshot.tokens) tokens.add(token)
  return tokens
}

test('每个组件包的客户端 bundle 只 require 平台种子表或自身声明的 external 模块', () => {
  // 运行时的裸模块只有 9 个种子；除此之外，bundle 只能 require 自己在
  // package.json `dsh.client.external` 里声明、由 DSH 模块图提供供给方的模块
  // （例如 CodeMirror 共享运行时必须来自同一个持有实例的客户端包）。
  // bundle 里漏出别的 `require("x")`，浏览器里就是 `require is not a function`
  // / 找不到模块 —— 而且只在点开那个面板时才炸。构建期拦在这里最省事。
  const seeds = new Set([
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-dockkit',
  ])
  for (const name of PACKAGES) {
    const manifest = manifestOf(name)
    const declaredExternals = new Set(manifest.dsh?.client?.external ?? [])
    const bundle = readFileSync(new URL(`packages/${name}/client/client.js`, root), 'utf8')
    const required = [...bundle.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1])
    // 组件客户端可能**没有运行时依赖**（只经 `ctx.inject` 注册、不 import React 等）：
    // 这时 `require` 为 0 是合法的；banner 的 id 断言仍会证明产物是有效 bundle。
    assert.ok(bundle.includes('id: "'), `${name} 的产物不是有效 bundle（先跑 pnpm build）`)
    for (const id of new Set(required)) {
      assert.ok(
        seeds.has(id) || declaredExternals.has(id),
        `${name} 的 bundle 里漏出了未在 dsh.client.external 声明的模块 ${id}`,
      )
    }
    // bundle id 必须等于**发布包名**（带 scope），加载器按它建图。
    // 用 manifest 里的 name，不写死目录名 —— 两者发布后不相等。
    assert.match(bundle, new RegExp(`id: "${manifest.name}"`), `${name} 的 bundle banner 里 id 不是包名`)
  }
})

test('共享包被内联进每个 bundle，不是运行时 require', () => {
  for (const name of PACKAGES) {
    const bundle = readFileSync(new URL(`packages/${name}/client/client.js`, root), 'utf8')
    // ⚠️ scope 里那个 `/` 必须转义，否则正则字面量提前结束。
    assert.doesNotMatch(bundle, /require\("@zhangzhian\/dsh-ide-shared/, `${name} 没有内联 dsh-ide-shared`)
  }
})
