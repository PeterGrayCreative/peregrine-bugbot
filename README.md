# peregrine-bugbot

Peregrine reviews pull requests in Claude, Codex, and Cursor. One reviewer compares the original and revised behavior, traces realistic failures, and reports the evidence. Add `--verify` for a second pass that checks whether each reported bug was introduced or newly exposed by the change.

This repository is the canonical source for the runtime and both skills. It no longer checks out `bugbot-codex-skills` at runtime.

## What ships

- `skills/`: the same `invariant-first-pr-review` and `build-review-profile` skills across supported interactive hosts.
- `.claude-plugin/`, `.codex-plugin/`, and `.cursor-plugin/`: native plugin manifests around that shared skill tree.
- `cursor/`: Cursor-native review command and classic subagent definitions.
- `src/engines/`: real Claude and Codex adapters plus a deterministic mock.
- `schemas/`: strict breadth, review, and benchmark-judge output contracts.
- `.github/workflows/`: isolated analysis and posting jobs; model credentials never enter the posting job, and the analysis job has no write permission.
- `eval/`: runner-neutral recall, false-positive, duration, and cost evaluation.

See [architecture](docs/architecture.md), [configuration](docs/configuration.md), [security](docs/security.md), and the [historical implementation plan](docs/plans/2026-09-01-codex-claude-architecture-plan.md).

## Local review

Use the pinned Node version, install dependencies, and create a merge-base diff outside the reviewed checkout:

```bash
nvm use '22'
npm ci
git -C '/path/to/target' diff 'origin/main...HEAD' > '/tmp/peregrine.diff'
```

Claude (the default):

```bash
npm run review -- \
  --runner 'claude' \
  --repo '/path/to/target' \
  --diff '/tmp/peregrine.diff' \
  --base 'origin/main' \
  --head 'HEAD'
```

Codex:

```bash
npm run review -- \
  --runner 'codex' \
  --repo '/path/to/target' \
  --diff '/tmp/peregrine.diff' \
  --base 'origin/main' \
  --head 'HEAD'
```

Both runners use read-only model tooling. Local reviews use the installed provider CLI's authentication. CI uses only the selected provider secret.

### Verify findings

Append `--verify` to either command. For example, run the following from this checkout.

```bash
npm run review -- --runner codex --repo /path/to/target \
  --diff /tmp/peregrine.diff --base origin/main --head HEAD --verify
```

The optional [v3 verifier](skills/invariant-first-pr-review/references/verify.md) checks the same input before and after the change. It uses the selected model at medium effort and runs only when there are findings. It can add time and cost.

- **Keep** new failures, newly reachable failures, and anything uncertain or unchecked.
- **Suppress** only findings shown to be pre-existing with no new exposure or contradicted by the evidence.

Inspect the original suppressed findings and the reasons in `.peregrine/result.json` under `raw.verification`. Only retained findings are eligible for posting. [Verification limits and failure behavior](docs/configuration.md#optional-verification) explain what happens when evidence or budget runs out.

## Install from GitHub

The GitHub repository is the canonical distribution source. A normal plugin
installation does not require cloning this repository or copying skill folders.

Codex:

```bash
codex plugin marketplace add PeterGrayCreative/peregrine-bugbot --ref main
codex plugin add peregrine@peregrine
```

Claude Code:

```bash
claude plugin marketplace add PeterGrayCreative/peregrine-bugbot@main
claude plugin install peregrine@peregrine --scope user
```

Cursor, before Peregrine is listed in the public Cursor Marketplace, can load the same repository as a local plugin:

```bash
mkdir -p "$HOME/.cursor/plugins/local"
ln -s '/absolute/path/to/peregrine-bugbot' "$HOME/.cursor/plugins/local/peregrine"
```

Reload Cursor and confirm the plugin in **Customize**. See [the Cursor provider guide](docs/providers/cursor.md) for the command and local-development install.

Restart the selected host or start a new task/session after installation. See
the [complete GitHub installation guide](docs/installing-from-github.md) for
updates, verification, copied-skill migration, uninstalling,
development setup, and troubleshooting.

If the repository is already cloned, `npm run plugin:install:codex` and
`npm run plugin:install:claude` execute the same `main`-tracking installs.

## Interactive reviews

Ask the current host to review a pull request with `invariant-first-pr-review`
or use `/peregrine-review` in Cursor. To request an independent check, add
`--verify` to the request, as in `/peregrine-review --verify`. If the host cannot
start a separate verifier, the skill reports that limitation and keeps the findings.

The reviewer traces real inputs, callers,
and interactions, and checks counterexamples and existing guards. It
consolidates findings after discovery, preserving distinct failures, evidence,
and locations. Code and type issues take priority. Documentation findings
appear separately, and an incomplete review cannot be reported as clean.

For local CLI and GitHub Actions reviews, Peregrine uses the configured investigation
model at `high` effort by default. The shipped defaults are `claude-opus-5`
for Claude and `gpt-5.6-sol` for Codex. Set `investigationEffort` to `medium`
for a lower-effort review.

### Upgrading to 0.9

The single-review workflow previously called Lite is now Peregrine. The
default skips the breadth pass, lane routing, coverage matrices and candidate
ledger. You can remove old `peregrineRouting` blocks from interactive prompts.

If you copied an older config, remove `investigationPromptMode` from the selected
runner to use the default. Existing `"lite"` configs keep working. Explicit
`legacy` and `method-packet` modes retain the classic two-stage runner for
compatibility. See the [configuration reference](docs/configuration.md).

## GitHub Actions

Choose a runner and supply its matching secret. To enable the extra check, add `verify: true` under `with`. It defaults to `false`.

```yaml
jobs:
  review:
    uses: PeterGrayCreative/peregrine-bugbot/.github/workflows/review.yml@main
    with:
      runner: codex
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

For Claude, set `runner: claude` and pass `ANTHROPIC_API_KEY`. A private Peregrine repository also needs `PEREGRINE_CHECKOUT_TOKEN` with read-only contents access. Drafts, fork PRs, oversized diffs, duplicate findings, and stale heads are stopped before posting.

## Validate this checkout

```bash
npm run validate
npm run doctor
```

`validate` runs TypeScript checks, adapter/posting/config tests, all skill manifest and packaging tests, and a keyless end-to-end mock evaluation. Live provider runs are deliberately separate because they use credentials and budget.

## Repository layout

```text
skills/          canonical cross-host skills
cursor/          Cursor-only subagents and command
src/core/        prompts, filtering, schemas, normalized results
src/engines/     claude, codex, and mock runners
src/github/      deduplication and guarded posting
schemas/         provider output contracts
eval/            runner-neutral benchmarks
.github/         CI, automatic review, and mention review
docs/            installation, architecture, configuration, providers, security, release notes
```
