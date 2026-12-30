/**
 * 工作区遍历器 —— 一个**纯骨架**：从工作区根开始 BFS，把「文件」交给调用方。
 *
 * 这个模块对业务一无所知：它不拼正则、不读文件内容、不认识任何扩展名。
 * 它只负责「怎么走」：跳哪些目录、怎么去环、什么时候到时限、什么时候算截断。
 * 「这个文件要不要处理、处理它」由调用方通过 {@link WalkWorkspaceOptions}
 * 里的两个回调决定。
 *
 * ## 为什么抽出来
 *
 * 同一套遍历现在有两个消费者：
 *
 * 1. 现有「在文件中查找」`GET /devtools-files/search`（见 `routes.ts` 的
 *    `handleSearch`）—— 这里是**唯一**实现，不是复制；
 * 2. 声明索引 `GET /devtools-files/declarations`（见 `search/declaration-index.ts`）
 *    —— 同一份跳过目录集合、同一个「读不出就跳过」策略，只是逐文件做的是声明匹配
 *    而不是正文匹配。它**不**传总时限（构建在后台按工作区常驻，请求不等它）。
 *
 * 两套规则各写一遍的话，「跳过 `node_modules`」这类决定迟早分叉，而分叉的表现
 * 是「同一个文件在一个入口能搜到、在另一个入口搜不到」。所以遍历骨架只留一份。
 *
 * ## 为什么是 BFS 而不是递归
 *
 * 结果按「浅层文件优先」出现更符合直觉（根目录的 `pom.xml` 比
 * `src/main/java/…` 里第 400 个文件更可能是用户要找的）。BFS 天然给出这个顺序，
 * 而且时限到了停在哪儿就是哪儿，不会因为某一棵深子树把前面的结果都拖没。
 *
 * ## 软链接
 *
 * 遍历器**从不自己解析或跟随条目**：目录项的类型和 `target` 都直接来自
 * `ctx.fs.listDir` —— 那是后端自己的分类（lstat 语义的后端会把软链接报成
 * `'other'`，于是整条跳过；跟随语义的后端会把软链接解析成真实目标）。
 * 遍历器额外做的只有用 `targetKey` 去环：同一个目录（哪怕从两条路径进来）
 * 只列一次，所以软链接成环也不会让遍历转圈。
 */

import type { FsDirEntry, FsTarget } from '@deepseek-ai/dsh-fs'
import { WORKSPACE_SKIP_DIRS_DEFAULT } from '@zhangzhian/dsh-ide-shared/search'

/**
 * 遍历时跳过的目录名（**保守**名单）。
 *
 * 这些目录的特点是「内容不是用户写的、文件极多、几乎不会有人想在里面搜」。
 * 和 `.gitignore` 无关 —— 工作区里可能有没被 ignore 的 `node_modules`（本地
 * `link:` 开发就是这样），而扫它只会把时限烧光。
 *
 * 名单本身在 shared（客户端文件名索引也用同一份，见
 * `@zhangzhian/dsh-ide-shared/search` 的 `WORKSPACE_SKIP_DIRS_DEFAULT`），
 * 这里只是别名：遍历器是它唯一的宿主消费者。
 *
 * 只看**条目名**（不是相对路径），所以任何层级上叫这些名字的目录都会被跳过。
 */
export const WORKSPACE_SKIP_DIRS: ReadonlySet<string> = WORKSPACE_SKIP_DIRS_DEFAULT

/**
 * 遍历器真正用到的宿主能力 —— **只有列目录**。
 *
 * 故意写成结构类型而不是直接收 `Context`：这样单测造一个
 * `{ fs: { listDir } }` 就够了，也把「遍历器不碰读内容 / stat / resolve」
 * 这件事写进了签名里。
 */
export interface WalkContext {
  readonly fs: {
    /**
     * 列出目录的直接子项（宿主 `ctx.fs.listDir` 的形状）。
     *
     * @param target - 已经解析好的目录目标。
     * @returns 目录项；`type` / `target` / `size` 由后端负责。
     */
    listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
  }
}

