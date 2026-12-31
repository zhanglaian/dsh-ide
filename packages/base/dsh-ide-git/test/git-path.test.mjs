/**
 * Git 路径设置与 GitRunner 失败重试的回归测试。
 *
 * 这两件事是同一个用户问题的两端：
 * - 装了 Git 之后不能再被第一次失败的 Promise 永久拦住（runner 清缓存重试）；
 * - 用户也可以在 IDE 配置里手动指定路径，保存后立即交给 runner、跨重启保留。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`（先构建 lib/）。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Config } from '../lib/config.js'
import { GitRunner } from '../lib/runner.js'
import { GitService } from '../lib/service.js'

/** 等一拍，让 `ctx.inject` 回调里的异步 open 跑完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

/**
 * 按域隔离的内存 storageDomain 替身。
 * @returns 具有 `open` 的设施；同一个域对象打开多次会看到同一份数据。
 */
function domainAwareStorage() {
  const domains = new Map()
  return {
    open(domain) {
      if (!domains.has(domain)) domains.set(domain, new Map())
      const tables = domains.get(domain)
      return Promise.resolve({
        table: (name) => {
          if (!tables.has(name)) tables.set(name, new Map())
          const cells = tables.get(name)
          return {
            get: (key) => cells.get(key),
            put: (key, value) => {
              cells.set(key, value)
              return Promise.resolve()
            },
            delete: (key) => Promise.resolve(cells.delete(key)),
          }
        },
        close: () => Promise.resolve(),
      })
    },
  }
}

/**
 * 造一个只提供构造期依赖的 GitService。
 * @param storageDomain - 可选的存储替身。
 * @returns 服务实例。
 */
function makeService(storageDomain) {
  const ctx = new Context()
  ctx.provide('subprocess', {
    resolveExecutable: async (command) => command,
    spawn: () => {
      throw new Error('spawn is not used in these tests')
    },
  })
  if (storageDomain !== undefined) ctx.provide('storageDomain', storageDomain)
  return new GitService(ctx, Config({ logLevel: 'silent' }))
}

test('GitRunner：首次解析失败不会被永久缓存；再次调用会重新找（并探测常见安装位置）', async () => {
  let lookups = 0
  let unlocked = false
  const runner = new GitRunner({
    subprocess: {
      resolveExecutable: async (command) => {
        lookups += 1
        if (!unlocked) throw new Error('command "git" was not found on PATH')
        return command
      },
    },
  })

  await assert.rejects(runner.resolve(), /not found on PATH/)
  assert.ok(lookups > 1, 'PATH 解析失败后还会探测常见安装位置')

  lookups = 0
  unlocked = true
  assert.equal(await runner.resolve(), 'git', '装好 Git 后再次调用应重新解析并成功')
  assert.equal(lookups, 1)
  assert.equal(await runner.resolve(), 'git')
  assert.equal(lookups, 1, '成功的结果仍然缓存，后续调用不重复查找')
})

test('GitRunner：PATH 里没有 git 但常见安装位置有 → 直接兜底找到（无需重启 DSH）', async () => {
  const seen = []
  const runner = new GitRunner({
    subprocess: {
      resolveExecutable: async (command) => {
        seen.push(command)
        if (command === 'git') throw new Error('command "git" was not found on PATH')
        return command
      },
    },
  })

  const resolved = await runner.resolve()
  assert.notEqual(resolved, 'git')
  assert.equal(seen[0], 'git')
  assert.ok(seen.length >= 2, '至少探测了一个常见安装位置')
})

test('GitRunner：手动路径立即生效；可填可执行文件，也可填安装目录（cmd/git、bin/git）', async () => {
  const seen = []
  const runner = new GitRunner({
    subprocess: {
      resolveExecutable: async (command) => {
        seen.push(command)
        if (command === '/custom/git') return command
        throw new Error('not found')
      },
    },
  })

  runner.setConfiguredPath('  /custom/git  ')
  assert.equal(await runner.resolve(), '/custom/git')
  assert.deepEqual(seen, ['/custom/git'])

  const dir = '/custom/GitInstall'
  const expected = process.platform === 'win32' ? join(dir, 'cmd', 'git.exe') : join(dir, 'bin', 'git')
  const directoryRunner = new GitRunner({
    subprocess: {
      resolveExecutable: async (command) => {
        if (command === expected) return command
        throw new Error('not found')
      },
    },
  })
  directoryRunner.setConfiguredPath(dir)
  assert.equal(await directoryRunner.resolve(), expected)

  // 清掉手动路径后回到自动查找。
  runner.setConfiguredPath(undefined)
  seen.length = 0
  await assert.rejects(runner.resolve(), /not found/)
  assert.equal(seen[0], 'git')
})

test('GitRunner：手动路径无效时给出明确错误（不悄悄回退到 PATH）', async () => {
  const runner = new GitRunner({
    subprocess: {
      resolveExecutable: async () => {
        throw new Error('is not an executable file')
      },
    },
  })
  runner.setConfiguredPath('/does/not/exist')
  await assert.rejects(runner.resolve(), /Configured Git path is not usable: \/does\/not\/exist/)
})

test('GitService：手动路径 trim / 重置，并立即交给 runner；不需要重启 DSH', async () => {
  const service = makeService()
  assert.deepEqual(service.gitPathSettings(), { path: '', persistent: false })
  assert.equal(await service.runner.resolve(), 'git')

  assert.deepEqual(
    await service.saveGitPathSettings({ path: '  C:\\Program Files\\Git\\cmd\\git.exe  ' }),
    { path: 'C:\\Program Files\\Git\\cmd\\git.exe', persistent: false },
  )
  assert.equal(
    await service.runner.resolve(),
    'C:\\Program Files\\Git\\cmd\\git.exe',
    '保存后 runner 立刻改用新路径（旧缓存被清掉）',
  )

  assert.deepEqual(await service.saveGitPathSettings({ path: '   ' }), { path: '', persistent: false })
  assert.equal(await service.runner.resolve(), 'git', '空串等于恢复自动查找')
  await service.saveGitPathSettings({ path: '/some/git' })
  assert.deepEqual(await service.saveGitPathSettings({ reset: true }), { path: '', persistent: false })
})

test('GitService：手动路径独立落盘，重启后仍在；reset 后清掉', async () => {
  const storage = domainAwareStorage()
  const first = makeService(storage)
  await settle()
  assert.equal(first.gitPathSettings().persistent, true)
  await first.saveGitPathSettings({ path: '/saved/git' })

  const second = makeService(storage)
  await settle()
  assert.deepEqual(second.gitPathSettings(), { path: '/saved/git', persistent: true })
  assert.equal(await second.runner.resolve(), '/saved/git', '重启后读取到的路径也要交给 runner')

  await second.saveGitPathSettings({ reset: true })
  const third = makeService(storage)
  await settle()
  assert.deepEqual(third.gitPathSettings(), { path: '', persistent: true })
})
