/**
 * 本插件的日志面。
 *
 * 背景（实测）：cordis 的 `ctx.logger` 只把消息投给已注册的 exporter，而
 * `dsh-app-boot` 只注册了一个「收 warn/error 做启动诊断」的 exporter，默认那个
 * 只往内存环形缓冲（`logger.buffer`，1000 条）里塞。**所以插件里
 * `ctx.logger.info(...)` 在终端上是看不见的。**
 *
 * 这里做两件事：
 * 1. 用 `ctx.logger('dsh-ide')` 建一个具名 logger，让我们自己的消息都带
 *    固定名字（否则名字取自 fiber，改名/换层就变）。
 * 2. 注册一个只放行本名字的 stdout exporter，级别由 `logLevel` 决定。
 *
 * ⚠️ `ctx.logger.exporter()` 内部用的是 LoggerService 自己的 ctx（根），所以它
 * 的 disposer 挂在根 fiber 上、**不会**随本插件卸载而回收。用模块级开关防重复。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Logger, type Exporter, type LoggerMethod } from '@deepseek-ai/cordis'

/** 我们的 logger 名，同时是 exporter 的过滤键。 */
export const LOGGER_NAME = 'dsh-ide'

/**
 * 本插件用到的日志方法。
 *
 * `info` 是「一次性的装配事实」，`warn` 是「功能降级了，但插件还能跑」，
 * `debug` 是「每次调用的诊断」（仅 `logLevel === 'debug'` 时输出）。
 */
export interface DevtoolsLog {
  /** 装配期与状态变化。 */
  info(message: string): void
  /** 功能降级（客户端看不到端口来源之类）；`info` 级别下也看得见。 */
  warn(message: string): void
  /** 逐调用诊断，仅 `logLevel === 'debug'` 时输出。 */
  debug(message: string): void
}

/** 已经装过 exporter 就不再装（见文件头的 ⚠️）。 */
let exporterInstalled = false

/**
 * exporter 的当前级别 —— **只升不降**。
 *
 * exporter 是全局的、只装一次，但拆包之后 `dsh-ide-git` 和
 * `dsh-ide-runs` **各有自己的 `logLevel`**。如果按"先装的那个人"定死，
 * 那么「git 用 info、runs 用 debug」时 runs 的 debug 会一行都看不见。
 * 所以级别记在模块变量里，后来者要求更细就把它抬上去。
 */
let exporterLevel: 'silent' | 'info' | 'debug' = 'silent'

/**
 * 把 exporter 的级别往上抬（`silent` < `info` < `debug`）。
 * @param level - 本次调用方要求的级别。
 */
function raiseExporterLevel(level: 'silent' | 'info' | 'debug'): void {
  if (level === 'debug') exporterLevel = 'debug'
  else if (level === 'info' && exporterLevel === 'silent') exporterLevel = 'info'
}

/**
 * 建本插件的日志面。
 * @param ctx - host 上下文，用来建具名 logger 与注册 exporter。
 * @param logLevel - 生效配置里的日志级别。
 * @returns 只含 info/debug 的日志面；`silent` 时两个方法都是空操作。
 */
export function createDevtoolsLog(
  ctx: Context,
  logLevel: 'silent' | 'info' | 'debug',
): DevtoolsLog {
  const logger = ctx.logger(LOGGER_NAME)
  raiseExporterLevel(logLevel)
  if (logLevel !== 'silent' && !exporterInstalled) {
    exporterInstalled = true
    // ⚠️ 阈值只能设成"全收"（3），级别在下面自己筛。
    // LoggerLevel 的编号是 ERROR=0, INFO=1, WARN=2, DEBUG=3（const enum，
    // isolatedModules 下只能写字面量），而 exporter 的判定是
    // `if (threshold < level) continue` —— 于是"1"会**连 warn 一起丢掉**
    // （实测：`ctx.logger.warn` 在本插件里一行都看不见），而"2"又会把 debug 放进来。
    // 一个数字表达不了"error + warn + info、但不要 debug"，所以自己筛。
    const exporter: Exporter = {
      colors: 3,
      levels: { [LOGGER_NAME]: 3 },
      export: (message) => {
        // exporter 是全局的：`levels` 只是阈值，别的插件（shutup、hmr 等）只要
        // 自己 logger 的 level 够低也会送进来。名字必须显式挡一道。
        if (message.name !== LOGGER_NAME) return
        if (message.type === 'debug' && exporterLevel !== 'debug') return
        // Logger.format 只渲染消息正文（默认模板里没有名字/时间），前缀自己拼。
        const at = new Date(message.ts).toISOString().slice(11, 23)
        const line = `${at} [${message.name}] ${Logger.format(exporter, message)}`
        if (message.type === 'error' || message.type === 'warn') console.error(line)
        else console.log(line)
      },
    }
    ctx.logger.exporter(exporter)
  }
  const emit = (method: LoggerMethod): ((message: string) => void) =>
    logLevel === 'silent' ? () => {} : (message) => {
      method.call(logger, message)
    }
  return {
    info: emit(logger.info),
    warn: emit(logger.warn),
    debug: logLevel === 'debug' ? emit(logger.debug) : () => {},
  }
}
