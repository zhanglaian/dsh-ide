/**
 * 开发模式（Dev Mode）的 Agent 工具。
 *
 * 和 `run_*` 工具同一套原则：**直接调 `RunsService` 的公开方法**，不另写一套
 * 逻辑。Agent 起的 dev 会话和人在面板上点「开发模式」起的是同一个会话
 * （同一个 `DevSession` / 同一条 RunRecord），人能在面板上接着停、看日志。
 *
 * 工具覆盖两条互补路径：
 * - `dev_start` / `dev_stop`：由开发会话自己启动/停止一个 Java Maven 开发进程；
 * - `dev_attach` / `dev_detach`：给**已经运行**的 Java 应用挂上/摘掉热更新
 *   （对应运行窗口的闪电热更新按钮，仅实例启动后显示；不启动进程、不杀进程）。热更新的常态是局部编译 +
 *   JDI 就地替换方法体，不重启 JVM；attach 路径下结构/资源变化只会被拒绝或
 *   由 devtools 重启 Spring 上下文，绝不整进程重启。`dev_reload` 手动触发一次
 *   重新编译并应用，`dev_status` 可看某个 run 的热更新状态。
 *
 * 目前只有 Java（Maven）注册了 dev loop；其它语言即使拿到这些工具，也会在
 * `RunsService` 层得到可读的“缺少开发循环”拒绝，不会偷偷套到别的语言上。
 * 不提供 `dev_plan`：运行配置里已经有 `module` / `entryPoint`，再让 Agent
 * 拼一遍 plan 只会多一次幻觉机会。
 */
