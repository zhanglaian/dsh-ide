/**
 * Git 节在「IDE 配置」里的**登记与值来源**（票 06 的纯逻辑层）。
 *
 * Git 域里两节：提交信息（节内 order 10）与只读配置（节内 order 90），挂到 Git 域
 * （domain id `git`，域 order 70）；两节各自一块面板（id = 节 id）。
 *
 * 这些失败方式全是静默的：
 *
 *   · 节 id / 面板 id 对不上 → 页面按节 id 取不到面板，行下面一片空白；
 *   · 域描述缺失或写错 → 左侧导航少一个 Git 域（或者注册时整页抛）；
 *   · 域 / 节文案的 locale 键缺在某个字典里 → 该语言下标题显示成键名；
 *   · `overrides` 用"值 != 默认"以外的口径算 → 域入口上的「已修改」计数和整节恢复默认全错；
 *   · `write` 把整份设置都发出去 → 面板保存顺手把用户在行里刚切的开关覆盖回去；
 *   · `reset` 写死 `false` 而不是 `configured.enabled` → 部署默认打开时"恢复默认"反而关掉。
 *
 * 断言只落在登记面的产物（节声明、投影、快照、发给 Remote 的补丁）上，不碰 React。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`（脚本先把客户端编译到
 * `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const {
  GIT_CONFIG_IDE_CONFIG_GROUP_ID,
  GIT_IDE_CONFIG_GROUP_ID,
  GIT_PATH_IDE_CONFIG_GROUP_ID,
  commitMessagePatchOf,
  createGitConfigIdeConfigGroup,
  createGitConfigSource,
  createGitIdeConfigGroup,
  createGitPathConfigSource,
  createGitPathIdeConfigGroup,
  installGitIdeConfig,
  notifyGitPathChanged,
  snapshotOfCommitMessageSettings,
  snapshotOfGitPathSettings,
} = await import('../../.scratch/client/client/ide-config.js')
const { IdeConfigRegistry, projectIdeConfig } = await import('@zhangzhian/dsh-ide-shared/ide-config')
const locale = await import('../../.scratch/client/client/locale/index.js')

// 给模块级的 `t()` 绑一份真字典（和线上 `installLocale` 同形）：组文案断言看的是
// 中文原文，读失败那句还要能把 `{p1}` 换成宿主给的原因。不绑的话 `t()` 走兜底，
// 参数不会被填（那是平台 locale 服务的职责）。
locale.installLocale({
  bind: () => (key, params) => {
    const template = locale.zh[key] ?? key
    if (params === undefined || params === null) return template
    return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
  },
})

/** 本包 8 套字典（zh / en + ja/es/fr/de/ru/pt），域 / 节文案的键集要对账。 */
const DICTIONARIES = [['zh', locale.zh], ['en', locale.en], ...locale.EXTRA_LOCALES]

/**
 * 造一份 `GitCommitMessageSettings`（只写测试关心的字段）。
 *
 * @param overrides - 覆盖字段（`configured` 可整块替换）。
 * @returns settings 形状的对象。
 */
function settingsOf(overrides = {}) {
  const configured = {
    enabled: false,
    provider: '',
    model: '',
    reasoningEffort: '',
    prompt: 'deployment prompt',
    ...(overrides.configured ?? {}),
  }
  return {
    enabled: false,
    provider: '',
    model: '',
    reasoningEffort: '',
    prompt: 'deployment prompt',
    defaultPrompt: 'builtin prompt',
    configured,
    customized: false,
    customizedKeys: [],
    persistent: true,
    available: true,
    ...overrides,
    configured,
  }
}

/**
 * 造一个只实现本组用到方法的假调用面。
 *
 * @param options - `current`（读到的设置）、`save`（保存结果）、`readError`（读失败）。
 * @returns `{ client, calls }`。
 */
function fakeClient({ current = settingsOf(), save, readError } = {}) {
  const calls = { reads: 0, saves: [] }
  let live = current
  const git = {
    async commitMessageSettings() {
      calls.reads += 1
      if (readError !== undefined) return { ok: false, error: readError }
      return { ok: true, value: live }
    },
    async saveCommitMessageSettings(patch) {
      calls.saves.push(patch)
      live = save === undefined ? { ...live, ...patch } : save(patch, live)
      return { ok: true, value: live }
    },
  }
  return { client: { git }, calls }
}

