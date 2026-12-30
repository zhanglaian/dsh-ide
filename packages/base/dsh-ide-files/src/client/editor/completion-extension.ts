/**
 * 补全扩展的**装配层**（票 03 / 0.8 Track A1）：内置弹窗 + 内置键盘 + 平台令牌配色。
 *
 * ## 用 CodeMirror 的什么
 *
 * - `autocompletion({ override: [source] })`：内置弹窗、内置过滤/排序/渲染，不自绘；
 * - `defaultKeymap: true`：Esc / ↑↓ / PageUp·PageDown / Enter 由内置
 *   `completionKeymap` 接管。它在 6.20.3 里以 `Prec.highest` 注册，弹窗打开时先于
 *   编辑器最前面的键位分派器（`keymap/extension.ts` 的 `any` 绑定）执行；弹窗关闭时
 *   这些命令返回 `false`，按键继续落到分派器与原有绑定（行为不变）。核对结论：
 *   - `Ctrl-Space`：内置 `completionKeymap` 已绑 `startCompletion`，这里再显式绑一次
 *     （票面要求的显式绑定；重复绑定同一条命令，先命中的返回 true 后停止）；
 *   - `Tab`：★ 6.20.3 的内置 `completionKeymap` **没有** Tab 绑定（只有 Enter），
 *     而规格要求 Tab 也能插入。所以这里补一条 `Tab → acceptCompletion`（弹窗打开时
 *     接受；关闭时 `acceptCompletion` 返回 false，继续落到既有的 `indentWithTab`），
 *     不改全局键位注册表（`keymap/registry.ts` 的 IDEA 模板里没有 Tab）；
 *   - `Esc` / `Enter` / ↑↓：全部走内置绑定，本扩展不重复接管。
 *
 * ## 取消
 *
 * CodeMirror 的 autocomplete ViewPlugin 在视图销毁时**不** abort 在途查询（6.20.3
 * 实测：插件类没有 `destroy()`），所以这里挂一个只做清理的 ViewPlugin：切文件 /
 * 关页签销毁视图、或语言表变化重配 Compartment 时，调
 * {@link createCompletionSource} 返回的 `abort()`，把 `AbortSignal` 传到宿主。
 *
 * ## 配色 / 尺寸
 *
 * 只给补全弹窗写样式，且**只用平台令牌**（`var(--dsw-*)`，见 `theme.ts` 的皮肤
 * 契约）：浅色/深色由平台换令牌自动跟随，不写死颜色。选择器刻意用两个类
 * （`.cm-tooltip.cm-tooltip-autocomplete`）压过 `@codemirror/autocomplete` 基础主题
 * 里 `&light`/`&dark` 选中色规则的优先级 —— 否则内置主题的蓝底会盖掉平台令牌。
 */
import {
  acceptCompletion,
  autocompletion,
  startCompletion,
  type CompletionSource,
} from '@codemirror/autocomplete'
import { Prec, type Extension } from '@codemirror/state'
import { EditorView, ViewPlugin, keymap } from '@codemirror/view'
import {
  AUTO_TRIGGER_DELAY_MS,
  COMPLETION_LIMIT,
  createCompletionSource,
  type CompletionHost,
} from './completion.js'

