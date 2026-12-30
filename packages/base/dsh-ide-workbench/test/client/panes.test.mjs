// **pane 图标契约**（票 08 expand → 票 10 收口）：图标只收平台组件一种形态。
//
// 契约是"贡献方把图标组件递过来，壳负责给尺寸"：工作台页签条（13px）、`＋` 菜单
// （14px）、开发面板 rail（18px）都通过 `renderWorkbenchIcon` 渲染。本测试真的把
// `client/client.js` 装起来，通过 bundle 的测试出口取证：
//
//   1. 注册的图标组件按请求尺寸渲染（组件形态是唯一形态）；
//   2. 壳自己（内置「输出」页签）用组件形态，渲染点统一走 normalizer；
//   3. 服务面 `workbenchService().icons.*` 也是组件（Git/运行用平台图标）；
//   4. 源码里没有遗留的 `WorkbenchIconRender` / `pane.icon(` 直调。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

installDom()

const require_ = createRequire(import.meta.url)
const { createElement } = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(join(packageRoot, file), 'utf8')
const workbenchSource = read('src/client/Workbench.tsx')
const panesSource = read('src/client/panes.tsx')

/** 平台运行时提供的种子模块（只有这些能被 `require` 到）。 */
const SEED_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

test.before(() => {
  // 和其它 client 测试一样：bundle 比源码旧就说明测的是旧产物。
  const bundle = statSync(fileURLToPath(bundlePath))
  let newest = { path: '', mtimeMs: 0 }
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const info = statSync(full)
      if (info.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: info.mtimeMs }
    }
  }
  walk(join(packageRoot, 'src'))
  assert.ok(bundle.mtimeMs >= newest.mtimeMs, `client/client.js 比源码旧（最新源码 ${newest.path}）—— 先构建`)
})

/**
 * 装载 bundle。
 *
 * @returns bundle 的 exports。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  /**
   * 平台图标组件的假实现：和服务面返回的组件同形（`{ size, className }`）。
   *
   * @param props - 图标 props。
   * @returns svg。
   */
  const IconStub = ({ size }) => createElement('svg', { 'data-platform-icon': '', width: size, height: size })

  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      // 服务面的 git/run 已经是平台图标（票 10）；SSR 里只关心"是不是组件、尺寸对不对"。
      return {
        IconBranchOutlineMedium: IconStub,
        IconPlayOutlineMedium: IconStub,
        IconFolderOpenOutlineMedium: IconStub,
        IconPanelLeftOutlineMedium: IconStub,
        IconWarningOutlineMedium: IconStub,
        IconCheckCircleFillMedium: IconStub,
        IconChecklistOutlineMedium: IconStub,
        IconChevronDownOutlineMedium: IconStub,
        IconChevronUpOutlineMedium: IconStub,
        IconCloseCircleFillMedium: IconStub,
        IconCloseOutlineMedium: IconStub,
        IconCodeOutlineMedium: IconStub,
        IconStopFillMedium: IconStub,
        IconGlobeOutlineMedium: IconStub,
        IconQueueOutlineMedium: IconStub,
      }
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()

/**
 * 把一段节点渲染成静态 HTML（包一层 div，便于断言外层结构）。
 *
 * @param node - React 节点。
 * @returns HTML。
 */
function render(node) {
  return renderToStaticMarkup(createElement('div', null, node))
}

test.beforeEach(() => {
  exports_.resetPanes()
})

