/**
 * 阶段 6：把「运行」面板的能力注册成 Agent 工具。
 *
 * ## 为什么要有这一层
 *
 * §8.4 说的就是这个：**VSCode 的 Git 面板和运行配置对 Agent 不可用。**
 * 人在面板上点「启动选中项」能起一整套微服务，Agent 却只能靠猜命令。
 * 把同一批能力注册成工具，人和 Agent 就共用同一个工作台了 ——
 * Agent 起的服务**会出现在人看的那块面板上**（同一个 `RunRegistry`），
 * 人也能接着手动停掉它。这是这套东西相对 VSCode 的**独特增量**。
 *
 * ## 工具直接调服务的公开方法
 *
 * 没有另写一套"给 Agent 用的"逻辑 —— 那必然会和面板的行为分叉
 * （面板会做校验、会排队、会记历史，Agent 那套迟早漏掉其中一样）。
 * 这里只是把工作区根换成 Agent 会话的 cwd（见 `scope.ts`），
 * 剩下的全部复用 `RunsService`。
 */
import { defineTool, type ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import type { RunsService } from '../service.js'
import type { DevAttachResult, RunRecord, StartRunRequest } from '../contract.js'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import {
  startPreflightApplies,
  startToolchainPreflight,
  toolchainNextSteps,
  type StartPreflightResult,
  type ToolchainToolsService,
} from './toolchain.js'
import { messageOf } from './agent-util.js'

/**
 * 一条 run 在工具返回值里的形状。
 *
 * ★ **必须是一个真类型**。之前 `slim()` 返回 `Record<string, unknown>`，
 * render 里再 `as unknown as RunRecord[]` 硬转 —— 类型检查器被堵住了，
 * 运行时字段名对不上（`runId` vs `id`），模型看到的是 `undefined probe-scripts`。
 * 实测踩到两次（`run_start` 一次、`run_list` 一次），所以这里让两边共用同一个类型：
 * **读错字段名直接编译不过**。
 */
interface SlimRun {
  runId: string
  label: string
  status: string
  kind: string
  module: string
  cwd: string
  /** ★ 已经确认的端口号（不是 `RunPort` 对象）。 */
  ports: number[]
  expectedPort?: number
  pid?: number
  queuePosition?: number
  waitingFor?: string[]
  note?: string
  failure?: string
  exitCode?: number
  logSpillPath?: string
}

/** 把一条 run 压成模型看得懂的形状（去掉一堆 undefined 字段）。 */
function slim(run: RunRecord): SlimRun {
  const out: SlimRun = {
    runId: run.id,
    label: run.label,
    status: run.status,
    kind: run.kind,
    module: run.module,
    cwd: run.cwd,
    ports: run.ports.map((p) => p.port),
  }
  if (run.expectedPort !== undefined) out['expectedPort'] = run.expectedPort
  if (run.pid !== undefined) out['pid'] = run.pid
  if (run.queuePosition !== undefined) out['queuePosition'] = run.queuePosition
  if (run.waitingFor !== undefined && run.waitingFor.length > 0) out['waitingFor'] = [...run.waitingFor]
  if (run.note !== undefined) out['note'] = run.note
  if (run.failure !== undefined) out['failure'] = run.failure
  if (run.exitCode !== undefined && run.exitCode !== null) out['exitCode'] = run.exitCode
  if (run.logSpillPath !== undefined) out['logSpillPath'] = run.logSpillPath
  return out
}

/** 状态的中文说法（和面板上一致）。 */
const STATUS_TEXT: Record<string, string> = {
  queued: 'queued',
  starting: 'starting',
  running: 'running',
  stopping: 'stopping',
  stopped: 'stopped',
  failed: 'failed',
}

/**
 * 一段失败文本看起来是不是工具链问题（mvn / gradle / java / ENOENT / toolchain）。
 * 只在失败时用于追加可操作提示，不参与启动前拦截，所以宁可少判也不要误报。
 */
function looksToolchainFailure(reason: string | undefined): boolean {
  if (reason === undefined) return false
  return /(?:\bmvn(?:w)?\b|\bgradle(?:w)?\b|\bjava(?:c)?\b|\bjdk\b|JAVA_HOME|\bENOENT\b|toolchain|\bpython(?:3)?\b|\bnode\b|\bnpm\b|\bpnpm\b|\byarn\b|\bdocker\b)/iu.test(
    reason,
  )
}

interface StartPreflightContext {
  service: RunsService
  scope: Awaited<ReturnType<typeof agentScope>>
  kind: string
  argv: readonly string[]
}

/**
 * 读工作区工具链视图并跑纯预检。任何读取失败都按"无法安全判断"处理（不拦），
 * 让启动照常执行。
 */
async function preflightForStart(input: StartPreflightContext): Promise<StartPreflightResult> {
  const probe = { kind: input.kind, argv: input.argv }
  if (!startPreflightApplies(probe)) return { blocked: false }
  const candidate = input.service as unknown as Partial<ToolchainToolsService>
  if (typeof candidate.launchToolchains !== 'function') return { blocked: false }
  try {
    const view = await candidate.launchToolchains(input.scope)
    return startToolchainPreflight({ kind: input.kind, argv: input.argv }, view)
  } catch {
    return { blocked: false }
  }
}

/**
 * `run_list` 的正文：**必须把 runId 列出来**。
 *
 * ★ 只报一句"5 条 run：1 个运行中"是**没用的** —— 模型下一步要调
 * `run_logs` / `run_stop`，而它需要的是 id。实测（真的让 Agent 跑了一遍）
 * 模型拿不到 id 时会去 `glob` / `grep` 满世界找，几十次调用全浪费掉。
 * 工具的输出是**给模型看的**，不是给人看的摘要。
 */
function listText(runs: readonly SlimRun[]): string {
  if (runs.length === 0) return 'No runs right now. Use run_config_list to see the workspace\'s run configurations.'
  const lines = runs.map((run) => {
    const bits = [`${run.runId}  ${run.label}  ${STATUS_TEXT[run.status] ?? run.status}`]
    if (run.ports.length > 0) bits.push(`:${run.ports.join(',')}`)
    else if (run.expectedPort !== undefined) bits.push(`expected :${String(run.expectedPort)}`)
    if (run.queuePosition !== undefined) bits.push(`queued #${String(run.queuePosition)}`)
    if (run.waitingFor !== undefined && run.waitingFor.length > 0) bits.push(`waiting for ${run.waitingFor.join(', ')}`)
    if (run.note !== undefined) bits.push(`ⓘ ${run.note}`)
    if (run.failure !== undefined) bits.push(`failed: ${run.failure}`)
    return bits.join('  ')
  })
  const counts = new Map<string, number>()
  for (const run of runs) counts.set(run.status, (counts.get(run.status) ?? 0) + 1)
  const head = [...counts].map(([status, n]) => `${String(n)} ${STATUS_TEXT[status] ?? status}`).join('、')
  return `${String(runs.length)} runs (${head}):\n${lines.join('\n')}`
}

/**
 * 注册全部 run 工具。
 *
 * @param ctx - 插件上下文。
 * @param service - 已经挂上的 `RunsService`（复用它的 registry，不新建）。
 */
export function registerRunTools(ctx: Context, service: RunsService): void {
  const tools: ToolRuntime = ctx.tools

  tools.register(
    defineTool({
      name: 'run_list',
      description:
        'List every run (running and finished history) with its status, ports, and queue position.' +
        'Use this to find out whether a service is up and on which port — do not guess.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            runs: { type: 'array', required: true, items: { type: 'json' } },
          },
        },
        render: (_args, value) => textBlock(listText(value.runs as unknown as SlimRun[])),
      },
      // 只读：模型可以并行发几个查询，不必一个一个排队
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const runs = await service.list(await agentScope(exec, ctx))
        return { runs: runs.map((run) => slim(run) as unknown as JsonValue) }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_start',
      description:
        'Start one service and return its runId immediately (it does not wait for the process to come up).' +
        'Call run_config_list first: it lists the workspace run configurations with their id, kind, argv and cwd.' +
        'Preferred: pass configId to launch that saved configuration exactly as the IDE would (this resolves argv at launch, ' +
        'including Python / TypeScript / Vue / Java configurations whose argv is empty until launch).' +
        'Alternatively pass label + kind + module + argv + cwd; copy kind / argv / cwd from a real configuration and never invent a kind ' +
        '(kind is an open string such as maven, gradle, python, typescript, node, npm-script, vue-dev, custom, spring-boot, java-application).' +
        'Afterwards use run_list for status and run_logs to see where it is stuck.' +
        'If this service depends on middleware such as redis/mysql/nacos, put the middleware label into dependsOn.' +
        'When configId names a configuration whose saved autoHotReload is true (currently Java/Maven configurations), ' +
        'the host attaches hot reload automatically after launch without restarting the process and returns hotReload; ' +
        'launch success is independent of attach success. Set that persisted preference with run_config_update. ' +
        'For Java / Maven / Gradle commands without a resolved workspace toolchain the call fails before spawning with next steps ' +
        '(ide_toolchain_status / ide_toolchain_configure).',
      parameters: {
        configId: {
          type: 'string',
          description:
            'Saved run configuration id from run_config_list (recommended). When set, the configuration is launched with its own ' +
            'resolved argv / cwd / kind, and label / kind / module / argv / cwd are ignored.',
        },
        label: { type: 'string', description: 'Human-readable name, e.g. user-service. Required when configId is omitted.' },
        kind: {
          type: 'string',
          description:
            'Real run/record kind copied from run_config_list or the request (e.g. maven, gradle, python, typescript, node, ' +
            'npm-script, vue-dev, custom, spring-boot, java-application). Do not invent a kind. Required when configId is omitted.',
        },
        module: {
          type: 'string',
          description: 'Module path relative to the workspace root; pass an empty string for the root project. Required when configId is omitted.',
        },
        argv: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Full command line (without a shell), copied from a run configuration (run_config_list). ' +
            'Required when configId is omitted; prefer configId when a configuration resolves argv at launch.',
        },
        cwd: { type: 'string', description: 'Working directory relative to the workspace root. Required when configId is omitted.' },
        entryPoint: { type: 'string', description: 'Main class FQN / script name / compose service name.' },
        expectedPort: { type: 'integer', description: 'Expected port.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Which middleware to wait for (their labels). Do not declare dependencies between microservices.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
            run: { type: 'json' },
            missing: { type: 'array', items: { type: 'string' } },
            next: { type: 'array', items: { type: 'string' } },
            hotReload: { type: 'json' },
          },
        },
        render: (_args, value) => {
          if (!value.ok) {
            const lines = [`did not start: ${value.reason ?? 'unknown reason'}`]
            if (value.missing !== undefined && value.missing.length > 0) {
              lines.push(`Missing toolchains: ${value.missing.join(', ')}`)
            }
            for (const item of value.next ?? []) lines.push(`- ${item}`)
            return textBlock(lines.join('\n'))
          }
          // ★ 必须把 runId 报出来。slim() 里的字段叫 runId —— 这里曾经读成 .id，
          //   于是模型收到"已入队 "（id 是空的），只能满世界去找。
          const run = value.run as { runId?: string; status?: string; expectedPort?: number } | undefined
          const id = run?.runId ?? ''
          const port = run?.expectedPort === undefined ? '' : `，expected :${String(run.expectedPort)}`
          const hotReload = value.hotReload as { ok?: boolean; reason?: string } | undefined
          const hotLine =
            hotReload === undefined
              ? ''
              : hotReload.ok === true
                ? '\nHot reload: attached automatically (the process was not restarted).'
                : `\nHot reload: automatic attach failed: ${hotReload.reason ?? 'unknown reason'}. The run is still running; retry with dev_attach { runId } or set autoHotReload=false with run_config_update.`
          return textBlock(
            `Queued ${id} (${STATUS_TEXT[run?.status ?? 'queued'] ?? 'queued'}${port}).` +
              `${hotLine}\nNext, use run_list for progress and run_logs ${id} for the log.`,
          )
        },
      },
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const runOutput = (result: {
          ok: boolean
          reason?: string
          run?: RunRecord
          issue?: { kind: string }
          hotReload?: DevAttachResult
        }): {
          ok: boolean
          reason?: string
          run?: JsonValue
          missing?: string[]
          next?: string[]
          hotReload?: JsonValue
        } => {
          const out: {
            ok: boolean
            reason?: string
            run?: JsonValue
            missing?: string[]
            next?: string[]
            hotReload?: JsonValue
          } = { ok: result.ok }
          if (result.reason !== undefined) out.reason = result.reason
          if (result.run !== undefined) out.run = slim(result.run) as unknown as JsonValue
          if (result.hotReload !== undefined) out.hotReload = result.hotReload as unknown as JsonValue
          if (!result.ok) {
            if (result.issue !== undefined) {
              out.missing = [result.issue.kind]
              out.next = toolchainNextSteps([result.issue.kind])
            } else if (looksToolchainFailure(result.reason)) {
              out.next = toolchainNextSteps()
            }
          }
          return out
        }

        const configId = typeof args.configId === 'string' ? args.configId.trim() : ''
        if (configId !== '') {
          if (typeof service.launchRun !== 'function') {
            return {
              ok: false,
              reason: 'This host cannot launch saved run configurations (launchRun is unavailable); pass label + kind + module + argv + cwd instead.',
            }
          }
          try {
            const result = await service.launchRun(scope, configId, 'run')
            return runOutput(result)
          } catch (cause) {
            return { ok: false, reason: `Could not launch configuration "${configId}": ${messageOf(cause)}` }
          }
        }

        const label = typeof args.label === 'string' ? args.label : ''
        const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
        const module = typeof args.module === 'string' ? args.module : ''
        const cwd = typeof args.cwd === 'string' ? args.cwd : ''
        const argv = Array.isArray(args.argv) ? [...args.argv] : []
        if (
          label.trim() === '' ||
          kind === '' ||
          typeof args.module !== 'string' ||
          typeof args.cwd !== 'string' ||
          !Array.isArray(args.argv)
        ) {
          return {
            ok: false,
            reason:
              'run_start needs either configId from run_config_list, or the fields label, kind, module, argv and cwd ' +
              '(copy kind / argv / cwd from a real run configuration; do not invent a kind).',
          }
        }
        const preflight = await preflightForStart({ service, scope, kind, argv })
        if (preflight.blocked) {
          return {
            ok: false,
            reason: preflight.reason,
            missing: [...preflight.missing],
            next: [...preflight.next],
          }
        }
        const request: StartRunRequest = {
          label,
          kind: kind as StartRunRequest['kind'],
          module,
          argv,
          cwd,
          ...(args.entryPoint === undefined ? {} : { entryPoint: args.entryPoint }),
          ...(args.expectedPort === undefined ? {} : { expectedPort: args.expectedPort }),
          ...(args.dependsOn === undefined ? {} : { dependsOn: [...args.dependsOn] }),
        }
        try {
          const result = await service.start(scope, request)
          return runOutput(result)
        } catch (cause) {
          const reason = `Could not start "${label}": ${messageOf(cause)}`
          return {
            ok: false,
            reason,
            ...(looksToolchainFailure(reason) ? { next: toolchainNextSteps() } : {}),
          }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_stop',
      description: 'Stop a run together with its whole process group (including JVMs spawned by Maven). Queued runs can be stopped too.',
      parameters: {
        runId: { type: 'string', required: true, description: 'The runId returned by run_list.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
            run: { type: 'json' },
          },
        },
        render: (_args, value) => textBlock(value.ok ? 'Stopped.' : `did not stop: ${value.reason ?? 'unknown reason'}`),
      },
      async execute(args, exec) {
        const result = await service.stop(await agentScope(exec, ctx), args.runId)
        return {
          ok: result.ok,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          ...(result.run === undefined ? {} : { run: slim(result.run) as unknown as JsonValue }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_logs',
      description:
        'Read one run\'s log. By default the last 8000 characters.' +
        'To continue reading, pass back the cursor from the previous call — that way old content is not repeated.' +
        'lossy=true means the middle section has scrolled out of the in-memory window (use logSpillPath for the full text).' +
        '★ When a service will not start, the answer is almost always in this log.',
      parameters: {
        runId: { type: 'string', required: true, description: 'The runId returned by run_list.' },
        cursor: { type: 'integer', description: 'Position read last time; omit on the first call (= 0).' },
        maxChars: { type: 'integer', description: 'Maximum number of characters to return; defaults to 8000.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            runId: { type: 'string', required: true },
            cursor: { type: 'integer', required: true },
            lossy: { type: 'boolean', required: true },
            truncated: { type: 'boolean', required: true },
            text: { type: 'string', required: true },
            logBytes: { type: 'integer', required: true },
            logSpillPath: { type: 'string' },
          },
        },
        render: (_args, value) =>
          textBlock(
            value.text === ''
              ? '(no output yet)'
              : `${value.truncated ? '(tail only) ' : ''}${value.text}` +
                  (value.lossy ? '\n⚠️ Some content in the middle has scrolled out of the in-memory window.' : ''),
          ),
      },
      // 只读：模型可以并行发几个查询，不必一个一个排队
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const runId = args.runId
        // 先确认这条 run 存在 —— 直接读会返回空日志，模型会以为"服务没输出"
        const runs = await service.list(scope)
        const run = runs.find((r) => r.id === runId)
        if (run === undefined) throw new Error(`No such run: ${runId}`)

        const chunk = service.registry.readLogs(runId, args.cursor ?? 0)
        const max = args.maxChars ?? 8000
        const truncated = chunk.text.length > max
        return {
          runId,
          cursor: chunk.cursor,
          lossy: chunk.lossy,
          truncated,
          text: truncated ? chunk.text.slice(-max) : chunk.text,
          logBytes: run.logBytes,
          ...(chunk.spillPath === undefined ? {} : { logSpillPath: chunk.spillPath }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_ports',
      description:
        'Look up ports that are **confirmed** to be listening. Without a runId, every **live** run is included.' +
        '★ Only confirmed ports are reported (found via lsof or recognised in the log), never "expected ports" — ' +
        'The port written in the config often differs from the port actually bound. To check whether a service responds, curl the port this returns.' +
        '★ Stopped runs do not appear in the result (their ports are history and have probably been taken by something else).',
      parameters: {
        runId: { type: 'string', description: 'Omitted = all runs.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ports: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  runId: { type: 'string', required: true },
                  label: { type: 'string', required: true },
                  port: { type: 'integer', required: true },
                  url: { type: 'string', required: true },
                  source: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) =>
          textBlock(
            value.ports.length === 0
              ? 'No listening port has been confirmed yet.'
              : value.ports.map((p) => `${p.label} → ${p.url} (${p.source === 'probe' ? 'port confirmed' : 'log confirmed'})`).join('\n'),
          ),
      },
      // 只读：模型可以并行发几个查询，不必一个一个排队
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const all = await service.list(await agentScope(exec, ctx))
        // ★ 停掉的 run 记录里仍然留着当时的端口，但那个监听**早没了** ——
        //   报给模型的话它会拿着一个死端口去 curl，然后以为服务坏了。
        //   指定 runId 时同样只返回仍存活的运行；已停止的 run 存在但不是 live，
        //   返回空 ports（不能退回历史端口），未知 id 仍然报错。
        const scoped = args.runId === undefined ? all : all.filter((r) => r.id === args.runId)
        if (args.runId !== undefined && scoped.length === 0) throw new Error(`No such run: ${args.runId}`)
        const live = all.filter((r) => r.status === 'starting' || r.status === 'running')
        const wanted = args.runId === undefined ? live : scoped.filter((r) => r.status === 'starting' || r.status === 'running')
        return {
          ports: wanted.flatMap((run) =>
            run.ports.map((p) => ({
              runId: run.id,
              label: run.label,
              port: p.port,
              url: p.url,
              source: p.source,
            })),
          ),
        }
      },
    }),
  )
}
