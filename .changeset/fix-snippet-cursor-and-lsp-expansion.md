---
"@zhangzhian/dsh-ide-shared": patch
"@zhangzhian/dsh-ide-files": patch
"@zhangzhian/dsh-ide-languages": patch
---

修复编辑器片段补全：

- 片段展开器迁到 shared 的 `./snippet` 供语言层与编辑器共用；初始光标按编号最小的非零 tabstop 定位，并选中首个占位符的默认文本（没有 tabstop 时回退 `$0` / 末尾）。
- LSP 标记为 `snippet` 的补全项（如 JDT LS 的 `sout`、`if`、`fori`）在插入前展开 `${…}`、`$TM_SELECTED_TEXT` 等语法并设置首个占位符选区，不再原样插入占位符符号。
- 无参方法/函数/构造器补全（如 JDT LS 的 `label()`）没有占位符时，接受后光标自动落入尾部空括号内，不再停在 `)` 后面。
- 内置片段补全提高排序优先级，避免 `sout` / `if` 等精确片段被 `filter: false` 的语言服务普通候选压住而默认选中原文或无关类名。