test('★ 组件形态：pane 收平台图标组件，按请求尺寸渲染', () => {
  /**
   * 假图标组件：与平台 primitives 同形（`{ size, className }`）。
   *
   * @param props - 图标 props。
   * @returns svg。
   */
  function TestIcon({ size }) {
    return createElement('svg', { 'data-icon-form': 'component', width: size, height: size })
  }

  exports_.registerPane({ id: 'component-pane', title: () => '组件页', icon: TestIcon, order: 10, Component: () => null })
  const pane = exports_.listPanes().find((entry) => entry.id === 'component-pane')
  assert.ok(pane !== undefined, '组件形态的 pane 没进注册表')

  const html = render(exports_.renderWorkbenchIcon(pane.icon, 21))
  assert.match(html, /data-icon-form="component"/, '应走 createElement(组件, { size })')
  assert.match(html, /width="21"/, '页签条尺寸必须原样传给组件')
  assert.match(html, /height="21"/)

  // 包一层但转发 props 的图标组件同样成立（壳不关心组件内部结构）。
  function WrappedIcon({ size }) {
    return createElement('span', { 'data-icon-form': 'wrapped' }, createElement('svg', { width: size, height: size }))
  }
  exports_.registerPane({ id: 'wrapped-pane', title: () => '包装页', icon: WrappedIcon, order: 11, Component: () => null })
  const wrapped = exports_.listPanes().find((entry) => entry.id === 'wrapped-pane')
  const wrappedHtml = render(exports_.renderWorkbenchIcon(wrapped.icon, 17))
  assert.match(wrappedHtml, /data-icon-form="wrapped"/)
  assert.match(wrappedHtml, /width="17"/)
})

test('★ 壳自己：内置「输出」页签用组件形态；渲染点统一走 normalizer', () => {
  exports_.registerBuiltinPanes(() => '输出')
  const pane = exports_.listPanes().find((entry) => entry.id === 'output')
  assert.ok(pane !== undefined, '内置输出页签没注册')
  assert.equal(typeof pane.icon, 'function')

  // 组件形态的判据：按 props 调用直接生效。
  const probe = pane.icon({ size: 23 })
  assert.equal(probe.props.width, 23, '内置输出页签的 icon 应该是图标组件（props.size 直接生效）')

  const html = render(exports_.renderWorkbenchIcon(pane.icon, 13))
  assert.match(html, /width="13"/, '页签条上的尺寸必须由 normalizer 传进去')

  assert.match(workbenchSource, /icon: renderWorkbenchIcon\(pane\.icon, 13\)/, '页签条必须走 normalizer')
  assert.match(workbenchSource, /renderWorkbenchIcon\(pane\.icon, 14\)/, '＋ 菜单必须走 normalizer')
  assert.doesNotMatch(workbenchSource, /pane\.icon\(/, '不许绕过 normalizer 直接调用 pane.icon')
})

test('★ 服务面：内置字形也是组件（Git/运行用平台图标）', () => {
  const service = exports_.workbenchService()
  for (const key of ['terminal', 'output', 'git', 'run', 'folder']) {
    const icon = service.icons[key]
    assert.equal(typeof icon, 'function', `${key} 字形必须从服务面提供`)
    const html = render(createElement(icon, { size: 16 }))
    assert.match(html, /<svg[^>]*width="16"/, `${key} 字形按 16px 渲染`)
  }
})

test('契约收口：源码里不再有旧的渲染函数形态', () => {
  assert.doesNotMatch(panesSource, /WorkbenchIconRender/, '旧渲染函数形态必须删除')
  assert.doesNotMatch(panesSource, /icon\(size\)/, '不应再有直接按 number 调用图标的代码')
  assert.match(panesSource, /readonly icon: WorkbenchIconComponent/, 'WorkbenchPane.icon 只接受组件')
})

test('★ Gradle 页用 IDEA 的大象标（IconGradleRail24），与工具窗内的工程图标一致', () => {
  // 开发面板的图标契约：贡献方只给 id；壳按 id 映射字形。
  // 2026-12-08 用户要求 rail 也要 IDEA 的 Gradle 大象标（平台只有「层叠」字形，
  // 语义不对），因此新增 24 网格的 IconGradleRail24（官方字形重画）。
  assert.equal(exports_.PANE_IDS.gradle, 'gradle', 'PANE_IDS 必须有 gradle（否则 rail 落 generic 字形）')
  assert.match(read('src/client/dev-panel/DevPanel.tsx'), /gradle: IconGradleRail24/, 'gradle 映射到大象标')
  assert.match(read('src/client/icons.tsx'), /export function IconGradleRail24/, 'IconGradleRail24 必须存在')
})
