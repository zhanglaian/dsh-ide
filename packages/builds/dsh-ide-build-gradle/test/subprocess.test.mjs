/**
 * **子进程失败的人话**（票 01）：spawn 被拒（ENOENT）时不能再只剩 `code null`。
 *
 * 背景：机器上没有 Gradle、项目里也没有 wrapper 时，`spawn` 的 `done` 会 reject，
 * 旧实现 `catch { code = null }` 把 cause 丢了，用户只看到
 * `gradle classes exited with code null`。这里钉两件事：
 * 1. `runBuildCommand` 把 reject 的 cause 写进 `err`；
 * 2. 编译失败原因能读出「命令不存在」。
 *
 * ⚠️ 假子进程，不跑真 Gradle。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { runBuildCommand } = await import('../lib/subprocess.js')
const { createGradleBuildTool } = await import('../lib/build-tool.js')

/** 一个 spawn 后 `done` 直接 reject 的假子进程。 */
function rejectingSubprocess(cause, stderrText = '') {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec.argv)
      return {
        done: Promise.reject(cause),
        collected: {
          stdout: { readFrom: () => ({ text: '' }) },
          stderr: { readFrom: () => ({ text: stderrText }) },
        },
        terminate() {},
        async waitForExit() {
          return false
        },
      }
    },
  }
}

/** 构建工具上下文（compile 只用到 root / platform / env / toolchain）。 */
function contextOf() {
  return {
    root: '/w',
    platform: 'linux',
    env: {},
    toolchain: {
      async resolve() {
        return undefined
      },
    },
    signal: new AbortController().signal,
  }
}

test('★ spawn ENOENT：cause 进 err，说得出「command not found」而不是 code null', async () => {
  const cause = Object.assign(new Error('spawn gradle ENOENT'), { code: 'ENOENT' })
  const subprocess = rejectingSubprocess(cause)
  const result = await runBuildCommand(subprocess, ['gradle', 'classes'], { cwd: '/w', platform: 'linux' })
  assert.equal(result.code, null)
  assert.equal(result.timedOut, false)
  assert.match(result.err, /command not found/u)
  assert.match(result.err, /gradle/u)
})

test('spawn 的其它错误：err 里保留原始 cause（不吞成空串）', async () => {
  const cause = new Error('spawn failed: EACCES')
  const result = await runBuildCommand(rejectingSubprocess(cause), ['./gradlew', 'classes'], {
    cwd: '/w',
    platform: 'linux',
  })
  assert.match(result.err, /could not start/u)
  assert.match(result.err, /EACCES/u)
  // 子进程自己写过的 stderr 也要保留（诊断信息不能因为 spawn 失败被丢掉）。
  const withOutput = await runBuildCommand(rejectingSubprocess(cause, 'wrapper script is broken'), ['./gradlew', 'classes'], {
    cwd: '/w',
    platform: 'linux',
  })
  assert.match(withOutput.err, /EACCES/u)
  assert.match(withOutput.err, /wrapper script is broken/u)
})

test('★ compile：命令不存在时 reason 是人话（不是 exited with code null）', async () => {
  const cause = Object.assign(new Error('spawn ./gradlew ENOENT'), { code: 'ENOENT' })
  const tool = createGradleBuildTool({ fs: () => undefined, subprocess: () => rejectingSubprocess(cause) })
  const result = await tool.compile(contextOf(), {
    id: '(root)',
    dir: '',
    name: 'w',
    kind: 'project',
    sourceRoots: [],
    outputDirs: [],
    resourceDirs: [],
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /command not found/u)
  assert.match(result.reason, /gradlew/u)
  assert.doesNotMatch(result.reason, /exited with code null/u)
})
