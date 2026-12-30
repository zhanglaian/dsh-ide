English | [简体中文](./README.md)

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
