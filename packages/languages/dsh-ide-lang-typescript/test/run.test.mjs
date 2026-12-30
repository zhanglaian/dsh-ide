/**
 * **`.ts/.tsx` 运行贡献**单测 + 真实编译/运行验收（票 07）。
 *
 * ## 覆盖
 *
 * 1. 锚点材质化：`.ts` 系 → `kind/via = typescript`、`argv` 留空（启动时算）、
 *    `display` 反映实际会用的运行器；`.js` 由 lang-node 的 `node` 锚点负责，本包拒绝；
 * 2. 优先级（票面顺序）：项目 `tsx` → 项目 `ts-node` → 点名文件的 package.json 脚本
 *    → `tsc` 编译到临时目录再 `node`；缺运行器时给**可读失败**（不空 spawn）；
 * 3. 真实验收（离线可复现）：`test/fixtures/simple` + 仓库自带 TypeScript 软链，
 *    `resolveTypeScriptArgv` 编译到系统临时目录后真的 `node` 跑出 `add=5`；
 *    monorepo 夹具验证 `-p <包 tsconfig>` + `--rootDir <workspace>` 的产物路径；
 *    故意带类型错误的夹具验证「编译失败给可读原因、不 spawn」。
 *
 * 测试缝：纯函数（假 fs / 假子进程 / 假 temp io）+ 真实 fs/子进程两层，与生产同一
 * 判据；不 mock 插件的内部状态。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const run = await import('../lib/run.js')
const { nodeProbeFs } = await import('../lib/language-service/definition.js')
const { probeFsOf, copyFixture, realSubprocess, realInput } = await import('./support.mjs')

const ROOT = '/work/app'

/**
 * 假子进程面：记录 argv，返回固定结果。
 * @param {{code?: number|null, out?: string, err?: string}} [result] - 固定退出结果。
 * @returns {object} 假子进程。
 */
function fakeSubprocess(result = {}) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec)
      const code = result.code ?? 0
      return {
        done: Promise.resolve({ exitCode: code }),
        collected: {
          stdout: { readFrom: () => ({ text: result.out ?? '' }) },
          stderr: { readFrom: () => ({ text: result.err ?? '' }) },
        },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 假编译临时目录/文件探测（编译回退的 argv 形状单测用）。 */
function fakeIo(files = ['/tmp/x/src/main.js']) {
  const exists = new Set(files)
  return {
    makeTempDir: async () => '/tmp/x',
    fileExists: async (path) => exists.has(path),
  }
}

/**
 * 造运行依赖。
 * @param {object} fs - ProbeFs。
 * @param {object} [overrides] - subprocess / io / settings / home。
 * @returns {object} TypeScriptRunDeps。
 */
function depsOf(fs, overrides = {}) {
  return {
    fs: () => fs,
    platform: () => 'darwin',
    subprocess: () => overrides.subprocess ?? fakeSubprocess(),
    io: overrides.io ?? fakeIo(),
    home: () => '/home/dev',
    ...(overrides.settings === undefined ? {} : { settings: () => overrides.settings }),
  }
}

test('materialize：`.ts/.tsx` → kinds typescript、argv 留空、display 反映运行器', async () => {
  const withTsx = probeFsOf({ [`${ROOT}/node_modules/.bin/tsx`]: '#!/usr/bin/env node\n' })
  const materialized = await run.materializeTypeScriptAnchor(
    { root: ROOT, file: 'src/main.ts', want: 'typescript', text: '', platform: 'darwin', now: 0 },
    depsOf(withTsx),
  )
  assert.equal(materialized.ok, true)
  assert.equal(materialized.config.kind, 'typescript')
  assert.equal(materialized.config.run.via, 'typescript')
  assert.deepEqual(materialized.config.run.argv, [], 'argv 启动时才算（工具链/项目运行器在启动时才有）')
  assert.equal(materialized.config.run.display, 'tsx src/main.ts')
  assert.deepEqual(materialized.config.anchor, { file: 'src/main.ts', line: 1 })
  assert.equal(materialized.config.name, 'main.ts')

  const noRunner = await run.materializeTypeScriptAnchor(
    { root: ROOT, file: 'src/main.tsx', want: 'typescript', text: '', platform: 'darwin', now: 0 },
    depsOf(probeFsOf({})),
  )
  assert.equal(noRunner.config.run.display, 'tsc → node src/main.tsx')

  const js = await run.materializeTypeScriptAnchor(
    { root: ROOT, file: 'src/index.js', want: 'typescript', text: '', platform: 'darwin', now: 0 },
    depsOf(probeFsOf({})),
  )
  assert.equal(js.ok, false)
  assert.match(js.reason, /does not name a TypeScript source file/u)
})

test('resolveArgv 优先级 ①：项目 tsx（programArgs 追加在文件后）', async () => {
  const fs = probeFsOf({ [`${ROOT}/node_modules/.bin/tsx`]: '' })
  const resolved = await run.resolveTypeScriptArgv(
    realInput({ root: ROOT, file: 'src/main.ts', programArgs: ['--flag', 'x'] }),
    depsOf(fs),
  )
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [`${ROOT}/node_modules/.bin/tsx`, 'src/main.ts', '--flag', 'x'])
  assert.equal(resolved.cwd, '')
})

