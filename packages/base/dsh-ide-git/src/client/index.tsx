/**
 * `dsh-ide-git` — 客户端半（tsdown 产物 `client/client.js`）。
 *
 * 产物形状（DSH 模块加载器的懒工厂）由 tsdown.config.ts 的 banner/footer 包出来：
 *   window.__ModuleLoader__.load({ id: 'dsh-ide-git', factory: (require) => { ... } })
 *
 * 运行时可用的裸模块只有平台种子表里的 9 个（react / react-dom / cordis /
 * dsh-client-store / dsh-client-ui-slots / dsh-client-ui-primitives /
 * dsh-client-ui-dockkit 等）。所以这里的 DSH 包导入**全部是 `import type`**，
 * 编译期被完全擦除，不会出现在 bundle 里。
 *
 * ## 拆包
 *
 * 拆包前这个文件（`dsh-ide` 的 `client/index.tsx`）一次注册了「开发工具」
 * 和「Git」两个页签、外加启动管理要用的平台终端接线。现在它只留 Git 那一半：
 * 关掉 Git 组件 = 这个 bundle 整个不加载，页签、diff 页签一起消失，
 * 而启动管理那一半完全不受影响（它在 `dsh-ide-runs` 里）。
 *
 * ## 注册的 UI
 *
 * | 槽 | key / id | 作用 |
 * |---|---|---|
 * | `devtools.panel.pane` | `git` | 开发面板里的「Git」页（右栏唯一入口；旧独立页签已退役） |
 * | `conversation.view` | `devtools-diff` | 会话内容区里的 diff 页签，**点文件时才注册**，标题 = 文件名 |
 * | `ctx.ideConfig` | 节 `git` | 左侧栏「IDE 配置」Git 域里的「提交信息」节（开关行 + 自定义面板） |
 * | `ctx.ideConfig` | 节 `git.path` | Git 域里的「Git 路径」节（路径行 + 目录选择面板） |
 * | `ctx.ideConfig` | 节 `git.config` | Git 域里的「只读配置」节（order 90；只有面板） |
 * | `ide.config.panel` | `git` | 提交信息节面板：模型 / 推理等级 / 提示词编辑器 |
 * | `ide.config.panel` | `git.path` | Git 路径节面板：选择 Git 目录并写回 |
 * | `ide.config.panel` | `git.config` | 只读配置节面板：loader 生效值只读网格 |
 *
 * 旧「开发工具 → Git」页签（`devtools.settings.tab`）已在票 13 删除：页里的只读
 * loader 配置搬进 IDE 配置的 `git.config` 节，旧页面不再维护第二份入口。
 *
 * ⚠️ 曾经还有一个 `main` 面板（左侧导航「变更」）+ `sidebar.panellist` 图标。
 * 已按用户要求删掉：diff 只在会话内容区展示，交互对齐 VSCode 的"点文件 → 内容区
 * 出现一个以文件名命名的预览页签"。
 *
 * ⚠️ 底部工作台里也曾有一份 Git 页，已按用户要求删掉（2026-12-09："把底部控制台
 * 里面的 git菜单删除"）：Git 现在只活在右栏开发面板里，底部控制台的「＋」菜单
 * 不再提供 Git 页。
 */
import type { Context } from '@deepseek-ai/cordis'
// 这几个只有类型副作用：它们用 `declare module '@deepseek-ai/cordis'` 把
// remote / slots / sidebarRight / sidebarRightTabs / layout 挂到 Context 上。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { installGitClient, TYPERT_REMOTE } from './remote.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'
import { installPlatformFiles } from './scm/platform-file.js'
import { installEditorOpen } from './scm/editor-open.js'
import { installOfficialDiff } from './scm/official-diff.js'
import { GitGroupPanel } from './git-group-panel.js'
import { GitLoaderConfigPanel } from './git-loader-config.js'
import { GitPathPanel } from './git-path-panel.js'
import { GitDirectoryPickerOverlayHost } from './git-path-picker.js'
import {
  GIT_CONFIG_IDE_CONFIG_GROUP_ID,
  GIT_IDE_CONFIG_GROUP_ID,
  GIT_PATH_IDE_CONFIG_GROUP_ID,
  installGitIdeConfig,
} from './ide-config.js'
import { mountDiffTab, unmountDiffTab } from './scm/state.js'
import { ConversationDiffView } from './scm/diff-panel.js'
import { GitPane } from './scm/scm-panel.js'
// 类型副作用：把 `Context.ideConfig` 声明 merge 进来。贡献方只依赖 shared，
// 不为一个类型去 import 别人的 bundle（服务在根上下文上，形状只有一份）。
import type {} from '@zhangzhian/dsh-ide-shared/ide-config'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-git'

