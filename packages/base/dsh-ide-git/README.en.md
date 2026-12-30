English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-git

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Git component** of `dsh-ide`: a source-control panel in the right sidebar plus `git_*` tools for the agent.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Source control**: status groups (conflicts / staged / unstaged / untracked), per-file diffs, and a commit graph.
- **Diff view**: side-by-side by default, switchable to inline with a wrap toggle; purely added or deleted files stay inline.
- **Git actions**: commit, push, pull, fetch, merge, rebase, and stash; commit includes all changes by default, with a staged-only option.
- **Push safety**: a rejected push runs `fetch` + `pull` and retries once; conflicts stop and are handed back to you.
- **Agent tools**: `git_status`, `git_diff`, `git_stage`, `git_commit`.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation; no extra dependencies.
- Requires a working Git installation.
