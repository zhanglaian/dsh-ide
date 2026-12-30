/**
 * 运行配置的 Agent 工具（v3）：`run_config_list` / `run_config_add` / `run_config_update`。
 *
 * ## 为什么需要这两个工具
 *
 * 面板上「AI 帮我配」那句话背后必须有**宿主侧可写、客户端可读**的落点。
 * 没有它，模型只能去改用户的仓库文件（往 `package.json` 里塞脚本、写 `.dsh/xxx`），
 * 那是不能接受的。`run_config_add` 是“从文件建配置”的入口，命令仍由宿主算；
 * `run_config_update` 只改已有配置的持久化偏好（当前仅 `autoHotReload`），
 * 不允许模型拼 argv 或改命令。
 *
 * ## ★ 反幻觉：**只收文件，不收命令**
 *
 * `run_config_add` 的参数是"哪些文件里有可运行入口"，宿主自己去读磁盘、
 * 自己算 argv（`launch/materialize.ts`），再按锚点**幂等**落成配置。
 * 模型连一个字符的命令都拼不出来 —— 路径写错、漏 `-pl`、`npm`/`pnpm` 弄混
 * 这一类 bug 被结构性地消掉了。
 *
 * 模型唯一能"编"错的是**文件路径**，而那种情况会变成一条明确的 `rejected`
 * 回给它（"这个文件里没有入口" / "不在任何 Maven 模块里"），不会静默成功。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { RunsService } from '../service.js'
import type { LaunchConfig } from '../launch/contract.js'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import { messageOf } from './agent-util.js'

/** 工具返回值里一条配置的形状（模型看得懂的版本）。 */
interface SlimConfig {
  readonly id: string
  readonly name: string
  readonly kind: string
  /** 一行可读的命令（**只读**：模型不该拿它去拼别的）。 */
  readonly command: string
  /** 宿主已落盘的 argv；空数组 = 启动时才算（用 run_start 的 configId 启动）。 */
  readonly argv: string[]
  /** 工作区相对的工作目录；空串 = 工作区根。 */
  readonly cwd: string
  /** 启动后是否自动开启热更新（持久化在配置里）。 */
  readonly autoHotReload: boolean
  /** 这条配置是否具备热更新能力（当前 Java/Maven dev loop 才为 true）。 */
  readonly hotReloadCapable: boolean
  readonly module?: string
  readonly entryPoint?: string
  readonly expectedPort?: number
}

/**
 * 压成模型看得懂的形状。
 * @param config - 配置。
 * @returns 瘦身后的配置。
 */
function slim(config: LaunchConfig): SlimConfig {
  const entryPoint = config.anchor?.mainClass ?? config.anchor?.script
  const expectedPort = config.port?.mode === 'auto' ? config.port.expected : undefined
  return {
    id: config.id,
    name: config.name,
    kind: config.kind,
    command: config.run.display,
    argv: [...config.run.argv],
    cwd: config.cwd,
    autoHotReload: config.autoHotReload === true,
    hotReloadCapable: config.capability?.dev.ok === true,
    ...(config.run.module === undefined ? {} : { module: config.run.module }),
    ...(entryPoint === undefined ? {} : { entryPoint }),
    ...(expectedPort === undefined ? {} : { expectedPort }),
  }
}

/** 配置的 JSON schema（返回体用）。 */
const configSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    command: { type: 'string', required: true },
    argv: { type: 'array', required: true, items: { type: 'string' } },
    cwd: { type: 'string', required: true },
    autoHotReload: { type: 'boolean', required: true },
    hotReloadCapable: { type: 'boolean', required: true },
    module: { type: 'string' },
    entryPoint: { type: 'string' },
    expectedPort: { type: 'integer' },
  },
} as const

/** 已支持的入口文件类型（rejected 的可读原因里列出）。 */
export const SUPPORTED_ENTRY_POINT_TYPES =
  '.java (Java), .py (Python), .ts/.tsx/.mts/.cts (TypeScript), package.json (npm scripts)'

/** 一个文件路径 → 宿主锚点请求的种类（纯函数）。 */
export type AnchorIntent =
  | { readonly kind: 'npm-script' }
  | { readonly kind: 'anchor'; readonly want: string }
  | { readonly kind: 'unsupported'; readonly reason: string }

/**
 * 按文件类型选择正确的运行锚点 want（反硬编码 java）。
 *
 * - `.java` → `java`；
 * - `.py` → `python`（`.pyi` 是类型桩，不映射）；
 * - `.ts` / `.tsx` / `.mts` / `.cts` → `typescript`（TypeScript 插件锚点支持的扩展名；
 *   `.d.ts` / `.d.mts` / `.d.cts` 声明文件不是可执行入口，明确拒绝）；
 * - `package.json` → `npm-script`（由调用方枚举 scripts）；
 * - 其它 → `unsupported`（带可读原因与支持列表），不落到 Java。
 * @param file - 工作区相对路径。
 * @returns 锚点意图。
 */
