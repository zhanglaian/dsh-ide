/**
 * **TypeScript 项目模型**单测（票 07）：JSONC、tsconfig 解析（extends / references /
 * include / exclude / 关键 compilerOptions）、每文件最近项目、运行器/包管理器检测、
 * 环境检查事实。
 *
 * 全部纯 fs（内存假 fs）+ `test/fixtures/` 夹具；真实 `tsc` 在 `run.test.mjs` 里跑。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const model = await import('../lib/project/model.js')
const runners = await import('../lib/project/runners.js')
const inspect = await import('../lib/project/inspect.js')
const { probeFsOf } = await import('./support.mjs')

const ROOT = '/work/app'

test('stripJsonc：注释 / 尾逗号 / 字符串里的 //、/* 原样保留', () => {
  assert.equal(
    model.stripJsonc('{\n  // line comment\n  "a": 1, /* block */\n  "b": [1, 2,],\n}\n'),
    '{\n  \n  "a": 1, \n  "b": [1, 2]\n}\n',
  )
  // 字符串里的 // 与尾逗号不能被删。
  const withStrings = model.stripJsonc('{"url":"https://example.com/a//b","text":"a, b,","list":[1,]}')
  assert.deepEqual(JSON.parse(withStrings), { url: 'https://example.com/a//b', text: 'a, b,', list: [1] })
})

test('parseJsonc：坏 JSON 给可读 message，不抛', () => {
  const okay = model.parseJsonc('{\n "compilerOptions": { "strict": true },\n}')
  assert.equal(okay.ok, true)
  const broken = model.parseJsonc('{ "compilerOptions": { "strict": true }')
  assert.equal(broken.ok, false)
  assert.equal(typeof broken.message, 'string')
  assert.notEqual(broken.message, '')
})

test('readTsconfigModel：关键 compilerOptions 解析（baseUrl/paths/jsx/moduleResolution/rootDir/outDir/allowJs/checkJs/noEmit）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({
      compilerOptions: {
        baseUrl: './src',
        paths: { '@lib/*': ['lib/*'], '~/*': ['./*'] },
        jsx: 'preserve',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        rootDir: './src',
        outDir: './dist',
        allowJs: true,
        checkJs: true,
        noEmit: true,
      },
      include: ['src/**/*'],
      exclude: ['**/*.test.ts'],
    }),
  })
  const read = await model.readTsconfigModel(fs, `${ROOT}/tsconfig.json`)
  assert.equal(read.isJsConfig, false)
  assert.equal(read.compilerOptions.baseUrl, `${ROOT}/src`)
  assert.deepEqual(read.compilerOptions.paths, { '@lib/*': ['lib/*'], '~/*': ['./*'] })
  assert.equal(read.compilerOptions.jsx, 'preserve')
  assert.equal(read.compilerOptions.module, 'NodeNext')
  assert.equal(read.compilerOptions.moduleResolution, 'NodeNext')
  assert.equal(read.compilerOptions.target, 'ES2022')
  assert.equal(read.compilerOptions.rootDir, `${ROOT}/src`)
  assert.equal(read.compilerOptions.outDir, `${ROOT}/dist`)
  assert.equal(read.compilerOptions.allowJs, true)
  assert.equal(read.compilerOptions.checkJs, true)
  assert.equal(read.compilerOptions.noEmit, true)
  assert.deepEqual(read.include, ['src/**/*'])
  assert.deepEqual(read.exclude, ['**/*.test.ts'])
  assert.deepEqual(read.problems, [])
})

test('readTsconfigModel：extends 链合并（子覆盖父；路径在定义它的目录解析；include 继承）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.base.json`]: JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2020', baseUrl: '.', rootDir: './lib' },
      include: ['lib/**/*'],
    }),
    [`${ROOT}/tsconfig.json`]: JSON.stringify({
      extends: './tsconfig.base.json',
      compilerOptions: { target: 'ES2022' },
    }),
  })
  const read = await model.readTsconfigModel(fs, `${ROOT}/tsconfig.json`)
  assert.deepEqual(read.extendsChain, [`${ROOT}/tsconfig.base.json`])
  assert.equal(read.compilerOptions.target, 'ES2022', '子配置覆盖父配置')
  assert.equal(read.compilerOptions.baseUrl, ROOT, '父配置的 baseUrl 在父配置目录解析')
  assert.equal(read.compilerOptions.rootDir, `${ROOT}/lib`)
  assert.deepEqual(read.include, ['lib/**/*'], '子配置没写 include 时继承父配置')
  assert.deepEqual(read.problems, [])
})

