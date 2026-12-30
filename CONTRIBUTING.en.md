# Contributing

Thanks for helping improve DSH IDE. Bug reports, documentation fixes, UI details, and new language packs or providers are all welcome.

中文贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## Before you start

- Search existing issues and PRs first. For reproducible bugs, include the DSH version, affected plugin packages and versions, OS, Node / JDK / Python versions, steps to reproduce, and expected vs. actual behavior.
- Redact logs, screenshots, and configs before posting: no access tokens, API keys, private source, real usernames, or machine-specific absolute paths.
- **Security vulnerabilities**: do not disclose details in a public issue. Follow [SECURITY.md](SECURITY.md) and report through GitHub private vulnerability reporting. Public issues are for ordinary bugs and usage questions.
- By contributing, you agree that your contribution is licensed under the repository's [MIT license](LICENSE).

## Development setup

This repository is developed and verified on **Node.js 24** and **pnpm 12.6** (observed: Node v24.22.0 / pnpm 12.6.0); other versions are not pinned or fully tested. You also need:

- A working local DeepSeek Harness (DSH) installation.
- That installation must include the `@deepseek-ai/*` packages and the two client type packages `dsh-client-ui-primitives` / `dsh-client-ui-slots`. `scripts/dev-link.mjs` links those packages from your DSH installation into this repository's `node_modules`, so a second, potentially mismatched copy is not installed from npm.

```bash
# Clone your fork and enter it
git clone <your-fork-url>
cd dsh-plugins

# Let postinstall discover dsh on PATH; otherwise pass DSH_INSTALL
DSH_INSTALL=/path/to/dsh-install pnpm install

# If postinstall did not run, or you switch DSH installations later:
DSH_INSTALL=/path/to/dsh-install pnpm run dev-link

pnpm build
pnpm typecheck
pnpm test
```

`DSH_INSTALL` is the DSH installation directory that contains `package.json` and `node_modules/@deepseek-ai`. If the client type packages are missing, `pnpm build` fails with TS2307 in `tsc -p tsconfig.client.json`; use a complete DSH installation or supply those two packages.

If `pnpm <script>` triggers dependency verification before running and fails in `postinstall`, confirm that `DSH_INSTALL` still points at the install root above. You can also set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false`, as noted in `docs/releasing.md`, to skip that check.

Run one package or a focused set of guards:

```bash
# One package (example: files and editor)
pnpm --filter @zhangzhian/dsh-ide-files test

# Root taxonomy, publish-manifest, locale, and language-neutrality guards
node --test test/package-taxonomy.test.mjs test/publish-manifest.test.mjs test/locale.test.mjs test/language-platform-neutrality.test.mjs

