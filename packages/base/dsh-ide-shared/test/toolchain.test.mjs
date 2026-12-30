// 工具链契约的平台口径测试（契约本身只有类型，这里用假规格验证「平台显式入参」与
// 「上下文由核心传进来」）。
//
// 为什么跑在运行时：`normalizePath` / `envOf` 的签名带 `platform` 是 ADR-0018 的
// 决定（不读 `process.platform`），用假规格把两个平台口径各跑一遍，防止后人改成
// 读进程平台还能「碰巧通过」；`resolve` 的上下文同理 —— 规格只读传进来的事实
// （项目配置 / 全局设置），不自己读项目配置/进程环境。
import assert from 'node:assert/strict'
import test from 'node:test'

/** 与 test/types/toolchain.ts 里的假规格同构；运行时不能 import .ts，故内联一份。 */
const fakeSpec = {
  kind: 'jdk',
  label: 'JDK',
  normalizePath: (raw, platform) => {
    const forward = platform === 'win32' ? raw.replaceAll('\\', '/') : raw
    return forward.replace(/\/+$/, '') || forward
  },
  probeVersion: async () => '21.0.2',
  resolve: async (ctx) => {
    const configured = ctx.projectToolchain.jdk?.trim() ?? ''
    if (configured !== '') return { path: configured, source: 'project' }
    const fromSettings = ctx.settings?.path?.trim() ?? ''
    return fromSettings === '' ? undefined : { path: fromSettings, source: 'global' }
  },
  install: async () => ({ ok: true, value: '/opt/jdk-21', version: '21.0.2' }),
  envOf: (resolved, base, platform) => {
    const env = { ...base, JAVA_HOME: resolved.path }
    if (platform === 'win32') env.PATH = `${resolved.path}\\bin;${base.PATH ?? ''}`
    else env.PATH = `${resolved.path}/bin:${base.PATH ?? ''}`
    return env
  },
}

test('★ normalizePath：darwin 去尾斜杠、win32 反斜杠转正斜杠', () => {
  assert.equal(fakeSpec.normalizePath('/opt/jdk-21///', 'darwin'), '/opt/jdk-21')
  assert.equal(
    fakeSpec.normalizePath('C:\\Program Files\\Java\\jdk-21\\', 'win32'),
    'C:/Program Files/Java/jdk-21',
  )
})

test('★ envOf：两个平台各自注入 PATH，且保留基础环境', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/dev' }
  const darwin = fakeSpec.envOf({ path: '/opt/jdk-21' }, base, 'darwin')
  assert.equal(darwin.JAVA_HOME, '/opt/jdk-21')
  assert.equal(darwin.PATH, '/opt/jdk-21/bin:/usr/bin')
  assert.equal(darwin.HOME, '/home/dev')

  const win = fakeSpec.envOf({ path: 'C:/jdk-21' }, base, 'win32')
  assert.equal(win.JAVA_HOME, 'C:/jdk-21')
  assert.equal(win.PATH, 'C:/jdk-21\\bin;/usr/bin')
})

test('★ resolve：只读传进来的上下文（项目配置 > 全局设置），解析不到返回 undefined', async () => {
  const context = {
    root: '/work/shop',
    platform: 'linux',
    projectToolchain: { jdk: '/project/jdk-21' },
    settings: { path: '/global/jdk-17' },
  }
  assert.deepEqual(await fakeSpec.resolve(context), { path: '/project/jdk-21', source: 'project' })

  const withoutProject = { ...context, projectToolchain: {} }
  assert.deepEqual(await fakeSpec.resolve(withoutProject), { path: '/global/jdk-17', source: 'global' })

  assert.equal(await fakeSpec.resolve({ ...context, projectToolchain: {}, settings: {} }), undefined)
})

test('★ 规格的形状：kind / resolve / probeVersion / 可选安装 都在；没有候选发现面', () => {
  assert.equal(fakeSpec.kind, 'jdk')
  assert.equal(typeof fakeSpec.resolve, 'function')
  assert.equal(typeof fakeSpec.probeVersion, 'function')
  assert.equal(typeof fakeSpec.install, 'function')
  assert.equal('detect' in fakeSpec, false, '候选发现已从契约删除（toolchain-explicit 票 06）')
  assert.equal('envNames' in fakeSpec, false, '环境变量名已从契约删除')
})

test('★ 安装结果：成功分支带 value / version（供端点映射安装产物）', async () => {
  const result = await fakeSpec.install({}, {
    root: '/work/shop',
    platform: 'linux',
    env: {},
    projectToolchain: {},
    toolchainRoot: '/home/dev/.dsh/dshIDE/toolchains',
  })
  assert.equal(result.ok, true)
  assert.equal(result.value, '/opt/jdk-21')
  assert.equal(result.version, '21.0.2')
})