test('readTsconfigModel：extends 找不到 / 坏 JSON 给可读 problem（不抛）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({ extends: './missing-base.json' }),
  })
  const read = await model.readTsconfigModel(fs, `${ROOT}/tsconfig.json`)
  assert.equal(read.problems.length, 1)
  assert.equal(read.problems[0].code, 'tsconfig.extends-not-found')
  assert.match(read.problems[0].message, /missing-base\.json/u)

  const brokenFs = probeFsOf({ [`${ROOT}/tsconfig.json`]: '{ "compilerOptions": ' })
  const broken = await model.readTsconfigModel(brokenFs, `${ROOT}/tsconfig.json`)
  assert.equal(broken.problems[0].code, 'tsconfig.invalid-json')
  assert.match(broken.problems[0].message, /invalid JSON/u)
})

test('readTsconfigModel：project references 解析（缺 tsconfig 的引用给 problem）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({
      files: [],
      references: [{ path: './packages/core' }, { path: './packages/missing' }],
    }),
    [`${ROOT}/packages/core/tsconfig.json`]: JSON.stringify({ compilerOptions: { composite: true }, include: ['src'] }),
  })
  const read = await model.readTsconfigModel(fs, `${ROOT}/tsconfig.json`)
  assert.equal(read.references.length, 2)
  assert.equal(read.references[0].path, `${ROOT}/packages/core`)
  assert.equal(read.references[0].configPath, `${ROOT}/packages/core/tsconfig.json`)
  assert.equal(read.references[1].configPath, undefined)
  assert.equal(read.problems.length, 1)
  assert.equal(read.problems[0].code, 'tsconfig.reference-not-found')
})

test('projectFactsOf：根 + references 项目全部读出（monorepo 夹具形状）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({
      files: [],
      references: [{ path: './packages/core' }, { path: './packages/app' }],
    }),
    [`${ROOT}/packages/core/tsconfig.json`]: JSON.stringify({ compilerOptions: { composite: true } }),
    [`${ROOT}/packages/app/tsconfig.json`]: JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: '../core' }] }),
  })
  const facts = await model.projectFactsOf(ROOT, fs)
  assert.equal(facts.activeConfigPath, `${ROOT}/tsconfig.json`)
  assert.equal(facts.projects.length, 3, '根 + 2 个引用项目')
  assert.deepEqual(
    facts.projects.map((project) => project.configPath),
    [`${ROOT}/tsconfig.json`, `${ROOT}/packages/core/tsconfig.json`, `${ROOT}/packages/app/tsconfig.json`],
  )
})

test('projectForFile：按文件目录向上找最近 tsconfig（monorepo 每个包各自生效）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({}),
    [`${ROOT}/packages/app/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true } }),
  })
  const app = await model.projectForFile(fs, ROOT, 'packages/app/src/main.ts')
  assert.equal(app.activeConfigPath, `${ROOT}/packages/app/tsconfig.json`)
  const other = await model.projectForFile(fs, ROOT, 'src/other.ts')
  assert.equal(other.activeConfigPath, `${ROOT}/tsconfig.json`)
})

test('projectForFile：jsconfig 也能发现（allowJs 项目）', async () => {
  const fs = probeFsOf({ [`${ROOT}/jsconfig.json`]: JSON.stringify({ compilerOptions: { checkJs: true } }) })
  const found = await model.projectForFile(fs, ROOT, 'src/index.js')
  assert.equal(found.activeConfigPath, `${ROOT}/jsconfig.json`)
  assert.equal(found.model.isJsConfig, true)
  assert.equal(found.model.compilerOptions.checkJs, true)
})

test('detectProjectRunners：包管理器字段 > 锁文件（pnpm 优先）> npm 兜底', async () => {
  const declared = probeFsOf({
    [`${ROOT}/package.json`]: JSON.stringify({ packageManager: 'yarn@4.1.0' }),
    [`${ROOT}/pnpm-lock.yaml`]: '',
  })
  assert.deepEqual(
    [runners.detectPackageManager(await declared.readText(`${ROOT}/package.json`), ['pnpm-lock.yaml'])],
    ['yarn'],
  )
  assert.equal(runners.detectPackageManager(undefined, ['package-lock.json', 'pnpm-lock.yaml']), 'pnpm')
  assert.equal(runners.detectPackageManager(undefined, ['package-lock.json']), 'npm')
  assert.equal(runners.detectPackageManager(undefined, []), 'npm')
})

test('detectProjectRunners：tsx / ts-node 从文件目录向上找（monorepo 根 hoist）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/node_modules/.bin/tsx`]: '#!/usr/bin/env node\n',
    [`${ROOT}/node_modules/.bin/ts-node`]: '#!/usr/bin/env node\n',
  })
  const facts = await runners.detectProjectRunners(fs, ROOT, 'packages/app/src/main.ts', 'darwin')
  assert.equal(facts.tsx, `${ROOT}/node_modules/.bin/tsx`)
  assert.equal(facts.tsNode, `${ROOT}/node_modules/.bin/ts-node`)
  const none = await runners.detectProjectRunners(probeFsOf({}), ROOT, 'src/main.ts', 'darwin')
  assert.equal(none.tsx, undefined)
  assert.equal(none.tsNode, undefined)
})

