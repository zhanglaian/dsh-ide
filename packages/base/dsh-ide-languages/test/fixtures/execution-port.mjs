/**
 * 测试用最小 ExecutionPort：用 node:child_process 启动真实子进程（仅测试 fixture 使用）。
 *
 * 生产代码（src/host/lsp/**）不 import child_process、不 spawn；引擎只拿到这个对象的
 * `start` / `exec`。`starts` 记录每次 start 的请求与 pid，供“懒启动 / 只启动一次”断言。
 */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export function createChildProcessExecutionPort() {
  const starts = []
  const execs = []

  const port = {
    async exec(request) {
      execs.push(request)
      return await new Promise((resolve) => {
        const startedAt = Date.now()
        const child = spawn(request.command, request.args ?? [], {
          cwd: request.cwd,
          env: { ...process.env, ...(request.env ?? {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const out = []
        const err = []
        child.stdout.on('data', (chunk) => out.push(chunk))
        child.stderr.on('data', (chunk) => err.push(chunk))
        const signal = request.signal
        const onAbort = () => child.kill('SIGKILL')
        if (signal !== undefined) {
          if (signal.aborted) child.kill('SIGKILL')
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        let settled = false
        const finish = (exitCode, exitSignal, extraError) => {
          if (settled) return
          settled = true
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          resolve({
            exitCode,
            ...(exitSignal ? { signal: exitSignal } : {}),
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
            durationMs: Date.now() - startedAt,
            ...(signal?.aborted ? { cancelled: true } : {}),
          })
        }
        child.on('error', (error) => finish(1, undefined, error))
        child.on('close', (code, exitSignal) => finish(code, exitSignal))
      })
    },

    async start(request) {
      const startedAt = Date.now()
      const child = spawn(request.command, request.args ?? [], {
        cwd: request.cwd,
        env: { ...process.env, ...(request.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      starts.push({ request, pid: child.pid, startedAt })
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      const stdoutListeners = new Set()
      const stderrListeners = new Set()
      let stdout = ''
      let stderr = ''
      let settled = false
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      const finish = (exitCode, exitSignal, extraError) => {
        if (settled) return
        settled = true
        const outRest = stdoutDecoder.end()
        const errRest = stderrDecoder.end()
        if (outRest !== '') {
          stdout += outRest
          for (const listener of [...stdoutListeners]) listener(outRest)
        }
        if (errRest !== '') stderr += errRest
        resolveResult({
          exitCode,
          stdout,
          stderr: `${stderr}${extraError === undefined ? '' : `\n${String(extraError)}`}`,
          durationMs: Date.now() - startedAt,
          ...(exitSignal ? { signal: exitSignal } : {}),
        })
      }
      child.stdout.on('data', (chunk) => {
        const text = stdoutDecoder.write(chunk)
        stdout += text
        for (const listener of [...stdoutListeners]) listener(text)
      })
      child.stderr.on('data', (chunk) => {
        const text = stderrDecoder.write(chunk)
        stderr += text
        for (const listener of [...stderrListeners]) listener(text)
      })
      child.on('error', (error) => finish(1, undefined, error))
      child.on('close', (code, exitSignal) => finish(code, exitSignal ?? undefined))
      child.stdin.on('error', () => {})

      return {
        pid: child.pid,
        result,
        write: (data) =>
          new Promise((resolve, reject) => {
            if (child.stdin.destroyed || !child.stdin.writable) {
              reject(new Error('stdin is closed'))
              return
            }
            child.stdin.write(data, (error) => {
              if (error) reject(error)
              else resolve()
            })
          }),
        close: async () => {
          if (!child.stdin.destroyed) child.stdin.end()
        },
        cancel: () => {
          if (child.exitCode === null && child.signalCode === null) {
            // 先 SIGTERM（假 server 会记 exit 日志并退出）；500ms 后仍未退出再 SIGKILL。
            child.kill('SIGTERM')
            const timer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            }, 500)
            timer.unref?.()
          }
        },
        onStdout: (listener) => {
          stdoutListeners.add(listener)
          return () => stdoutListeners.delete(listener)
        },
        onStderr: (listener) => {
          stderrListeners.add(listener)
          return () => stderrListeners.delete(listener)
        },
      }
    },
  }

  return { port, starts, execs }
}
