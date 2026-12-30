/**
 * 语言插件测试的共用夹具（票 07）。
 *
 * - `probeFsOf()`：内存假 fs（`ProbeFs` 形状），供项目模型/运行器/诊断的纯函数单测；
 * - `copyFixture()`：把 `test/fixtures/<name>` 复制到系统临时目录，并把仓库的
 *   `node_modules/typescript` 软链成项目的 TypeScript 依赖 —— 真实 `tsc` / 编译回退
 *   验收因此**离线可复现**（不 npm install、不依赖机器全局 TS）；
 * - `realSubprocess()`：用 `node:child_process` 实现插件的窄子进程面（`spawn` +
 *   collect 输出），供真实编译/运行验收；
 * - `realInput()`：造 `resolveTypeScriptArgv` 的输入（root / 配置 / 工具链）。
 */
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本包 test/ 目录。 */
export const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))

/** 仓库根（`packages/languages/dsh-ide-lang-typescript/test` 上三级）。 */
export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

/** 仓库自带的 TypeScript 包目录（真实 tsc 验收用；离线可复现）。 */
export const REPO_TYPESCRIPT = join(REPO_ROOT, 'node_modules', 'typescript')

/** 夹具目录。 */
export const FIXTURES = join(TEST_DIR, 'fixtures')

/**
 * 内存假 fs：`{ '/abs/path': 'text' }` → 文件集合 + 自动补父目录。
 *
 * @param {Record<string, string>} tree - 文件（绝对路径 → 文本）。
 * @returns {object} `ProbeFs` 形状的探测面。
 */
export function probeFsOf(tree) {
  const files = new Map(Object.entries(tree))
  const dirs = new Set(['/'])
  /**
   * 把路径的每一级父目录都登记进 dirs。
   * @param {string} path - 绝对路径。
   */
  const addParents = (path) => {
    const parts = path.split('/').filter((part) => part !== '')
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(`/${parts.slice(0, index).join('/')}`)
    }
  }
  for (const path of files.keys()) addParents(path)
  return {
    files,
    dirs,
    async exists(path) {
      return files.has(path) || dirs.has(path)
    },
    async readText(path) {
      return files.get(path)
    },
    async stat(path) {
      if (files.has(path)) return { type: 'file' }
      if (dirs.has(path)) return { type: 'directory' }
      return undefined
    },
  }
}

/**
 * 把夹具复制到系统临时目录，并把仓库的 TypeScript 软链进 `node_modules`。
 *
 * @param {string} name - `test/fixtures/<name>`。
 * @returns {Promise<{root: string, cleanup: () => Promise<void>}>} 临时工作区。
 */
export async function copyFixture(name) {
  const directory = await mkdtemp(join(tmpdir(), `dsh-ts-fixture-${name}-`))
  const root = join(directory, 'project')
  await cp(join(FIXTURES, name), root, { recursive: true })
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await symlink(REPO_TYPESCRIPT, join(root, 'node_modules', 'typescript'), 'dir')
  return {
    root,
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true })
    },
  }
}

/**
 * 用 `node:child_process` 实现插件的窄子进程面（真实 spawn + 收集输出）。
 *
 * @returns {object} `TypeScriptSubprocess` 形状。
 */
export function realSubprocess() {
  return {
    spawn(spec) {
      const [command, ...args] = spec.argv
      let out = ''
      let err = ''
      const child = spawn(command, args, {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
      child.stderr.on('data', (chunk) => {
        err += chunk
      })
      const done = new Promise((resolve) => {
        child.on('close', (code) => resolve({ exitCode: code }))
        child.on('error', () => resolve({ exitCode: null }))
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: out }) },
          stderr: { readFrom: () => ({ text: err }) },
        },
        terminate() {
          child.kill('SIGTERM')
        },
        async waitForExit() {
          await done
          return true
        },
      }
    },
  }
}

/**
 * 造 `resolveTypeScriptArgv` 的输入。
 *
 * @param {object} options - root / file / programArgs / runtime 覆盖。
 * @returns {object} `RunArgvInput` 形状。
 */
export function realInput(options) {
  const { root, file, programArgs = [], runtime = process.execPath, cwd = '' } = options
  return {
    root,
    config: {
      id: 'cfg_test',
      name: file,
      kind: 'typescript',
      origin: 'gutter',
      anchor: { file, line: 1 },
      cwd,
      run: { via: 'typescript', argv: [], display: '' },
      programArgs,
      vmArgs: [],
      env: {},
      maxInstances: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    toolchain: { runtime, env: hostEnv() },
    platform: process.platform,
  }
}

/**
 * 宿主 env 投影（`string | undefined` → `string`）。
 * @returns {Record<string, string>} env。
 */
export function hostEnv() {
  /** @type {Record<string, string>} */
  const out = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out[key] = value
  }
  return out
}