/** 一次遍历的选项。 */
export interface WalkWorkspaceOptions {
  /**
   * 本次遍历的总时限（毫秒），从 `walkWorkspace` 被调用的那一刻算起。
   *
   * 到点就返回已拿到的部分结果（`complete: false`），不抛错。
   */
  readonly deadlineMs: number
  /**
   * 本次遍历用的跳过目录名集合。缺省是 {@link WORKSPACE_SKIP_DIRS}。
   *
   * 给调用方留的注入点：声明索引想用更激进的跳过表（`vendor` / `site-packages`
   * 这类只有声明索引用得起的目录），而全文查找必须保守 —— 两个入口共用
   * 遍历骨架，但不该被迫共用同一张表。
   */
  readonly skipDirs?: ReadonlySet<string>
  /**
   * 这个文件要不要交给 {@link onFile} 处理。默认所有普通文件都处理。
   *
   * 业务过滤（按扩展名、按尺寸……）放这里，遍历器不内置任何规则。
   * 必须是**同步、无副作用**的判定；返回 `false` 的文件不计入 `scanned`。
   *
   * @param entry - 目录项（`name` / `size` 都可读）。
   * @returns 要处理时为 `true`。
   */
  readonly shouldReadFile?: (entry: FsDirEntry) => boolean
  /**
   * 处理一个文件。
   *
   * 返回 `false` 表示**主动停下**（调用方自己的上限到了，例如命中数满）；
   * 遍历器会把它记成 `stopped: 'limit'`，`complete` 仍为 `true`。
   *
   * **抛错表示这个文件静默跳过**（二进制 / 非 UTF-8 / 读失败）—— 遍历继续，
   * 该文件不计入 `scanned`。调用方把「读内容」放在这里，读失败就让
   * `ctx.fs.readText` 抛出来，不需要自己 try/catch。
   *
   * @param entry - 目录项。
   * @param rel - 相对工作区根的路径（`/` 分隔，工作区根是空串）。
   * @returns `false` 停止整次遍历；其它值继续。
   */
  readonly onFile: (
    entry: FsDirEntry,
    rel: string,
  ) => boolean | void | Promise<boolean | void>
}

/** 遍历提前停下的原因。 */
export type WalkStopReason =
  /** 到总时限了：工作区没走完，结果可能缺。 */
  | 'deadline'
  /** `onFile` 返回了 `false`：调用方自己的上限到了。 */
  | 'limit'

/** 一次遍历的结果。 */
export interface WalkWorkspaceResult {
  /** 是否在时限内**走完了**整个工作区（`stopped === 'deadline'` 时为 `false`）。 */
  readonly complete: boolean
  /**
   * 成功交给 `onFile` 且没有抛错的文件数。
   *
   * 撞上限的那一个也算（它的内容确实被读了）；`shouldReadFile` 挡掉的、
   * 读失败的、目录都不算。
   */
  readonly scanned: number
  /** 提前停下的原因；完整走完时为 `undefined`。 */
  readonly stopped: WalkStopReason | undefined
}

/**
 * 从工作区根开始 BFS，把每个「要处理的文件」交给 `onFile`。
 *
 * 遍历的顺序、跳过规则、时限与去环由本函数统一负责；业务只通过
 * {@link WalkWorkspaceOptions.shouldReadFile} / {@link WalkWorkspaceOptions.onFile}
 * 参与。目录读不出来（权限 / 已被删）静默跳过，不打断整次遍历 ——
 * 这两个接口都是「尽力而为」的查询，不该因为一棵子树坏掉就整体失败。
 *
 * @param ctx - 只需要 `fs.listDir` 的宿主上下文（测试可传最小假对象）。
 * @param root - 工作区根目标。
 * @param options - 时限、文件过滤与逐文件回调。
 * @returns `{ complete, scanned, stopped }`。
 */
export async function walkWorkspace(
  ctx: WalkContext,
  root: FsTarget,
  options: WalkWorkspaceOptions,
): Promise<WalkWorkspaceResult> {
  const startedAt = Date.now()
  const expired = (): boolean => Date.now() - startedAt > options.deadlineMs
  const skipDirs = options.skipDirs ?? WORKSPACE_SKIP_DIRS
  let scanned = 0
  let stopped: WalkStopReason | undefined
  /*
   * 已经列过的目录：`targetKey` 相等 = 同一个目录。
   * 这挡的是软链接成环（A → B → A），也让两条路径指向同一目录时只扫一次。
   */
  const visited = new Set<string>()
  const queue: { readonly rel: string; readonly target: FsTarget }[] = [{ rel: '', target: root }]

  scan: while (queue.length > 0) {
    // 目录之间也要查时限：一个巨大目录列完之后，不该再排新目录进去。
    if (expired()) {
      stopped = 'deadline'
      break
    }
    const dir = queue.shift()
    if (dir === undefined) break
    if (visited.has(dir.target.targetKey)) continue
    visited.add(dir.target.targetKey)
    let entries: FsDirEntry[]
    try {
      entries = await ctx.fs.listDir(dir.target)
    } catch {
      // 读不出的目录（权限、被删）：跳过，不打断整次遍历。
      continue
    }
    for (const entry of entries) {
      // 逐条目也查时限：目录项可能很多，不能等整层走完才停。
      if (expired()) {
        stopped = 'deadline'
        break scan
      }
      const rel = dir.rel === '' ? entry.name : `${dir.rel}/${entry.name}`
      if (entry.type === 'directory') {
        if (skipDirs.has(entry.name)) continue
        queue.push({ rel, target: entry.target })
        continue
      }
      if (entry.type !== 'file') continue
      if (options.shouldReadFile !== undefined && !options.shouldReadFile(entry)) continue
      let step: boolean | void
      try {
        step = await options.onFile(entry, rel)
      } catch {
        // 处理失败（读不出正文 / 二进制 / 解码失败）：静默跳过这个文件。
        continue
      }
      scanned += 1
      if (step === false) {
        stopped = 'limit'
        break scan
      }
    }
  }

  return { complete: stopped !== 'deadline', scanned, stopped }
}