/**
 * apply() 之前必须就绪的客户端服务。
 *
 * ⚠️ `remote.git` 不在这个列表里：它是一个独立的 cordis 服务键，由
 * apply() 里的 `$mount` 动态创建，写进静态 inject 会永远等不到（死锁）。
 * 正确做法是 $mount 之后用动态 `ctx.inject([...], cb)` 等它出现
 * （对照 @deepseek-ai/dsh-experimental-client-ui-voice-input 的
 * `ctx.inject(["remote.speech", ...], registerUi)`）。
 */
export const inject = ['remote']

/**
 * 开发面板里「Git」页的 id / order / 槽名。
 *
 * ★ 旧做法是给右栏注册一个独立的 `devtools-git` 页签类型（`sidebarRightTabs`）。
 *   票 04 起右栏**只有**「开发」面板一个入口：Git 变成面板里的一页，由工作台壳
 *   声明的会话级子槽 `devtools.panel.pane` 渲染。旧页签类型已删除 —— 老会话里
 *   持久化的 `devtools-git` 页签由工作台的迁移计划收进面板（见
 *   `dsh-ide-workbench/src/client/dev-panel/tab-migration.ts`）。
 *
 * ⚠️ 槽名是**跨 bundle 的字符串契约**：槽由 `@zhangzhian/dsh-ide-workbench`
 *   的面板壳在运行时声明，本包**不 import 它的运行时值**（组件包必须能在外壳
 *   缺席的组合里单独加载；那时 `slots.inject` 静默不执行，Git 页自然消失，其余
 *   功能照常）。`slots.inject` / `slots.register` 的键被约束成 `keyof SlotMap`，
 *   所以下面补一条类型声明；运行时不做这个校验。
 */
const PANEL_PANE_SLOT = 'devtools.panel.pane'

/** 面板里「Git」页的 id（工作台壳按这个 id 配 Git 图标）。 */
const PANEL_PANE_ID = 'git'

/** 面板里「Git」页的顺序：文件 10 → Git 20 → Maven 30 → 运行 40。 */
const PANEL_PANE_ORDER = 20

/*
 * 「开发工具」设置页的页签槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**字符串契约**：那条导航项和页签框由外壳包
 *    `@zhangzhian/dsh-ide-settings` 拥有，但我们**不 import 它的运行时值** ——
 *    组件包必须能在外壳缺席的组合里单独加载。而 `slots.inject` / `slots.register`
 *    的键被约束成 `keyof SlotMap`，所以这里补一条声明；运行时不做这个校验，类型上
 *    不补就过不了 `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * 「IDE 配置」某一节下方的自定义面板（id = 节 id）。
     *
     * 槽由 `@zhangzhian/dsh-ide-config` 的页面声明；本包只按字符串契约注册
     * `git` 那一块，不 import 外壳的运行时值（外壳缺席时 `slots.inject` 静默
     * 不执行 —— Git 其余界面照常）。
     */
    'ide.config.panel': { kind: 'list'; scope: 'root' }
    /** 开发面板里的一页（会话级 list 子槽；本包贡献「Git」页）。 */
    'devtools.panel.pane': {
      kind: 'list'
      scope: 'session'
      owner: {
        /** 面板壳把右栏页签的 `useTabInfo` 注入面原样传下来。 */
        readonly useTabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').UseSidebarRightTabInfo | undefined
        /** 面板壳取好的页签实时信息快照（openResource / fullscreen 的入口）。 */
        readonly tabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').SidebarRightTabInfo | undefined
      }
    }
  }
}

