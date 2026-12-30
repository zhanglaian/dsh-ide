English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-agent

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **agent entry point** of `dsh-ide` (host-only, no client half): exposes IDE status, diagnostics, language-server maintenance, builds/compilation, and test runs through the human-facing `/ide` command, ships an embedded `ide-workflow` skill, and adds a small set of IDE workspace facts to the model's runtime context.

## Install

Install the base bundle, or this package alone:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# or
dsh plugin --profile web add @zhangzhian/dsh-ide-agent
```

## What it provides

- **`/ide` command** (UI text only, **never creates a model message**, and is not a model tool):
  - Language: `status`, `problems [path]`, `lsp status|logs <providerId> [lines]|restart <providerId>|stop <providerId>`, and `help`. Calls `devtoolsLanguageAgent` (provided by `@zhangzhian/dsh-ide-languages`) directly, sharing the same implementation as the language agent tools.
  - Build: `build [modules [path]]`, `build classpath [--unit <unit> | --path <path>]`, `build compile [--unit <unit> | --path <path>]`, `build status <buildId>`, and `build cancel <buildId>`. Calls `devtoolsBuildAgent` (provided by `@zhangzhian/dsh-ide-languages`) directly; `compile` starts asynchronously and prints a `buildId` immediately, then poll bounded results with `status` and request cancellation with `cancel`. The final state is whatever `status` reports.
  - Tests: `test list [path] [languageId]` (or `--path <path>` / `--language <languageId>`), `test run <providerId> [items...]` (items may be space- or comma-separated; omit items to run the whole provider), `test result <runId>`, and `test cancel <runId>`. Calls the `runs` service methods `testDiscover` / `testRun` / `testCancel` (provided by `@zhangzhian/dsh-ide-runs`) directly; `run` returns a `runId` immediately, then poll with `result` and cancel with `cancel`.
  - Handles are isolated by session + workspace root; test-run records are bounded per session (default at most 50, evicting the earliest finished record first). Unknown or cross-session handles return readable errors; after cancellation the final state is whatever `status` / `result` reports.
- **Embedded `ide-workflow` skill**: covers when to use IDE tools, the recommended `ide_diagnostics` → `ide_definition` / `ide_references` → edit → build/test → re-check flow, language-server status / logs / restart, build/test/read-only debug/port tools, run configurations and managed runs, persisted config-level auto hot reload (`run_config_update { configId, autoHotReload }`; the host attaches after launch and returns `hotReload`, Java/Maven only), manual Java attach hot reload (`dev_attach` / `dev_detach`, per-`runId` status/reload) plus the human `/ide build` / `/ide test` commands, path and workspace-root rules, bounded output, error handling, and the rule not to bypass host approval or sandboxes. Registered through the host `ctx.skills.register` and available to models and users.
- **IDE workspace facts context**: a bounded, read-only runtime context via `ctx.systemPrompt.context` (workspace root, language-service summary, test-provider count, build system/unit summary, run-configuration count). Build/run-config facts refresh asynchronously in the background and are cached; assembly is never blocked and diagnostics/logs/selections are not injected. `required: false`, so the host can suppress optional runtime context or the component can be disabled.
- **Bounded output**: diagnostics show at most the first 20 entries; logs return only the tail (default 40 lines, up to 200) with long lines clipped; `/ide build` shows at most 20 build units / 20 classpath entries / 10 compile diagnostics, with compile output and logs taken from the tail and line-limited; `/ide test` shows at most 20 providers, 100 tree nodes per provider, and 5 failures, with output tails taken from the end and line-limited; errors include a next step.
- **Dependencies**: language/build capabilities come from `@zhangzhian/dsh-ide-languages` (`devtoolsLanguageAgent` / `devtoolsBuildAgent`), and test capabilities come from `@zhangzhian/dsh-ide-runs` (`runs`). When the corresponding package is missing or disabled the command returns a readable error and other plugins are unaffected.

### Examples

```text
/ide build
/ide build modules src/App.java
/ide build compile --unit app
/ide build status build-...
/ide build cancel build-...
/ide test list src java
/ide test list --language java
/ide test run python#test tests/unit#test_add, tests/unit#test_sub
/ide test result test-...
/ide test cancel test-...
```

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- The host composes the `commands` and `skills` services; `systemPrompt` is optional (when absent the corresponding capability is simply not mounted; everything else keeps working).
- `/ide build` requires `devtoolsBuildAgent`; `/ide test` requires the `runs` test endpoints; when missing the command returns a readable error.
- This package registers no agent tools and ships no client half; language / build / test tools stay in their domain packages. See the repository's `docs/agent-tools.md` for the tool and command overview.
