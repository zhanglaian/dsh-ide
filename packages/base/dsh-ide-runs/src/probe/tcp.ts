/**
 * TCP 连接探测 —— 判断"某个端口上有人监听"。
 *
 * ★★ 为什么不能复用阶段 4 的 `probeGroupPorts()`：
 *
 * 阶段 4 的端口反查是"**我们这条 run 的进程组**监听了哪些端口"，
 * 对 Spring Boot 那类"自己开 socket"的进程是对的。
 * 但 `docker compose up` **不是**：真正监听宿主机端口的是 Docker 虚拟机的
 * 端口转发器（这台机器上是 colima，转发进程是个 `ssh`，pid 与我们无关）。
 *
 * 实测证据（`.fixtures/boot-shop/docker-compose.yml` 的 redis，映射 16379）：
 * ```
 * lsof -nP -iTCP:16379 -sTCP:LISTEN
 *   → ssh 71437 zhian 17u IPv4 ... TCP *:16379 (LISTEN)   ← 别人的进程
 * lsof -nP -iTCP -sTCP:LISTEN -a -g <我们的组长 pid>
 *   → (空)                                                ← 按进程组一条都查不到
 * ```
 *
 * 所以中间件就绪只能**直接连一下**。这也正是 §7.4 说的"用端口探测"，
 * 而且它有个额外好处：**不关心是谁在监听** —— 用户手动起的中间件、
 * 上一次忘了关的容器，只要端口通就算就绪。
 *
 * ⚠️ 这里用 `nc -z` 而不是 `node:net`：设计规则 #17 只允许
 * `ctx.subprocess` / `ctx.fs` / `ctx.storageDomain` 三条通路。
 */
import type { Context } from '@deepseek-ai/cordis'

/** 一次探测的超时（`nc -G` 是连接超时，单位秒）。 */
const CONNECT_TIMEOUT_S = 1

/**
 * 探测一个 TCP 端口有没有人监听。
 *
 * `nc -z` 是"只连接、不发数据"，成功退出码 0、失败非 0 —— 正好当布尔用。
 * @param ctx - 带 subprocess 的上下文。
 * @param port - 端口号。
 * @param signal - 取消信号。
 * @returns 通就是 true。
 */
export async function probeTcp(ctx: Context, port: number, signal?: AbortSignal): Promise<boolean> {
  const handle = ctx.subprocess.spawn({
    argv: ['nc', '-z', '-G', String(CONNECT_TIMEOUT_S), '127.0.0.1', String(port)],
    cwd: '/',
    stdio: {
      stdin: 'ignore',
      // nc 失败时会往 stderr 写一句 "Connection refused"，这里不需要，但也不能用
      // 'inherit'（会打到宿主终端上）
      stdout: { maxBytes: 4096 },
      stderr: { maxBytes: 4096 },
    },
    graceMs: 2000,
    ...(signal === undefined ? {} : { signal }),
  })
  const outcome = await handle.done.catch(() => undefined)
  return outcome?.exitCode === 0
}

/**
 * 等到某个端口通，或者超时。
 *
 * @param ctx - 带 subprocess 的上下文。
 * @param port - 端口号。
 * @param options - 超时与轮询间隔。
 * @returns 在超时前通了吗。
 */
export async function waitForTcp(
  ctx: Context,
  port: number,
  options: { readonly timeoutMs: number; readonly intervalMs: number; readonly signal?: AbortSignal },
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    if (options.signal?.aborted === true) return false
    if (await probeTcp(ctx, port, options.signal)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs))
  }
}
