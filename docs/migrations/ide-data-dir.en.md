# Migration: IDE data root `~/.dsh/devtools` → `~/.dsh/dshIDE`

This implements [ADR-0038](../adr/0038-language-center-and-ide-home.md). It is a **one-time,
explicit** directory migration: plugins never move directories at runtime and never write to
both the old and new roots. After migration the old directories are no longer read or written.

## What moves

| Old location | New location |
| --- | --- |
| `~/.dsh/devtools/` (the whole tree: `settings.json`, `language-servers/`, `runtimes/`, `toolchains/`, `jdtls/`, `language-services/`, `python-debug/`, `chrome-profile/`, `bin/`, `maven-profiles.json`, `registry.json`, `environment-checks.json`, …) | `~/.dsh/dshIDE/` (same subdirectory names) |
| `~/.dsh/cache/jdtls/` | `~/.dsh/dshIDE/cache/jdtls/` |
| `~/.dsh/cache/devtools-dependencies/` | `~/.dsh/dshIDE/cache/dependencies/` |
| `~/.dsh/cache/devtools-classpath/` | `~/.dsh/dshIDE/cache/classpath/` |

Legacy v1 subdirectories (`jdtls/`, `language-services/`) are kept: the whole tree moves
untouched, and locators keep recognizing them read-only under the new root.

After migration, built-in Java jdtls lives at `~/.dsh/dshIDE/jdtls/<version>/` (the legacy
install root is kept), and Python pyright lives at
`~/.dsh/dshIDE/language-servers/python/<version>/` (the installed version is authoritative);
caches live under `~/.dsh/dshIDE/cache/{jdtls,classpath,dependencies}/`.

**Not migrated**: `~/.dsh/toolchains/` (external toolchains), the DSH profile, `~/.dsh/storages/`,
and other DSH-owned data.

### Overrides and compatibility

- The new default root is `~/.dsh/dshIDE`; `DSH_IDE_HOME` explicitly overrides it (a non-empty
  trimmed value is used as given).
- Existing fine-grained environment variables keep working with their current names:
  `DSH_DEVTOOLS_TOOLCHAINS`, `DSH_DEVTOOLS_MAVEN_PROFILES`,
  `DSH_DEVTOOLS_DEPENDENCY_CACHE`, `DSH_DEVTOOLS_CLASSPATH_CACHE`,
  `DSH_LANGUAGE_PLATFORM_SETTINGS`, etc. Their defaults now point at the new root; whether to
  unify them as `DSH_IDE_*` later is a separate decision.
- Read-only legacy install roots (`jdtls/`, `language-services/`) keep their semantics.

## How to migrate

Upgrade to a version containing this note, then **quit running DSH / IDE processes**
(`dsh web`, IDE plugins in terminals, …) so nothing keeps writing to the old directories.

```sh
# 1. Dry run: print what would move and how many bytes, without changing anything
node scripts/migrate-ide-data-dir.mjs --dry-run

# 2. Once DSH is stopped, run the migration; non-interactive shells need --yes
node scripts/migrate-ide-data-dir.mjs --yes
```

Defaults are source `~/.dsh/devtools` and target `~/.dsh/dshIDE`; if `DSH_IDE_HOME` is set the
default target follows it. Use `--from <dir>` / `--to <dir>` to override (legacy caches are
derived from `<from>/../cache`). `--help` lists every option.

After a same-filesystem migration the old `~/.dsh/devtools` directory no longer exists;
cross-device copies leave a `<source>.migration-backup-<timestamp>` backup at the old location,
which you can delete once the new version works. Plugins never fall back to the old root and
never write to both roots.

### Safety behavior

- If the target root already exists and is **non-empty**, the script refuses and explains why;
  it never overwrites or merges. An empty target directory is allowed. Each legacy cache target
  is checked the same way.
- Same filesystem: atomic `renameSync` moves.
- Cross-device: copy to a temporary sibling next to the target, verify entry count, byte count,
  and the relative path list, rename the source to a backup, then rename the temporary copy
  into place. Any failure cleans temporary directories and rolls back every item already moved
  in this run, so data is never half-migrated or lost.
- Non-interactive runs without `--yes` refuse by default; interactive runs warn and ask for
  `yes` first.
- Re-running after success is a no-op: with the source gone and data at the target, it reports
  already migrated / nothing to do.

### Report, backups, and rollback

The summary is written to `<new root>/migration-report.json` and printed to stdout: entries
moved, entry/byte counts, method (rename / copy), backup locations, and per-item rollback
commands.

