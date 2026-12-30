---
"@zhangzhian/dsh-ide-files": minor
"@zhangzhian/dsh-ide-builtin-syntax": minor
"@zhangzhian/dsh-ide-lang-java": minor
"@zhangzhian/dsh-ide-lang-python": minor
"@zhangzhian/dsh-ide-lang-typescript": minor
"@zhangzhian/dsh-ide-lang-vue": minor
---

编辑器编辑体验补充：

- `editing.brackets` 支持单字符对称规则（引号），编辑器据此自动补齐成对引号并把光标放在中间；Java、Python、TypeScript/JavaScript、Vue 与内置语法包补齐双引号/单引号（脚本与 Vue 另含反引号）。
- 键盘映射新增 `editor.startNewLine`（默认 `Shift+Enter`，对齐 IDEA 的 Start New Line）：在当前行下方新起一行、保留当前行内容并保持缩进；在补全弹窗打开时也不被 `Enter` 的接受补全行为占用。补齐 8 套 locale 文案。
