/**
 * runs 客户端的运行锚点 detector 注册表（`ctx.devtoolsRunAnchorDetectors`）。
 *
 * ## 为什么在这里
 *
 * gutter ▶ 画在哪个文件、哪一行、hover 写什么、点击后发哪个 `want` —— 这些是
 * **运行能力**，但不属于基础编辑器：语言 / 运行时 / 框架插件最清楚自己的入口。
 * 所以基础包只提供注册表和通用渲染：
 * - 本模块造一个 `RunAnchorDetectorRegistry` 并注册内置的 `npm-script` detector
 *   （`package.json` 的脚本是与语言无关的通用运行清单）；
 * - 各插件客户端半向这个注册表 `register()` 自己的 detector；
 * - `runEditorApi.anchors()` 汇总结果，files 的 gutter 只消费 `RunAnchorMark[]`。
 *
 * 合并语义（后注册同 line 覆盖先注册）见 `RunAnchorDetectorRegistry` 的注释：
 * 内置 npm detector 先注册，Vue 插件的 detector 后注册，于是 Vue 项目的 dev 脚本
 * 行被覆盖成 `want: 'vue'`，其它脚本行仍是 `npm-script`。
 *
 * 宿主侧另有 `ctx.devtoolsRunAnchors`（`RunAnchorRegistry`）：它按 `want` 找
 * provider 并拿磁盘文本 materialize。两个注册面一个负责“编辑器里哪里能点”，
 * 一个负责“点了以后怎么跑”，插件各自在自己的包里共享同一份扫描函数。
 */
import { packageScriptAnchors } from '@zhangzhian/dsh-ide-shared/anchors'
import { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'

/** 客户端唯一的运行锚点 detector 注册表（runs 客户端 `apply` 时 provide 出去）。 */
export const runAnchorDetectors = new RunAnchorDetectorRegistry()

/** 内置 npm 脚本 detector 的注册键。 */
export const NPM_SCRIPT_ANCHOR_DETECTOR_ID = 'npm-script'

/*
 * 内置的通用 npm-script detector：package.json 的每个字符串脚本一条锚点。
 * 放在这里（而不是某个语言插件）是因为 package.json 脚本不依赖任何具体语言 ——
 * 谁负责“怎么跑这个脚本”仍由宿主 `materializeAnchor` 的 npmConfig 决定。
 */
runAnchorDetectors.register({
  id: NPM_SCRIPT_ANCHOR_DETECTOR_ID,
  detect: ({ file, text }) =>
    packageScriptAnchors(file, text).map((anchor) => ({
      line: anchor.line,
      kind: 'npm-script',
      script: anchor.script,
      label: anchor.label,
      primary: anchor.primary,
    })),
})