export function anchorIntentOf(file: string): AnchorIntent {
  const normalized = file.trim().replaceAll('\\', '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  if (base === 'package.json') return { kind: 'npm-script' }
  if (base.endsWith('.java')) return { kind: 'anchor', want: 'java' }
  if (base.endsWith('.py')) return { kind: 'anchor', want: 'python' }
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) {
    return {
      kind: 'unsupported',
      reason:
        `"${normalized}" is a TypeScript declaration file, not a runnable entry point; ` +
        `supported entry points are ${SUPPORTED_ENTRY_POINT_TYPES}`,
    }
  }
  if (base.endsWith('.ts') || base.endsWith('.tsx') || base.endsWith('.mts') || base.endsWith('.cts')) {
    return { kind: 'anchor', want: 'typescript' }
  }
  return {
    kind: 'unsupported',
    reason:
      `"${normalized}" has an unsupported entry file type; supported entry points are ${SUPPORTED_ENTRY_POINT_TYPES}`,
  }
}

/**
 * 注册运行配置的三个工具。
 * @param ctx - 注入了 `runs` 的作用域。
 * @param service - 运行服务。
 */
export function registerLaunchTools(ctx: Context, service: RunsService): void {
  const { tools } = ctx

  tools.register(
    defineTool({
      name: 'run_config_list',
      description:
        'List this workspace\'s run configurations (the first-class "how do I start this" objects, IDEA-style). ' +
        'Each row has an id, name, kind, exact command, argv and cwd, plus autoHotReload (persisted preference) and ' +
        'hotReloadCapable (whether this configuration can hot-reload at all; currently Java/Maven dev-loop configs). ' +
        'Read this before adding, so you do not duplicate a configuration. ' +
        'Configurations whose argv resolves at launch (Python / TypeScript / Vue / Java) show an empty argv: launch those with run_start configId.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            configs: { type: 'array', required: true, items: configSchema },
          },
        },
        render: (_args: unknown, value: { configs: readonly SlimConfig[] }) =>
          textBlock(
            value.configs.length === 0
              ? `No run configurations yet. Use run_config_add with the files that contain entry points (${SUPPORTED_ENTRY_POINT_TYPES}).`
              : `Run configurations (${String(value.configs.length)}):\n${value.configs
                  .map(
                    (config) =>
                      `- ${config.id}  ${config.name} [${config.kind}] ${config.command}` +
                      (config.autoHotReload ? '  [auto hot reload]' : ''),
                  )
                  .join('\n')}` +
                  '\nNext: copy argv / cwd / kind from a real configuration, or start a saved configuration with run_start configId.',
          ),
      },
      async execute(_args: unknown, exec: unknown) {
        const scope = await agentScope(exec as never, ctx)
        const file = await service.launchList(scope)
        return { configs: file.configs.map(slim) }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_config_add',
      description:
        'Create run configurations from files that contain a runnable entry point. ' +
        'Pass workspace-relative file paths: .java (Java), .py (Python), .ts/.tsx/.mts/.cts (TypeScript) or package.json (npm scripts). ' +
        'Each file is handled by its own language anchor; unsupported files are returned under rejected with a readable reason. ' +
        'The host reads each file, derives the entry point / script name and builds the command itself — never pass a command. ' +
        'Adding the same anchor twice reuses the existing configuration. Afterwards call run_config_list and start it with ' +
        'run_start configId (recommended), or copy kind / argv / cwd from run_config_list.',
      parameters: {
        files: {
          type: 'array',
          required: true,
          description:
            'Workspace-relative paths (.java, .py, .ts/.tsx/.mts/.cts, package.json). ' +
            'Each file must contain a recognized entry point (main class, runnable Python module, TypeScript file, or npm scripts).',
          items: { type: 'string' },
        },
        scripts: {
          type: 'array',
          description: 'For package.json files: which scripts to turn into configurations. Defaults to the primary ones (dev/start/serve/watch).',
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            created: { type: 'array', required: true, items: configSchema },
            reused: { type: 'array', required: true, items: configSchema },
            rejected: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { file: { type: 'string', required: true }, reason: { type: 'string', required: true } },
              },
            },
          },
        },
        render: (
          _args: unknown,
          value: {
            created: readonly SlimConfig[]
            reused: readonly SlimConfig[]
            rejected: readonly { readonly file: string; readonly reason: string }[]
          },
        ) =>
          textBlock(
            [
              value.created.length === 0 ? '' : `Created: ${value.created.map((item) => item.name).join(', ')}`,
              value.reused.length === 0 ? '' : `Already existed (reused): ${value.reused.map((item) => item.name).join(', ')}`,
              value.rejected.length === 0
                ? ''
                : `Rejected:\n${value.rejected.map((item) => `- ${item.file}: ${item.reason}`).join('\n')}`,
              value.created.length === 0 && value.reused.length === 0
                ? ''
                : 'Next: call run_config_list to get the configuration id, then run_start with configId (or copy kind / argv / cwd from run_config_list).',
            ]
              .filter((line) => line !== '')
              .join('\n'),
          ),
      },
      async execute(args: { files?: readonly string[]; scripts?: readonly string[] }, exec: unknown) {
        const scope = await agentScope(exec as never, ctx)
        const files = (args.files ?? []).map((file) => file.trim()).filter((file) => file !== '')
        const created: SlimConfig[] = []
        const reused: SlimConfig[] = []
        const rejected: { file: string; reason: string }[] = []

        for (const file of files) {
          const intent = anchorIntentOf(file)
          if (intent.kind === 'unsupported') {
            rejected.push({ file, reason: intent.reason })
            continue
          }
          if (intent.kind === 'anchor') {
            let result: Awaited<ReturnType<RunsService['launchCreateFromAnchor']>>
            try {
              result = await service.launchCreateFromAnchor(scope, { file, want: intent.want })
            } catch (cause) {
              rejected.push({ file, reason: `could not create a configuration: ${messageOf(cause)}` })
              continue
            }
            if (result.config === undefined) {
              rejected.push({ file, reason: result.reason ?? 'the entry point could not be resolved' })
              continue
            }
            ;(result.reused === true ? reused : created).push(slim(result.config))
            continue
          }
          // package.json：没指定 scripts 就只建主要脚本（dev/start/serve/watch）——
          // 把 build/test/release 全建成配置就是 v2 的"64 个启动项"那种噪音。
          const wanted = (args.scripts ?? []).filter((name) => name.trim() !== '')
          const candidates = wanted.length > 0 ? wanted : ['dev', 'start', 'serve', 'watch']
          let hit = 0
          for (const script of candidates) {
            let result: Awaited<ReturnType<RunsService['launchCreateFromAnchor']>>
            try {
              result = await service.launchCreateFromAnchor(scope, { file, want: 'npm-script', script })
            } catch (cause) {
              rejected.push({
                file,
                reason: `could not create script "${script}": ${messageOf(cause)}`,
              })
              hit += 1
              continue
            }
            if (result.config === undefined) continue
            hit += 1
            ;(result.reused === true ? reused : created).push(slim(result.config))
          }
          if (hit === 0) {
            rejected.push({ file, reason: `no script named ${candidates.join(' / ')} in this package.json` })
          }
        }

        return { created, reused, rejected }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'run_config_update',
      description:
        'Persist a preference on an existing saved run configuration. Currently only autoHotReload (true/false): ' +
        'when true, every future run_start configId launch of a hot-reload-capable configuration (currently Java/Maven) ' +
        'automatically attaches hot reload after the process starts, without restarting it; the preference survives host restarts. ' +
        'Set false to turn automatic attachment off; this does not stop or detach a currently running instance. ' +
        'dev_attach / dev_detach only affect one running run and never change this saved preference. ' +
        'The host rejects autoHotReload=true for configurations without hot reload support and returns a readable reason. ' +
        'Read the configuration first with run_config_list.',
      parameters: {
        configId: { type: 'string', required: true, description: 'Saved run configuration id from run_config_list.' },
        autoHotReload: {
          type: 'boolean',
          required: true,
          description:
            'true = attach hot reload automatically after each launch of this configuration; false = normal launch, manual attach only.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            config: configSchema,
            reason: { type: 'string' },
          },
        },
        render: (
          args: { readonly configId?: string; readonly autoHotReload?: boolean },
          value: { readonly ok: boolean; readonly config?: SlimConfig; readonly reason?: string },
        ) => {
          const id = typeof args.configId === 'string' && args.configId.trim() !== '' ? args.configId.trim() : '(missing configId)'
          if (!value.ok || value.config === undefined) {
            return textBlock(`Could not update run configuration ${id}: ${value.reason ?? 'unknown reason'}`)
          }
          return textBlock(
            value.config.autoHotReload
              ? `Auto hot reload is ON for ${value.config.id} (${value.config.name}). Future normal launches of this configuration will attach hot reload automatically without restarting the process.`
              : `Auto hot reload is OFF for ${value.config.id} (${value.config.name}). Future launches will start normally; use dev_attach to enable hot reload for a single run.`,
          )
        },
      },
      async execute(args: { configId?: string; autoHotReload?: boolean }, exec: unknown) {
        const scope = await agentScope(exec as never, ctx)
        const configId = typeof args.configId === 'string' ? args.configId.trim() : ''
        if (configId === '') return { ok: false, reason: 'run_config_update needs a non-empty configId from run_config_list.' }
        if (typeof args.autoHotReload !== 'boolean') {
          return { ok: false, reason: 'run_config_update needs autoHotReload: true or false.' }
        }
        try {
          const file = await service.launchList(scope)
          const config = file.configs.find((item) => item.id === configId)
          if (config === undefined) {
            return { ok: false, reason: `There is no run configuration with id "${configId}" in this workspace.` }
          }
          if (typeof service.launchSave !== 'function') {
            return { ok: false, reason: 'This host cannot update saved run configurations (launchSave is unavailable).' }
          }
          const saved = await service.launchSave(scope, { ...config, autoHotReload: args.autoHotReload })
          return { ok: true, config: slim(saved) }
        } catch (cause) {
          return { ok: false, reason: messageOf(cause) }
        }
      },
    }),
  )
}