import { defineTool, type ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import type { DevState } from '../contract.js'
import type { RunsService } from '../service.js'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'

/** 一条 dev 状态压成一句模型看得懂的话。 */
function describe(state: DevState | null | undefined, runId?: string): string {
  if (state === null || state === undefined) {
    return runId === undefined
      ? 'No dev session is running for this workspace.'
      : `Hot reload is not attached to run "${runId}".`
  }
  const bits = [
    `phase=${state.phase}`,
    `module=${state.bootModule === '' ? '(root)' : state.bootModule}`,
    `main=${state.mainClass}`,
    `debug=${endpointText(state.debugEndpoint)}`,
    `strategy=${state.strategy}`,
  ]
  if (state.lastCompile !== undefined) {
    bits.push(`lastCompile=${state.lastCompile.ok ? `${String(state.lastCompile.ms)}ms` : 'failed'}`)
  }
  if (state.lastReload !== undefined) {
    bits.push(
      `lastReload=${state.lastReload.kind}` +
        (state.lastReload.count === undefined ? '' : `(${String(state.lastReload.count)} classes)`) +
        (state.lastReload.reason === undefined ? '' : `: ${state.lastReload.reason}`),
    )
  }
  if (state.message !== undefined) bits.push(`message=${state.message}`)
  if (state.warnings.length > 0) bits.push(`warnings=${String(state.warnings.length)}`)
  return bits.join('  ')
}

/** 工具参数里的可选 runId：裁剪后为空 = 没给。 */
function runIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 必填 runId 为空时的统一可读错误。 */
const RUN_ID_REQUIRED = 'runId must be a non-empty run id from run_list.'

/**
 * 调试端点的一句话（Agent 状态行用；没有端点时说"没有"而不是编一个端口）。
 * @param endpoint - dev 状态的调试端点。
 * @returns 地址或 `none`。
 */
function endpointText(endpoint: DevState['debugEndpoint']): string {
  if (endpoint === undefined) return 'none'
  if (endpoint.transport === 'stdio') return 'stdio'
  return `${endpoint.host ?? '127.0.0.1'}:${String(endpoint.port ?? '?')}`
}

/**
 * 注册 dev 工具。
 * @param ctx - 插件上下文。
 * @param service - 已经挂上的 `RunsService`。
 */
export function registerDevTools(ctx: Context, service: RunsService): void {
  const tools: ToolRuntime = ctx.tools

  tools.register(
    defineTool({
      name: 'dev_start',
      description:
        'Start Java dev mode for a Maven module: compiles only changed modules, hot-reloads method bodies via JDI, and falls back to a Spring context restart (or a cold process restart when devtools is absent).' +
        'Use run_config_list to get the module + main class (or take them from the editor gutter). One dev session per workspace. ' +
        'This starts a new process in the dev-start flow; to hot-reload an ALREADY RUNNING run without restarting it, use dev_attach instead.',
      parameters: {
        module: { type: 'string', required: true, description: 'Module directory relative to the workspace root (e.g. ruoyi-admin).' },
        entryPoint: { type: 'string', required: true, description: 'Main class FQN from the run configuration / gutter (e.g. org.dromara.DromaraApplication).' },
        label: { type: 'string', description: 'Human-readable label; defaults to the module.' },
        kind: { type: 'string', enum: ['maven'], description: 'Build system; currently only maven.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
            state: { type: 'json' },
          },
        },
        render: (_args, value) =>
          textBlock(
            value.ok
              ? `Dev mode started.\n${describe(value.state as unknown as DevState | undefined)}`
              : `Could not start dev mode: ${value.reason ?? 'unknown reason'}`,
          ),
      },
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const result = await service.devStart(scope, {
          label: args.label ?? args.module,
          kind: (args.kind ?? 'maven') as 'maven',
          module: args.module,
          entryPoint: args.entryPoint,
          cwd: '',
        })
        const state = await service.devStatus(scope)
        return {
          ok: result.ok,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          ...(state === null || state === undefined ? {} : { state: state as unknown as JsonValue }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'dev_status',
      description:
        'Show Java dev/hot-reload state (phase, module, main class, last compile/reload, warnings). ' +
        'Pass runId to inspect the hot-reload session attached to a specific running run; omit it for the workspace dev-start session (or the only dev session).',
      parameters: {
        runId: {
          type: 'string',
          description: 'Optional run id from run_list. When set, inspect that run\'s attached hot-reload session.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            running: { type: 'boolean', required: true },
            state: { type: 'json' },
          },
        },
        render: (args, value) =>
          textBlock(describe(value.state as unknown as DevState | undefined, runIdOf(args.runId))),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const runId = runIdOf(args.runId)
        const state = runId === undefined ? await service.devStatus(scope) : await service.devStatus(scope, runId)
        return {
          running: state !== null && state !== undefined && state.phase !== 'stopped' && state.phase !== 'failed',
          ...(state === null || state === undefined ? {} : { state: state as unknown as JsonValue }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'dev_attach',
      description:
        'Attach hot reload to an ALREADY RUNNING run without starting a new process (currently only Java/Maven provides a dev loop). ' +
        'Editing method bodies triggers compilation of the changed classes and injects them into the running JVM via JDI in place — the process is not restarted. ' +
        'Structural/resource changes on an attached run are refused (or, with spring-boot-devtools, only the Spring context restarts inside the same JVM); the process is never killed by hot reload. ' +
        'Use run_list to find a running runId, wait for dev_status { runId }, and use dev_detach to turn it off without stopping the process. ' +
        'This changes only the current run; to persist automatic hot reload for every future launch, set autoHotReload=true on the configuration with run_config_update.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run id of an already running instance (from run_list).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
            code: { type: 'string' },
            state: { type: 'json' },
          },
        },
        render: (args, value) => {
          const runId = runIdOf(args.runId) ?? '(missing runId)'
          return textBlock(
            value.ok
              ? `Hot reload attached to run ${runId} (the process was not restarted).\n${describe(
                  value.state as unknown as DevState | undefined,
                  runId,
                )}`
              : `Could not attach hot reload to run ${runId}: ${value.reason ?? 'unknown reason'}`,
          )
        },
      },
      async execute(args, exec) {
        const runId = runIdOf(args.runId)
        if (runId === undefined) return { ok: false, reason: RUN_ID_REQUIRED }
        try {
          const result = await service.devAttach(await agentScope(exec, ctx), runId)
          return {
            ok: result.ok,
            ...(result.reason === undefined ? {} : { reason: result.reason }),
            ...(result.code === undefined ? {} : { code: result.code }),
            ...(result.state === undefined ? {} : { state: result.state as unknown as JsonValue }),
          }
        } catch (cause) {
          return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'dev_detach',
      description:
        'Turn off hot reload on a running run without stopping its process. ' +
        'The run keeps running; use run_stop to stop the process itself. Use dev_reload / dev_status with the same runId for manual reload and state. ' +
        'This does not change the saved autoHotReload preference: if it is enabled, a future launch attaches hot reload again; disable it with run_config_update.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run id whose hot-reload session should be detached (from run_list).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
          },
        },
        render: (args, value) => {
          const runId = runIdOf(args.runId) ?? '(missing runId)'
          return textBlock(
            value.ok
              ? `Hot reload detached from run ${runId}. The process is still running.`
              : `Could not detach hot reload from run ${runId}: ${value.reason ?? 'unknown reason'}`,
          )
        },
      },
      async execute(args, exec) {
        const runId = runIdOf(args.runId)
        if (runId === undefined) return { ok: false, reason: RUN_ID_REQUIRED }
        try {
          const result = await service.devDetach(await agentScope(exec, ctx), runId)
          return {
            ok: result.ok,
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          }
        } catch (cause) {
          return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'dev_reload',
      description:
        'Compile changed classes now and apply the result to a dev/hot-reload session. ' +
        'Pass runId to target a specific run (including a run with hot reload attached); omit it for the workspace dev session when unambiguous. ' +
        'Method-body changes are applied in place via JDI without restarting the JVM. On an attached session, structural/resource changes are refused rather than restarting the process (with devtools, only the Spring context may restart in the same JVM). The dev-start flow may fall back to a context or process restart.',
      parameters: {
        runId: {
          type: 'string',
          description: 'Optional run id from run_list. When set, reload that run\'s hot-reload session.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
            state: { type: 'json' },
          },
        },
        render: (args, value) => {
          const runId = runIdOf(args.runId)
          if (!value.ok) {
            return textBlock(
              runId === undefined
                ? `Reload failed: ${value.reason ?? 'unknown reason'}`
                : `Reload failed for run ${runId}: ${value.reason ?? 'unknown reason'}`,
            )
          }
          return textBlock(describe(value.state as unknown as DevState | undefined, runId))
        },
      },
      async execute(args, exec) {
        const scope = await agentScope(exec, ctx)
        const runId = runIdOf(args.runId)
        const result = runId === undefined ? await service.devReload(scope) : await service.devReload(scope, runId)
        return {
          ok: result.ok,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          ...(result.state === undefined ? {} : { state: result.state as unknown as JsonValue }),
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'dev_stop',
      description:
        'Stop the dev-start session (created by dev_start) for this workspace, including its process tree and file watcher. ' +
        'It does not detach hot reload from an already running regular run — use dev_detach for that (the process keeps running), or run_stop to stop the process.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string' },
          },
        },
        render: (_args, value) => textBlock(value.ok ? 'Dev mode stopped.' : `Could not stop: ${value.reason ?? 'unknown reason'}`),
      },
      async execute(_args, exec) {
        const result = await service.devStop(await agentScope(exec, ctx))
        return {
          ok: result.ok,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
        }
      },
    }),
  )
}