/** 「IDE 配置」子槽名（字符串契约；页面按节 id 取面板）。 */
const IDE_CONFIG_PANEL_SLOT = 'ide.config.panel'

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // ① 先把 Remote 命名空间挂上；await 之后 `remote.git` 这个服务才存在。
  await ctx.remote.$mount(TYPERT_REMOTE)

  // ② 命名空间服务出现后再进它的作用域：cordis 不允许读没有 inject 的服务键，
  //    而它又是 ① 才创建的，所以只能用动态 inject 等。
  //
  //    ⚠️ `remote.git` 必须写进 inject 列表。漏掉的话下面 `scoped.remote.git`
  //    会抛 "cannot get property ... without inject"，而它是在 inject 回调里抛的 ——
  //    回调被整个中断，后面的页签注册全部不执行，界面上只表现为
  //    「这类内容还没有可用的查看方式」，**一点错误信息都没有**。
  const ui = ctx.inject(
    ['remote.git', 'slots', 'sidebarRight', 'locale'],
    (scoped) => {
      // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
      //    ★ 语言本身由 DSH 统一管（设置 → 通用 → 语言），插件**不**做语言设置项；
      //    切语言时槽 outlet 会重渲染，`t()` 自然取到新词（见 locale/index.ts）。
      installLocale(scoped.locale)
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
        'dsh-devtools-git: dictionaries',
      )
      // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
      // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
      // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
      // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
      for (const [language, dictionary] of EXTRA_LOCALES) {
        scoped.effect(
          () => scoped.locale.register(LOCALE_NS, language, dictionary),
          `dsh-devtools-git: dictionaries (${language})`,
        )
      }

      // 在这里抓住命名空间对象；UI 组件之后从 installGitClient 取。
      const git = scoped.remote.git
      installGitClient({
        // ⚠️ 这里的每个箭头函数都必须**原样转发**，包括参数个数：
        //    客户端 `prepareInvocation` 按 descriptor 的 `parameters` 装配 args，
        //    host 侧 SRC 会校验实参个数与名字，少一个就报参数不匹配。
        git: {
          diagnostics: (sessionId) => git.diagnostics(sessionId),
          workspace: (sessionId) => git.workspace(sessionId),
          workspaceStream: (sessionId, signal) => git.workspaceStream(sessionId, signal),
          diff: (sessionId, repo, path, staged) => git.diff(sessionId, repo, path, staged),
          branches: (sessionId, repo) => git.branches(sessionId, repo),
          remotes: (sessionId, repo) => git.remotes(sessionId, repo),
          stashList: (sessionId, repo) => git.stashList(sessionId, repo),
          tags: (sessionId, repo) => git.tags(sessionId, repo),
          history: (sessionId, repo, limit, all) => git.history(sessionId, repo, limit, all),
          graph: (sessionId, repo, limit, all) => git.graph(sessionId, repo, limit, all),
          commitFiles: (sessionId, repo, sha) => git.commitFiles(sessionId, repo, sha),
          commitDiff: (sessionId, repo, sha, path) => git.commitDiff(sessionId, repo, sha, path),
          commandLog: (sessionId) => git.commandLog(sessionId),
          identity: (sessionId, repo) => git.identity(sessionId, repo),
          init: (sessionId, dir) => git.init(sessionId, dir),
          stage: (sessionId, repo, paths) => git.stage(sessionId, repo, paths),
          unstage: (sessionId, repo, paths) => git.unstage(sessionId, repo, paths),
          discard: (sessionId, repo, paths) => git.discard(sessionId, repo, paths),
          deleteUntracked: (sessionId, repo, paths) => git.deleteUntracked(sessionId, repo, paths),
          applyPatch: (sessionId, repo, path, direction, patch) =>
            git.applyPatch(sessionId, repo, path, direction, patch),
          commit: (sessionId, repo, message, amend, all, flags) =>
            git.commit(sessionId, repo, message, amend, all, flags),
          undoLastCommit: (sessionId, repo) => git.undoLastCommit(sessionId, repo),
          switchBranch: (sessionId, repo, name, create) =>
            git.switchBranch(sessionId, repo, name, create),
          checkoutRef: (sessionId, repo, ref) => git.checkoutRef(sessionId, repo, ref),
          createBranch: (sessionId, repo, name, from) => git.createBranch(sessionId, repo, name, from),
          renameBranch: (sessionId, repo, from, to) => git.renameBranch(sessionId, repo, from, to),
          deleteBranch: (sessionId, repo, name, force, remote) =>
            git.deleteBranch(sessionId, repo, name, force, remote),
          setUpstream: (sessionId, repo, branch, upstream) =>
            git.setUpstream(sessionId, repo, branch, upstream),
          merge: (sessionId, repo, ref) => git.merge(sessionId, repo, ref),
          mergeAbort: (sessionId, repo) => git.mergeAbort(sessionId, repo),
          cherryPickAbort: (sessionId, repo) => git.cherryPickAbort(sessionId, repo),
          cherryPickContinue: (sessionId, repo) => git.cherryPickContinue(sessionId, repo),
          rebase: (sessionId, repo, ref) => git.rebase(sessionId, repo, ref),
          rebaseAbort: (sessionId, repo) => git.rebaseAbort(sessionId, repo),
          rebaseContinue: (sessionId, repo) => git.rebaseContinue(sessionId, repo),
          cherryPick: (sessionId, repo, ref) => git.cherryPick(sessionId, repo, ref),
          fetch: (sessionId, repo, remote, prune) => git.fetch(sessionId, repo, remote, prune),
          pull: (sessionId, repo, rebase) => git.pull(sessionId, repo, rebase),
          push: (sessionId, repo, setUpstream, force, tags) =>
            git.push(sessionId, repo, setUpstream, force, tags),
          sync: (sessionId, repo, rebase) => git.sync(sessionId, repo, rebase),
          addRemote: (sessionId, repo, name, url) => git.addRemote(sessionId, repo, name, url),
          removeRemote: (sessionId, repo, name) => git.removeRemote(sessionId, repo, name),
          setRemoteUrl: (sessionId, repo, name, url, push) =>
            git.setRemoteUrl(sessionId, repo, name, url, push),
          stashPush: (sessionId, repo, includeUntracked, message, keepIndex) =>
            git.stashPush(sessionId, repo, includeUntracked, message, keepIndex),
          stashApply: (sessionId, repo, index, pop) => git.stashApply(sessionId, repo, index, pop),
          stashDrop: (sessionId, repo, index) => git.stashDrop(sessionId, repo, index),
          stashClear: (sessionId, repo) => git.stashClear(sessionId, repo),
          createTag: (sessionId, repo, name, ref, message) =>
            git.createTag(sessionId, repo, name, ref, message),
          deleteTag: (sessionId, repo, name) => git.deleteTag(sessionId, repo, name),
          setIdentity: (sessionId, repo, userName, userEmail, global) =>
            git.setIdentity(sessionId, repo, userName, userEmail, global),
          storeCredential: (sessionId, repo, host, protocol, username, password, persist) =>
            git.storeCredential(sessionId, repo, host, protocol, username, password, persist),
          addToGitignore: (sessionId, repo, paths) => git.addToGitignore(sessionId, repo, paths),
          effectiveConfig: () => git.effectiveConfig(),
          gitPathSettings: () => git.gitPathSettings(),
          saveGitPathSettings: (patch) => git.saveGitPathSettings(patch),
          commitMessageSettings: () => git.commitMessageSettings(),
          commitMessageCatalog: () => git.commitMessageCatalog(),
          commitMessageReasoning: (route, signal) => git.commitMessageReasoning(route, signal),
          saveCommitMessageSettings: (patch) => git.saveCommitMessageSettings(patch),
          generateCommitMessage: (sessionId, repo, request, signal) =>
            git.generateCommitMessage(sessionId, repo, request, signal),
        },
      })

      /*
        ── 平台文件预览（图片 / PDF / Office…）的接入点 ──

        ★ 复用平台自己的预览，不自己写：官方以后加新预览器我们不用改一行
        （用户："如果你可以引用我就不需要开发了"）。

        两样都用 `ctx.get()` 可选读：
          • `documentPreviews` 注册表 —— 判断"这个后缀平台有没有专门预览器"；
          • `sidebarRight.openResource` —— 真的把文件打开到右栏。
        ⚠️ 不能写进上面那个 inject 列表：缺一个服务整个回调都不跑，
        页签注册会一起消失，而且界面上一点错误都没有。
      */
      installPlatformFiles({
        lookup: {
          get: (name: string) => ctx.get(name),
        },
        sidebar: {
          // ⚠️ options 要**原样转发**：`preferNewPane` 就在里面（少转一个参数，
          //    平台预览就会把 Git 面板顶掉，而且一点错都不报）。
          openResource: (address: string, options?: { preferNewPane?: boolean }) => {
            scoped.sidebarRight.openResource(address, options)
          },
          /*
           * 内容区 diff 打开前要退出全屏（全屏右栏会盖住它）。这里和 openResource
           * 一样必须显式转发 —— 少一个方法，platform-file 里看到的就是 undefined，
           * 退出全屏静默失败（真机回归）。openResource 的 options 同理不能丢。
           */
          exitFullscreen: () => {
            /*
             * 本包解析到的 peer 类型仍是旧版（没有 exitFullscreen）；运行时宿主
             * 是 0.4 就有。用可选能力探测，老宿主缺少时 platform-file 会安全返回 false。
             */
            const service = scoped.sidebarRight as unknown as { exitFullscreen?: () => void }
            service.exitFullscreen?.()
          },
        },
      })

      /*
       * 「在编辑器中打开」（SCM 文件右键菜单）。
       * 编辑器属于 `dsh-ide-files`（另一个 bundle），它挂在根上下文上的
       * `devtoolsFilesNav` 提供 `openAt(sessionId, 工作区相对路径, line)`。
       * 同样用 `ctx.get()` 可选读：文件插件缺席时菜单仍可点，只是给一句提示。
       */
      installEditorOpen({ lookup: { get: (name: string) => ctx.get(name) } })

      /*
        ── 官方「代码审查和变更」的本地 diff（0.2.2 起） ──

        用户要求："中间预览用官方的；自己的先别删，老用户没升级时兜底。"

        官方**界面**拿不到（`ChangesTab` 没导出、正文还依赖右栏页签上下文），
        但官方**数据**拿得到：`remote.forgePanel.localDiff(...)` 是宿主 Remote 上的
        公开方法，算的就是官方面板里那份 diff。中间页签改成优先用它（+ 平台官方
        `DiffBlock` 渲染），读不到再退回本插件自己的 `remote.git.diff` —— 细节见
        `scm/official-diff.ts` 的文件头。

        ⚠️ 用 `ctx.get()` 可选读，**不能**写进上面那个 inject 列表：老版本 DSH
        没有 forge 套件，写进去整个回调都不跑，Git 面板会整个消失（而且一点错都不报）。
      */
      installOfficialDiff({ lookup: { get: (name: string) => ctx.get(name) } })

      // ⑨ 开发面板里的「Git」页 —— 本包在右栏的**唯一**入口。
      //
      // ★ 右栏页签类型不归本包了：工作台的「开发」面板壳以 `priority:'extension'`
      //   接管平台内置的 `files` kind。Git 只是面板里的一页（id/order/label 由本包
      //   声明，图标由壳按 id 配）。面板正文 keep-alive（切页只隐藏不卸载），所以
      //   `scm/state.ts` 里的当前仓库 / 选中文件 / 折叠状态在切图标后原样保留。
      //
      // ★ 壳没装时 `slots.inject` 静默不执行 —— 那是设计：Git 包仍能独立加载
      //   （diff 页签、设置页照常），只是右栏没有 Git 入口。
      scoped.slots.inject(PANEL_PANE_SLOT, () =>
        scoped.slots.register(
          {
            name: PANEL_PANE_SLOT,
            id: PANEL_PANE_ID,
            order: PANEL_PANE_ORDER,
            // 页名由贡献方声明（图标列 aria-label / tooltip 用它），跟随语言。
            label: () => t('tab.title'),
          },
          GitPane,
        ),
      )

      // ── 底部工作台的 Git 页：**已删**（用户要求） ────────────────────────
      //
      // 这里原来用动态 `inject(['devtoolsWorkbench'])` 把同一块 `ScmPanel` 再注册
      // 一份到工作台底部控制台的「＋」菜单（order 100）。用户 2026-12-09 要求
      // "把底部控制台里面的 git菜单删除"，所以整块删掉了。
      //
      // ★ 现在 Git 页**只有**上面 `devtools.panel.pane` 那一个入口（右栏「开发」
      //   面板里的一页）。参考实现（DSH-better-sidebar）里底部工作台能打开它注册
      //   的全部页签类型，但那是它的产品决定，不是我们的 —— 别再照着加回来。

      // ── 会话内容区的 diff 页签（需求三） ──────────────────────────────
      //
      // 这里**不在加载时就注册**：VSCode 里没点文件时内容区不该有 diff 页签。
      // 注册动作交给 `openDiffTab()`（用户点文件时调用），它需要 `slots.register`
      // 这个能力，所以在这里把带组件的注册函数交给 state 模块。
      //
      // ⚠️ 实测（2026-02-14）：`conversation.view` 的页签**只有在会话有内容之后
      // 才会出现**。平台的 `ConversationSessionHeader` 里写着
      // `showTabs = !hideChrome && tabs.length > 1`，而 `hideChrome` 传的是
      // "会话是不是空白"（`renderSlot('conversation.session.header', { hideChrome: blank })`）。
      // 空白会话（hero 状态）整个标题栏都不渲染 —— 这是平台行为，不是注册失败。
      // 空白会话点文件时面板里会给一句提示（见 `scm-panel.tsx` 的 `data-scm-tab-hint`）。
      scoped.slots.inject('conversation.view', () => {
        mountDiffTab((options) =>
          scoped.slots.register(
            {
              name: 'conversation.view',
              id: options.id,
              order: options.order,
              label: options.label,
            },
            ConversationDiffView,
          ),
        )
        return () => {
          unmountDiffTab()
        }
      })

      /*
       * ⚠️ 这里原来注册过 `sidebar.footer.action`（侧边栏底部的分支指示器，
       * VSCode 状态栏的对应物）。**已按用户要求删掉**（2026-10-23："这个红框的
       * git 分支去掉吧"）—— 分支信息在 Git 面板的仓库行里本来就有，侧边栏底部
       * 那颗还常驻在"新会话 / 更多"旁边，属于重复信息。
       * 连带删掉的还有 `ScmState.summary` 那套摘要与 `BranchIndicator` 组件：
       * 只给这一个指示器用的状态不值得每 3 秒算一遍。
       */

      /*
       * 旧「开发工具 → Git」页签已删除（票 13）。
       *
       * 旧页面只剩两样东西：AI 编辑器（票 06 已搬进 Git 节）与只读 loader 配置。
       * Domain-first 收口按 spec.md:179 拆成两节：`git`（提交信息，order 10）与
       * `git.config`（只读配置，order 90）；之后又加了 `git.path`（Git 路径，order 20）。
       * 三节各自一块 `ide.config.panel`（id = 节 id）。
       * 同一项配置不在两个入口各有一份可改控件（spec 维护者故事）。
       */

      /*
       * 「IDE 配置」里的 Git 节（票 06）。
       *
       * ★ 用**动态** `inject(['ideConfig'])`：登记面由外壳包 `dsh-ide-config`
       *   挂在根上下文上。外壳不在的组合里这段不执行 —— 那是设计：Git 的其余
       *   界面（右栏面板、diff 页签）照常，不能因为少一个外壳就整块回调中断。
       * ★ `register()` 的注销闭包交给 `effect`：外壳卸载 / Git 卸载时组一起撤掉，
       *   否则页面会留下一个点不动的空组。
       */
      scoped.inject(['ideConfig'], (configScope) => {
        configScope.effect(
          () => installGitIdeConfig(configScope.ideConfig),
          'dsh-devtools-git: ide config group',
        )
      })

      /*
       * Git 三节的自定义面板：提交信息编辑器 / Git 目录选择 / 只读 loader 配置。
       *
       * 槽 `ide.config.panel` 由「IDE 配置」页在 `main` 注册时声明；页面按**节 id**
       * 取面板，所以这里的三个 `id` 必须分别与上面的 `GIT_IDE_CONFIG_GROUP_ID` /
       * `GIT_PATH_IDE_CONFIG_GROUP_ID` / `GIT_CONFIG_IDE_CONFIG_GROUP_ID` 相同。
       * 不 import 外壳的组件，也不读设置弹层的 context。
       */
      scoped.slots.inject(IDE_CONFIG_PANEL_SLOT, () => {
        const disposeCommitMessage = scoped.slots.register(
          {
            name: IDE_CONFIG_PANEL_SLOT,
            id: GIT_IDE_CONFIG_GROUP_ID,
          },
          GitGroupPanel,
        )
        let disposePath: (() => void) | undefined
        try {
          disposePath = scoped.slots.register(
            {
              name: IDE_CONFIG_PANEL_SLOT,
              id: GIT_PATH_IDE_CONFIG_GROUP_ID,
            },
            GitPathPanel,
          )
          const disposeConfig = scoped.slots.register(
            {
              name: IDE_CONFIG_PANEL_SLOT,
              id: GIT_CONFIG_IDE_CONFIG_GROUP_ID,
            },
            GitLoaderConfigPanel,
          )
          return () => {
            disposeConfig()
            disposePath?.()
            disposeCommitMessage()
          }
        } catch (error) {
          disposePath?.()
          disposeCommitMessage()
          throw error
        }
      })

      // 「Git 路径」节的目录选择对话框：平台应用内目录浏览器的常驻宿主。
      scoped.slots.inject('shell.overlay', () =>
        scoped.slots.register(
          { name: 'shell.overlay', id: 'devtools.git.directory-picker' },
          GitDirectoryPickerOverlayHost,
        ),
      )
    },
  )
  await ui
}