test('scriptMentionsFile：路径 / ./路径 / 文件名都能命中，相似文件名不误中', () => {
  assert.equal(runners.scriptMentionsFile('tsx src/main.ts', 'src/main.ts'), true)
  assert.equal(runners.scriptMentionsFile('tsx ./src/main.ts --watch', 'src/main.ts'), true)
  assert.equal(runners.scriptMentionsFile('node main.ts', 'src/main.ts'), true)
  assert.equal(runners.scriptMentionsFile('node src/main.tsx', 'src/main.ts'), false)
  assert.equal(runners.scriptMentionsFile('node src/domain.ts', 'src/main.ts'), false)
  assert.equal(runners.scriptMentionsFile('vite build', 'src/main.ts'), false)
})

test('detectProjectRunners：包内 cli 兜底 + 脚本命中（dev/start 优先于 build）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/package.json`]: JSON.stringify({
      scripts: { build: 'tsc -p .', dev: 'tsx src/main.ts', test: 'node --test' },
    }),
    [`${ROOT}/node_modules/tsx/dist/cli.mjs`]: '#!/usr/bin/env node\n',
  })
  const facts = await runners.detectProjectRunners(fs, ROOT, 'src/main.ts', 'darwin')
  assert.equal(facts.tsx, `${ROOT}/node_modules/tsx/dist/cli.mjs`)
  assert.equal(facts.scriptForFile?.name, 'dev')
  assert.equal(facts.scriptForFile?.line > 0, true)
  assert.equal(runners.scriptForFileOf({ build: 'tsc -p .', test: 'node --test' }, '{}', 'src/main.ts'), undefined)
})

test('inspectTypeScriptProject：TS 项目事实（依赖/版本/配置问题/项目数）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/package.json`]: JSON.stringify({
      name: 'fixture',
      devDependencies: { typescript: '^5.9.0' },
    }),
    [`${ROOT}/tsconfig.json`]: JSON.stringify({ include: ['src'] }),
    [`${ROOT}/node_modules/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
    [`${ROOT}/node_modules/typescript/lib/typescript.js`]: '',
  })
  const facts = await inspect.inspectTypeScriptProject(fs, ROOT)
  assert.equal(facts.isTypeScriptProject, true)
  assert.equal(facts.hasTypeScriptDependency, true)
  assert.equal(facts.installedVersion, '5.9.3')
  assert.equal(facts.declaredVersion, '^5.9.0')
  assert.equal(facts.tsPackageRoot, `${ROOT}/node_modules/typescript`)
  assert.equal(facts.activeConfigPath, `${ROOT}/tsconfig.json`)
  assert.equal(facts.projectCount, 1)
  assert.deepEqual(facts.configProblems, [])
})

test('inspectTypeScriptProject：缺依赖 + 坏 tsconfig 全是可读事实（不抛）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/package.json`]: JSON.stringify({ name: 'fixture' }),
    [`${ROOT}/tsconfig.json`]: '{ "compilerOptions": ',
  })
  const facts = await inspect.inspectTypeScriptProject(fs, ROOT)
  assert.equal(facts.isTypeScriptProject, true)
  assert.equal(facts.hasTypeScriptDependency, false)
  assert.equal(facts.installedVersion, undefined)
  assert.equal(facts.configProblems.length, 1)
  assert.equal(facts.configProblems[0].code, 'tsconfig.invalid-json')
})

