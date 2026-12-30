English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-languages

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Host half**: `ctx.devtoolsLanguagePlatform` (`LanguagePlatform`) — language and provider registries, feature/role resolvers, feature gateway (cancellation/timeout/error attribution), health/status/log tails, settings-schema resolution, manifest validation and reconciliation, permission-gated ports, and idle reclaim; `ctx.devtoolsKnowledge` with the read-only knowledge tool; `ctx.devtoolsRoleGateway` (run/build/toolchain/test/debug dispatch); `ctx.devtoolsLanguageAgent` (the shared language surface for agents and the `/ide` command) with 7 `ide_*` language agent tools; `ctx.devtoolsBuildAgent` with 5 `ide_build_*` build agent tools; the real LSP engine; Language Center settings / status / log / start / restart / stop / managed-artifact HTTP endpoints, and the host managed-artifact installer (download, sha256 verification, archive / npm package install, locks, cancellation, progress, atomic placement, registry, and log redaction).
- **Client half**: `ctx.devtoolsEditorLanguages` (`EditorLanguageRegistry`) — registers editor language contributions by `languageId`, resolves files to languages, lazily loads syntax, and falls back to plain text on failure; `./client` exports the snippet engine and editor contribution contracts.
- **Fake Provider Harness**: `./testing` provides fake implementations for all 11 provider roles.
- **Shared contracts**: types and pure functions live in `@zhangzhian/dsh-ide-shared/language-v2`.
- **Permissions, sources, and knowledge tool**: provider permissions are declared by the owning language pack's `dsh-pack.json` (`project.read`, `process.exec`, `external.read`, `network`); the host injects only the ports granted by `portsFor(providerId)` and exposes no direct disk-write port (project writes go through the unified WorkspaceEdit gateway). Logs, status, diagnostics, tests, debugging, and knowledge entries are attributed with the canonical `providerId` (`<pack>#<id>`). `language_knowledge_query` is a read-only agent tool that queries providers for entries carrying `providerId` and a source; installing a language pack never grants other tool permissions automatically. It mounts only when the host provides the `tools` service and is skipped quietly otherwise. The current DSH plugin page reads only `meta.title` / `meta.description` from `locale/*.json` (plus the README detail) and does not read permissions from `dsh-pack.json`; see `docs/language-plugins/v2-third-party.md` in the repository for third-party integration, least-privilege guidance, and source-display status.

### Language agent tools

The host provides `ctx.devtoolsLanguageAgent` (`LanguageAgentApi`): language lookup, generic v2 feature requests, bounded diagnostics, and language-server status/logs/actions. The `/ide` command and 7 tools share it: `ide_diagnostics` (file/directory/workspace), `ide_definition`, `ide_references`, `ide_document_symbols`, `ide_code_actions`, `ide_language_services`, and `ide_language_service_action`. Paths are workspace-relative, positions are 0-based, output is bounded, and server actions follow host approval policy. See `docs/agent-tools.md` for the full reference.

### Build agent tools

`ctx.devtoolsBuildAgent` exposes build facts and asynchronous compilation through `devtoolsRoleGateway` (environment prefers `runs.workspaceEnvironment`). Five tools: `ide_build_modules`, `ide_build_classpath`, `ide_build_compile` (returns `buildId` immediately), `ide_build_status`, `ide_build_cancel`; read-only tools are concurrency-safe and output is bounded. Compilation reuses the existing build adapter (background Promise plus a bounded job table per `sessionId + root`) — **no new executor or queue**, a pragmatic substitute for "compile through the run queue". Cancellation uses an AbortController and reports the real outcome if the adapter ignores the signal. See `docs/agent-tools.md`.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation and is not bundled again.
