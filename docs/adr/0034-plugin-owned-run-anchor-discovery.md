# 运行锚点发现归插件：编辑器 gutter ▶ 由客户端 detector 贡献

2026-12-20 决定：运行锚点的**发现与位置**（哪个文件、哪一行有 ▶、hover 文案、点击发哪个
`want`）从基础包迁出，由各语言 / 运行时 / 框架插件自己的客户端半注册 detector 决定。
宿主侧 `ctx.devtoolsRunAnchors`（`RunAnchorRegistry`）继续按 `want` 找 provider、读磁盘文本
并 `materialize()`；两半共用插件包里同一份纯扫描函数。基础 `dsh-ide-shared/anchors` 只保留
与语言无关的 package.json 脚本判据，`dsh-ide-files` 的 gutter 只消费 runs 汇总的
`RunAnchorMark[]`。

## 为什么

- ADR-0024 第 8 条把运行锚点的**材质化**拆到 `RunAnchorRegistry`，但 gutter 图标的扫描器仍在
  `dsh-ide-shared/src/anchors.ts`：`anchorsOf()` 写死 Java / Python / Node / TypeScript /
  Vue 分支，`GutterAnchor.kind` 是封闭联合。ADR-0022 第 7 条与 ADR-0023 的 0.8 收口记录已把这
  记为已知债务。加一门语言仍要改 shared / runs / files 三处，与「加语言只加包」相反。
- 两套实现已经开始漂移：Python 的 gutter 把 ▶ 画在 `if __name__ == '__main__':` 行（且旧正则
  `^\s*` 会跨过空行把图标放到空行上），Python 插件 materialize 却写死 `anchor.line = 1`，
  `configuredLines` 用保存的配置行号判断绿标 → 图标永远不变绿。Vue 插件另写了一份全文
  `scriptLineOf`，与基础包的 `scripts` 块行号算法不同；TS 的扩展名判据把 `.d.ts` 也画成可运行。
- 基础包根据 package.json 依赖猜「是不是 Vue、哪个脚本走 vue-dev」——Vue 插件没装时也会出
  `want: 'vue'` 的 ▶，点了才报没有 provider。这是框架知识放错了层。

## 决定

1. **客户端 detector 注册表**：`RunAnchorDetectorRegistry`（`@zhangzhian/dsh-ide-shared/run-anchor`）
   登记 `{ id, detect({ file, text }) }`，返回 `RunAnchorMark[]`（1-based `line`、开放的
   `kind: string` 对应宿主 `want`、`label`、`primary`、可选的 `mainClass` / `script`）。
   `detect` 同步、纯、不读盘；每次文档变化由编辑器调用。
2. **合并规则**：同一个 detector 同 line 多条只留第一条；后注册的 detector 在同 line 覆盖先注册的
   （内置 `npm-script` 先注册，Vue 插件随后覆盖 Vue 项目的 dev 脚本行，其它脚本行保留）；
   合并结果按行号升序。某个 detector 抛错只跳过它，不影响其它 detector。
3. **接线**：runs 客户端提供 `ctx.devtoolsRunAnchorDetectors`（模块单例），并内置 package.json
   的 `npm-script` detector（复用 shared 的通用脚本扫描）；`runEditorApi.anchors()` 汇总 detector
   结果，`runEditorApi.subscribe()` 同时订阅 detector 注册表变化，让已挂载的 gutter 重画。
   files 的 `run-gutter.ts` 只调用 `api.anchors(sessionId, path, text)`；旧版 runs 没有这个可选
   成员时不画 ▶（降级，不崩，不内置语言 fallback）。
4. **插件归属**：每个运行锚点 provider 的插件在自己的包里保留一份纯扫描函数；客户端 detector
   与宿主 `materialize` 共用它，`materialize` 保存的 `anchor.line` 也取自它。现有提供方：
   Java / Python / TypeScript 在语言插件，Node 在 `runtime-node`，Vue dev 脚本在 `lang-vue`。
   TypeScript 运行锚点排除 `.d.ts` / `.d.mts` / `.d.cts`；Python 修正跨行正则并使用真实 guard
   行号；Vue 复用同一份 package.json 脚本行号函数。
5. **基础包收口**：删除 `GutterAnchor` / `anchorsOf` 与语言专用扫描器（`javaAnchors` 等）；
   `dsh-ide-shared/src/anchors.ts` 只留 `packageScriptAnchors` / `isPrimaryScript` / `lineAt`；
   `LaunchAnchorRequest.want` 与 `RunAnchorMark.kind` 开放为 `string`。旧
   `LanguageRegistration.anchors` 仍按 ADR-0024 的时间表保留到 0.9。

## Consequences

- 加语言 / 运行时 / 框架只加插件：宿主 `RunAnchorRegistration` + 客户端 detector + 插件内共享的
  纯扫描函数；不改 shared / runs / files，不再有 `kind` 封闭联合。
- `dsh-ide-shared/anchors` 的语言词债务清零，中立性守卫改成正向断言（`shared` 代码无语言词）。
- 同 line 的优先级由注册顺序决定：内置 npm 先注册；后加载的插件覆盖同 line。测试钉住
  「npm 之后注册的 detector 覆盖 dev 行、其它脚本行保留」。
- 兼容：`EditorRunApi.anchors` 是可选的；新 files + 旧 runs 时不画运行图标。仓库内包锁步发布，
  默认组合同时升级。
- 旧第三方插件如果只有宿主 `RunAnchorRegistration` 而没有客户端 detector，升级基础包后不会
  再在 gutter 出 ▶（宿主 provider / API 仍在，补客户端 detector 即恢复）；发布说明需要写明。
- 测试：shared 的 detector 注册表语义；runs 客户端的内置 npm detector / `anchors()` / 订阅；
  files gutter 只消费 `api.anchors` 且标记跟随返回行号；各插件锚点行号与 materialize 保存的
  `anchor.line` 同源（Python 第 6 行、Vue package.json scripts 块行号、TS 排除声明文件）。
