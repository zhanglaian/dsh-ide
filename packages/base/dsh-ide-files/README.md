[English](#english) | 简体中文

# @zhangzhian/dsh-ide-files

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **文件与编辑器**组件：右侧栏文件树、全局搜索、对话区文件页签、CodeMirror 编辑器与多种预览。

## 安装

安装基础组合包即可；只使用文件组件时也可单独安装：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# 或
dsh plugin --profile web add @zhangzhian/dsh-ide-files
```

## 提供什么

- **文件树**：Git 状态着色、新建 / 重命名 / 删除、拖拽上传与下载；上传下载作为后台任务显示进度与失败原因。
- **搜索**：双击 `Shift` 打开「全部 / 类 / 文件 / 文本」；类搜索先用文件名，再用宿主声明索引补全。
- **编辑器**：预览 / 固定页签、CodeMirror 6 高亮、软换行、`Ctrl/Cmd+S` 直接保存与符号重命名（`Shift+F6`）。
- **未保存草稿**：同一会话内的未保存编辑按页签身份（会话 + 路径 + 打开序号）暂存在内存中。切到「对话」等其它内容视图再切回、或在分栏 / 右栏内嵌与内容区同时显示时，文本、dirty 状态与未保存提示保留；同一页签的多个视图共享同一份草稿，不同页签 / 重新打开互不覆盖。dirty 在切换视图后仍成立（页签圆点、关闭确认、Follow 不自动重载）。保存成功、显式「从磁盘重新载入」、关闭页签（保存或放弃）、重新打开同一路径、会话被淘汰或插件停用时清理对应草稿；干净文件重新挂载仍从磁盘读取。撤销历史不跨卸载保留；草稿不落盘，刷新页面会丢失（离开前由浏览器确认）。
- **Inline Assistant（选区改写）**：在编辑器选中代码（未选中时使用当前行），点工具栏的 AI 按钮或通过键盘映射里的「AI 改写选中内容」打开浮层，输入指令 → 宿主调用 `ctx.llm`（模型路由：配置 → 当前会话 → 部署默认）生成 → 预览选区 diff → 确认后才写入并自动保存（保留撤销栈，可 `Ctrl/Cmd+Z` 撤销）。取消 / 超时 / 生成期间文档或磁盘变化都不会应用；无模型、无可用路由或配置关闭时按钮禁用或给出可读提示。模型调用只在宿主进行，浏览器不经手凭据，也不新建对话线程。可在 loader 配置里用 `inlineAssistEnabled`（默认 `true`）与 `inlineAssistProvider` / `inlineAssistModel` / `inlineAssistReasoningEffort` 指定模型；该命令默认不占用快捷键，可在键盘映射设置中绑定。
- **预览**：Markdown、HTML、图片、音频、视频、PDF；`.xlsx` / `.xlsm` 用内置表格引擎，其他 Office 文档由本机 LibreOffice 转 PDF 预览。
- **在 IDE 中打开引用**：在 DSH 对话的文件引用、工具行或交付卡片上右键选「在 IDE 编辑器中打开」（仅本地执行主机、当前工作区内的文件）；空白会话 / 右栏全屏时自动选可见落点（内容区编辑器或平台预览）。不改变单击文件链接的默认行为。
- **跟随 Agent（Follow）**：会话标题栏的「跟随」开关（默认关闭）在当前屏幕会话的 `read` / `write` / `edit` / `apply_patch` / `str_replace_editor` 工具**成功完成**后（含 `run_code` 的 PTC 子调用），把最近的文件切到编辑器。被拒绝 / 失败的调用不触发；远端执行主机、工作区外路径与非文件工具（如 shell）不跟随；有未保存改动的文档不会被自动重载（只激活已有页签并提示）；切换会话、关闭开关或停用插件时释放订阅与 retain。Follow 只做打开 / 显示，不写回文件，也不重放历史事件。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- Git 文件名着色需同时安装 `@zhangzhian/dsh-ide-git`。
- 表格预览库随包打包；Office 预览需要本机 LibreOffice。
- Inline Assistant 需要宿主挂载 `ctx.llm` 并已配置模型 provider；不可用时入口会禁用并提示。

---

## English

# @zhangzhian/dsh-ide-files

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **files and editor** component of `dsh-ide`: a right-sidebar file tree, global search, file tabs in the conversation area, a CodeMirror editor, and several preview types.

## Install

Install the base bundle, or this package alone if you only need files:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# or
dsh plugin --profile web add @zhangzhian/dsh-ide-files
```

## What it provides

- **File tree**: Git status colors, create / rename / delete, drag-and-drop upload and download; transfers run as background tasks with progress and readable failures.
- **Search**: double-`Shift` opens All / Classes / Files / Text; class search starts with file names and completes from the host declaration index.
- **Editor**: preview / pinned tabs, CodeMirror 6 highlighting, soft wrap, direct `Ctrl/Cmd+S` save, and rename symbol (`Shift+F6`).
- **Unsaved drafts**: unsaved edits in a session are kept in memory per tab identity (session + path + open sequence). Switching to another content view (e.g. Chat) and back, or showing the same tab in both split panes / the sidebar inline viewer and the content area, preserves the text, dirty state, and unsaved indicator; all views of one tab share a single draft, while different tabs / newly reopened files never overwrite each other. Dirty state still holds after a view switch (tab dot, close confirmation, Follow never auto-reloads). Saving, explicit "Reload from disk", closing a tab (save or discard), reopening the same path, session eviction, or plugin unload clears the matching draft; clean files still reload from disk when remounted. Undo history is not kept across unmount; drafts are in-memory only, so a page refresh drops them (the browser confirms before leaving with unsaved edits).
- **Inline Assistant (selection rewrite)**: select code in the editor (or use the current line when nothing is selected), click the toolbar AI button or run "Rewrite selection with AI" from the keymap, enter an instruction, and the host calls `ctx.llm` (model route: configured → current session → deployment default) → preview the selection diff → apply and auto-save only after confirmation (the undo stack is preserved; `Ctrl/Cmd+Z` reverts). Cancel / timeout / document or disk changes during generation never apply; the button is disabled or shows a readable message when no model, route, or the feature is off. Model calls happen on the host only — the browser never handles credentials and no chat thread is created. Use `inlineAssistEnabled` (default `true`) and `inlineAssistProvider` / `inlineAssistModel` / `inlineAssistReasoningEffort` in loader config to pin a model; the command has no default keybinding and can be bound in keymap settings.
- **Previews**: Markdown, HTML, images, audio, video, PDF; `.xlsx` / `.xlsm` use the built-in spreadsheet engine, other Office files are converted to PDF by local LibreOffice.
- **Open references in the IDE**: right-click a file reference, tool row, or deliverable card in a DSH conversation and choose "Open in IDE Editor" (local execution host and current-workspace files only). Blank sessions / a fullscreen right sidebar route to the visible target (editor area or platform preview). The default click on conversation file links is unchanged.
- **Follow Agent**: the "Follow" toggle in the session header (off by default) follows the current on-screen session's `read` / `write` / `edit` / `apply_patch` / `str_replace_editor` tools **after a successful result** (including `run_code` PTC sub-calls), switching to the most recent file. Denied / failed calls do not switch; remote execution hosts, out-of-workspace paths, and non-file tools (e.g. shell) are ignored; dirty documents are never auto-reloaded (the existing tab is activated with a notice); switching sessions, turning the toggle off, or unloading the plugin releases the subscription and retained session reference. Follow only opens / shows files — it never writes back or replays history.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Git filename colors require `@zhangzhian/dsh-ide-git` as well.
- Spreadsheet preview libraries are bundled; Office preview requires local LibreOffice.
- Inline Assistant requires the host to mount `ctx.llm` with a configured model provider; otherwise the entry is disabled with a notice.
