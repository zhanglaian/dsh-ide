/**
 * `dsh-ide-picker` — 目录选择器的宿主半边（**纯宿主包**，没有客户端半）。
 *
 * ## 为什么需要这个包（不是"为了拆包而拆包"）
 *
 * 平台默认的目录选择是自适应行 `directory-picker-auto`：它按启动时的 bind 地址
 * 与 connection 信任策略采样一次，决定挂 `native`（宿主显示器上弹访达）还是
 * `browse`（浏览器内目录浏览器）。反代 / 隧道场景下它采样到的是回环 bind，
 * 于是挂 native —— 访达弹在**宿主**屏幕上，远程浏览器点了没反应。
 *
 * 官方给的解法是在 overlay 里**钉死**交互：停掉 auto 行，直接挂 browse 那一对
 * （见 `packages/base/dsh-ide/picker.patch.yml`）。但那对行直接注册
 * `ctx.directoryPicker` 这个**单例服务**，于是撞上平台升级流程的一个窗口：
 *
 * 1. `dsh-plugin-manager` 的 `updateBundle()` 是 **remove → install** 两步
 *    （`removeBundle()` → `reload()` → `installBundle()` → `reload()`）；
 * 2. remove 那一步本 bundle 的 patch 层整层消失 → 我们那条
 *    `- id: directory-picker disabled: true` 也消失 → auto 行重新加载，
 *    在远程 / 非回环部署上解析成 browse，自己把 `directoryPicker` 注册上；
 * 3. install 那一步 auto 行又被停掉、browse 宿主行被新建。而 cordis 的
 *    `EntryGroup.update()` 是 `Promise.all(...)` 并发跑所有行的
 *    create / update —— 被停掉的 auto 行**在自己的任务里**等 fiber 销毁，
 *    新行却在另一个任务里 `init()`。两者一并发，新行注册服务时 auto 挂的
 *    browse 后端还没退干净，直接抛
 *    `service "directoryPicker" has been registered at <BrowseDirectoryPicker>`。
 * 4. cordis 的失败 fiber **不会重试**，所以插件页上那一行一直红着「异常」，
 *    直到进程重启。
 *
 * 这个包就是来消掉第 3 步的：本行**不直接注册服务**，而是像
 * `directory-picker-auto` 那样把官方 browse 后端**挂成 loader 子条目**，
 * 并且只在 `directoryPicker` **空闲时**才挂；被占用就等它释放再挂。
 * 于是升级窗口从"硬失败"变成"等几毫秒"，本行始终是绿的。
 *
 * ## 三个设计决定
 *
 * 1. **按包名挂子条目，不 `import` 官方包。** 官方 browse 后端由 dsh 安装提供
 *    （peer），从本包 `import` 它要么解析到 npm 上的一份副本（`Service` 基类
 *    不是同一个，seam 也就不是同一个），要么直接 ERR_MODULE_NOT_FOUND。
 *    走 `ctx.loader.create({ name })` 用的是**平台自己的解析**，和 yml 里
 *    insert 一行等价（auto 行就是这么干的）。
 * 2. **seam 被占用就等。** 不是"跳过"——跳过会在 auto 退干净之后留下**没人
 *    注册**的 seam，目录选择直接没了。等 + 重试才收敛到正确终态。
 * 3. **本组件自己被 HMR 重载时同样自愈。** 新实例启动时旧实例的子条目还占着
 *    seam，新实例就等；旧实例的 disposer 一移除子条目，新实例立刻挂上。
 *    这条路径也解释了为什么它必须是"等待"而不是"失败"。
 *
 * ## 降级
 *
 * 如果 seam 一直不释放（组合写错了 / 别的实现钉死了它），本组件在
 * {@link WAIT_BUDGET_MS} 之后放弃，只留一条 warn，**不抛错**：
 * 目录选择交给当时在服务的那份实现，本行保持「运行中」而不是「异常」。
 */