- Same-filesystem rename items roll back by moving the target back to the old location.
- Cross-device copy items keep a `<source>.migration-backup-<timestamp>` backup at the old
  location **by default** (the report records it in `backupLocations` / `rollback`); delete
  those backups after verifying the new version works.
- Quit DSH first, then run the report's `rollback` array **from last to first** (it is already
  generated in reverse order). If the report is unavailable, use the mapping table above and
  look for `.migration-backup-*` siblings of the old paths.

## Migrating old language-service settings

After migrating the data directory, migrate old language-service settings: the script reads
`values` from `<ideHome>/settings.json` and writes `<ideHome>/language-platform-settings.json`
(the same format as v2 settings storage:
`{ version: 1, global: {...}, project: { <workspaceRoot>: {...} } }`).

```sh
# Dry run: print the plan without creating, modifying, backing up, or reporting
node scripts/migrate-ide-settings.mjs --dry-run

# Apply once confirmed; non-interactive shells must pass --yes
node scripts/migrate-ide-settings.mjs --yes
```

If the data directory has not been moved yet, pass
`--from ~/.dsh/devtools/settings.json --to ~/.dsh/dshIDE/language-platform-settings.json`
explicitly. By default the script only processes `languageServices` in the current directory's
`.dshremote/project.json` when present; use repeatable `--project <root>` for other project
roots and `--no-project` to skip project handling. See
`node scripts/migrate-ide-settings.mjs --help` for `--from` / `--to`, `DSH_IDE_HOME`, and
`DSH_LANGUAGE_PLATFORM_SETTINGS` resolution.

**Mapping** (old service id → canonical providerId): `java → java#jdtls`,
`python → python#pyright`, `typescript → typescript#language-server`, and
`vue → vue#language-server`.

| Old setting | New field |
| --- | --- |
| `<service>.enabled=false` | `enabled: false` |
| `server.mode=manual` + an effective server path (including the legacy service-level `path` fallback) | `binary.path` |
| `java.jdk.mode=manual` + `java.jdk.path` | `jdkPath` |
| `typescript` / `vue` `typescript.mode=manual` + `typescript.path` | `typescriptPath` |
| project `mode=auto` overriding a global manual path (`server.mode` / `java.jdk.mode` / `typescript.mode`) | project explicit empty strings: `binary.path: ""` / `jdkPath: ""` / `typescriptPath: ""` (empty = automatic, overrides global) |

- **Project explicit empty string = reset to automatic**: a missing key inherits the global
  layer; an explicit `""` in the project layer (`binary.path` / `jdkPath` / `typescriptPath`)
  overrides a global manual path and returns to automatic. A legacy project `mode=auto`
  overriding a global manual path migrates to this project override without a warning. In the
  settings UI project scope, "Reset to default" (or clearing the input and saving) writes the
  same explicit empty string; "Clear override" removes the project field and only then falls
  back to inheriting the global value.
- **Not migrated, reported as summary warnings**: `version` (version pinning), `installPolicy`
  (the old v1 value is not migrated because its semantics differ from v2; choose the v2
  per-service **Installation mode: automatic / manual** again in the language-service card),
  `trace`, the Python interpreter artifact (`python.mode|path`; the interpreter belongs to
  toolchain / automatic discovery and `binary.path` is only for pyright itself), and unknown
  services / artifacts / fields. Old paths under `mode=auto`, and `manual` with no effective path
  also produce explicit warnings and leave the current state unchanged. A global `python.path` is
  not migrated to pyright's `binary.path` when its meaning is ambiguous.
- **Existing new settings win**: if a provider already has non-empty new settings in the target
  layer, the whole provider is skipped with a warning listing the retained values; other
  providers / workspace roots / unknown fields are preserved. If existing values already
  contain every field this migration would write, it is treated as already migrated (idempotent,
  no repeated warning).
- **Safety and backups**: invalid JSON / structure in the new settings file refuses the
  migration without changing any file. Before writing, the existing file is backed up as
  `<file>.bak-<timestamp>`; writes use a same-directory temp file + rename and mode `0600`.
  The summary is written to `language-settings-migration-report.json` next to the target
  settings file. A second run with nothing new is a no-op with no rewrite or extra backup.
  Project configuration is read-only and never rewritten.

## Historical notes

Historical ADRs under `docs/adr/` (0019, 0021, 0027, 0030, 0032, …) still mention
`~/.dsh/devtools`; those are historical decisions and are not rewritten. The current convention
is defined by [ADR-0038](../adr/0038-language-center-and-ide-home.md) and this migration note.
`.dsh/devtools.json` in `docs/adr/0004-project-configuration.md` was a project-level config
file name, not the data root, and is unchanged.
