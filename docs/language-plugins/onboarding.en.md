[简体中文](onboarding.md) | English

# Adding a v2 language pack (Python example)

> **Background and third-party boundaries**: see [ADR-0035](../adr/0035-language-platform-v2.md) and [ADR-0036](../adr/0036-debug-adapter-in-process-backend.md) for the design decisions; the [Language Platform v2 blueprint](language-platform-v2.md) is a historical plan, not a current guide; for third-party manifests, permissions, and provenance see [Third-party language packs](v2-third-party.md).
> **Full integration**: this guide covers the minimal complete loop from manifest / registration / language service to run, build, toolchain, test, debug, and knowledge (Python example). For a Java-parity integration for third-party handover, continue with the [full language integration blueprint](full-integration.md).
>
> **Complete example**: [`@zhangzhian/dsh-ide-lang-python`](../../packages/languages/dsh-ide-lang-python/README.md) (host + client, language service, run, toolchain, tests, debug, knowledge, settings schema). For multiple languages / providers see [TypeScript](../../packages/languages/dsh-ide-lang-typescript/README.md), [Vue](../../packages/languages/dsh-ide-lang-vue/README.md), and [Java](../../packages/languages/dsh-ide-lang-java/README.md); for build tools see [Maven](../../packages/builds/dsh-ide-build-maven/README.md) / [Gradle](../../packages/builds/dsh-ide-build-gradle/README.md); for a runtime without language identity see [`runtime-node`](../../packages/runtimes/dsh-ide-runtime-node/README.md).
>
> **Source of truth**: fields and exports come from the current [`shared/language-v2`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts) and [`dsh-ide-languages`](../../packages/base/dsh-ide-languages/src/index.ts) source. This guide only gives executable paths and real examples.
>
> **v1 has been removed as a whole, with no compatibility layer.** Do not look for `LanguageRegistration`, `LanguageServiceDefinition`, `LanguageRegistry`, `devtoolsLanguages`, `devtoolsEditor`, the runs-owned `EditorLanguageApi`, the 18 `languageService*` endpoints, the 11 capability bits, the old `installPlan`, or the old language-service settings page — none of them exist. An old language pack must rewrite its wiring as described here.

**Shortest path**: choose the category and package shape → write `dsh-pack.json` → register manifest / language / providers from the host entry → add run / build / toolchain / test / debug / knowledge providers and `devtoolsRunDomain` / `devtoolsRunAnchors` as needed → contribute the editor language through `ctx.devtoolsEditorLanguages` on the client → package tests, root guards, real-tool acceptance.

![Language Platform v2 integration flow](assets/minimal-integration/main-flow.png)

Vector version: [main-flow.svg](assets/minimal-integration/main-flow.svg)

## 0. The whole picture: who owns what

| Layer | What you write | Landing point |
| --- | --- | --- |
| `dsh-ide-shared` (pure contracts) | Use types and pure functions only; do not modify | `@zhangzhian/dsh-ide-shared/language-v2` |
| `dsh-ide-languages` (kernel) | Runtime implementations of manifest, language, and providers | `ctx.devtoolsLanguagePlatform` |
| `dsh-ide-runs` (execution domain) | Execution substrate, launch configs / processes / debug sessions, role dispatch | Consumes your providers through `devtoolsRoleGateway`; `ctx.devtoolsRunDomain`, `ctx.devtoolsRunAnchors`, `ctx.devtoolsExecution` |
| `dsh-ide-files` + `dsh-ide-workbench` (consumers) | Editor contributions and the language-grouped Language Center (settings / status / logs / managed artifacts) | Client `ctx.devtoolsEditorLanguages`; `GET /devtools-languages/providers`, `POST /devtools-languages/settings`, plus the `servers` / `server-action` / `server-logs` / `artifacts*` endpoints |

**The language pack provides declarations and business implementations**: language identity, editor metadata / syntax, provider location, commands, and DTO mapping. **The core owns** processes, toolchains, LSP / DAP transport, JSON-RPC, cancellation / timeouts, log tails, status, WorkspaceEdit transactions, the language-grouped Language Center, the managed language-service artifact installer (download / verification / locks / cancellation / progress / atomic placement / `registry.json`), and HTTP endpoints. Providers must not `spawn` processes, write files, install over the network, or keep global state themselves; artifacts are only declared through `LanguageServerLaunchSpec.artifacts` or the optional `artifacts(context)`. Nothing is downloaded silently, and missing artifacts are installed explicitly from the Language Center (see §8.3).

**Two different kinds of "launch"**:

- **Starting a language service**: the editor or `POST /devtools-languages/feature` → the kernel resolves a provider by `(languageId, feature, version)` → activates it and calls `resolveServer()` → the core starts the server through the execution port, completes the `initialize` handshake, and narrows effective capabilities to what the handshake reports.
- **Starting a user program**: a run configuration or gutter anchor → v2 `RunProvider` (`templates` / `prepare` / `resolveArgv`) plus `devtoolsRunDomain` metadata → the core normalizes the config, resolves the toolchain, runs preparation steps, spawns, and records the instance and console.

Sections 1–4 plus acceptance are enough for a language service only; add run, build, test, debug, knowledge, and editor contributions as needed.

## 1. Decide the category, names, and package boundary

| Signal | Category and directory | Examples |
| --- | --- | --- |
| Declares a `languageId`, extensions / file names, editor contribution; may add language-scoped providers | `lang-*`, `packages/languages/` | `dsh-ide-lang-python`, `-java`, `-typescript`, `-vue` |
| No language identity; supplies run / toolchain / debug and run anchors | `runtime-*`, `packages/runtimes/` | `dsh-ide-runtime-node` |
| Supplies project model, build units, classpath, compilation, and build toolchains | `build-*`, `packages/builds/` | `dsh-ide-build-maven`, `-gradle` |

The package-name prefix is the only visible classification marker; the rules are in [ADR-0024](../adr/0024-language-taxonomy-and-package-categories.md). A third-party package may use its own scope, but the manifest / provider contract is the same. **One `lang-*` package can provide the language service, run, toolchain, tests, debug, and knowledge at once** (Python does). Split out `runtime-*` only when a runtime must ship independently or be shared by several languages, and split out `build-*` only for a complete build system.

Fix these stable identifiers before implementation:

| Identifier | Python example | Meaning |
| --- | --- | --- |
| Package directory / npm name | `packages/languages/dsh-ide-lang-python` / `@zhangzhian/dsh-ide-lang-python` | `lang-*` inside this repository |
| manifest `id` | `python` | Pack id; prefix of canonical provider ids |
| `languageId` | `python` | File-language identity, globally unique |
| Extensions / file names | `.py`, `.pyi` | Lowercase with leading dot; no collision with other languages |
| Local provider ids | `pyright`, `ruff-format`, `test`, `run`, `debugpy`, … | Canonical runtime id is e.g. `python#pyright` |
| Run type / via id | `python` / `python` | Registered in `devtoolsRunDomain` |
| Editor contribution id | `python-editor` | Must match manifest `editor[].id` |

**Package skeleton** (the real Python layout; remove what you do not need):

```text
packages/languages/dsh-ide-lang-<x>/
  package.json
  cordis.patch.yml          # inserts only its own row
  dsh-pack.json             # manifest schema v1, the declarative source of truth
  src/index.ts              # host apply(ctx): anchors / run domain / v2 registration
  src/v2/manifest.ts        # TS constant matching dsh-pack.json field by field
  src/v2/register.ts        # registerXxxV2(platform, deps): register and roll back
  src/v2/providers.ts       # role provider implementations (business modules stay local)
  src/v2/tools.ts           # optional: external formatter / linter (e.g. ruff)
  src/client/index.ts       # optional: client entry
  src/client/editor-language.ts
  settings/*.schema.json    # optional: settings schemas referenced by the manifest
  snippets/*.json           # optional: snippet data
  locale/*.json             # eight plugin-card metadata files
  README.md / README.en.md
  test/
```

