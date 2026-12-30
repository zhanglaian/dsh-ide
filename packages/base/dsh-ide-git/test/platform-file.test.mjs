/**
 * 阶段 8 的测试（二）：**复用平台文件预览**的那层判断。
 *
 * 跑法：`pnpm --filter dsh-ide test`
 *
 * 为什么值得单测：这层做的是"这个文件该看 diff 还是该交给平台的预览器"。
 * 判错了的后果很具体 —— 点一个 Markdown 会弹出**渲染后的文档**、看不到 diff
 * （第一版就是这么错的），或者点一张图片得到一句"二进制文件没有差异"。
 * 两种都不报错，只是"用起来不对"，所以这里把边界钉住。
 *
 * ⚠️ 和 `git-graph.test.mjs` 一样：这是**客户端**源码（不进 `lib/`），
 * 用 `transpileModule` 现场转 ESM。所以 `platform-file.ts` 必须保持
 * **零运行时依赖**（只有类型和纯函数）—— 改坏了这里会当场报错。
 */
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const source = readFileSync(new URL('../src/client/scm/platform-file.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  fileName: 'platform-file.ts',
}).outputText
const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
const {
  installPlatformFiles,
  uninstallPlatformFiles,
  rememberWorkspaceRoot,
  platformSaysBinary,
  openPlatformPreview,
  leaveFullscreenForContent,
  fileAddress,
  workspacePathOf,
} = mod

let failed = 0
let passed = 0

/** 断言相等。 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

/** 断言为真。 */
function ok(value, label) {
  eq(value === true, true, label)
}

/**
 * 平台注册表里那几条**真实**的声明（照抄 dsh-client-ui-sidebar-documentpreview）。
 *
 * 关键在 `binaryExtensions`：图片里只声明了位图（png/jpg/jpeg/gif/webp/bmp/ico），
 * **SVG 故意不在里面**（平台注释：its XML source is worth reading）；
 * PDF / Office 全声明成二进制；纯文本兜底那条**什么都不声明**。
 */
const DEFINITIONS = [
  {
    id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
    extensions: ['txt', 'log', 'json'],
    binaryExtensions: [],
  },
  {
    id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/image',
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'],
    binaryExtensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico'],
  },
  { id: 'pdf', extensions: ['pdf'], binaryExtensions: ['pdf'] },
  { id: 'office', extensions: ['docx', 'xlsx'], binaryExtensions: ['docx', 'xlsx'] },
  { id: 'markdown', extensions: ['md', 'mdx'] },
]

// ── 工作区相对路径的拼法（根仓库 id 是空串，这是最容易拼错的一处） ──
eq(workspacePathOf('', 'src/app.ts'), 'src/app.ts', '根仓库：直接用文件路径')
eq(workspacePathOf('web', 'src/app.ts'), 'web/src/app.ts', '嵌套仓库：前面补仓库 id')

// ── 资源地址（必须和平台的 sessionFileAddress 逐字一致，否则 host 解析不出路径） ──
eq(
  fileAddress('session-1', 'web/src/app.ts', '/work/proj'),
  'dsh-resource://file/session/session-1//work/proj/web/src/app.ts',
  '地址：dsh-resource://file/session/<id>/<path>',
)
eq(
  fileAddress('session-1', 'docs/中文 名.png', '/work/proj'),
  'dsh-resource://file/session/session-1//work/proj/docs/%E4%B8%AD%E6%96%87%20%E5%90%8D.png',
  '地址：逐段 encodeURIComponent（空格、中文都编码）',
)
eq(
  fileAddress('session-1', './a/b.ts', '/work/proj'),
  'dsh-resource://file/session/session-1//work/proj/a/b.ts',
  '地址：相对路径接根、去掉开头的 ./',
)
eq(
  fileAddress('s', 'C:/tmp/x.txt', '/work/proj'),
  'dsh-resource://file/session/s/C:/tmp/x.txt',
  '地址：已经绝对（盘符）不重复接根，冒号保留（平台的规则）',
)
eq(
  fileAddress('s', 'src/x.ts', 'C:\\work\\proj'),
  'dsh-resource://file/session/s/C:/work/proj/src/x.ts',
  'Windows 根：反斜杠归一化后接上',
)

