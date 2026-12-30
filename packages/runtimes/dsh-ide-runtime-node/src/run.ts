/**
 * **Node 的运行贡献**（票 10 / 票 13）：`node` 模板 + `node` 执行策略 + `.js` 文件锚点。
 *
 * 包名 0.8 起是 `runtime-node`（Tax-02），但 template/via/toolchainKind 等
 * 用户可见身份全是 `node`，逐字不变。
 *
 * 只跑单文件（`node file.js`）；`package.json` 脚本仍走核心已有的 `npm-script`
 * 模板（票 11 会把全局包管理器选择接进去）。命令行在启动时才算，解释器来自
 * 工作区工具链（项目 → 全局 → nvm/volta/fnm/Homebrew → PATH）。
 *
 * ## 票 13：调试启动
 *
 * 模板声明 `debuggable: true` 后，宿主能力解析自动出现「调试」动作；`mode: 'debug'`
 * 时 argv 变成 `node --inspect-brk=127.0.0.1:<宿主端口> <file> …`，由票 12 的
 * `CdpBackend` 连上去。端口由宿主选好并定死（与 JDWP 同一理由：写 argv 时就得知道
 * 连接哪个端口），插件不猜。
 */
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  LaunchArgvResolution,
  LaunchConfig,
  LaunchViaRegistration,
  RunArgvInput,
  RunDomainRegistration,
  RunTypeRegistration,
} from './contracts.js'
import type { NodeDebugRuntime } from './debug/node-adapter.js'
import { isNodeRunFile, nodeRunAnchors } from './anchors.js'

/** contributor id（注册键）。 */
/*
 * ★ 0.8 Tax-02：**故意保留 `'lang-node'` 这个旧注册键**。
 *
 * 它不是用户可见身份（不落盘、不出现在设置/运行配置/锚点里），但 ADR-0024 第 10
 * 条要求「运行贡献逐字不变」：旧包薄壳与新包必须注册出完全一致的四张表，第三方
 * 若按旧的 contributor id 查找/注销也不能断。等 0.9 删除旧包薄壳时一起改成
 * `runtime-node`（连带更新本注释与 `node-contributor-id` 断言）。
 */
export const NODE_RUN_CONTRIBUTOR_ID = 'lang-node'
/** 执行策略 id。 */
export const NODE_VIA_ID = 'node'
/** 运行模板 id。 */
export const NODE_RUN_TYPE_ID = 'node'

/** 文件名（不含目录）。 */
function baseNameOf(file: string): string {
  const normalized = file.replaceAll('\\', '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * 锚点 → 一条 `node` 运行配置。
 * @param input - 宿主事实。
 * @returns 配置或可读失败。
 */
export function materializeNodeAnchor(input: AnchorMaterializeInput): AnchorMaterializeResult {
  const file = input.file.trim()
  const anchor = file === '' ? undefined : nodeRunAnchors(file, input.text)[0]
  if (anchor === undefined) {
    return { ok: false, reason: 'the request does not name a Node source file' }
  }
  const stamp = new Date(input.now).toISOString()
  const config: LaunchConfig = {
    id: '',
    name: baseNameOf(file),
    kind: NODE_RUN_TYPE_ID,
    origin: 'gutter',
    anchor: { file: file.replaceAll('\\', '/'), line: anchor.line },
    cwd: '',
    run: { via: NODE_VIA_ID, argv: [], display: `node ${file}` },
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

/** 本包运行贡献的依赖。 */
export interface NodeRunDeps {
  /**
   * 调试运行时（票 13）：把工具链解析出的 Node runtime 记给适配器 `inspect`。
   *
   * 省略 = 纯运行接线（旧宿主 / 只跑不调的测试）：debug 启动照常拼 argv，只是
   * 不记运行时事实。
   */
  readonly debug?: NodeDebugRuntime | undefined
}

/**
 * 造 Node 的领域注册项（`node` 模板 + `node` 策略；交给 `ctx.devtoolsRunDomain.register`）。
 * @param deps - 调试运行时事实（省略 = 不接调试）。
 * @returns `devtoolsRunDomain` 形状的注册数据。
 */
export function createNodeRunDomain(deps: NodeRunDeps = {}): RunDomainRegistration {
  const via: LaunchViaRegistration = {
    id: NODE_VIA_ID,
    label: 'Node.js',
    mode: 'spawn',
    argvAtLaunch: true,
  }
  const runType: RunTypeRegistration = {
    id: NODE_RUN_TYPE_ID,
    label: 'Node.js',
    via: NODE_VIA_ID,
    toolchainKind: 'node',
    recordKind: 'node',
    debuggable: true,
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'programArgs',
          label: { zh: '脚本参数', en: 'Script arguments' },
          placeholder: { zh: '例如 --port 5173', en: 'For example: --port 5173' },
        },
      ],
    },
    resolveArgv: async (input: RunArgvInput): Promise<LaunchArgvResolution> => {
      const file = input.config.anchor?.file ?? ''
      if (file === '') {
        return { ok: false, reason: 'this Node run configuration has no source file; create it from a .js file in the gutter' }
      }
      const programArgs = input.config.programArgs ?? []
      const cwd = input.config.cwd.trim()

      if (input.mode === 'debug') {
        const port = input.debugPort
        if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
          return {
            ok: false,
            reason:
              'a debug launch needs a valid inspector port from the host, but none was provided; ' +
              'this is a host wiring problem, not a Node project problem',
          }
        }
        /*
         * 调试必须连一个真实的 Node 运行时（PATH 上的裸 `node` 无法保证就是用户
         * 配的那个）。缺运行时是工具链问题，不是「这条配置无效」—— 用户改配置没用，
         * 要去补 Node 工具链（ADR-0021 显式三层）。
         */
        const runtime = input.toolchain.runtime?.trim() ?? ''
        if (runtime === '') {
          return {
            ok: false,
            kind: 'toolchain',
            reason:
              'Node debugging needs a Node.js runtime, but the workspace toolchain did not resolve one; ' +
              'set the Node toolchain path in settings or in the project configuration',
          }
        }
        deps.debug?.rememberRuntime(input.root, runtime)
        const argv = [runtime, `--inspect-brk=127.0.0.1:${String(port)}`, file, ...programArgs]
        return { ok: true, argv, cwd, display: argv.join(' ') }
      }

      const runtime = input.toolchain.runtime?.trim() ?? (input.platform === 'win32' ? 'node.exe' : 'node')
      deps.debug?.rememberRuntime(input.root, runtime)
      const argv = [runtime, file, ...programArgs]
      return { ok: true, argv, cwd, display: argv.join(' ') }
    },
  }
  return { id: NODE_RUN_CONTRIBUTOR_ID, runTypes: [runType], vias: [via] }
}