/** 造一个只实现 Git 路径设置的假调用面。 */
function fakePathClient({ current = { path: '', persistent: true }, save, readError } = {}) {
  const calls = { reads: 0, saves: [] }
  let live = current
  const git = {
    async gitPathSettings() {
      calls.reads += 1
      if (readError !== undefined) return { ok: false, error: readError }
      return { ok: true, value: live }
    },
    async saveGitPathSettings(patch) {
      calls.saves.push(patch)
      live =
        save === undefined
          ? {
              path: patch.reset === true ? '' : (patch.path ?? live.path).trim(),
              persistent: live.persistent,
            }
          : save(patch, live)
      return { ok: true, value: live }
    },
  }
  return { client: { git }, calls }
}

test('★ 登记：提交信息节 id=git、节内 order=10，挂在 Git 域（id=git / order=70）下，只有一个 enabled 布尔行', () => {
  const { client } = fakeClient()
  const group = createGitIdeConfigGroup(() => client)

  assert.equal(group.id, GIT_IDE_CONFIG_GROUP_ID)
  assert.equal(GIT_IDE_CONFIG_GROUP_ID, 'git', '面板按节 id 取，id 必须叫 git')
  assert.equal(group.order, 10, '提交信息是 Git 域里第一节：节内 order 10（域 order 70 决定左侧导航位置）')
  assert.deepEqual(
    group.domain,
    { id: 'git', order: 70, label: 'domain.git', description: 'domain.git.description', group: 'base' },
    'Git 节必须声明 Git 域；域 order 70 排在编辑器（50）/ 运行（60）之后',
  )
  assert.equal(
    group.label,
    'settings.commitMessageSection',
    '节标题是「提交信息」；域名「Git」由域头渲染，不能两级都叫 Git',
  )
  assert.deepEqual(
    group.fields.map((field) => [field.key, field.type]),
    [['enabled', 'boolean']],
    '节里只有 enabled 一行；provider/model/effort/prompt 留在面板里',
  )
  assert.equal(group.fields[0].label, 'settings.aiCommitMessage2', '行标题复用 Git 自己的 locale 键')
  assert.equal(group.fields[0].hint, 'settings.commitBoxShows', '行说明复用「提交框里显示 ✨」那句')
  assert.equal(group.surface, undefined, '提交信息是可编辑设置，留在主路径')
})

test('★ 登记：只读配置节 id=git.config、节内 order=90，同一 Git 域、无字段（内容由面板承担）', async () => {
  const group = createGitConfigIdeConfigGroup()

  assert.equal(group.id, GIT_CONFIG_IDE_CONFIG_GROUP_ID)
  assert.equal(GIT_CONFIG_IDE_CONFIG_GROUP_ID, 'git.config', '面板按节 id 取，id 必须叫 git.config')
  assert.equal(group.order, 90, '只读配置是 Git 域里的第二节：节内 order 90')
  assert.deepEqual(
    group.domain,
    { id: 'git', order: 70, label: 'domain.git', description: 'domain.git.description', group: 'base' },
    '同一 Git 域的两节必须给逐字一致的域描述（登记簿会校验）',
  )
  assert.equal(group.label, 'settings.gitConfigSection', '节标题是「只读配置」')
  assert.equal(group.description, 'settings.gitConfigSectionDescription')
  assert.equal(group.surface, 'diagnostics', 'loader 生效值整节只读，收进只读诊断抽屉')
  assert.deepEqual(group.fields, [], '14 个只读标量留给面板，不拆成行')
  assert.equal(group.panelOwnsHeading, undefined, '默认由页面渲染节标题')
  assert.equal(typeof group.translate, 'function')
  assert.equal(group.translate('settings.gitConfigSection'), '只读配置')
  const snapshot = await group.source.read()
  assert.equal(snapshot.status, 'ready', 'ready 才会让页面渲染面板')
  assert.deepEqual(snapshot.values, {})
})

