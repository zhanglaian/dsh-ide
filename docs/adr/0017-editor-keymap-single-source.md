# 编辑器键位以「命令表 + IDEA 模板 + 用户 patch」为单一事实来源

2026-11-20 决定：编辑器键位不再分散在六处 CodeMirror keymap 里各自写死，而是收敛成 `packages/dsh-devtools-files/src/client/keymap/` 的一份**命令表**：每行一条命令（稳定 id、分组、文案键、搜索别名、默认键、处理器），默认值只来自一套 **IDEA 键位模板**，用户改动是只存「改过的行」的 **patch**（覆盖 / 屏蔽）。编辑器只装一个 `keymap.of([{ any }])` 分派器，按键时按 `event.code` + 修饰键匹配命令表当前状态；设置页、编辑器分派器、平台桥都只读同一份注册表。

## 为什么

- **现状的成本随命令数线性增长**：`quick-open/editor-keymap.ts`、`java-navigate.ts`、`symbol-nav.ts`、`nav-history.ts`、`move-commands.ts`、`CodeEditor.tsx` 各写一份 keymap，新增一条 IDEA 键要改多个文件、还要人工保证不撞键；用户看不到、也改不了。
- **平台注册默认键会拖垮整个工作区**：平台 `shortcuts.register()` 对六档 `runtime × platform` 做冲突校验，撞上就抛 `Conflicting shortcut defaults`，而且抛在**后注册**的一方。本插件先于 `ui-workspace` 加载，硬注册 IDEA 默认键（`Mod+B`、`Mod+N` 等）会让平台工作区插件起不来（2026-11 发生过：界面只剩 "Failed to load plugins"）。所以默认值只能落在**我们自己的表**里。
- **「改键即时生效」不需要重建编辑器**：`any` 处理器每次按键读注册表的当前 model，改完 patch 下一次按键就生效，不用 `Compartment`、不丢撤销栈与光标。
- **浏览器/系统保留键是真死键**：`Ctrl+W`、`Ctrl+N`、`F12` 等按键到不了页面。模板里可以有，UI 必须如实标注「可能收不到」，而不是假装能修。

## Considered Options

- **继续每条键手写 CodeMirror keymap**（被否）：就是本次要消灭的分散状态；设置页看不到、改不了，新增命令要改多处并手工查撞键。
- **把 IDEA 默认键注册进平台 `shortcuts.register()`**（被否）：默认键冲突会抛错且拖垮后注册的工作区插件；平台默认键只应属于平台自己的命令。
- **只做设置页文档、不真正接线**（被否）：用户要的是「按了有效、能看见、能改」，不是一个说明书。
- **用 `Compartment` 重建 keymap 让改键生效**（被否）：重建 EditorView 会丢撤销栈/光标/滚动位置，而且没必要 —— `any` 闭包读当前注册表即可。
- **采用**：单一命令表 + 单一模板 + 单一行级 patch + 单一 `any` 分派器；平台命令只经平台快捷键 API（catalog 读、`edit` 写，带 revision）管理，且**不新增任何平台默认键**。

## Consequences

- 新增一条编辑器命令 = 在某域 `commands/*.ts` 加一行 + 在 `template.ts` 写默认键 + 补 8 套 locale 文案；不再改 keymap 装配代码。默认键互不重叠、物理键形状由测试守护。
- 命令处理器统一签名 `run(view) => boolean`：`true` = 命中并消费按键，`false` = 放行（让 CodeMirror/浏览器行为不变）。只读或不适用的上下文由处理器自查返回 `false`，与「这条键根本没装」观察一致。
- **屏蔽**（patch 存 `null`）保留模板键用于吞键但不执行命令 —— 否则事件会落回 CodeMirror 自带绑定（如把 `Ctrl+F` 屏蔽后反而打开编辑器搜索），用户会以为没改成功。
- **覆盖/屏蔽/恢复**都只动 patch：读坏 `localStorage`、结构不符、存储不可用一律当「没有 patch」，设置页给出可读状态，不白屏；未知命令 id 原样保留（旧版本/卸载插件不丢配置），非法值丢弃。
- **默认值不按浏览器/桌面端分叉**：模板里写平台中立的 `primary`，显示与匹配时按平台展开（mac `⌘⇧B`、Win/Linux `Ctrl+Shift+B`）；「+ Shift/Alt」的修饰键组合在两侧同形。
- **设置页**（「开发工具 → 键盘映射」）从同一注册表投影：分组、当前键、来源（默认/自定义/屏蔽/平台）、状态徽标（正常/与平台命令冲突/浏览器保留/编辑器外归平台）。冲突与保留只提示、不阻止保存；`Ctrl+W` 这类死键只标注。
- **平台桥**只展示/只写 `devtools-` 前缀的命令 id，每次写回重取 `config.revision`；`stale` / `write-failed` / 冲突都回显并保留草稿。平台注册保持容错：默认键撞车只告警，不抛错。
- 模板 id 存在存储结构里，后续加 VSCode/Emacs 模板只需再给一份默认值映射，不改分派器；CodeMirror 自带命令（撤销/搜索/折叠）本期不收编，只留行模型扩展点。
- 已知边界：本期只有 IDEA 模板；类源码（`jdt://`）页签里的编辑类命令不生效（只读），导航类照常；浏览器保留键无法被页面接收，UI 只能标注。
