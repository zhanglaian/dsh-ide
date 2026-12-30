/**
 * **Vue 的运行配置模板 `vue-dev`**（票 15 / ADR-0033 修订）。
 *
 * ## 为什么不复用内置 `npm-script`
 *
 * 内置模板只声明「跑一条命令」，不知道这条命令会起一个 dev server、更不知道
 * 调试目标是浏览器页面。`vue-dev` 把这两件事实写进模板：`debugTarget: 'browser'`
 * 让宿主在调试启动时登记浏览器目标，而不是去找 JDWP / inspector 端点。
 *
 * ## 命令从哪来
 *
 * **用户配置里的 argv**（`npm run dev` / `pnpm dev` / `vite`…）—— 本包不猜命令，
 * 也不假定包管理器。`argvAtLaunch: true` 表示命令允许在启动时算：空 argv 不算
 * 保存错误，但启动时要给可读失败（通用 `command` 策略自己不知道这件事，所以由
 * 模板声明）。
 *
 * ## 页面地址从哪来
 *
 * 只认运行配置的 **expected port**（`config.port.expected`，例如 Vite 的 5173）：
 * 宿主用 {@link browserDebugPageUrlOf} 生成 `http://localhost:<port>`。从 argv /
 * dev server 日志里猜端口会把「调试连错页面」变成静默错误，所以没有端口时宿主
 * 明确拒绝调试启动。
 */
import type {
  LaunchArgvResolution,
  RunArgvInput,
  RunDomainRegistration,
  RunTypeRegistration,
} from './contracts.js'

/** 本包在运行贡献面的 contributor id。 */
export const VUE_RUN_CONTRIBUTOR_ID = 'lang-vue'

/** 运行配置模板 id（写进 `LaunchConfig.kind`）。 */
export const VUE_RUN_TYPE_ID = 'vue-dev'

/** 执行策略 id：dev server 就是一条普通 spawn 命令（core 注册的通用策略）。 */
export const VUE_RUN_VIA_ID = 'command'

/** 没有命令时的可读失败（用户下一步是去运行配置里填命令）。 */
export const VUE_DEV_MISSING_ARGV_REASON =
  'this Vue dev configuration has no command; add one (for example `npm run dev`) so the host can start the dev server'

/**
 * `vue-dev` 的 argv：原样使用配置里的命令。
 *
 * 宿主只在 `run.argv` 为空时调用这里（`argvAtLaunch` 的约定）；有命令时直接
 * 返回它，保证「纯函数调用 / 旧宿主」也得到同一个结果。
 *
 * @param input - 启动时的事实（配置 + 模式）。
 * @returns 完整 argv；没有命令时给可读失败。
 */
export async function resolveVueDevArgv(input: RunArgvInput): Promise<LaunchArgvResolution> {
  const argv = input.config.run.argv.filter((part) => part.trim() !== '')
  if (argv.length === 0) return { ok: false, reason: VUE_DEV_MISSING_ARGV_REASON }
  const display = input.config.run.display.trim() === '' ? argv.join(' ') : input.config.run.display
  return { ok: true, argv, display }
}

/**
 * 造 Vue 的领域注册项（只登记 `vue-dev` 一个模板；执行策略复用 core 的 `command`）。
 *
 * @returns 可以交给 `ctx.devtoolsRunDomain.register` 的注册数据。
 */
export function createVueRunDomain(): RunDomainRegistration {
  const runType: RunTypeRegistration = {
    id: VUE_RUN_TYPE_ID,
    label: 'Vue dev server',
    via: VUE_RUN_VIA_ID,
    toolchainKind: 'node',
    // dev server 是长期进程；调试目标是它打开的页面，不是进程本身。
    debuggable: true,
    debugTarget: 'browser',
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'command',
          label: { zh: '开发命令', en: 'Dev command' },
          placeholder: { zh: '例如 npm run dev', en: 'For example: npm run dev' },
        },
        { id: 'port', section: 'basic', order: 40 },
        {
          id: 'programArgs',
          label: { zh: '脚本参数', en: 'Script arguments' },
          placeholder: { zh: '例如 --host 127.0.0.1', en: 'For example: --host 127.0.0.1' },
        },
      ],
    },
    // 通用 `command` 策略不认识具体模板：由模板声明「空 argv 启动时再算」。
    argvAtLaunch: true,
    resolveArgv: resolveVueDevArgv,
  }
  return { id: VUE_RUN_CONTRIBUTOR_ID, runTypes: [runType] }
}
