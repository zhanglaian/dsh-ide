/**
 * **旧运行配置自愈**（`launch/stale-launch.ts`，ADR-0012 真机回归）。
 *
 * 现场：ADR-0012 之前创建的 `via:'java'` 配置落盘在「没有 pom.xml、只有
 * demo.java」的工作区里。点运行 → dev loop 报
 * `Dev mode needs a build tool for this workspace …`；同一个文件从 gutter 重新
 * 点一次却会得到 `via:'source'`（`java demo.java`）并正常跑起来。
 *
 * 验：
 * 1. 没有构建工具（也**没有**构建文件）时，旧 `via:'java'` 配置按锚点重新材质化
 *    成 `via:'source'`，并落盘；用户自己的字段（名字 / vmArgs / cwd…）保留；
 * 2. 工作区根**有** pom.xml / build.gradle 时不自愈（让用户装构建工具，不静默降级）；
 * 3. 用户显式勾了兜底模式、没有锚点、重新材质化失败 / 仍是 dev 形状时都不动；
 * 4. gutter 路径已经算好材质化结果时不再读文件、不再材质化第二次；
 * 5. 落盘失败只记 warn，这一次仍按修好的形状启动。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { repairStaleLaunch } = await import('../lib/launch/stale-launch.js')

/**
 * 造一条落盘的 Java 运行配置。
 *
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} `LaunchConfig`。
 */
function staleConfig(overrides = {}) {
  return {
    id: 'cfg_stale',
    name: 'demo',
    kind: 'java-application',
    origin: 'gutter',
    anchor: { file: 'demo.java', mainClass: 'demo', line: 2 },
    cwd: '',
    run: { via: 'java', argv: [], display: 'java -cp <classpath> demo' },
    programArgs: [],
    vmArgs: ['-Xmx1g'],
    env: { FOO: 'bar' },
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: '2026-11-18T12:16:26.681Z',
    updatedAt: '2026-11-18T12:16:26.684Z',
    ...overrides,
  }
}

/**
 * 今天的锚点材质化会给的配置（单文件直跑）。
 *
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} `LaunchConfig`。
 */
function sourceConfig(overrides = {}) {
  return staleConfig({
    run: { via: 'source', argv: [], display: 'java demo.java' },
    vmArgs: [],
    env: {},
    ...overrides,
  })
}

/**
 * 造注入事实 + 调用记录。
 *
 * @param {object} [options] - `hasBuildFile` / `text` / `materialize` / `saveError`。
 * @returns `{deps, calls}`。
 */
function harness(options = {}) {
  const calls = { read: 0, materialize: 0, save: [], logs: [] }
  const deps = {
    viaMode: (via) => (via === 'java' ? 'dev' : via === 'source' ? 'spawn' : undefined),
    hasBuildFile: async () => options.hasBuildFile ?? false,
    readSource: async () => {
      calls.read += 1
      return options.text ?? 'public class demo { public static void main(String[] a) {} }'
    },
    materialize: async () => {
      calls.materialize += 1
      return options.materialize ?? { ok: true, config: sourceConfig() }
    },
    save: async (config) => {
      calls.save.push(config)
      if (options.saveError !== undefined) throw options.saveError
    },
    log: (level, message) => calls.logs.push({ level, message }),
  }
  return { deps, calls }
}

test('没有构建工具：旧 via:java 配置按锚点修成单文件直跑并落盘', async () => {
  const { deps, calls } = harness()
  const config = staleConfig()

  const healed = await repairStaleLaunch(config, deps)

  assert.equal(healed.run.via, 'source')
  assert.equal(healed.run.display, 'java demo.java')
  assert.equal(healed.id, 'cfg_stale', 'id 不能变')
  assert.equal(healed.name, 'demo', '用户起的名字不能变')
  assert.deepEqual(healed.vmArgs, ['-Xmx1g'], '用户填的参数不能丢')
  assert.deepEqual(healed.env, { FOO: 'bar' })
  assert.deepEqual(healed.anchor, { file: 'demo.java', mainClass: 'demo', line: 2 })
  assert.equal(calls.read, 1)
  assert.equal(calls.materialize, 1)
  assert.equal(calls.save.length, 1)
  assert.equal(calls.save[0].run.via, 'source')
  assert.ok(
    calls.logs.some((line) => line.level === 'info' && /repaired stale launch configuration/u.test(line.message)),
    '修复要留一条 info 日志',
  )
})