/** 补全弹窗样式（仅弹窗；颜色/边框/圆角/字体全部来自平台令牌）。 */
const completionTheme = EditorView.theme({
  /*
   * 弹窗外壳。
   *
   * ★ 底色是**跟随主题的浮层表面**（`bg-layer-1`：浅色 #fff / 深色 #232324），
   * 不是 `--dsw-alias-tooltip-bg`。后者是"反色 tooltip"（浅色主题下是深灰
   * #2c2c2e），配合同样跟随主题的 `--dsw-alias-label-primary`（浅色主题下近黑
   * #0f1115）就是**黑字压深灰**：实测对比度 1.16:1，字根本看不见。
   * 补全列表是一块浮在代码上的面板，语义上更接近菜单而不是反色 tooltip。
   */
  '.cm-tooltip.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-sm)',
    boxShadow: 'var(--dsw-shadow-lv3)',
    padding: '4px',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--dsw-font-family)',
    fontSize: 'var(--dsw-font-s-14-font-size)',
    lineHeight: 'var(--dsw-font-s-14-line-height)',
    minWidth: '280px',
    // 长条目（`com.sun.org.apache.xml.internal…`）会把弹窗撑到基础主题的 700px
    // 上限，横着吃掉半屏；520px 之后交给 detail 的省略号。
    maxWidth: 'min(520px, 55vw)',
    maxHeight: 'min(320px, 45vh)',
    /*
     * 滚动条不自己画：平台全局 `::-webkit-scrollbar` 已经是 5px + 主题色拇指
     * （`--dsw-alias-scrollbar-bg-l1`），跟着主题走；再写一套只会跟它打架。
     */
  },
  /*
   * 一行候选 = 图标 + 名字 + 右侧灰色补充信息。
   *
   * 用 flex 而不是默认的 inline 排列：默认布局里 `detail`（`Auto-import` /
   * 包名）紧贴在名字后面，名字一长就把 detail 挤成省略号，读起来是一串糊在一起
   * 的字。右侧对齐后，扫描路径变成"左边认名字、右边看来源"。
   */
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 8px',
    borderRadius: 'var(--dsw-radius-xs)',
    color: 'var(--dsw-alias-label-primary)',
  },
  // 悬停与选中：同一个列表里先悬停、后选中（同优先级时后写的生效）。
  '.cm-tooltip.cm-tooltip-autocomplete ul li:hover': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover-accent)',
    color: 'var(--dsw-alias-label-primary)',
  },
  /*
   * 选中行的补充信息要再压暗/提亮一档：二级文字压在选中底色上实测只有
   * 4.48:1（浅色），差一点点不够 4.5:1 —— 往主文字方向混 30% 就够（浅色 6.4:1
   * / 深色 5.6:1），又不会让它和主文字一样响。
   */
  '.cm-tooltip.cm-tooltip-autocomplete ul li[aria-selected] .cm-completionDetail': {
    color:
      'color-mix(in srgb, var(--dsw-alias-label-secondary) 70%, var(--dsw-alias-label-primary))',
  },
  '.cm-tooltip-autocomplete-disabled ul li[aria-selected]': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-active)',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  '.cm-tooltip-autocomplete .cm-completionLabel': {
    flex: '1 1 auto',
    minWidth: '0',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'inherit',
  },
  /*
   * 命中的前缀用**加粗**标记，不改颜色：颜色标记在深/浅两套主题里要么选不到
   * 一个够对比度的蓝，要么落在选中行上又被底色吃掉；加粗对两套主题都稳。
   */
  '.cm-tooltip-autocomplete .cm-completionMatchedText': {
    color: 'inherit',
    fontWeight: '600',
    textDecoration: 'none',
  },
  '.cm-tooltip-autocomplete .cm-completionDetail': {
    flex: '0 1 auto',
    marginLeft: 'auto',
    maxWidth: '55%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-secondary)',
    fontStyle: 'normal',
    fontSize: 'var(--dsw-font-xxs-12-font-size)',
  },
  /*
   * 图标：基础主题用字母字形（`ƒ` `𝑥` `𝐶` `○`）按 60% 不透明度画，宽度只有
   * 0.8em —— 在 14px 字号下渲染成一排看不清的小斑点。这里给固定 14px 的一列、
   * 满不透明、用三级文字色，至少让"这是个方法还是类型"读得出来。
   */
  '.cm-tooltip-autocomplete .cm-completionIcon': {
    flex: '0 0 auto',
    width: '14px',
    paddingRight: '0',
    opacity: '1',
    textAlign: 'center',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 'var(--dsw-font-xxs-12-font-size)',
  },
})

/**
 * 造补全扩展。
 *
 * 调用方（`CodeEditor`）在「装了 runs 桥 + 该语言注册声明 completion 能力位 +
 * 该文件有语言服务」时传入 `host`；同时可传 `extraSources`（如 v2 贡献的片段
 * 补全源，无 LSP 也能用）。`host` 与 `extraSources` 都没有时返回空数组。
 * 所有来源共用一个 `autocompletion` 配置与一套键位/主题，避免重复挂载。
 *
 * @param host - 会话 + 路径（语言服务请求源用；无 LSP 时省略）。
 * @param extraSources - 额外补全源（例如片段补全；可与语言服务补全并存）。
 * @returns CodeMirror 扩展（autocomplete + 键位 + 销毁清理 + 弹窗主题）。
 */
export function completionExtension(
  host: CompletionHost | undefined,
  extraSources: readonly CompletionSource[] = [],
): Extension {
  let handle: ReturnType<typeof createCompletionSource> | undefined
  const sources: CompletionSource[] = []
  if (host !== undefined) {
    handle = createCompletionSource(host)
    sources.push(handle.source)
  }
  for (const source of extraSources) {
    if (typeof source === 'function') sources.push(source)
  }
  if (sources.length === 0) return []

  /** 视图销毁 / Compartment 重配时取消在途查询（只有语言服务源有在途请求）。 */
  let abortPlugin: Extension = []
  if (handle !== undefined) {
    const activeHandle = handle
    abortPlugin = ViewPlugin.fromClass(
      class {
        /** 视图销毁：把取消信号送到宿主（CodeMirror 自己不会 abort 在途补全查询）。 */
        destroy(): void {
          activeHandle.abort()
        }
      },
    )
  }

  return [
    autocompletion({
      override: sources,
      activateOnTyping: true,
      activateOnTypingDelay: AUTO_TRIGGER_DELAY_MS,
      /*
       * 保留内置的「严格前缀」配置；但结果自带 `filter: false`（见
       * `completion.ts` 的 `completionResultOf`），所以实际过滤由我们的纯函数完成，
       * 内置匹配器不会二次过滤/重排。`sortText` 仍按 CodeMirror 字段透传。
       */
      filterStrict: true,
      defaultKeymap: true,
      maxRenderedOptions: COMPLETION_LIMIT,
    }),
    // Ctrl-Space 显式唤出 + Tab 接受（内置 keymap 只有 Enter，见文件头核对结论）。
    Prec.highest(
      keymap.of([
        { key: 'Ctrl-Space', run: startCompletion },
        { key: 'Tab', run: acceptCompletion },
      ]),
    ),
    abortPlugin,
    completionTheme,
  ]
}
