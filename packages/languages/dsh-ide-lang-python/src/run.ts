/**
 * **Python 的运行领域贡献**（票 07/06 / W7）：`python` 运行模板 + `python` 执行策略 + gutter 锚点。
 *
 * W7 起模板 / 策略经 `ctx.devtoolsRunDomain.register({ id, runTypes, vias })` 登记
 * （runs 的领域注册面）；v1 contributor / preparations 包装已删除。
 *
 * v1 只支持「跑一个 `.py` 文件 / `python -m 模块`」；包管理器（uv / Poetry …）的
 * `run` 前缀留给票 08 的包管理器适配（本票先直接调解释器，避免在运行链里猜）。
 *
 * 命令行在**启动时**才算（`argvAtLaunch: true`）：解释器来自工作区工具链
 * （项目配置 → 全局设置 → venv → PATH，见 `toolchain.ts`），建配置时还不知道。
 *
 * ## 票 06：调试启动
 *
 * 模板声明 `debuggable: true` 后，宿主能力解析会自动出现「调试」动作；`mode: 'debug'`
 * 时 argv 换成 `python -m debugpy --listen 127.0.0.1:<宿主端口> --wait-for-client
 * <entry>`。调试启动**不加包管理器前缀**：探测与目标必须是同一个解释器，`uv run`
 * / `poetry run` 会让实际解释器变成包管理器的选择，和适配器探测到的解释器脱节。
 *
 * ## 票 10：零安装
 *
 * 缺 debugpy 时不再让用户自己 pip：`ensureDebugpy` 把 debugpy 装进宿主托管目录
 * （`~/.dsh/dshIDE/python-debug/<major.minor>`），这里把该目录**前置**进
 * `PYTHONPATH`（`LaunchArgvResolution.env`，宿主合并进 `config.env`、不落盘）。
 * 项目解释器与用户依赖照常解析；托管副本只是多一条 import 路径。装不上时返回
 * `kind: 'toolchain'` —— 缺调试组件不是「配置无效」。
 */
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  LaunchViaRegistration,
  RunArgvInput,
  LaunchArgvResolution,
  RunTypeRegistration,
  LaunchConfig,
  RunDomainRegistration,
} from './contracts.js'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { debugpyArgv, type PythonDebugRuntime } from './debugpy.js'
import { pythonRunAnchors } from './anchors.js'
import { inspectPythonProject, packageManagerRunPrefix } from './package-manager.js'

/** 本包在 runs 运行领域注册面的贡献者 id。 */
export const PYTHON_RUN_DOMAIN_ID = 'lang-python'

/** 执行策略 id。 */
export const PYTHON_VIA_ID = 'python'

/** 运行模板 id。 */
export const PYTHON_RUN_TYPE_ID = 'python'

/** 运行贡献依赖。 */
export interface PythonRunDeps {
  /** 插件 fs（识别项目包管理器；省略时直接调解释器）。 */
  readonly fs?: () => FsLike<unknown> | undefined
  /**
   * 调试运行时（票 06 / 票 10）：debug 启动前保证 debugpy 可用（必要时装进托管
   * 目录并注入 `PYTHONPATH`），并把工具链解释器记给适配器。
   *
   * 省略 = 运行路径不碰调试（旧接线 / 纯运行单测），debug 启动仍会拼 argv 但不做
   * 前置探测、不注入托管路径（生产入口 `index.ts` 一定注入）。
   */
  readonly debug?: PythonDebugRuntime | undefined
}

/** 从工作区相对路径取目录（`app/main.py` → `app`；根是空串）。 */
function dirOf(file: string): string {
  const normalized = file.replaceAll('\\', '/')
  const index = normalized.lastIndexOf('/')
  return index === -1 ? '' : normalized.slice(0, index)
}