`package.json` must make the package a standalone DSH plugin (add `dsh.client` only if there is a client half; `files` / `exports` must actually include `dsh-pack.json`, `cordis.patch.yml`, `lib`, `client`, `locale`, and settings / snippet files):

```json
{
  "name": "@zhangzhian/dsh-ide-lang-<x>",
  "version": "0.0.0",
  "type": "module",
  "files": ["lib", "client", "locale", "snippets", "settings", "dsh-pack.json", "cordis.patch.yml", "icon.svg"],
  "dsh": {
    "client": { "platform": "web" },
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./client": "./client/client.js",
    "./locale/*.json": "./locale/*.json",
    "./package.json": "./package.json",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./dsh-pack.json": "./dsh-pack.json"
  }
}
```

`cordis.patch.yml` inserts only this package's row (the row id is a stable key in the user profile, not derived from the package name):

```yaml
- insert:
    - id: devtools-lang-<x>
      name: "@zhangzhian/dsh-ide-lang-<x>"
```

**There is no generic loader that scans `dsh-pack.json`.** The package entry must explicitly call `registerManifest` / `registerLanguage` / `registerProvider`; the manifest is input for declarations, version negotiation, reconciliation, and settings-schema loading, and files alone never mount a language or provider. For dependencies inside this repository, language packs use `workspace:^` for `@zhangzhian/dsh-ide-shared` (published as a compatible range) and peer dependencies for host `@deepseek-ai/*`; installation and the lockfile are maintained with `pnpm`.

## 2. Manifest: `dsh-pack.json` (schema v1)

```json
{
  "schemaVersion": 1,
  "minPlatformVersion": "2.0.0",
  "id": "mylang",
  "name": "MyLang",
  "languages": [
    { "id": "mylang", "name": "MyLang", "extensions": [".ml", ".mli"] }
  ],
  "editor": [
    { "id": "mylang-editor", "languageId": "mylang", "syntax": true, "snippets": ["snippets/mylang.json"] }
  ],
  "providers": [
    {
      "id": "server",
      "role": "language-server",
      "name": "MyLang language server",
      "scope": "language",
      "languages": ["mylang"],
      "features": [
        { "id": "definition", "version": 1 },
        { "id": "hover", "version": 1 },
        { "id": "completion", "version": 1 },
        { "id": "diagnostics", "version": 1 },
        { "id": "rename", "version": 1 }
      ]
    },
    {
      "id": "knowledge",
      "role": "knowledge",
      "name": "MyLang knowledge",
      "scope": "language",
      "languages": ["mylang"],
      "capabilities": ["docs", "context"],
      "settingsSchema": "settings/knowledge.schema.json"
    }
  ],
  "permissions": ["project.read", "process.exec"]
}
```

Mandatory rules (validation lives in [`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts)):

- `schemaVersion` must be `1`; `minPlatformVersion` is semver and must not exceed the platform's `PLATFORM_VERSION = "2.0.0"`; `id` is non-empty and contains no `#`.
- `languages[]`: `extensions` are non-empty, lowercase, dot-prefixed, and unique within the pack; optional `fileNames`, `firstLine` (restricted regex). `editor[].languageId` must be declared in this manifest; `snippets` and other paths must be safe relative paths.
- **Feature roles** (`language-server` / `native-semantic` / `formatter` / `linter`) must declare non-empty `features: [{ id, version }]`, and the feature definition must allow that role; they **must not** write `capabilities`.
- **Role roles** (`test` / `debug-adapter` / `debug-locator` / `knowledge` / `run` / `build` / `toolchain`) must declare valid `capabilities: string[]` and must not write `features`. Capability names come only from that role's vocabulary (see §4).
- `scope: "language"` requires non-empty `languages`; `workspace` / `global` providers do not take part in per-language resolution. `availability` is `auto` (default) or `optIn`; `priority` defaults to 0 and higher wins.
- A `debug-adapter` must supply non-empty `targetKinds` at runtime (`process` / `browser` / extended strings, on the descriptor or implementation; declaring them in the manifest is recommended); its `configSchema` and every `settingsSchema` are safe relative paths.
- `permissions` is top-level and applies to the whole pack; the only allowed words are `project.read` / `process.exec` / `external.read` / `network` (see §7).
- **Version negotiation**: an unknown / too-high manifest schema, platform version, role, capability, feature version, or permission fails manifest validation with readable `issues`; a single provider referencing a future feature version is marked unavailable by `negotiateManifest` (`available: false` plus a reason), never faked as available.
- **Runtime reconciliation**: host `platform.reconcile(packId)` requires the manifest's language / provider sets to match runtime registration **exactly**, including role / scope / languages / features (with versions) or capabilities. Client `registry.reconcileManifest(manifest)` reconciles editor contributions. Missing, unknown, duplicate, or mismatched entries are reported as readable issues, never ignored.
- **Two sources of truth**: built-in packs also keep a TS constant ([`src/v2/manifest.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/manifest.ts)) and compare it field-by-field with `dsh-pack.json` in [`test/v2.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/v2.test.mjs); change both together.

## 3. Host entry and registration order

The fixed pattern in [`src/index.ts`](../../packages/languages/dsh-ide-lang-python/src/index.ts):

- Declare `export const inject = ['devtoolsRunDomain', 'devtoolsRunAnchors']` only when you use the run domain / run anchors; both come from `dsh-ide-runs`. If unused, do not declare them, so the loader need not wait for runs.
- **Use optional injection for the v2 platform**: `ctx.inject(['devtoolsLanguagePlatform'], (scope) => …)`. If the platform is absent, skip quietly; when present, register inside `scope.effect` so unload cleans up automatically.
- Register anchors / run domain separately with `ctx.effect(() => ctx.devtoolsRunAnchors.register(...))` and `ctx.effect(() => ctx.devtoolsRunDomain.register(...))`.

The following `registerMyLangV2` is the wiring shape used by this repository (smaller than Python's [`src/v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts), which also loads manifest settings schemas):

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {
  DshPackManifest,
  LanguageDescriptor,
  Permission,
  ProviderDescriptor,
  ProviderImplementation,
  SettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { MYLANG_LANGUAGE, MYLANG_MANIFEST, MYLANG_PROVIDERS } from './v2/manifest.js'

export const name = 'dsh-ide-lang-mylang'
// Declare this only when using devtoolsRunDomain / devtoolsRunAnchors; this sample uses only the platform.
// export const inject = ['devtoolsRunDomain', 'devtoolsRunAnchors']

interface LanguagePlatformLike {
  registerManifest(
    manifest: DshPackManifest,
    options?: { schemas?: ReadonlyMap<string, SettingsSchema> },
  ): () => void
  registerLanguage(descriptor: LanguageDescriptor, options?: { packId?: string }): () => void
  registerProvider(registration: {
    descriptor: ProviderDescriptor
    implementation: ProviderImplementation
    packId?: string
    permissions?: readonly Permission[]
    settingsSchema?: SettingsSchema
  }): () => void
}

function registerMyLangV2(platform: LanguagePlatformLike): () => void {
  const disposers: (() => void)[] = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const undo of disposers.reverse()) undo()
  }
  try {
    disposers.push(platform.registerManifest(MYLANG_MANIFEST))
    disposers.push(platform.registerLanguage(MYLANG_LANGUAGE, { packId: MYLANG_MANIFEST.id }))
    for (const provider of MYLANG_PROVIDERS) {
      disposers.push(
        platform.registerProvider({
          descriptor: provider,
          implementation: provider,
          packId: MYLANG_MANIFEST.id,
          permissions: MYLANG_MANIFEST.permissions ?? [],
        }),
      )
    }
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}

export function apply(ctx: Context): void {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
    const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
    if (platform === undefined) return
    scope.effect(() => registerMyLangV2(platform), 'dsh-ide-lang-mylang: v2 providers')
  })
}
```

Key points:

- **Fixed order**: manifest → language → provider. Register the manifest first so `registerProvider` can resolve the right pack for `registration.packId`, manifest permissions, and settings schema fallback. If any step fails, unregister everything already registered in reverse order and rethrow the original error.
- **Reconciliation**: derive real provider descriptors from the manifest (`manifestProviderDescriptor` / `providerMatchesManifest`, both exported from `@zhangzhian/dsh-ide-shared/language-v2`). Throw before registration if a provider disagrees with the manifest (Python does exactly this).
- **Settings schema**: pass `settingsSchema` inline to `registerProvider`; or declare a safe relative path in the manifest, load it with `loadManifestSettingsSchemasSync(manifest, packRoot)` (exported from `@zhangzhian/dsh-ide-languages`), and pass `{ schemas, schemaIssues }` to `registerManifest`. A bad schema file is recorded as an issue without blocking other providers; an invalid `registerProvider({ settingsSchema })` throws.
- **Lazy ports and settings**: do not capture registration-time permissions or settings in provider constructors. Pass getters such as `ports: () => platform.portsFor(providerId)` and `settings: () => platform.settingsOf(providerId).value`; evaluate them per request (Python's ruff / test providers do this).
- **Idempotent cleanup**: the returned disposer must be idempotent; `scope.effect` releases manifest, language, and all providers on unload. Duplicate registration ids throw loudly instead of overwriting.
- **Platform absent**: skip v2 registration quietly; the package must not crash. Do not keep a v1 fallback path.

## 4. Provider roles and the Feature Catalog

Every role shares identity, selection, settings, health, and execution infrastructure, but each has a strongly typed small contract ([`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts)). `registerProvider` checks that required role methods actually exist; every `features[]` entry of a feature provider must come from the Feature Catalog, and the role must be allowed to provide it.