test('inspectTypeScriptProject：非 TS 项目 isTypeScriptProject=false（环境检查不误报）', async () => {
  const facts = await inspect.inspectTypeScriptProject(
    probeFsOf({ [`${ROOT}/package.json`]: JSON.stringify({ name: 'pythonish' }) }),
    ROOT,
  )
  assert.equal(facts.isTypeScriptProject, false)
  assert.equal(facts.hasTypeScriptDependency, false)
  assert.deepEqual(facts.configProblems, [])
})

test('locateProjectTypeScript：@typescript/lib 扁平布局（迁移时丢失的候选，回归）', async () => {
  /*
   * 票 06 的适配器迁移把编译器定位从 `locateTypeScript` 挪进 `project/inspect.ts` 时
   * 丢了几个既有候选，导致项目里能跑 `tsc` 的布局被误判「没有编译器」。这里逐条钉住。
   */
  const libRoot = `${ROOT}/node_modules/@typescript/lib`
  const located = await inspect.locateProjectTypeScript(
    probeFsOf({
      [`${libRoot}/lib/tsserver.js`]: '',
      [`${libRoot}/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
    }),
    ROOT,
    {},
  )
  assert.equal(located.packageRoot, libRoot)
  assert.equal(located.source, 'project')
  assert.equal(located.version, '5.9.3')
})

test('locateProjectTypeScript：<sdk>/lib/tsserver.js 设置值规范化回 SDK 根（回归）', async () => {
  const sdk = '/opt/typescript-sdk'
  const located = await inspect.locateProjectTypeScript(
    probeFsOf({
      [`${sdk}/lib/tsserver.js`]: '',
      [`${sdk}/package.json`]: JSON.stringify({ name: 'typescript', version: '5.4.2' }),
    }),
    ROOT,
    { configuredPath: `${sdk}/lib/tsserver.js` },
  )
  assert.equal(located.packageRoot, sdk)
  assert.equal(located.source, 'configured')
  assert.equal(located.version, '5.4.2')
})

test('locateProjectTypeScript：<p>/typescript 目录布局（回归）', async () => {
  const sdkRoot = '/opt/typescript-sdk'
  const located = await inspect.locateProjectTypeScript(
    probeFsOf({
      [`${sdkRoot}/typescript/lib/tsserver.js`]: '',
      [`${sdkRoot}/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.3.3' }),
    }),
    ROOT,
    { configuredPath: sdkRoot },
  )
  assert.equal(located.packageRoot, `${sdkRoot}/typescript`)
  assert.equal(located.source, 'configured')
})

test('locateProjectTypeScript：<toolsRoot>/typescript 平坦工具根（回归）', async () => {
  const toolsRoot = '/home/u/.dsh/dshIDE/language-servers'
  const located = await inspect.locateProjectTypeScript(
    probeFsOf({
      [`${toolsRoot}/typescript/lib/tsserver.js`]: '',
      [`${toolsRoot}/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
    }),
    ROOT,
    { toolsRoots: [toolsRoot] },
  )
  assert.equal(located.packageRoot, `${toolsRoot}/typescript`)
  assert.equal(located.source, 'global')
})

test('locateProjectTypeScript：候选顺序 project > configured > global，同路径去重', async () => {
  const toolsRoot = '/tools'
  const located = await inspect.locateProjectTypeScript(
    probeFsOf({
      [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
      [`${toolsRoot}/typescript/lib/tsserver.js`]: '',
      [`${toolsRoot}/node_modules/typescript/lib/tsserver.js`]: '',
    }),
    ROOT,
    { configuredPath: `${toolsRoot}/typescript`, toolsRoots: [toolsRoot] },
  )
  assert.equal(located.source, 'project', '项目自带优先，不能因为设置了路径就改用别的')
  assert.equal(located.packageRoot, `${ROOT}/node_modules/typescript`)
})

test('locateProjectTypeScript：项目 typescript 优先（monorepo/子包形状）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
    [`${ROOT}/node_modules/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
  })
  const located = await inspect.locateProjectTypeScript(fs, ROOT, {})
  assert.equal(located.source, 'project')
  assert.equal(located.version, '5.9.3')
  assert.equal(inspect.tscScriptOf(located.packageRoot), `${ROOT}/node_modules/typescript/bin/tsc`)
  assert.equal(await inspect.locateProjectTypeScript(probeFsOf({}), ROOT, { toolsRoots: [] }), undefined)
})