/** 文件名（不含目录）。 */
function baseNameOf(file: string): string {
  const normalized = file.replaceAll('\\', '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * 锚点 → 一条 `python` 运行配置（argv 留空，启动时由 `resolveArgv` 算）。
 * @param input - 宿主给的事实。
 * @returns 配置或可读失败。
 */
export function materializePythonAnchor(input: AnchorMaterializeInput): AnchorMaterializeResult {
  const file = input.file.trim()
  const anchor = file === '' ? undefined : pythonRunAnchors(file, input.text)[0]
  if (anchor === undefined) {
    return { ok: false, reason: 'the request does not name a Python source file' }
  }
  const stamp = new Date(input.now).toISOString()
  const config: LaunchConfig = {
    id: '',
    name: baseNameOf(file),
    kind: PYTHON_RUN_TYPE_ID,
    origin: 'gutter',
    anchor: { file: file.replaceAll('\\', '/'), line: anchor.line },
    cwd: '',
    run: { via: PYTHON_VIA_ID, argv: [], display: `python ${file}` },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: stamp,
    updatedAt: stamp,
  }
  return { ok: true, config }
}

/** 跑一条 Python 配置需要的定位事实。 */
function sourceOf(input: RunArgvInput): { readonly file?: string; readonly module?: string } {
  const anchor = input.config.anchor
  const moduleName = input.config.run.module
  return {
    ...(anchor?.file === undefined || anchor.file === '' ? {} : { file: anchor.file }),
    ...(moduleName === undefined || moduleName === '' ? {} : { module: moduleName }),
  }
}

/**
 * 造 Python 运行领域贡献（run 模板 + 执行策略）。
 *
 * 模板 / via 的业务语义与 v1 相同（`argvAtLaunch`、`debuggable`、`resolveArgv`），
 * 但改为经 `ctx.devtoolsRunDomain.register({ id, runTypes, vias })` 登记；不再有
 * v1 的 contributor / preparations 包装。
 *
 * @param deps - fs（包管理器识别）与调试运行时（debug 启动的探测 / 解释器事实）。
 * @returns 可交给 `devtoolsRunDomain.register` 的贡献。
 */
export function createPythonRunDomainContributions(deps: PythonRunDeps = {}): RunDomainRegistration {
  const via: LaunchViaRegistration = {
    id: PYTHON_VIA_ID,
    label: 'Python',
    mode: 'spawn',
    argvAtLaunch: true,
  }

  const runType: RunTypeRegistration = {
    id: PYTHON_RUN_TYPE_ID,
    label: 'Python',
    via: PYTHON_VIA_ID,
    toolchainKind: 'python',
    recordKind: 'python',
    debuggable: true,
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'programArgs',
          label: { zh: '程序参数', en: 'Program arguments' },
          placeholder: { zh: '例如 --port 8000', en: 'For example: --port 8000' },
        },
      ],
    },
    resolveArgv: async (input: RunArgvInput): Promise<LaunchArgvResolution> => {
      const source = sourceOf(input)
      if (source.file === undefined && source.module === undefined) {
        return {
          ok: false,
          reason:
            'this Python run configuration has no source file or module; create it from a .py file in the editor gutter or set a module name',
        }
      }
      const runtime =
        input.toolchain.runtime?.trim() ??
        (input.platform === 'win32' ? 'python.exe' : 'python3')
      /*
       * 解释器事实只在**这里**是权威的（宿主按工作区工具链解析）：记给调试适配器，
       * 随后 `resolveAdapter` / `inspect` 答同一个解释器，不再另起一套解析。
       */
      deps.debug?.rememberInterpreter(input.root, runtime)
      const programArgs = input.config.programArgs ?? []
      const cwd = input.config.cwd.trim()

      if (input.mode === 'debug') {
        const port = input.debugPort
        if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
          return {
            ok: false,
            reason:
              'a debug launch needs a valid debug port from the host, but none was provided; ' +
              'this is a host wiring problem, not a Python project problem',
          }
        }
        /*
         * 票 10：先保证 debugpy 可用（解释器自带 → 免注入；否则托管目录 / 自动安装）。
         * `debug` 省略 = 旧接线（纯运行单测），此时不探测也不注入。
         */
        let injectedEnv: Record<string, string> | undefined
        if (deps.debug !== undefined) {
          const resolution = await deps.debug.ensureDebugpy(runtime)
          if (resolution.kind === 'missing') {
            return {
              ok: false,
              kind: 'toolchain',
              reason: `${resolution.reason}; install it with \`${resolution.command}\``,
            }
          }
          if (resolution.kind === 'managed') {
            /*
             * 托管模式：`PYTHONPATH` 前置托管目录，原有值原样保留在后面。
             * 运行配置的 env 优先于工具链 env（与宿主 `{...baseEnv, ...config.env}`
             * 的合并顺序一致）。
             */
            const existing = input.config.env.PYTHONPATH ?? input.toolchain.env?.PYTHONPATH
            const separator = input.platform === 'win32' ? ';' : ':'
            injectedEnv = {
              PYTHONPATH:
                existing === undefined || existing === ''
                  ? resolution.site
                  : `${resolution.site}${separator}${existing}`,
            }
          }
        }
        /*
         * 不加包管理器前缀（见文件头）：`uv run` / `poetry run` 会换掉实际解释器，
         * 让前面的探测与真正被调试的进程不是同一个环境。
         */
        const argv = [
          runtime,
          ...debugpyArgv({
            port,
            ...(source.module === undefined ? { file: source.file } : { module: source.module }),
            programArgs,
          }),
        ]
        return {
          ok: true,
          argv,
          cwd,
          ...(injectedEnv === undefined ? {} : { env: injectedEnv }),
          display: argv.join(' '),
        }
      }

      let prefix: readonly string[] = []
      try {
        const facts = await inspectPythonProject(deps.fs?.(), input.root, input.platform)
        if (facts.packageManager !== undefined && facts.packageManager !== 'pip') {
          prefix = packageManagerRunPrefix(facts.packageManager)
        }
      } catch {
        /* 项目模型识别失败 = 直接调解释器；不阻塞运行 */
      }
      const argv =
        source.module === undefined
          ? [...prefix, runtime, ...(source.file === undefined ? [] : [source.file]), ...programArgs]
          : [...prefix, runtime, '-m', source.module, ...programArgs]
      const display = argv.join(' ')
      return { ok: true, argv, cwd, display }
    },
  }

  return { id: PYTHON_RUN_DOMAIN_ID, runTypes: [runType], vias: [via] }
}