| Role | Kind | Required / optional methods | Manifest fields |
| --- | --- | --- | --- |
| `language-server` | Feature | `resolveServer` required; `settingsFor` / `inspect` / `recoverStartupFailure` / `sourceRoots` optional | `features` |
| `native-semantic` | Feature | `handle(feature, version, request, ctx)` | `features` |
| `formatter` | Feature | `format` required; `rangeFormat` optional | `features` (`formatting` / `rangeFormatting`) |
| `linter` | Feature | `lint` required; `codeActions` optional | `features` (`diagnostics` / `codeActions`) |
| `test` | Role | `discover`, `run` | `capabilities` ⊆ `discover` / `run` / `rerunFailed` |
| `debug-adapter` | Role | At least one of `resolveAdapter` / `createBackend`; non-empty `targetKinds` required at runtime | `capabilities` (nine-word vocabulary), `targetKinds` (recommended), `configSchema?` |
| `debug-locator` | Role | `locate` | `capabilities: ["locate"]` |
| `knowledge` | Role | `docs` / `context`, both optional | `capabilities` ⊆ `docs` / `context` |
| `run` | Role | `templates` / `prepare` / `resolveArgv`, all optional | `capabilities` ⊆ `templates` / `prepare` / `resolveArgv` |
| `build` | Role | `detect`, `projectModel` required; `unitForFile` / `classpath` / `compile` / `lspSettings` optional | `capabilities` ⊆ `detect` / `projectModel` / `classpath` / `compile` |
| `toolchain` | Role | `resolve` required; `inspect` / `install` optional | `capabilities` ⊆ `resolve` / `inspect` / `install` |

**Method signatures, request / response DTOs, and capability vocabularies live in `roles.ts`** (for example the nine `debug-adapter` capabilities are `attach`, `launch`, `conditionalBreakpoints`, `hitCondition`, `logPoints`, `evaluate`, `setVariable`, `exceptionBreakpoints`, `hotSwap`; `TestRunContext` provides `execution: ExecutionPort`, and test providers must not spawn themselves). Do not add roles or capability names in a language pack; a new contract needs an ADR.

