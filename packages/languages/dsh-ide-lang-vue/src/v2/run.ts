/**
 * Vue v2 run provider（W5）：包装 `createVueRunDomain` 的 `vue-dev` 模板与
 * `resolveVueDevArgv`。命令原样使用配置里的 argv；没有命令给可读失败——业务逻辑复用
 * v1 实现，不重写。
 *
 * 映射取舍：
 * - `RunTemplate` 保留 v2 冻结字段（含 `debugTarget: 'browser'`、`debuggable: true`、
 *   `argvAtLaunch: true`、`toolchainKind: 'node'`）；v1 `configEditor` 在 v2 没有对应
 *   字段，不迁移；
 * - v2 `RunArgvRequest.config` 是开放 Record：按 v1 `LaunchConfig` 读取
 *   `run.argv` / `run.display` / `run.via`；兼容顶层 `argv` / `display` / `via`；
 * - 未提供 `prepare`（v1 本包没有 preparation 步骤），manifest 不声明该能力。
 */
import type {
  RunArgvRequest,
  RunArgvResolution,
  RunProvider,
  RunTemplate,
  RunTemplateRequest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  DevToolchain,
  LaunchConfig,
  LaunchOrigin,
  LaunchViaRegistration,
  RunArgvInput,
  RunTypeRegistration,
} from '../contracts.js'
import { createVueRunDomain, resolveVueDevArgv } from '../run.js'
import { vueProviderDescriptor } from './manifest.js'

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function stringArrayOf(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function stringRecordOf(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

const LAUNCH_ORIGINS: readonly LaunchOrigin[] = ['gutter', 'dialog', 'suggestion', 'agent', 'migration']

function originOf(value: unknown): LaunchOrigin {
  return typeof value === 'string' && (LAUNCH_ORIGINS as readonly string[]).includes(value)
    ? (value as LaunchOrigin)
    : 'dialog'
}

/**
 * v2 运行请求的开放 config → v1 `LaunchConfig`。
 *
 * @param templateId - v2 模板 id（config.kind 缺失时的回退）。
 * @param config - v2 `RunArgvRequest.config`。
 * @returns 最小但结构完整的 v1 `LaunchConfig`。
 */
export function launchConfigOf(templateId: string, config: Readonly<Record<string, unknown>>): LaunchConfig {
  const run = isRecord(config['run']) ? config['run'] : {}
  const anchor = isRecord(config['anchor']) ? config['anchor'] : undefined
  const anchorFile = anchor === undefined ? undefined : stringOf(anchor['file'])
  const mainClass = anchor === undefined ? undefined : stringOf(anchor['mainClass'])
  const script = anchor === undefined ? undefined : stringOf(anchor['script'])
  const line = anchor === undefined ? undefined : anchor['line']
  const argv = Array.isArray(run['argv']) ? stringArrayOf(run['argv']) : stringArrayOf(config['argv'])
  const display = stringOf(run['display']) ?? stringOf(config['display']) ?? argv.join(' ')
  const via = stringOf(run['via']) ?? stringOf(config['via']) ?? templateId
  const port = isRecord(config['port']) ? config['port'] : undefined
  const expected = port === undefined ? undefined : port['expected']
  const maxInstances = config['maxInstances']
  return {
    id: stringOf(config['id']) ?? 'v2-run',
    name: stringOf(config['name']) ?? templateId,
    kind: stringOf(config['kind']) ?? templateId,
    origin: originOf(config['origin']),
    ...(anchorFile === undefined
      ? {}
      : {
          anchor: {
            file: anchorFile,
            ...(mainClass === undefined ? {} : { mainClass }),
            ...(script === undefined ? {} : { script }),
            ...(typeof line === 'number' ? { line } : {}),
          },
        }),
    cwd: stringOf(config['cwd']) ?? '',
    run: { via, argv, display },
    programArgs: stringArrayOf(config['programArgs']),
    vmArgs: stringArrayOf(config['vmArgs']),
    env: stringRecordOf(config['env']),
    ...(port === undefined
      ? {}
      : {
          port: {
            mode: port['mode'] === 'off' ? 'off' : 'auto',
            ...(typeof expected === 'number' ? { expected } : {}),
          },
        }),
    maxInstances: typeof maxInstances === 'number' ? maxInstances : 1,
    createdAt: stringOf(config['createdAt']) ?? '',
    updatedAt: stringOf(config['updatedAt']) ?? '',
  }
}

/**
 * v2 运行请求的工具链事实 → v1 `DevToolchain`（Vue 的 `resolveVueDevArgv` 不消费它，
 * 仍按 v1 契约填好结构）。
 *
 * @param value - `RunArgvRequest.toolchain`。
 * @returns v1 `DevToolchain`。
 */
export function devToolchainOf(value: Readonly<Record<string, unknown>> | undefined): DevToolchain {
  const record = isRecord(value) ? value : {}
  const runtime = stringOf(record['runtime']) ?? stringOf(record['path']) ?? stringOf(record['executable'])
  return {
    ...(runtime === undefined ? {} : { runtime }),
    env: stringRecordOf(record['env']),
  }
}

/**
 * v1 `RunTypeRegistration` → v2 `RunTemplate`。
 *
 * `argvAtLaunch` 取模板或对应 via 的声明（`vue-dev` 模板自己声明 true）。
 */
export function runTemplateOf(
  runType: RunTypeRegistration,
  via: LaunchViaRegistration | undefined,
): RunTemplate {
  const argvAtLaunch = runType.argvAtLaunch === true || via?.argvAtLaunch === true
  return {
    id: runType.id,
    label: runType.label,
    via: runType.via,
    ...(runType.toolchainKind === undefined ? {} : { toolchainKind: runType.toolchainKind }),
    ...(runType.debugTarget === undefined ? {} : { debugTarget: runType.debugTarget }),
    ...(runType.debuggable === undefined ? {} : { debuggable: runType.debuggable }),
    ...(argvAtLaunch ? { argvAtLaunch: true } : {}),
  }
}

/**
 * 造 Vue 的 v2 run provider。
 *
 * @returns v2 `RunProvider`（`vue#run`，只服务 `vue` 语言 / `vue-dev` 模板）。
 */
export function createVueRunProvider(): RunProvider {
  const contributor = createVueRunDomain()
  const descriptor = vueProviderDescriptor('run')
  if (descriptor.role !== 'run') throw new Error('vue manifest provider "run" is not role "run"')
  const runTypes = contributor.runTypes ?? []
  const vias = contributor.vias ?? []
  const templates = runTypes.map((runType) =>
    runTemplateOf(
      runType,
      vias.find((via) => via.id === runType.via),
    ),
  )
  return {
    ...descriptor,
    role: 'run',
    templates: async (_request: RunTemplateRequest): Promise<readonly RunTemplate[]> => templates,
    resolveArgv: async (request: RunArgvRequest): Promise<RunArgvResolution> => {
      const runType = runTypes.find((item) => item.id === request.templateId)
      if (runType === undefined) {
        return {
          ok: false,
          kind: 'configuration',
          reason: `run template "${request.templateId}" is not provided by the Vue package (expected "vue-dev")`,
        }
      }
      const input: RunArgvInput = {
        root: request.root,
        config: launchConfigOf(request.templateId, request.config),
        toolchain: devToolchainOf(request.toolchain),
        platform: request.platform,
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        ...(request.debugPort === undefined ? {} : { debugPort: request.debugPort }),
      }
      return await resolveVueDevArgv(input)
    },
  }
}