test('工作区根有已知构建文件：不自愈（不静默按单文件跑）', async () => {
  const { deps, calls } = harness({ hasBuildFile: true })
  const config = staleConfig()

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config, '原样返回')
  assert.equal(calls.read, 0)
  assert.equal(calls.materialize, 0)
  assert.equal(calls.save.length, 0)
})

test('执行策略本来就不需要构建工具：一个字节都不改', async () => {
  const { deps, calls } = harness()
  const config = sourceConfig()

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config)
  assert.deepEqual(calls, { read: 0, materialize: 0, save: [], logs: [] })
})

test('显式兜底模式（构建工具 run 目标）不归自愈管', async () => {
  const { deps, calls } = harness()
  const config = staleConfig({ fallback: true })

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config)
  assert.equal(calls.materialize, 0)
})

test('没有锚点文件（对话框 / 迁移来的配置）：不自愈', async () => {
  const { deps, calls } = harness()
  const config = staleConfig({ origin: 'dialog', anchor: undefined })

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config)
  assert.equal(calls.read, 0)
})

test('读不到源码：保持原配置，交给启动链报自己的原因', async () => {
  const { deps } = harness()
  deps.readSource = async () => undefined
  const config = staleConfig()

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config)
})

test('重新材质化失败（例如 Spring Boot 无构建体系）：记 info、原样返回', async () => {
  const { deps, calls } = harness({
    materialize: { ok: false, reason: 'a Spring Boot application needs build-system support' },
  })
  const config = staleConfig({ kind: 'spring-boot' })

  const result = await repairStaleLaunch(config, deps)

  assert.equal(result, config)
  assert.equal(calls.save.length, 0)
  assert.ok(
    calls.logs.some((line) => line.level === 'info' && /repair skipped/u.test(line.message)),
    '跳过原因要进日志',
  )
})

test('重新材质化后仍是 dev 形状（工作区有构建工具认领）：不自愈', async () => {
  const { deps, calls } = harness({
    materialize: {
      ok: true,
      config: staleConfig({ run: { via: 'java', argv: [], display: 'java -cp <classpath> demo' } }),
    },
  })

  const result = await repairStaleLaunch(staleConfig(), deps)

  assert.equal(result.run.via, 'java')
  assert.equal(calls.save.length, 0)
})

test('gutter 路径已经算好材质化结果：不再读文件、不再材质化', async () => {
  const { deps, calls } = harness()
  const fresh = { ok: true, config: sourceConfig() }

  const healed = await repairStaleLaunch(staleConfig(), deps, fresh)

  assert.equal(healed.run.via, 'source')
  assert.equal(calls.read, 0)
  assert.equal(calls.materialize, 0)
  assert.equal(calls.save.length, 1)
})

test('落盘失败只记 warn：这一次仍按修好的形状启动', async () => {
  const { deps, calls } = harness({ saveError: new Error('disk is full') })

  const healed = await repairStaleLaunch(staleConfig(), deps)

  assert.equal(healed.run.via, 'source')
  assert.ok(
    calls.logs.some((line) => line.level === 'warn' && /could not be saved/u.test(line.message)),
    '落盘失败要进 warn',
  )
})

// ───────────── 宿主接线：`RunsService.repairStaleLaunchConfig` 注入的事实 ─────────────

/**
 * 内存 fs（只实现自愈用到的四个动作）。
 *
 * @param {Record<string, string>} files - 绝对路径 → 文本。
 * @returns {object} `FsLike` 形状。
 */