test('★ 登记：Git 路径节 id=git.path、节内 order=20，同一 Git 域，只有一个 path 行', () => {
  const { client } = fakePathClient()
  const group = createGitPathIdeConfigGroup(() => client)

  assert.equal(group.id, GIT_PATH_IDE_CONFIG_GROUP_ID)
  assert.equal(GIT_PATH_IDE_CONFIG_GROUP_ID, 'git.path', '面板按节 id 取，id 必须叫 git.path')
  assert.equal(group.order, 20, 'Git 路径在提交信息（10）之后、只读配置（90）之前')
  assert.deepEqual(
    group.domain,
    { id: 'git', order: 70, label: 'domain.git', description: 'domain.git.description', group: 'base' },
    '同一 Git 域的三节必须给逐字一致的域描述（登记簿会校验）',
  )
  assert.equal(group.label, 'settings.gitPathSection', '节标题是「Git 路径」')
  assert.equal(group.description, 'settings.gitPathSectionDescription')
  assert.deepEqual(
    group.fields.map((field) => [field.key, field.type]),
    [['path', 'path']],
    '节里只有一个 path 行；目录选择按钮由节面板承担',
  )
  assert.equal(group.fields[0].label, 'settings.gitPath')
  assert.equal(group.fields[0].hint, 'settings.gitPathHint')
  assert.equal(typeof group.source.subscribe, 'function', '目录选择面板写完后要能通知页面重读')
  assert.equal(group.surface, undefined, 'Git 路径是可编辑设置，留在主路径')
  assert.equal(typeof group.translate, 'function')
})

