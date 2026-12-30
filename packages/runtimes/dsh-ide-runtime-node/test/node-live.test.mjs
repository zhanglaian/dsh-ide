// Node 真实验收（票 12；0.8 Tax-02 起包名 runtime-node）：真实 node 运行时 + 真实子进程 + 真实夹具。
// 找不到 node 时显式 SKIP；环境满足时必须真的解析、探测版本并跑出输出。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createNodeToolchain } from '../lib/toolchain.js'
import { inspectNodeProject } from '../lib/project.js'
import { createNodeRunDomain, materializeNodeAnchor } from '../lib/run.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const FIXTURE = path.join(ROOT, '.fixtures/node-app')
const NODE = ['/usr/bin/node', '/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath].find((item) => existsSync(item))

/** 真 fs 适配器。 */
const realFs = {
  async resolve(target, options = {}) {
    if (target.startsWith('/')) return target
    return path.resolve(options.cwd ?? ROOT, target)
  },
  async stat(target) {
    try {
      const info = await stat(target)
      return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: info.size }
    } catch {
      return undefined
    }
  },
  readText: (target) => readFile(target, 'utf8'),
  async listDir(target) {
    return (await readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name }))
  },
}

const run = async (argv, options) => {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: options.cwd, encoding: 'utf8', timeout: 10_000 })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

test('Node 真实验收：真实运行时 + 夹具项目 + 真实运行', { skip: NODE === undefined ? '本机没有 node' : false }, async () => {
  const facts = await inspectNodeProject(realFs, FIXTURE)
  assert.equal(facts.hasPackageJson, true)
  assert.equal(facts.enginesNode, '>=20')
  assert.equal(facts.packageManager, 'npm')

  const spec = createNodeToolchain({ fs: () => realFs, run })
  const resolved = await spec.resolve({
    root: FIXTURE,
    platform: process.platform,
    projectToolchain: {},
    settings: { path: NODE },
  })
  assert.equal(resolved.path, NODE)
  const version = await spec.probeVersion(NODE)
  assert.match(version ?? '', /^\d+\.\d+\.\d+/u)

  const materialized = materializeNodeAnchor({ root: FIXTURE, file: 'src/index.js', want: 'node', text: '', platform: process.platform, now: 0 })
  assert.equal(materialized.ok, true)
  const argv = await createNodeRunDomain().runTypes[0].resolveArgv({
    root: FIXTURE,
    config: materialized.config,
    toolchain: { runtime: NODE },
    platform: process.platform,
  })
  assert.equal(argv.ok, true)
  const output = spawnSync(argv.argv[0], argv.argv.slice(1), { cwd: FIXTURE, encoding: 'utf8' })
  assert.equal(output.status, 0)
  assert.match(output.stdout, /node-shop hello/u)
})