**Feature Catalog v1** ([`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts); catalog version 1, every feature `version: 1`, 26 features):

- `primary`: `definition`, `declaration`, `typeDefinition`, `implementation`, `references`, `hover`, `completion`, `documentSymbols`, `workspaceSymbols`, `signatureHelp`, `rename`, `formatting`, `rangeFormatting`, `documentHighlight`, `foldingRange`, `selectionRange`, `semanticTokens`, `inlayHints`, `callHierarchyPrepare`, `callHierarchyIncomingCalls`, `callHierarchyOutgoingCalls`, `typeHierarchyPrepare`, `typeHierarchySupertypes`, `typeHierarchySubtypes`.
- `aggregate`: `diagnostics` (`language-server` / `linter`), `codeActions` (`language-server` / `linter` / `native-semantic`).
- Navigation / semantic features may come from `language-server` or `native-semantic`; `formatting` / `rangeFormatting` from `language-server` or `formatter`. `LanguageServerProvider` only locates and declares a launch spec; the kernel engine owns LSP sessions, capability handshakes, requests, and DTO mapping.

**Resolution rules** ([`resolver.ts`](../../packages/base/dsh-ide-shared/src/language-v2/resolver.ts) + [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)):

1. Candidates are registered, enabled, healthy providers that declare the language and feature, and whose effective runtime capabilities still include it (manifest declaration ∩ health / LSP initialize handshake).
2. Only `availability: "auto"` is considered by default; `optIn` joins only after the user explicitly enables it. Ordering: explicit user order → descending `priority` → ascending canonical `ProviderId`, independent of module load order.
3. `primary` takes the first; `aggregate` calls all and carries provenance (`providers` / `byProvider`; diagnostics and code actions dedupe exactly per provider, never dropping other sources).
4. **A failure after a request has run is attributed to that provider; never silently switch sources.** Undeclared / unacknowledged capabilities return `unsupported` instead of a fake empty result. Candidates may be recomputed against the handshake only before the actual request.
5. No candidate → `unsupported`. The only failure shape is `{ providerId?, domain, code, message, logTail? }` ([`errors.ts`](../../packages/base/dsh-ide-shared/src/language-v2/errors.ts)); common codes include `unsupported`, `cancelled`, `timeout`, `provider-failed`, `invalid-request`, `invalid-response`, `permission-denied`, `not-found`, `ambiguous`, and so on.

**External formatter / linter example**: ruff in [Python `src/v2/tools.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/tools.ts) implements `formatting` and `diagnostics` by running external commands through `ports.execution`; settings come from `platform.settingsOf(id).value` (defaults plus user / project overrides). Return `TextEdit[]` / `ProviderDiagnostic[]`; the editor applies formatting through WorkspaceEdit transactions, and linters never write files.

## 5. Run, build, toolchain, test, debug, and knowledge

### 5.1 Run: v2 RunProvider plus the run domain

- **v2 `RunProvider`** carries run templates, preparation, and launch-time argv: `templates(request, ctx)`, `prepare(request, ctx)`, and `resolveArgv(request, ctx)`. `prepare`'s `request.build` is a read-only build port bound by the host (absent when no build tool exists); `resolveArgv` returns the complete `argv` (including the executable) plus optional `cwd` / `env` / `display`, or `{ ok: false, reason, kind?: 'configuration' | 'toolchain' }` on failure. Real examples: Python [`providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts) / [`run.ts`](../../packages/languages/dsh-ide-lang-python/src/run.ts).
- **`devtoolsRunDomain`** ([`run-domain.ts`](../../packages/base/dsh-ide-runs/src/domain/run-domain.ts)) adds execution-domain metadata that v2 `RunProvider` does not cover yet: `register({ id, runTypes?, vias?, devLoops? })`, where `id` is the contributor id; it returns an idempotent disposer. The core seeds generic run types (`npm-script` / `compose` / `command`) and strategies (`command` / `compose` / `source`). Fields of `RunTypeRegistration` / `LaunchViaRegistration` / `DevLoopRegistration` (via mode, fallback argv, `recordKind`, `configEditor`, dev loop) are in [`contracts.ts`](../../packages/base/dsh-ide-runs/src/domain/contracts.ts). Ids must be globally unique within each table (run type / via / dev loop); duplicates throw.
- How they fit: runs' domain lookup ([`run-host.ts`](../../packages/base/dsh-ide-runs/src/domain/run-host.ts)) merges a v2 `RunTemplate` with the same-id domain `RunTypeRegistration`; the domain entry fills missing fields. If you only need single-file runs without custom via / dev-loop metadata, a `RunProvider.templates` implementation can stand alone.
- **`devtoolsRunAnchors`** (host) and **`devtoolsRunAnchorDetectors`** (client) are a separate run-anchor surface, not language identity. The host registers `{ id?, want, matches(file), materialize(input) }` ([`run-anchor.ts`](../../packages/base/dsh-ide-shared/src/run-anchor.ts)); the client registers a pure synchronous detector `{ id, detect({ file, text }) → RunAnchorMark[] }` where `line` is 1-based and `kind` equals the host `want`. Both sides share one pure scanner; detectors do not read the disk. See Python [`src/anchors.ts`](../../packages/languages/dsh-ide-lang-python/src/anchors.ts) and [`src/client/index.ts`](../../packages/languages/dsh-ide-lang-python/src/client/index.ts).

```ts
// Only when extra execution metadata is needed; otherwise v2 RunProvider.templates is enough.
ctx.effect(
  () =>
    ctx.devtoolsRunDomain.register({
      id: 'lang-mylang',
      runTypes: [/* RunTypeRegistration: { id, label, via, toolchainKind?, debuggable?, ... } */],
      vias: [/* LaunchViaRegistration: { id, label, mode: 'spawn' | 'dev', ... } */],
      devLoops: [/* DevLoopRegistration, optional */],
    }),
  'dsh-ide-lang-mylang: run domain',
)
```

**Build and toolchain**: `build` / `toolchain` are role providers that share identity, settings, health, and resolution with language-scoped providers, but usually live in a separate `build-*` package with `scope: "workspace"` (see the [Maven manifest](../../packages/builds/dsh-ide-build-maven/dsh-pack.json) and [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-maven/src/v2/register.ts)). `BuildProvider` provides `detect` / `projectModel` / `unitForFile` / `classpath` / `compile` / `lspSettings`. Language packs only consume the host-injected `RunPrepareRequest.build` or provide their own `scope: "language"` toolchain provider; they never import a build-tool package and no longer inject the deleted `devtoolsBuildTools` / `devtoolsToolchains`. Toolchain resolution / inspection / installation comes from `ToolchainProvider` (`resolve` / `inspect` / `install`) through the role gateway; processes belong to the execution substrate. Language-service artifacts are handled by the `dsh-ide-languages` host managed installer (`artifact-install/`; nothing is downloaded silently, missing artifacts are installed explicitly in the Language Center, and a custom `binary.path` never triggers a download; see §8.3).

### 5.2 Tests

A `TestProvider` implements `discover(request, ctx)` and `run(request, ctx)`; `ctx.execution` is the host-injected execution port, and providers must not `spawn` themselves. `discover` returns `TestItem[]` (optionally with `children` and `location`); `run` returns a `TestRunResult` (`status`, `results`, `durationMs?`, `outputTail?`, `cancelled?`, `failure?`; per-test status covers `queued` / `running` / `passed` / `failed` / `skipped` / `cancelled`). The role gateway's `testDiscover` / `testRun` attribute results to the provider and carry `providerId`; `rerunFailed` is a declared capability (vocabulary `discover` / `run` / `rerunFailed`). Real example: Python [`src/v2/test-provider.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/test-provider.ts) and [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json).

### 5.3 Debug adapters and locators

- `debug-adapter` is a role provider; a language may have several. The manifest declares `capabilities` (nine-word vocabulary) and `targetKinds`; the runtime implementation must supply non-empty `targetKinds` (on the descriptor or implementation).
- Choose one ([`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts) / [ADR-0036](../adr/0036-debug-adapter-in-process-backend.md)): external DAP implements `resolveAdapter(scenario, ctx) → AdapterLaunchSpec | undefined` (the core spawns the process and handles DAP transport); an in-process backend implements `createBackend(scenario, ctx) → DebugBackendLike | undefined` (the core drives a session through the `DebugBackend` port in [`debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts); `DebugEndpoint` lives in [`dev.ts`](../../packages/base/dsh-ide-shared/src/dev.ts), and `DebugBackendLike` in `debug.ts`). If both exist the core prefers `createBackend`; if neither exists registration / runtime rejects; returning `undefined` means the adapter is unavailable for that scenario.
- Scenario resolution (`resolveDebugExecution` in [`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts), kernel `selectDebugAdapter`): an explicit `scenario.adapter` / caller-specified adapter that is unavailable errors directly and **does not fall back**. Without one, ordering is user order → priority → canonical id; a user default adapter wins if set, the single auto candidate wins if there is only one, and multiple candidates return `ambiguous` for the user to choose explicitly. `DebugScenario` distinguishes `request.kind: "launch" | "attach"` and may carry `prelaunch: { kind: "run" | "build" | "test", id }`. Real examples: Python [`debugpy`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts), TypeScript / Vue `src/v2/debug-adapter.ts`, Java [`src/v2/providers.ts`](../../packages/languages/dsh-ide-lang-java/src/v2/providers.ts), and the `real-v2-*` debug tests.
- A `debug-locator` implements `locate(request, ctx)`; `request.source` distinguishes `run-config` / `build-task` / `test-item`, and it returns `DebugScenario[]` (merged and deduped by id). Do not write a dedicated debug dialog per language; the generic entry consumes the scenario list.

### 5.4 Knowledge providers

A `KnowledgeProvider` may implement only `docs` or only `context`; every returned `KnowledgeEntry` needs a valid `source` (`workspace` / `file` / `external`) and `title`, plus optional `content` / `uri` / `range` / `languageId` / `kind`. The kernel's `KnowledgeService` validates entries, adds timestamps, forcibly stamps the canonical `providerId`, dedupes, and caches. The read-only `language_knowledge_query` agent tool is registered by `dsh-ide-languages` only when the `tools` service is available; it returns pure JSON `{ ok, entries, providers, issues }` and never builds prompts. **Knowledge providers never register agent tools or MCP**, and installing a language pack grants no tool permissions automatically. To read the workspace, use only `platform.portsFor(providerId).workspace` and pass the caller's `root` (`ProviderCallContext.root` / `request.root`) into the `WorkspaceReadPort` `root?` parameter, so multi-root workspaces read the right root (see Python [`knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts)).

## 6. Client editor contributions

The editor language surface is a client registry addressed by `languageId`: `ctx.devtoolsEditorLanguages` ([`registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts)). A language pack's client entry ([Python `src/client/index.ts`](../../packages/languages/dsh-ide-lang-python/src/client/index.ts)) uses optional injection and skips quietly when runs / workbench or the platform is absent:

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {
  EditorLanguageContribution,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

export const MYLANG_LANGUAGE: LanguageDescriptor = {
  id: 'mylang',
  name: 'MyLang',
  fileMatch: { extensions: ['.ml', '.mli'] },
}

export const MYLANG_EDITOR: EditorLanguageContribution = {
  id: 'mylang-editor', // must equal editor[].id in dsh-pack.json
  languageId: 'mylang',
  editing: {
    lineComments: ['#'],
    brackets: [{ open: '(', close: ')' }],
    tabSize: 2,
    hardTabs: false,
    indent: { unit: 2, useTabs: false },
  },
  syntax: {
    // Lazy: called only when a file of this language is opened; the returned extension is mounted by the client consumer
    load: async () => ({ extension: myLangCodeMirrorSupport() }),
  },
  snippets: ['snippets/mylang.json'],
  structure: {
    outline: () => [],
    fold: () => [],
    selection: () => undefined,
  },
}

interface EditorLanguageRegistryLike {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, unknown>>,
  ): () => void
}

export function apply(ctx: Context): void {
  ctx.inject(['devtoolsEditorLanguages'], (scope) => {
    const registry = scope.get('devtoolsEditorLanguages') as unknown as EditorLanguageRegistryLike | undefined
    if (registry === undefined) return
    scope.effect(() => {
      const disposeLanguage = registry.registerLanguage(MYLANG_LANGUAGE)
      let disposeContribution: (() => void) | undefined
      try {
        disposeContribution = registry.register(MYLANG_EDITOR)
      } catch (error) {
        disposeLanguage()
        throw error
      }
      return () => {
        disposeContribution?.()
        disposeLanguage()
      }
    }, 'dsh-ide-lang-mylang: editor language')
  })
}
```

Rules ([`editor.ts`](../../packages/base/dsh-ide-shared/src/language-v2/editor.ts)):

- Contribution fields: `id`, `languageId`, `editing?` (comments, brackets, auto-close, `wordCharacters`, `tabSize`, `hardTabs`, `indent`), `syntax? { load }`, `snippets?` (safe relative paths), `structure? { outline?, fold?, selection? }`, `embedded?`. Metadata is pure data readable by both host and client.
- Each `editing.brackets` entry is `{ open, close }`: matched pairs (such as `()`) and single-character symmetric tokens (such as `"`, `'`, or `` ` `` with `open === close`) become `closeBrackets` auto-closing rules; multi-character symmetric rules are ignored. Languages that want quote auto-closing must declare the tokens explicitly in `editing.brackets`.
- One editor contribution per language; duplicate contribution ids / language ids / claimed extensions or file names throw before insertion; register returns an idempotent disposer. Without a contribution, when syntax loading fails, or when the pack is disabled, the editor falls back to plain text and keeps the file editable.
- `snippets` paths are declarations; **a client bundle cannot read the disk**, so inline the snippet definitions in the client module, register them with `registry.registerSnippetDefinitions(languageId, defs)`, and pin them to `snippets/*.json` with a test (see Python [`editor-language.ts`](../../packages/languages/dsh-ide-lang-python/src/client/editor-language.ts) and [`snippets/python.json`](../../packages/languages/dsh-ide-lang-python/snippets/python.json)). Snippet scope is limited by `languageId`. See [§6.1](#snippet-authoring) below for the snippet JSON shape, supported placeholders, and cursor/selection behavior.
- Client contribution id / languageId must match manifest `editor[]`; reconcile with `registry.reconcileManifest(manifest)`.
- **The editor consumes v2 data**: `dsh-ide-files` resolves file languages through `devtoolsEditorLanguages`, reads the provider catalog and capabilities from `GET /devtools-languages/providers`, sends feature requests (with an unsaved-buffer overlay) to `POST /devtools-languages/feature`, and previews / applies / reverts rename, formatting, and code-action edits through `POST /devtools-languages/workspace-edit`. Do not look for runs' `devtoolsEditor`, `EditorLanguageApi`, or `editorLanguages` endpoints.

<a id="snippet-authoring"></a>

### 6.1 Snippet authoring and behavior

Snippets are **language-scoped local static templates**: the language pack declares and registers them in the editor language registry. They involve no model and do not depend on a language service. A language without declared/registered snippets gets no local snippet completions, but its language-service completions are unaffected. The core editor ships no language snippets—each language pack decides whether to provide them.

#### File format

`snippets/<lang>.json` is an object mapping snippet names to definitions:

```json
{
  "greet": {
    "prefix": ["greet", "gr"],
    "body": [
      "fn ${1:name}(${2:args}) {",
      "    ${3:todo}",
      "}"
    ],
    "description": "Function definition",
    "scope": "mylang"
  }
}
```

- `prefix`: a non-empty string, or a non-empty array of strings; each prefix produces one completion item.
- `body`: a non-empty string, or a non-empty array of strings (elements are joined with `\n`).
- `description`: optional text shown in the completion list; defaults to the snippet name.
- `scope`: optional comma/whitespace-separated language ids. Omitting it skips scope filtering; in practice the definitions are registered under a `languageId`, so only that language queries them.
- The whole table is validated by `parseSnippets` / `parseSnippetFile`; malformed shapes throw an error naming the snippet and field without changing the registry.
- Registered snippets are exposed as already-expanded plain text; supported placeholders and cursor behavior are described below.

#### Registration and packaging

- Declare the path in both manifest `editor[].snippets` and client `EditorLanguageContribution.snippets`, and make sure `package.json` `files` actually includes `snippets`.
- **A client bundle cannot read the disk**: inline the same definitions in the client module and call `registry.registerSnippetDefinitions(languageId, defs)` from `ctx.inject(['devtoolsEditorLanguages'])`. Registration returns an idempotent disposer; registering the same language again before disposing throws instead of silently overwriting.
- Pin the inline definitions to `snippets/*.json` with a test, for example by parsing the JSON with `parseSnippetFile` and deeply comparing it to the inline constant. The authoritative shape is `SnippetDefinition` in [`client/snippets.ts`](../../packages/base/dsh-ide-languages/src/client/snippets.ts).

#### Expansion, cursor, and selection

The shared expander lives in [`shared/src/snippet.ts`](../../packages/base/dsh-ide-shared/src/snippet.ts) and supports:

- `$0` / `${0}`: final cursor (only used when there is no non-zero tabstop); the first occurrence wins;
- `$1` / `${1}`: empty placeholder; `${1:default}`: expand the default text; `${1|a,b|}`: take the first choice;
- `\$`, `\\`, `\}`: escapes;
- Variables `${NAME}` / `$NAME`: `variables` wins when `expandSnippet(text, variables)` is called directly; built-in variables (such as `TM_FILENAME`, `TM_FILENAME_BASE`, `TM_SELECTED_TEXT`) expand to an empty string when no value is supplied; **unknown variables are kept literally**. When expanding LSP completions, `TM_SELECTED_TEXT` is the current editor selection;
- Defaults nest up to 8 levels; malformed input such as unbalanced braces does not throw and is emitted literally where possible.

Accepting a snippet replaces the current word. Initial cursor rules:

- The cursor lands at the start of the **lowest-numbered** non-zero tabstop. If that placeholder has default text, the default text is selected so typing replaces it; if the placeholder is empty, the cursor collapses at its start.
- If there are no non-zero tabstops, fall back to the first `$0`, then to the end of the inserted text.

Limitations: this is static expansion plus first-placeholder positioning. It does **not** implement Tab navigation across multiple tabstops, linked placeholders, or reordering of nested placeholders; later occurrences of the same number still expand their default text but do not override the first recorded position. A language pack that needs those interactions must extend the contract through a platform ADR first.

#### Relationship to language-service completion

- The host declares `snippetSupport: true` to language services. When LSP returns a completion with `insertTextFormat: 'snippet'`, the editor expands it with the same expander before insertion and applies the same first-placeholder cursor/selection rules. LSP snippets such as `${0}` and `${1:...}` therefore no longer appear literally in the document.
- This is not full LSP snippet navigation: Tab navigation and linked placeholders are still unsupported, and unsupported variables or syntax may remain literal. Third-party language servers should emit only syntax supported by this expander.
- For a callable item with no placeholder (method/function/constructor, e.g. `label()`), accepting the completion puts the cursor inside the trailing empty `()`; explicit placeholders take precedence.
- Local snippets rank ahead of ordinary language-service candidates during completion; languages without snippets can still use language-service completion.

#### Testing recommendations

- Parse `snippets/*.json` with `parseSnippetFile` and deeply compare it with the inline client definitions;
- Use `registry.snippetCompletions(languageId)` to verify that only that language's snippets are returned, `insertText` is expanded and contains no `${`, and `data.cursorOffset` / `data.selectionEndOffset` are as expected;
- In the editor layer, assert at least once that accepting produces the expected text and cursor/selection (for example, `sout` places the cursor inside the parentheses), and cover the empty-parentheses cursor for a zero-arg method such as `label()`;
- See the existing language packs for examples: [Python snippets](../../packages/languages/dsh-ide-lang-python/snippets/python.json) and [Java snippets](../../packages/languages/dsh-ide-lang-java/snippets/java.json).

## 7. Permissions, settings, and version gates

### 7.1 Permissions (manifest top level, package-wide)

| Permission | Gated port | Not included |
| --- | --- | --- |
| `project.read` | `WorkspaceReadPort`: `list` / `readFile` / `exists` / `search` | Files outside the workspace, writes |
| `process.exec` | `ExecutionPort.exec` / `start`: managed processes through the execution substrate | Direct `child_process`, bypassing approval, arbitrary long-running processes |
| `external.read` | `ExternalReadPort`: read-only external docs / source under trusted roots | Executing or writing external files |
| `network` | `NetworkPort`: the provider's own HTTP(S) requests | Subprocess network, artifact installation |

- `platform.portsFor(providerId)` returns only the ports granted by declared permissions; omitting `permissions` or using `[]` gives the provider an empty port object. Omitting `registration.permissions` falls back to the manifest's `permissions`; third-party manifests should declare only the minimal subset they really use (see [v2-third-party.md §3](v2-third-party.md) for least privilege and boundaries).
- **Providers get no direct file-write permission**: return a `WorkspaceEdit` ([`workspace-edit.ts`](../../packages/base/dsh-ide-shared/src/language-v2/workspace-edit.ts)) and let the WorkspaceEdit gateway / HTTP endpoint validate, preview, apply atomically, and revert. It supports text edits plus `create` / `rename` / `delete` / `move` resource operations; URIs are workspace-relative with no scheme / absolute path / `..`. Version conflicts, overlapping edits, duplicate targets, etc. reject the whole edit.
- Permissions are **API-mediated, not a strong sandbox**: the host does not stop a plugin from importing `node:fs` / `child_process`. The DSH plugin page currently does not read or display `dsh-pack.json` permissions or provenance either (it only reads `meta.title` / `meta.description` from `locale/*.json` and the README detail), so put the permission summary in the README and locale copy, and never add unknown fields to locale JSON. See [v2-third-party.md §5.3, §7](v2-third-party.md).

### 7.2 Settings schema

Providers (`language-server`, `formatter`, `linter`, `test`, `debug-adapter`, `knowledge`) may declare `settingsSchema` using a JSON Schema subset: `type` (`object` / `string` / `number` / `boolean` / `array`), `title`, `description`, `default`, `enum`, `properties`, `required`, `additionalProperties`, `items`. Resolution is schema defaults → user global → workspace project (deep merge for objects, override for arrays / scalars), validated against the schema with path-tagged errors.

- Declaration: a safe relative path in the manifest (`settingsSchema`; see Python test provider's [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json)), or an inline `settingsSchema` passed at registration. Read the resolved schema and effective values via `platform.settingsSchemaOf(id)` / `settingsOf(id)`.
- Language Center settings and project overrides are rendered by workbench's `ProviderSettingsSection` (`GET /devtools-languages/providers` for the list / schema / current values, `POST /devtools-languages/settings` to write the `global` / `project` layer). The shell has no language-specific settings page, and `devtoolsLanguageServiceSettings` or `languageServices.*` keys no longer exist.
- The settings endpoints switch the project layer by `root` (plus optional `sessionId`); the allowlist is built from live session cwds + the platform root (`DSH_LANGUAGE_PLATFORM_PROJECT_ROOT`, default `process.cwd()`), and different roots never share overrides. Settings persist to `~/.dsh/dshIDE/language-platform-settings.json` by default (`DSH_LANGUAGE_PLATFORM_SETTINGS` overrides; only user override layers are stored, file mode 0600, atomic writes). Secrets / tokens do not belong in ordinary schemas; use the platform secret mechanism.
- Built-in language-server v2 settings convention: `enabled`, optional `installPolicy` (`auto` / `manual`, no default; an explicit value governs both the server and runtime artifacts, while the omitted setting is inferred from paths), `binary.path`, `binary.arguments` (appended to launch arguments), and `binary.env` (array of `KEY=VALUE` strings); `java#jdtls` also has `jdkPath` / `maxHeapMb`, and `typescript#language-server` / `vue#language-server` have `typescriptPath`. `auto` ignores custom paths and auto-installs managed artifacts; `manual` uses only configured paths and an empty value never falls back to automatic. Saving invalidates that provider's LSP session so the next request starts lazily; project layers are isolated per workspace root. Do not restore v1 `trace` / version pinning / old v1 endpoints or the status-copy registry.
- **IDE Config** provides **Language services** sections per language domain (driven by the `languages` and name table of `/providers`, with `javascript` mapped to the TypeScript domain); by default they show language servers plus providers with a schema or installable artifacts, while read-only technical providers are no longer shown in settings and there is no global **Other providers & tools** fallback page. Each language-service card offers an **Installation mode: automatic / manual** switch; in language pages, language-server schema forms are shown directly, other configurable providers use schema forms under a collapsed **Configurable settings** group, and providers without a schema show a compact read-only row; language-server status and actions are embedded in the owning provider card, consume `/servers`, and support restart / stop through `/server-action` and logs through `/server-logs`; managed artifact rows consume `/artifacts` and support install / cancel / retry with progress, version, and path. The bottom task status bar also offers language-service status, logs, restart, and stop. Unavailable endpoints degrade to a notice without blocking settings. The UI and data layer stay language-neutral, with no concrete-language branches.

### 7.3 Versions and reconciliation

`PLATFORM_VERSION = "2.0.0"`, `MANIFEST_SCHEMA_VERSION = 1`, and `FEATURE_CATALOG_VERSION = 1` live in [`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts) / [`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts). A `minPlatformVersion` above the platform version is rejected; a mismatched feature `version` makes the provider unavailable at negotiation or rejected at registration; runtime registration must reconcile exactly with the manifest (§2). Every rejection must be readable in plugin logs / `reconcile` results, never silently ignored.

## 8. Tests and real acceptance

### 8.1 Fake providers and contract tests

`@zhangzhian/dsh-ide-languages/testing` ([`fake-provider.ts`](../../packages/base/dsh-ide-languages/src/testing/fake-provider.ts)) provides a full fake suite: `createFakeLanguage`, `createFakeProviders` (all 11 roles), `createFakeManifest`, `createFakeEditorContribution`, and `installFakePack(platform, { packId, languageId })`. Test your providers against the real `LanguagePlatform` / `RoleGateway` / `EditorLanguageRegistry`, without mocking kernel internals. Cover at least: manifest validation and reconciliation, role / feature resolution, `ProviderFailure` attribution, WorkspaceEdit conflicts and rollback, settings defaults / overrides / validation, permission port trimming, and editor contribution lazy loading with plain-text fallback. See `dsh-ide-languages/test` and each language pack's `test/v2*.test.mjs`.

### 8.2 Package tests and root guards

```bash
# Build every package first (root guards and real e2e depend on lib/ and client/ artifacts)
pnpm build

# Python as an example: package typecheck / build / test (scripts live in its package.json)
pnpm --filter @zhangzhian/dsh-ide-lang-python build
pnpm --filter @zhangzhian/dsh-ide-lang-python typecheck
pnpm --filter @zhangzhian/dsh-ide-lang-python test

# Focused root guards (taxonomy / publish manifest / language neutrality / locales)
node --test test/package-taxonomy.test.mjs test/publish-manifest.test.mjs test/locale.test.mjs test/language-platform-neutrality.test.mjs

# All root guards
node --test test/*.test.mjs
```

A new language pack's `test/` should include at least `v2.test.mjs` (manifest ↔ constant ↔ runtime reconciliation), provider unit tests / fake-LSP end-to-end tests, and editor contribution plus settings-schema tests. Add real-tool tests with the naming and gates in 8.3. Note: each language pack's `package.json` `test` script is an explicit file list; add new tests to that package's `test` script (root `node --test test/*.test.mjs` only runs root guards, not package tests). Do not reference deleted old guards such as `authoring-docs.test.mjs`, `language-onboarding-doc.test.mjs`, or `language-service-standard.test.mjs`.

### 8.3 Real-tool acceptance (`real-v2-*.test.mjs`; SKIP is not PASS)

Built-in packs keep real v2 acceptance under their own `test/`; every case skips as a whole by default and runs only when the gate env var is explicitly set. If a target tool is missing, the case calls `t.skip` with a reason. **Record the command, env, and pass / skip reasons; SKIP is not PASS.**

| Suite | File | Required gate | Common optional overrides |
| --- | --- | --- | --- |
| Python pyright | [`real-v2-pyright.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs) | `DSH_REAL_PYRIGHT=1` | `DSH_REAL_PYRIGHT_PATH`, `DSH_REAL_PYTHON`, `DSH_REAL_PYRIGHT_TIMEOUT_MS` |
| Python ruff | [`real-v2-ruff.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-ruff.test.mjs) | `DSH_REAL_RUFF=1` | `DSH_REAL_RUFF_PATH` |
| Python pytest | [`real-v2-pytest.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-pytest.test.mjs) | `DSH_REAL_PYTEST=1` | `DSH_REAL_PYTEST_PYTHON` |
| Python debugpy | [`real-v2-debugpy.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-debugpy.test.mjs) | `DSH_REAL_DEBUGPY=1` (or `DSH_TEST_DEBUGPY=1`) | `DSH_REAL_DEBUGPY_PYTHON` / `DSH_TEST_PYTHON`, `DSH_REAL_DEBUGPY_TIMEOUT_MS`; the test **never installs** debugpy |
| TypeScript tsserver | [`real-v2-tsserver.test.mjs`](../../packages/languages/dsh-ide-lang-typescript/test/real-v2-tsserver.test.mjs) | `DSH_REAL_TSSERVER=1` | `DSH_REAL_TSSERVER_PATH`, `DSH_REAL_TSSERVER_TIMEOUT_MS` |
| Node CDP debugging | [`real-v2-node-debug.test.mjs`](../../packages/languages/dsh-ide-lang-typescript/test/real-v2-node-debug.test.mjs) | `DSH_REAL_NODE_DEBUG=1` | `DSH_REAL_NODE_DEBUG_NODE`, `DSH_REAL_NODE_DEBUG_TIMEOUT_MS` |
| Vue Volar | [`real-v2-vue.test.mjs`](../../packages/languages/dsh-ide-lang-vue/test/real-v2-vue.test.mjs) | `DSH_REAL_VUE=1` | `DSH_REAL_VUE_PATH`, `DSH_REAL_VUE_TIMEOUT_MS` |
| Vue browser CDP debugging | [`real-v2-vue-debug.test.mjs`](../../packages/languages/dsh-ide-lang-vue/test/real-v2-vue-debug.test.mjs) | `DSH_REAL_VUE_DEBUG=1` | `DSH_REAL_VUE_DEBUG_BROWSER`, `DSH_REAL_VUE_DEBUG_TIMEOUT_MS` |
| Java jdtls | [`real-v2-jdtls.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/real-v2-jdtls.test.mjs) | `DSH_REAL_JDTLS=1` | `DSH_JDTLS_PATH`, `DSH_REAL_JAVA_HOME`, `DSH_REAL_JDTLS_TIMEOUT_MS` |
| Java JDI debugging | [`real-v2-jdi.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/real-v2-jdi.test.mjs) | `DSH_REAL_JDI=1` | `DSH_REAL_JAVA_HOME`, `DSH_REAL_JDI_TIMEOUT_MS` |
| Java JUnit tests (Gradle / Maven) | [`v2.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/v2.test.mjs) | `DSH_REAL_JAVA_TESTS=1` | `DSH_REAL_JAVA_HOME`, `DSH_REAL_GRADLE_PATH`, `DSH_REAL_MAVEN_PATH` |
| Maven build | [`real-v2-build.test.mjs`](../../packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs) | `DSH_REAL_MAVEN=1` | `DSH_REAL_MAVEN_PATH`, `DSH_REAL_JAVA_HOME` |
| Gradle build | [`real-v2-build.test.mjs`](../../packages/builds/dsh-ide-build-gradle/test/real-v2-build.test.mjs) | `DSH_REAL_GRADLE=1` | `DSH_REAL_GRADLE_PATH`, `DSH_REAL_JAVA_HOME` |
| Knowledge / real DSH tool surface | [`test/language-platform-knowledge.e2e.test.mjs`](../../test/language-platform-knowledge.e2e.test.mjs) | Real DSH runtime (`DSH_INSTALL` or auto-discovery) and built repo packages; `DSH_REAL_AGENT=1` explicitly requests the run (still skips without the runtime) | `DSH_REAL_AGENT=0` skips explicitly |

Example invocations (from the repo root):

```bash
# Real pyright: run in the target environment; SKIP does not mean pass
DSH_REAL_PYRIGHT=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs

# Real Maven build (optionally point at a specific mvn / JDK)
DSH_REAL_MAVEN=1 DSH_REAL_JAVA_HOME=/path/to/jdk node --test packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs

# Real DSH knowledge tool surface
DSH_REAL_AGENT=1 node --test test/language-platform-knowledge.e2e.test.mjs
```

For a new language pack, add your own `test/real-v2-<tool>.test.mjs` following the table: skip by default when the environment is missing, run only with `DSH_REAL_<TOOL>=1`, and never download or install tools unconditionally. Finally install the package into a real DSH with `dsh plugin --profile web add <package>`, reopen a workspace, and verify the editor, language-service readiness, completion / navigation / diagnostics, and every run / debug / test entry you claim.

**Install boundary (current implementation)**: `LanguageServerLaunchSpec.artifacts` (and the optional `artifacts(context)` on built-in providers) only declares artifacts and pure `inspect`; download, sha256 verification, tar.gz / zip, exact-version npm package installation, locks, cancellation, progress, and atomic placement are executed by the `dsh-ide-languages` host's `host/artifact-install/`, rooted at `<ideHome>` (default `~/.dsh/dshIDE`) with `language-servers/`, `runtimes/`, and `registry.json`. Automatic installation follows each service's `installPolicy` (explicit `auto` installs, `manual` does not; the omitted setting is inferred from paths); artifacts can also be installed / cancelled / retried explicitly from the Language Center, and explicit `manual` or a custom path under the omitted setting never triggers a download. Real-tool acceptance still points at tools explicitly through environment variables and does not rely on automatic downloads.

## 9. Repository wiring (only when adding a package inside this repo)

A third-party repository only needs the installation and discovery flow in [v2-third-party.md](v2-third-party.md). Adding a package to this repo also requires:

- [`test/package-taxonomy.test.mjs`](../../test/package-taxonomy.test.mjs): add an explicit `TAXONOMY` entry (`lang-*` includes `languageIds` and a `registration` source file) and update the package count, root README assertions, and related lists. The `lang-*` guard checks for `dsh-pack.json` (schemaVersion 1), non-empty extensions, at least one `language-server` provider, no v1 registration surface in source, and `devtoolsLanguagePlatform` in `src/index.ts`.
- [`test/patch.test.mjs`](../../test/patch.test.mjs): add the optional pack to `OPTIONAL_DIRS` and give it a root `icon.svg` (unique icons). The base bundle `dsh-ide` does not include optional language / runtime / build packs; only platform packages belong to the base group.
- Eight `locale/<lang>.json` files (`zh` / `en` / `ja` / `es` / `fr` / `de` / `ru` / `pt`) with `package.json` exports allowing `./locale/*.json`; if you ship client dictionaries, add the six extra languages under `src/client/locale/` with key sets matching zh.
- Bilingual READMEs (`README.md` / `README.en.md`) following the repo's three-section skeleton and hero-image rules; after editing English, run `node scripts/sync-readme.mjs` (i.e. `pnpm readme:sync`). Update the root `README.md` / `README.en.md` package list / count / category tables too.
- If versions change visibly: add a changeset under `.changeset/`. Language / runtime / build packs version independently (in this repo's 0.x phase, both features and breaking switches use `minor`); the 13 base packages are locked in the [`fixed` group](../../.changeset/config.json) and must all be listed in the changeset.
- Do not touch `files` / `runs` / `workbench` / the kernel on the side; a new contract needs an ADR first.

## 10. Definition of Done

- [ ] **Identity and manifest**: `dsh-pack.json` validates; `schemaVersion 1`, `minPlatformVersion 2.0.0`; language / editor / provider entries reconcile with runtime registration (`platform.reconcile(packId).ok` and editor `reconcileManifest`).
- [ ] **Providers**: required role methods exist; features come from Catalog v1 and are allowed for the role; capabilities / targetKinds are truthful; failures use `ProviderFailure` with attribution; missing providers or capabilities return `unsupported` or degrade quietly, never fake results.
- [ ] **Execution**: run / build / toolchain / test / format / lint only use host ports (`execution` / `workspace`, etc.) and `RunProvider` / `BuildProvider` / `ToolchainProvider`; no direct `spawn` / installation / file writes; project writes only through WorkspaceEdit.
- [ ] **Run domain and anchors** (when needed): run types / vias / dev loops registered via `devtoolsRunDomain` without id conflicts; host anchor and client detector share one pure scanner with matching `want` / `kind`.
- [ ] **Editor contribution** (when provided): language descriptor and contribution registered via `ctx.devtoolsEditorLanguages`; snippet definitions come from inline data matching the JSON; syntax loads lazily and falls back to plain text on failure; manifest editor reconciliation passes.
- [ ] **Settings / permissions / versions**: `settingsSchema` stays inside the supported subset; effective values follow defaults → global → project; permissions are minimal and match the ports actually used; version / permission / conflict rejections are readable; the permission summary is in the README.
- [ ] **Tests**: package typecheck / build / test pass; root guards `node --test test/*.test.mjs` have zero failures; new real-tool acceptance runs under its gate and records passes, or lists skip reasons; at least one declared capability path is verified in a real DSH installation.
- [ ] **Wiring** (in-repo): taxonomy table, optional-pack list, icon, eight locale files, bilingual READMEs, root README count / tables, and changeset are updated; no core product code was modified.

**Not done**: unit tests pass while every real-tool test is skipped; registration succeeds but the package never loads in a real DSH; a capability is claimed without verification; an old v1 entry or settings page was reintroduced.

## 11. Common pitfalls

1. **Writing `dsh-pack.json` alone has no effect**: there is no auto-scan; explicitly register manifest → language → providers from `apply(ctx)`.
2. **Swapping `features` and `capabilities`**: feature-role providers write `features` (with `version: 1`); role providers write `capabilities` from that role's vocabulary; otherwise manifest validation fails.
3. **`editor[].syntax: true` in the manifest is not an implementation**: register real syntax highlighting / editor metadata through `ctx.devtoolsEditorLanguages` on the client; the manifest only declares and reconciles.
4. **Starting processes / installing tools / writing files inside providers**: those are core responsibilities. Use `ExecutionPort`, `WorkspaceEdit`, and artifact declarations; declare permissions only at the manifest top level.
5. **Assuming registration is enough**: `reconcile` must pass, and at least one capability path must work in a real DSH installation; skipped real-tool tests are not passes.
6. **Referencing old names from old docs**: v1 `LanguageRegistration`, `LanguageServiceDefinition`, `LanguageRegistry`, `devtoolsLanguages`, `devtoolsEditor`, the 18 `languageService*` endpoints, the 11 capability bits, and old `installPlan` are removed with no compatibility layer.
7. **Use source as the final authority**: feature / role / capability vocabularies follow `packages/base/dsh-ide-shared/src/language-v2/` and the root guards; docs can lag behind source.

## 12. Reference entry points

| Topic | Contract / implementation | Built-in example |
| --- | --- | --- |
| Historical blueprint and ADRs | [language-platform-v2.md](language-platform-v2.md), [ADR-0035](../adr/0035-language-platform-v2.md), [ADR-0036](../adr/0036-debug-adapter-in-process-backend.md) | — |
| Shared contracts | [`language-v2/index.ts`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts) (ids / language / roles / features / dto / editor / manifest / workspace-edit / settings-schema / ports / errors / resolver) | — |
| Host kernel and APIs | [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts), [`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts), [`src/index.ts`](../../packages/base/dsh-ide-languages/src/index.ts) | — |
| Client editor registry | [`client/registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts) | Python [`client/editor-language.ts`](../../packages/languages/dsh-ide-lang-python/src/client/editor-language.ts) |
| Third-party integration / manifest / permissions | [v2-third-party.md](v2-third-party.md) | Python [`dsh-pack.json`](../../packages/languages/dsh-ide-lang-python/dsh-pack.json) |
| Language-pack wiring | — | Python [`src/index.ts`](../../packages/languages/dsh-ide-lang-python/src/index.ts), [`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts), [`v2/providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts) |
| Run domain / anchors | [`run-domain.ts`](../../packages/base/dsh-ide-runs/src/domain/run-domain.ts), [`run-anchor.ts`](../../packages/base/dsh-ide-shared/src/run-anchor.ts) | Java [`src/index.ts`](../../packages/languages/dsh-ide-lang-java/src/index.ts), Python [`src/run.ts`](../../packages/languages/dsh-ide-lang-python/src/run.ts) |
| Build / toolchain | [`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts) | Maven [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-maven/src/v2/register.ts), Gradle [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-gradle/src/v2/register.ts) |
| Debug | [`debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts), [`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) | Python [`v2/providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts), TypeScript [`src/v2/debug-adapter.ts`](../../packages/languages/dsh-ide-lang-typescript/src/v2/debug-adapter.ts) |
| Knowledge / agent tool | [`knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts), [`knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts) | Python [`src/knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts) |
| Settings endpoint / persistence | [`settings-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/settings-endpoint.ts), [`settings-store.ts`](../../packages/base/dsh-ide-languages/src/host/settings-store.ts) | Python [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json) |
| Fake providers and tests | [`testing/fake-provider.ts`](../../packages/base/dsh-ide-languages/src/testing/fake-provider.ts) | Python [`test/`](../../packages/languages/dsh-ide-lang-python/test) |
| Contract map and v1 → v2 migration | [authoring.en.md](authoring.en.md) | — |

For finer invariants, the endpoint list, and the v1 → v2 migration mapping, see [authoring.md](authoring.md) / [authoring.en.md](authoring.en.md). This guide is the operational entry point for adding a language pack; if anything disagrees with the implementation, the current `shared/language-v2` and `dsh-ide-languages` source and root guards win.
