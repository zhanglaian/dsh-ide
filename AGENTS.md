# AGENTS.md

## Agent skills

### Issue tracker

Local working notes may live as markdown files under `.scratch/<feature>/`; this directory is ignored by Git and must never be included in the public repository. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles, each string equal to its role name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root plus `docs/adr/`. See `docs/agents/domain.md`.

### Language integration docs

Before adding or changing language integration (third-party or built-in), read the [language integration docs index](docs/language-plugins/README.md). For a full Java-parity integration (build / toolchain / run / test / debug / hot reload / Agent tools), start with the [full integration blueprint](docs/language-plugins/full-integration.md); the minimal language-service loop is covered in the [onboarding guide](docs/language-plugins/onboarding.md) (Chinese; English version available). Contract facts come from `packages/base/dsh-ide-shared/src/language-v2/` and the host guards, not from prose alone.