// ── 平台能力不在时：一律走我们自己的 diff（老行为，不能崩） ──
uninstallPlatformFiles()
eq(platformSaysBinary('docs/logo.png'), false, '平台预览没装 → 不说"二进制"（回退到 diff）')
eq(openPlatformPreview('s', 'a.png'), false, '平台预览没装 → 打开失败（调用方回退）')

// ── 装上假的平台（注册表 + 右栏） ──
const opened = []
installPlatformFiles({
  lookup: { get: (name) => (name === 'documentPreviews' ? { getSnapshot: () => DEFINITIONS } : undefined) },
  sidebar: {
    openResource: (address, options) => opened.push({ address, options }),
    isFullscreen: () => true,
    exitFullscreen: () => exited.push(true),
  },
})
const exited = []
rememberWorkspaceRoot('session-9', '/Users/x/proj')

// ★ 二进制 → 交给平台预览（图片、PDF、Office）
ok(platformSaysBinary('docs/logo.png'), 'png → 二进制（走平台预览）')
ok(platformSaysBinary('docs/LOGO.PNG'), '大写后缀也认（大小写不敏感）')
ok(platformSaysBinary('a/b/c.pdf'), 'pdf → 二进制')
ok(platformSaysBinary('book.xlsx'), 'xlsx → 二进制')
ok(platformSaysBinary('photo.jpeg'), 'jpeg → 二进制')

// ★ 文本 → 照旧走我们的 diff。这几条是第一版判错的地方，重点钉住。
ok(!platformSaysBinary('README.md'), 'Markdown → **不是**二进制（要看 diff，不是渲染后的文档）')
ok(!platformSaysBinary('index.html'), 'HTML → 不是二进制')
ok(!platformSaysBinary('icon.svg'), 'SVG → 不是二进制（平台特意把它排除：XML 源码值得读）')
ok(!platformSaysBinary('src/app.ts'), '普通源码 → 不是二进制')
ok(!platformSaysBinary('notes/todo.txt'), '纯文本 → 不是二进制')
ok(!platformSaysBinary('Makefile'), '没有后缀 → 不是二进制')
ok(!platformSaysBinary('a.pngx'), '后缀必须整段匹配（pngx 不是 png）')

// ── 打开预览：地址要带会话，且**尽量另开一格**（别把 Git 面板顶掉） ──
opened.length = 0
ok(openPlatformPreview('session-9', 'docs/logo.png'), '打开图片 → 成功')
eq(
  opened[0],
  {
    address: 'dsh-resource://file/session/session-9//Users/x/proj/docs/logo.png',
    options: { preferNewPane: true },
  },
  '打开预览：地址 + preferNewPane（右栏太窄时平台自己会退回当前格）',
)
eq(leaveFullscreenForContent(), true, '内容区 diff 打开前退出右栏全屏')
eq(exited.length, 1, '全屏时实际调用了 exitFullscreen')

// ── 平台抛错（地址没人认领）时要吞掉并回退，不能把面板搞崩 ──
installPlatformFiles({
  lookup: { get: () => undefined },
  sidebar: {
    openResource: () => {
      throw new Error('no type claims this address')
    },
  },
})
eq(openPlatformPreview('s', 'a.png'), false, '平台抛错 → 返回 false（调用方回退到 diff）')

// ── 注册表读不到 / 形状不对也不能崩 ──
installPlatformFiles({ lookup: { get: () => ({}) }, sidebar: { openResource: () => undefined } })
eq(platformSaysBinary('a.png'), false, '注册表没有 getSnapshot → 当作"不是二进制"')
installPlatformFiles({
  lookup: {
    get: () => ({
      getSnapshot: () => {
        throw new Error('boom')
      },
    }),
  },
  sidebar: { openResource: () => undefined },
})
eq(platformSaysBinary('a.png'), false, '注册表抛错 → 当作"不是二进制"')

// ══════════════════════════════════════════════════════════════════
console.log(failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