test('resolveArgv 优先级 ②：项目 ts-node（无 tsx 时）', async () => {
  const fs = probeFsOf({ [`${ROOT}/node_modules/.bin/ts-node`]: '' })
  const resolved = await run.resolveTypeScriptArgv(realInput({ root: ROOT, file: 'src/view.tsx' }), depsOf(fs))
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [`${ROOT}/node_modules/.bin/ts-node`, 'src/view.tsx'])
})

test('resolveArgv 优先级 ③：点名文件的 package.json 脚本走选中包管理器', async () => {
  const fs = probeFsOf({
    [`${ROOT}/package.json`]: JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: { dev: 'tsx src/main.ts' } }),
  })
  const resolved = await run.resolveTypeScriptArgv(
    realInput({ root: ROOT, file: 'src/main.ts', programArgs: ['a'] }),
    depsOf(fs),
  )
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, ['pnpm', 'run', 'dev', '--', 'a'])
  assert.equal(resolved.cwd, '')
})

test('resolveArgv 优先级 ④：项目 tsc 编译到临时目录再 node（argv + 编译命令形状）', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true } }),
    [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
    [`${ROOT}/node_modules/typescript/bin/tsc`]: '#!/usr/bin/env node\n',
    [`${ROOT}/node_modules/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
  })
  const subprocess = fakeSubprocess()
  const resolved = await run.resolveTypeScriptArgv(realInput({ root: ROOT, file: 'src/main.ts' }), depsOf(fs, { subprocess }))
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [process.execPath, '/tmp/x/src/main.js'])
  assert.equal(subprocess.calls.length, 1)
  const compileArgv = subprocess.calls[0].argv
  assert.equal(compileArgv[0], process.execPath)
  assert.equal(compileArgv[1], `${ROOT}/node_modules/typescript/bin/tsc`)
  assert.deepEqual(compileArgv.slice(2, 5), ['-p', `${ROOT}/tsconfig.json`, '--noEmit'])
  assert.equal(compileArgv.includes('--outDir'), true)
  assert.equal(compileArgv[compileArgv.indexOf('--outDir') + 1], '/tmp/x')
  assert.equal(compileArgv[compileArgv.indexOf('--rootDir') + 1], ROOT)
  assert.equal(compileArgv.includes('--pretty'), true)
})

test('resolveArgv：缺运行器（无 tsx/ts-node/脚本/typescript）→ 可读失败，不 spawn', async () => {
  const subprocess = fakeSubprocess()
  const resolved = await run.resolveTypeScriptArgv(
    realInput({ root: ROOT, file: 'src/main.ts' }),
    depsOf(probeFsOf({}), { subprocess, settings: undefined }),
  )
  assert.equal(resolved.ok, false)
  assert.match(resolved.reason, /no TypeScript runner was found/u)
  assert.match(resolved.reason, /tsx/u)
  assert.equal(subprocess.calls.length, 0, '缺运行器不能 spawn 任何东西')
})

test('resolveArgv：编译失败 → 可读原因（含 tsc 输出），不返回 argv', async () => {
  const fs = probeFsOf({
    [`${ROOT}/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true } }),
    [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
    [`${ROOT}/node_modules/typescript/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.3' }),
  })
  const subprocess = fakeSubprocess({
    code: 1,
    out: `src/main.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.`,
  })
  const resolved = await run.resolveTypeScriptArgv(realInput({ root: ROOT, file: 'src/main.ts' }), depsOf(fs, { subprocess }))
  assert.equal(resolved.ok, false)
  assert.match(resolved.reason, /compiling src\/main\.ts with the project TypeScript failed \(exit 1\)/u)
  assert.match(resolved.reason, /error TS2322/u)
})

test('★ 真实验收：simple 夹具 tsc 编译 → node 运行（add=5）', async () => {
  const fixture = await copyFixture('simple')
  try {
    const deps = {
      fs: () => nodeProbeFs(),
      platform: () => process.platform,
      subprocess: () => realSubprocess(),
      home: () => fixture.root,
    }
    const resolved = await run.resolveTypeScriptArgv(realInput({ root: fixture.root, file: 'src/main.ts' }), deps)
    assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.reason)
    assert.equal(resolved.argv[1].startsWith('/'), true, 'argv 是编译产物的绝对路径')
    assert.match(resolved.argv[1], /src\/main\.js$/u)
    const subprocess = realSubprocess()
    const handle = subprocess.spawn({ argv: resolved.argv, cwd: fixture.root, env: process.env, stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 * 1024 }, stderr: { maxBytes: 1024 * 1024 } }, graceMs: 5000 })
    await handle.done
    assert.equal(handle.collected.stdout.readFrom(0).text.trim(), 'add=5')
  } finally {
    await fixture.cleanup()
  }
})

test('★ 真实验收：monorepo 夹具（references）按包 tsconfig 编译 → node 运行（fact=42）', async () => {
  const fixture = await copyFixture('monorepo')
  try {
    const deps = {
      fs: () => nodeProbeFs(),
      platform: () => process.platform,
      subprocess: () => realSubprocess(),
      home: () => fixture.root,
    }
    const resolved = await run.resolveTypeScriptArgv(
      realInput({ root: fixture.root, file: 'packages/app/src/main.ts' }),
      deps,
    )
    assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.reason)
    assert.match(resolved.argv[1], /packages\/app\/src\/main\.js$/u)
    const subprocess = realSubprocess()
    const handle = subprocess.spawn({ argv: resolved.argv, cwd: fixture.root, env: process.env, stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 * 1024 }, stderr: { maxBytes: 1024 * 1024 } }, graceMs: 5000 })
    await handle.done
    assert.equal(handle.collected.stdout.readFrom(0).text.trim(), 'fact=42')
  } finally {
    await fixture.cleanup()
  }
})

test('★ 真实验收：带类型错误的夹具 → 编译失败给可读原因（不返回 argv）', async () => {
  const fixture = await copyFixture('type-error')
  try {
    const deps = {
      fs: () => nodeProbeFs(),
      platform: () => process.platform,
      subprocess: () => realSubprocess(),
      home: () => fixture.root,
    }
    const resolved = await run.resolveTypeScriptArgv(realInput({ root: fixture.root, file: 'src/bad.ts' }), deps)
    assert.equal(resolved.ok, false)
    assert.match(resolved.reason, /error TS\d+/u)
    assert.match(resolved.reason, /src\/bad\.ts/u)
  } finally {
    await fixture.cleanup()
  }
})

test('isTypeScriptSourceFile：只看扩展名（大小写归一）', () => {
  for (const file of ['a.ts', 'b.tsx', 'c.mts', 'd.cts', 'MAIN.TS']) {
    assert.equal(run.isTypeScriptSourceFile(file), true, file)
  }
  for (const file of ['a.js', 'b.jsx', 'c.mjs', 'd.py', 'e.java', 'noext']) {
    assert.equal(run.isTypeScriptSourceFile(file), false, file)
  }
  assert.equal(run.TYPESCRIPT_ANCHOR_WANT, 'typescript')
})