function memoryFs(files) {
  return {
    async resolve(relative, options = {}) {
      return relative.startsWith('/') ? relative : `${options.cwd ?? '/'}/${relative}`
    },
    async stat(target) {
      return target in files ? { type: 'file' } : undefined
    },
    async readText(target) {
      return files[target]
    },
    async listDir() {
      return []
    },
  }
}

/**
 * 造一个有 `repairStaleLaunchConfig` 的假 RunsService（只注入它用到的事实）。
 *
 * @param {object} [options] - `files` / `build` / `fresh`。
 * @returns `{service, calls}`。
 */
async function serviceHarness(options = {}) {
  const { RunsService } = await import('../lib/service.js')
  const calls = { materialize: [], save: [], logs: [] }
  const files = {
    '/work/test/demo.java': 'public class demo { public static void main(String[] a) {} }',
    ...(options.files ?? {}),
  }
  const service = {
    ctx: { fs: memoryFs(files) },
    log: {
      info: (message) => calls.logs.push({ level: 'info', message }),
      warn: (message) => calls.logs.push({ level: 'warn', message }),
    },
    domain: {
      via: (via) => (via === 'java' ? { id: 'java', mode: 'dev' } : via === 'source' ? { id: 'source', mode: 'spawn' } : undefined),
      anchorProviderForFile: () => ({ want: 'java', matches: () => true }),
      materialize: async (_anchor, input) => {
        calls.materialize.push(input)
        return options.fresh ?? { ok: true, config: sourceConfig() }
      },
    },
    resolveBuildPortFor: async () => options.build,
    launch: {
      save: async (root, config) => {
        calls.save.push({ root, config })
      },
    },
    workspaceFileExists: RunsService.prototype.workspaceFileExists,
    hasKnownBuildFile: RunsService.prototype.hasKnownBuildFile,
    probeFs: RunsService.prototype.probeFs,
    repairStaleLaunchConfig: RunsService.prototype.repairStaleLaunchConfig,
  }
  return { service, calls }
}

test('宿主接线：没有构建文件时按锚点材质化（无构建端口）并落盘', async () => {
  const { service, calls } = await serviceHarness()

  const healed = await service.repairStaleLaunchConfig('/work/test', staleConfig())

  assert.equal(healed.run.via, 'source')
  assert.equal(calls.materialize.length, 1)
  assert.equal(calls.materialize[0].file, 'demo.java')
  assert.equal(calls.materialize[0].want, 'java')
  assert.equal(calls.materialize[0].mainClass, 'demo')
  assert.equal(calls.materialize[0].build, undefined, '没有构建工具时省略构建端口')
  assert.match(calls.materialize[0].text, /class demo/u, '材质化用的是磁盘文本')
  assert.equal(calls.save.length, 1)
  assert.equal(calls.save[0].root, '/work/test')
  assert.equal(calls.save[0].config.run.via, 'source')
})

test('宿主接线：工作区根有 pom.xml 时不材质化（不静默按单文件跑）', async () => {
  const { service, calls } = await serviceHarness({ files: { '/work/test/pom.xml': '<project/>' } })

  const result = await service.repairStaleLaunchConfig('/work/test', staleConfig())

  assert.equal(result.run.via, 'java')
  assert.equal(calls.materialize.length, 0)
  assert.equal(calls.save.length, 0)
})

test('宿主接线：有构建工具认领（即使是自定义插件）时把端口交给材质化，形状不变', async () => {
  const devPort = {
    projectModel: async () => ({ units: [], warnings: [] }),
    unitForFile: async () => undefined,
    classpath: async () => ({ entries: [], warnings: [] }),
    compile: async () => ({ ok: true, ms: 0 }),
  }
  const { service, calls } = await serviceHarness({
    build: { id: 'custom', port: devPort },
    fresh: { ok: true, config: staleConfig({ run: { via: 'java', argv: [], display: 'java -cp <classpath> demo' } }) },
  })

  const result = await service.repairStaleLaunchConfig('/work/test', staleConfig())

  assert.equal(result.run.via, 'java')
  assert.equal(calls.materialize[0].build, devPort, '构建端口必须按当前工作区解析后交给插件')
  assert.equal(calls.save.length, 0)
})