import type { Context } from '@deepseek-ai/cordis'
// `Entry` 只为类型；这个 import 同时把 `ctx.loader` 的类型增强带进来。
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import { createDevtoolsLog, type DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { Config, type PickerConfig } from './config.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-picker'

/**
 * 只 inject `loader`：本组件的全部动作是"往 loader 树里挂一个子条目"。
 *
 * `directoryPicker` 故意**不** inject —— inject 会要求它先存在，
 * 而本组件存在的意义恰恰是"它可能暂时被别人占用着"。
 */
export const inject = ['loader']

export { Config }
export type { PickerConfig }

/**
 * 官方 browse 后端的包名。
 *
 * 由 dsh 安装提供（见 package.json 的 peerDependencies），所以这里只写名字、
 * 不 import：`ctx.loader.create({ name })` 走平台解析，和 auto 行同一套。
 */
export const BROWSE_BACKEND = '@deepseek-ai/dsh-host-directory-picker-browse'

/** 目录选择器 seam 的服务名。 */
export const PICKER_SERVICE = 'directoryPicker'

/** 轮询间隔：升级窗口是毫秒级的，100ms 足够快又不会空转烧 CPU。 */
export const RETRY_INTERVAL_MS = 100

/** 等待预算：超过就降级（见文件头的「降级」）。 */
export const WAIT_BUDGET_MS = 30_000

/** 本组件用到的日志面（`DevtoolsLog` 的子集，测试可传假实现）。 */
export type PickerLog = Pick<DevtoolsLog, 'info' | 'warn' | 'debug'>

/** 装配选项（测试用可调参数；生产走默认值）。 */
export interface PickerModuleOptions {
  /** 日志面。 */
  readonly log: PickerLog
  /** 轮询间隔（毫秒）。 */
  readonly retryIntervalMs?: number
  /** 等待预算（毫秒）。 */
  readonly waitBudgetMs?: number
  /** 睡眠函数（测试可替换成"立即返回"，避免真等）。 */
  readonly sleep?: (ms: number) => Promise<void>
}

/** 装配句柄。 */
export interface PickerModuleHandle {
  /** 已挂上的子条目 id（还没挂上时 undefined）。 */
  readonly mountedId: () => string | undefined
  /** 第一次尝试的结论：true = 挂上了；false = 被占用 / 失败，后台仍在重试。 */
  readonly firstAttempt: Promise<boolean>
  /** 卸载：移除子条目并等它退干净（HMR 重载 / 进程退出都会走这里）。 */
  stop(): Promise<void>
}

/** 错误文本（未知抛出值也能读）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 装配"受保护的 browse 后端挂载器"。
 *
 * @param ctx - 宿主上下文（需要 `loader`）。
 * @param options - 日志与（可选的）重试参数。
 * @returns 句柄；`stop()` 会移除子条目。
 */
export function startPickerModule(ctx: Context, options: PickerModuleOptions): PickerModuleHandle {
  const log = options.log
  const retryIntervalMs = options.retryIntervalMs ?? RETRY_INTERVAL_MS
  const waitBudgetMs = options.waitBudgetMs ?? WAIT_BUDGET_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  }))

  /** 已挂上的子条目 id。 */
  let mountedId: string | undefined
  /** 已经卸载：所有循环立刻停，别再往树里挂。 */
  let stopped = false
  /** 最近一次挂载失败的原因（warn 里带出来，方便对号入座）。 */
  let lastFailure: string | undefined

  /** seam 是否已经有实现（无论是谁）。 */
  const seamOccupied = (): boolean => ctx.get(PICKER_SERVICE) !== undefined

  /** 移除一个子条目；它可能已经不在了（并发卸载），所以吞掉异常。 */
  const removeQuietly = (id: string): void => {
    try {
      ctx.loader.remove(id)
    } catch {
      /* 已经不在树里 */
    }
  }

  /** 卸掉我们挂的那个子条目，并等它的 fiber 退干净。 */
  const unmount = async (): Promise<void> => {
    const id = mountedId
    if (id === undefined) return
    mountedId = undefined
    let entry: Entry | undefined
    try {
      entry = ctx.loader.resolve(id)
    } catch {
      return
    }
    const disposal = entry.fiber?.dispose()
    ctx.loader.remove(id)
    await disposal
  }

  /**
   * 试一次：seam 空闲就挂 browse 后端，被占用 / 挂失败就返回 false（不抛）。
   *
   * @returns 这一次之后是否已经挂上。
   */
  const mountOnce = async (): Promise<boolean> => {
    if (stopped) return mountedId !== undefined
    if (mountedId !== undefined) return true
    if (seamOccupied()) return false

    const id = await ctx.loader.create({ name: BROWSE_BACKEND })

    // create 与卸载可能并发（HMR）：卸载后不要再把子条目留成孤儿。
    if (stopped) {
      removeQuietly(id)
      return false
    }

    let entry: Entry | undefined
    try {
      entry = ctx.loader.resolve(id)
    } catch {
      return false
    }
    try {
      const fiber = entry.fiber
      if (fiber === undefined) throw new Error(`import ${BROWSE_BACKEND} 没有产出 fiber`)
      // 挂载失败（典型：撞重复服务）会在这里 reject。
      await fiber.await()
    } catch (error) {
      lastFailure = messageOf(error)
      log.debug(`挂 ${BROWSE_BACKEND} 失败：${lastFailure}`)
      removeQuietly(id)
      return false
    }
    mountedId = id
    return true
  }

  /** 第一次尝试的结论（apply 不 await 整条循环，只关心"有没有立刻挂上"）。 */
  let settleFirst: (mounted: boolean) => void = () => undefined
  const firstAttempt = new Promise<boolean>((resolve) => {
    settleFirst = resolve
  })

  /** 重试循环：seam 释放的那一刻挂上；超预算就降级。 */
  const loop = async (): Promise<void> => {
    const deadline = Date.now() + waitBudgetMs
    let tries = 0
    for (;;) {
      if (stopped) {
        settleFirst(mountedId !== undefined)
        return
      }
      tries += 1
      let mounted = false
      try {
        mounted = await mountOnce()
      } catch (error) {
        lastFailure = messageOf(error)
        log.debug(`第 ${tries} 次挂载尝试异常：${lastFailure}`)
      }
      if (tries === 1) settleFirst(mounted)
      if (mounted) {
        if (tries > 1) log.info(`browse 后端已挂载（第 ${tries} 次尝试）`)
        return
      }
      if (stopped) return
      if (Date.now() >= deadline) {
        const failure = lastFailure === undefined ? '' : `；上次错误：${lastFailure}`
        log.warn(
          `等了 ${waitBudgetMs}ms 仍没能挂上 ${BROWSE_BACKEND}：${PICKER_SERVICE} 一直被占用${failure}。` +
            '目录选择暂时交给当时在服务的那份实现，本行保持运行（不再显示异常）。',
        )
        return
      }
      await sleep(retryIntervalMs)
    }
  }

  void loop().catch((error: unknown) => {
    log.warn(`目录选择器宿主半边的重试循环异常退出：${messageOf(error)}`)
  })

  return {
    mountedId: () => mountedId,
    firstAttempt,
    stop: async () => {
      stopped = true
      await unmount()
    },
  }
}

/**
 * 挂载 host 半（cordis 插件入口）。
 *
 * 注意：**不 await 整条重试循环** —— 升级窗口里可能等几十毫秒，等它会把
 * loader 的整轮 recompose 卡住。只 await 第一次尝试的结论（毫秒级）。
 *
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export async function apply(ctx: Context, config: PickerConfig): Promise<void> {
  const log = createDevtoolsLog(ctx, config.logLevel)
  if (!config.enabled) {
    log.info('loaded (enabled=false) —— 不挂 browse 后端，目录选择交给平台自己的实现')
    return
  }

  const handle = startPickerModule(ctx, { log })
  ctx.effect(() => () => handle.stop(), 'dsh-devtools-picker: browse backend')

  const mounted = await handle.firstAttempt
  if (mounted) {
    log.info(`loaded (logLevel=${config.logLevel}): ${PICKER_SERVICE} ← ${BROWSE_BACKEND}`)
  } else {
    log.debug(`loaded (logLevel=${config.logLevel}): seam 已被占用，后台等待释放`)
  }
}