# All root guards (or use pnpm test for everything)
node --test test/*.test.mjs
```

## Architecture rules

Read [GLOSSARY.md](GLOSSARY.md) for vocabulary and the relevant [ADRs](docs/adr/README.md) before changing a subsystem. The most important boundaries:

- **Keep the core and shell language-neutral.** Languages register only through Language Platform v2 manifests / providers (`devtoolsLanguagePlatform`) and editor contributions (`devtoolsEditorLanguages`); core JS/TS and rendering code must not contain language-specific branches. Guards in `test/language-platform-neutrality.test.mjs`, `test/package-taxonomy.test.mjs`, and `test/contract-dependencies.test.mjs` enforce this.
- **Do not mix categories.** `lang-*` means a file language that registers a `languageId`; Node is `runtime-*`; Maven / Gradle are `build-*`. See [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md).
- **Separate build tools from languages.** Language packs do not read build files directly; build packages supply project models, classpaths, and compilation through v2 `BuildProvider`s. Adding Maven / Gradle should not change a language pack.
- **Toolchains and artifacts have provenance.** The default IDE data root is `~/.dsh/dshIDE/` (`DSH_IDE_HOME` overrides it), and IDE-only caches live under `<ideHome>/cache/`. The managed language-service artifact installer and the Language Center's settings / status / log endpoints are provided by the `dsh-ide-languages` host. Providers only declare `settingsSchema` / `artifacts` (with pure `inspect`); they must not perform their own network, installation, or disk writes: processes / reads / network go through permission ports, project writes go through the WorkspaceEdit gateway, and core code must not hard-code one language's artifact names.
- **Share contracts through `@zhangzhian/dsh-ide-shared`.** Do not copy contracts between packages. When the shared package has runtime changes, include dependent plugins in the changeset and rebuild their client bundles.

New language packs should start with the [v2 language-pack onboarding guide (Python example)](docs/language-plugins/onboarding.en.md) (also available [in Chinese](docs/language-plugins/onboarding.md)) and [Third-party language packs: manifest, permissions, and provenance](docs/language-plugins/v2-third-party.md). It walks through manifest → provider registration → run / build / toolchain / test / debug / knowledge → client editor contribution → tests and real-tool acceptance, stating where each step goes, what it registers, and how completion is judged. For the contract map and v1 → v2 migration mapping, see the [integration and migration reference](docs/language-plugins/authoring.en.md). For the full Java-parity integration (build / run / test / debug / hot reload / Agent tools), start with the [full language integration blueprint](docs/language-plugins/full-integration.md) (in Chinese).

**Data and settings migration.** Migrate the old `~/.dsh/devtools` data root and old language-service settings with the one-time scripts `scripts/migrate-ide-data-dir.mjs` and `scripts/migrate-ide-settings.mjs` (preview both with `--dry-run` first); see the [migration guide](docs/migrations/ide-data-dir.en.md). Plugins never move directories at runtime and never write to both old and new locations.

## Tests and documentation

- Tests use Node's built-in `node:test`, with files named `*.test.mjs`. Client tests compile via `tsc --noEmit false --outDir .scratch/client` where needed (see each package's `test` script).
- For UI changes, follow the "Tests and real acceptance" and "Definition of Done" sections of the [v2 language-pack onboarding guide](docs/language-plugins/onboarding.en.md) and the acceptance notes in the relevant package README. If real-device or GUI verification could not be run, list the unverified items in the PR.
- When changing a package's README, update both `README.md` and `README.en.md`, then run `pnpm readme:sync` so the package README's English half matches `README.en.md`. `test/publish-manifest.test.mjs` checks this.
- Root `README.md` / `README.en.md` are not handled by `readme:sync`; keep them in sync manually.
- Put screenshots and demo assets under `docs/images/` and keep them compressed. Never commit real sessions, user directories, credentials, or internal IPs in screenshots.

## Changesets and releases

- Add a changeset with `pnpm changeset` for any change to published npm packages. The 13 base packages (including `dsh-ide-languages` and `dsh-ide-builtin-syntax`) are fixed together in `.changeset/config.json`; the four language packs, the Node runtime, Maven, and Gradle (7 plugin packages) version independently. In the 0.x phase, features and breaking switches use `minor`; breaking changesets must state what was removed and how to migrate.
- Root docs or CI-only changes normally need no changeset. See [docs/releasing.md](docs/releasing.md) (Chinese) when unsure.
- Before release, run `pnpm release:status`, `pnpm build`, `pnpm typecheck`, `pnpm test`, and `pnpm release --dry-run`. Publishing is done by maintainers; do not run `npm publish` from a PR.

## Do not commit

- Build outputs: each package's `lib/`, `client/`, `dist/`, and `*.tsbuildinfo` (regenerated by `pnpm build`).
- Local evidence and temporary files: `.tmp/`, private records under `.scratch/` that are not intended for version control, `.publish/`, `.agents/`, `.dshremote/` caches, `.env`, or real credentials.
- Unredacted logs and screenshots, or absolute paths and home directories copied from another machine.

## Pull request checklist

- [ ] The change is focused, with no unrelated refactoring.
- [ ] New or changed behavior has tests; affected package tests and guards pass, and any unrun verification is stated in the PR.
- [ ] Affected package READMEs are synced (`pnpm readme:sync`), and root READMEs agree.
- [ ] A changeset is included for public package changes; unrelated versions are untouched.
- [ ] No secrets, personal data, real screenshots, or build outputs are committed.

Thank you for contributing!