test('★ 域 / 节文案走 Git 自己的 locale 命名空间（translate 绑本包的 t），8 套字典键齐', () => {
  const { client } = fakeClient()
  const group = createGitIdeConfigGroup(() => client)
  const pathGroup = createGitPathIdeConfigGroup(() => client)

  assert.equal(typeof group.translate, 'function', '节必须带 translate —— 否则页面用 ideConfig 命名空间查到的是键名')
  assert.equal(group.translate('domain.git'), 'Git')
  assert.equal(group.translate('domain.git.description'), '提交信息、Git 路径与只读配置。')
  assert.equal(group.translate('settings.commitMessageSection'), '提交信息')
  assert.equal(group.translate('settings.aiCommitMessage2'), 'AI 生成提交信息')
  assert.match(group.translate('settings.gitGroupDescription'), /模型/)
  assert.equal(pathGroup.translate('settings.gitPathSection'), 'Git 路径')
  assert.equal(pathGroup.translate('settings.gitPath'), 'Git 可执行文件或安装目录')
  assert.match(pathGroup.translate('settings.gitPathHint'), /自动检测/)
  const configGroup = createGitConfigIdeConfigGroup()
  assert.equal(configGroup.translate('settings.gitConfigSection'), '只读配置')
  assert.match(configGroup.translate('settings.gitConfigSectionDescription'), /只读/)

  // ★ 域 label / description 与三节标题 / 说明的键必须在全部 8 套字典里 —— 缺一种
  //   语言，切到那种语言时显示的是键名（`domain.git` / `settings.gitConfigSection`）。
  const keys = [
    group.domain.label,
    group.domain.description,
    group.label,
    pathGroup.label,
    pathGroup.description,
    pathGroup.fields[0].label,
    pathGroup.fields[0].hint,
    configGroup.label,
    configGroup.description,
  ]
  for (const [language, dictionary] of DICTIONARIES) {
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${language} 字典缺 ${key}（该语言下会显示键名）`)
      assert.notEqual(dictionary[key], '', `${language}.${key} 是空串`)
    }
  }
})

test('★ 投影：Git 三节聚合为 Git 域（order 70），域内提交信息 10 → Git 路径 20 → 只读配置 90', () => {
  const registry = new IdeConfigRegistry()
  const { client } = fakeClient()
  const dispose = installGitIdeConfig(registry, () => client)

  const view = projectIdeConfig(registry.groups(), new Map(), (key) => locale.zh[key] ?? key)
  assert.equal(view.domains.length, 1, '只有一节也应该投影出一个 Git 域')
  const domain = view.domains[0]
  assert.equal(domain.id, 'git')
  assert.equal(domain.order, 70)
  assert.equal(domain.label, 'Git', '域标题经贡献方绑的字典解析')
  assert.equal(domain.description, '提交信息、Git 路径与只读配置。')
  assert.deepEqual(
    domain.sections.map((section) => [section.id, section.order]),
    [
      ['git', 10],
      ['git.path', 20],
      ['git.config', 90],
    ],
    'Git 域内三节：提交信息 10 → Git 路径 20 → 只读配置 90',
  )

  dispose()
  assert.deepEqual(registry.groups(), [], '注销后 Git 三节必须消失（页面不能留下点不动的空节）')
})

test('登记面：installGitIdeConfig 把组交给 ctx.ideConfig，注销只撤自己', () => {
  const registry = new IdeConfigRegistry()
  const { client } = fakeClient()
  const dispose = installGitIdeConfig(registry, () => client)

  assert.deepEqual(
    registry.groups().map((group) => group.id),
    ['git', 'git.path', 'git.config'],
  )
  dispose()
  assert.deepEqual(registry.groups(), [], '注销后三节必须一起消失（页面不能留下点不动的空节）')
})

test('★ overrides 看用户层有没有这个键，不看值是否等于部署默认', () => {
  const equalNoCover = settingsOf({ enabled: true, configured: { enabled: true } })
  assert.deepEqual([...snapshotOfCommitMessageSettings(equalNoCover).overrides], [], '没有用户键时不算已修改')

  const equalWithCover = settingsOf({
    enabled: true,
    configured: { enabled: true },
    customized: true,
    customizedKeys: ['enabled'],
  })
  assert.deepEqual(
    [...snapshotOfCommitMessageSettings(equalWithCover).overrides],
    ['enabled'],
    '★ 值等于部署默认，但用户层存过 enabled → 仍然算已修改（spec：看覆盖，不看值）',
  )

  const changed = settingsOf({ enabled: false, configured: { enabled: true } })
  assert.deepEqual([...snapshotOfCommitMessageSettings(changed).overrides], [], '没有用户键时，值不同也不算用户覆盖')

  const snapshot = snapshotOfCommitMessageSettings(changed)
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.values.enabled, false)
})

test('read()：用 commitMessageSettings()，把设置投影成快照', async () => {
  const { client, calls } = fakeClient({
    current: settingsOf({ enabled: true, customized: true, customizedKeys: ['enabled'] }),
  })
  const source = createGitConfigSource(() => client)
  const snapshot = await source.read()

  assert.equal(calls.reads, 1)
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.values.enabled, true)
  assert.deepEqual([...snapshot.overrides], ['enabled'], '宿主报告 enabled 有用户键 → 已修改')
})

test('read() 失败：status=error，带可读原因（不是空白的假就绪）', async () => {
  const { client } = fakeClient({ readError: { code: 'storage-unavailable' } })
  const source = createGitConfigSource(() => client)
  const snapshot = await source.read()

  assert.equal(snapshot.status, 'error')
  assert.match(snapshot.error, /storage-unavailable/, '错误原因要带上宿主给的细节')
})

test('没有 Git 调用面：unavailable（不是 error，也不是一直 loading）', async () => {
  const source = createGitConfigSource(() => undefined)
  assert.equal((await source.read()).status, 'unavailable')
})

test('★ write 只发 enabled：saveCommitMessageSettings({ enabled }) 后读回快照', async () => {
  const { client, calls } = fakeClient({
    current: settingsOf({ enabled: false }),
    save: (patch, live) =>
      settingsOf({ ...live, ...patch, customized: true, customizedKeys: ['enabled'] }),
  })
  const source = createGitConfigSource(() => client)
  const snapshot = await source.write({ enabled: true })

  assert.deepEqual(calls.saves, [{ enabled: true }], '补丁里不能夹带 provider/model/prompt —— 会覆盖面板草稿')
  assert.equal(snapshot.values.enabled, true)
  assert.deepEqual([...snapshot.overrides], ['enabled'])
})

test('★ reset(["enabled"]) 从用户层删键（unset），不写回 configured.enabled', async () => {
  const { client, calls } = fakeClient({
    current: settingsOf({ enabled: false, configured: { enabled: true }, customized: true, customizedKeys: ['enabled'] }),
    save: (patch, live) => {
      assert.deepEqual(patch, { unset: ['enabled'] }, 'reset 应该发 unset，而不是把部署默认值写回用户层')
      return settingsOf({ ...live, enabled: true, customized: false, customizedKeys: [] })
    },
  })
  const source = createGitConfigSource(() => client)
  const snapshot = await source.reset(['enabled'])

  assert.deepEqual(calls.saves, [{ unset: ['enabled'] }], '★ 行级恢复默认 = 删用户键')
  assert.equal(calls.reads, 0, '删键不需要先读 configured（部署默认值只在宿主算）')
  assert.equal(snapshot.values.enabled, true, '删掉用户键后生效值回落到部署默认')
  assert.deepEqual([...snapshot.overrides], [], '恢复默认后不再算已修改')
})

test('★ write({ enabled: undefined }) 也走 unset（契约里的 undefined = 删除该键）', async () => {
  const { client, calls } = fakeClient({
    current: settingsOf({ customized: true, customizedKeys: ['enabled'] }),
    save: () => settingsOf({}),
  })
  const source = createGitConfigSource(() => client)
  await source.write({ enabled: undefined })
  assert.deepEqual(calls.saves, [{ unset: ['enabled'] }], 'undefined 不能写成默认值')
})

test('面板保存的补丁形状：只带四个编辑器字段，不带 enabled', () => {
  assert.deepEqual(
    commitMessagePatchOf({ provider: 'p', model: 'm', reasoningEffort: 'high', prompt: 'x' }),
    { provider: 'p', model: 'm', reasoningEffort: 'high', prompt: 'x' },
  )
})

test('Git 路径快照：非空 path 算用户覆盖，空串不算；两边都 trim', () => {
  assert.deepEqual([...snapshotOfGitPathSettings({ path: '  ', persistent: true }).overrides], [])
  const snapshot = snapshotOfGitPathSettings({ path: ' /opt/git ', persistent: true })
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.values.path, '/opt/git')
  assert.deepEqual([...snapshot.overrides], ['path'])
})

test('Git 路径 read/write/reset：空值即恢复自动查找，不把空路径写成手动设置', async () => {
  const { client, calls } = fakePathClient()
  const source = createGitPathConfigSource(() => client)

  let snapshot = await source.read()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.values.path, '')
  assert.deepEqual([...snapshot.overrides], [])

  snapshot = await source.write({ path: ' C:\\Program Files\\Git\\cmd\\git.exe ' })
  assert.deepEqual(calls.saves, [{ path: ' C:\\Program Files\\Git\\cmd\\git.exe ' }])
  assert.equal(snapshot.values.path, 'C:\\Program Files\\Git\\cmd\\git.exe')
  assert.deepEqual([...snapshot.overrides], ['path'])

  snapshot = await source.write({ path: '' })
  assert.deepEqual(calls.saves.at(-1), { reset: true }, '清空输入框等于恢复自动查找')
  assert.equal(snapshot.values.path, '')
  assert.deepEqual([...snapshot.overrides], [])

  await source.write({ path: undefined })
  assert.deepEqual(calls.saves.at(-1), { reset: true }, '契约里的 undefined 同样走删除')

  await source.reset(['path'])
  assert.deepEqual(calls.saves.at(-1), { reset: true })
})

test('Git 路径 read 失败 / 无调用面：error / unavailable（不是空白假就绪）', async () => {
  const { client } = fakePathClient({ readError: { code: 'storage-unavailable' } })
  const failed = await createGitPathConfigSource(() => client).read()
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /storage-unavailable/)
  assert.equal((await createGitPathConfigSource(() => undefined).read()).status, 'unavailable')
})

test('Git 路径 subscribe：目录选择面板写完后 notify 触发页面重读', () => {
  const { client } = fakePathClient()
  const source = createGitPathConfigSource(() => client)
  let fired = 0
  const unsubscribe = source.subscribe(() => {
    fired += 1
  })
  notifyGitPathChanged()
  assert.equal(fired, 1)
  unsubscribe()
  notifyGitPathChanged()
  assert.equal(fired, 1)
})
