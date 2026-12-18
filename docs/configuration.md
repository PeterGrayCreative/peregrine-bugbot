# Configuration

`peregrine.config.json` is versioned with `schemaVersion: 1`. The default runner remains `claude`. Select Codex with `--runner codex`, `PEREGRINE_RUNNER=codex`, a reusable-workflow input, or the `PEREGRINE_RUNNER` repository variable. Cursor uses the interactive plugin.

Peregrine uses the configured investigation model for automated reviews.
Both providers default to `high` effort.

| Runner | Default reviewer | Classic breadth default |
| --- | --- | --- |
| Claude | `claude-opus-5` / `high` | `claude-sonnet-5` / `high` |
| Codex | `gpt-5.6-sol` / `high` | `gpt-5.6-luna` / `high` |

## GitHub review settings

Model reviews start disabled. Set `PEREGRINE_AUTO_REVIEW=true` for automatic
reviews, including calls to the reusable workflow. Independently set
`PEREGRINE_MENTION_REVIEW=true` for the standalone `@peregrine-bugbot` command
in the mention workflow. Set these Actions variables in the repository receiving
the PR. Remove or set either to `false` to switch that mode off. Local CLI
and interactive reviews are unaffected.

The built-in workflows read the `PEREGRINE_RUNNER` Actions variable. A reusable
caller selects the runner with `with.runner` and can opt into verification with
`with.verify`. See the [workflow example](../README.md#github-actions).

## Runner settings

| Field | Claude | Codex |
| --- | --- | --- |
| breadth model | `runners.claude.breadthModel` | `runners.codex.breadthModel` |
| investigation model | `runners.claude.investigationModel` | `runners.codex.investigationModel` |
| investigation effort | `investigationEffort` | `investigationEffort` |
| breadth effort | `breadthEffort` | `breadthEffort` |
| investigator prompt | `investigationPromptMode` | `investigationPromptMode` |
| budget | `maxTurns`, `maxBudgetUsd` | account-side limits and timeout |
| timeout | `timeoutMs` | `timeoutMs` |
| canonical skill | `skillName` | `skillName` |

Provider-scoped overrides include the following variables.

- `PEREGRINE_CLAUDE_BREADTH_MODEL`
- `PEREGRINE_CLAUDE_BREADTH_EFFORT`
- `PEREGRINE_CLAUDE_INVESTIGATION_MODEL`
- `PEREGRINE_CLAUDE_INVESTIGATION_EFFORT`
- `PEREGRINE_CLAUDE_SKILL_NAME`
- `PEREGRINE_CLAUDE_MAX_TURNS`
- `PEREGRINE_CLAUDE_MAX_BUDGET_USD`
- `PEREGRINE_CLAUDE_TIMEOUT_MS`
- `PEREGRINE_CODEX_BREADTH_MODEL`
- `PEREGRINE_CODEX_INVESTIGATION_MODEL`
- `PEREGRINE_CODEX_BREADTH_EFFORT`
- `PEREGRINE_CODEX_INVESTIGATION_EFFORT`
- `PEREGRINE_CODEX_SKILL_NAME`
- `PEREGRINE_CODEX_TIMEOUT_MS`

An override for one provider never mutates the other provider's block. Unknown runners, placeholder model names, invalid effort, non-positive limits, and invalid confidence thresholds fail before a model starts.

### Review mode and migration

Omit `investigationPromptMode` for the standard single-reviewer workflow. Both shipped runners do so. The older `lite` value is still accepted.
Claude gives this single review the full configured `maxTurns` and
`maxBudgetUsd`. Set `investigationEffort` to `medium` in the runner block,
or use the matching `PEREGRINE_CLAUDE_INVESTIGATION_EFFORT` or
`PEREGRINE_CODEX_INVESTIGATION_EFFORT` override, for a lower-effort run.

Schema version 1 still requires valid `breadthModel`, `breadthEffort`, and
`maxEscalations` values. The default review ignores these fields.
Set the selected runner's `investigationPromptMode` explicitly to one of
the classic modes to keep the two-stage workflow.

- `legacy` uses runtime skill traversal for investigation.
- `method-packet` compiles the canonical investigation method into a
  hash-addressed prefix and appends the manifest, breadth ledger, profile,
  and diff. A missing canonical heading fails compilation. Repository data
  stays outside the trusted method tags.

Historical evaluation matrices require a two-stage workflow. They default
to `method-packet` for a standard review configuration and reject an
explicit `lite` matrix override.

## Optional verification

Add `--verify` to `npm run review -- …` or set `verify: true` in the reusable
workflow's `with` block. Verification is off by default. It requires the
standard Claude or Codex workflow. Classic and mock reviews reject the flag.
The historical evaluation harness and on-demand deep review remain separate.

Discovery runs once at the configured effort. A completed review with findings
can start a fresh [v3 check](../skills/invariant-first-pr-review/references/verify.md)
at medium effort on the same model. The verifier gets numbered claims, locations
and the filtered diff. Severity, confidence and disposition stay out of its prompt.
It can finish immediately or request up to four head lookups together and one
targeted follow-up for a single finding. Supply `--base` and `--head` matching
the diff to enable source lookups. Without them, only the diff and claims are
available. No repository code runs during verification.

The runner allows up to three verifier invocations within the original timeout.
Claude shares its remaining provider-reported turn and dollar limits across
those invocations. Missing or exhausted limits stop verification. Codex uses
the account's spending limits. Usage includes observed verifier work. An
unknown total stays unavailable.

The result's `findings` list determines the CLI report and both posting paths.
Only `pre_existing` and `disproved` remove a finding. An unresolved comparison
keeps it visible. If the targeted check cannot establish the missing fact,
that claim stays unresolved. A timeout, invalid comparison set or failed
verifier keeps the original review, including normal posting eligibility.
Discovery still has to complete successfully.

Inspect the audit with `jq '.raw.verification' .peregrine/result.json`.
It records status, usage, comparisons by original ID and the original findings
suppressed with those IDs. It is absent when verification is off or there were
no findings to check. A successful check that suppresses every finding leaves
a clean report and an inspectable audit.

## Pricing contracts

`pricing` is optional. Peregrine never assumes that a missing or unknown price
means free. When the provider reports a charge, that value wins and is labeled
`costSource: "provider"`. Otherwise an estimate is produced only when a dated
contract exactly matches the provider, model, and optional service tier.

Each contract declares `pricingAsOf`, a catalog version, assumptions, whether
reasoning tokens are already included in output pricing, and one or more
context tiers. Anthropic contracts price base input, cache writes, cache reads,
and output independently. OpenAI contracts price uncached input, cache reads,
and output independently. The final tier omits `upToInputTokens`; earlier tiers
use increasing inclusive thresholds.

Service-tier matching is exact; a tier-specific request never falls back to a
generic contract. Context thresholds apply to each provider request before
stage totals are combined. Run-level envelopes and snapshots do not prove that
they represent a single billable request, regardless of the observed turn
count, so a multi-tier contract stays `n/a` until per-request usage buckets are
available. A single catch-all tier remains safe. For
`reasoningOutputBilling: "separate"`, provider
output totals are treated as including reasoning tokens: Peregrine subtracts
the reasoning count from ordinary output before applying the separate rate. If
that relationship is unavailable or invalid, the estimate stays `n/a`.

The checked-in configuration intentionally contains no price values for the
configured future-facing model aliases. Operators must add verified rates and
a date before estimates can appear. Unknown models, missing token components,
ambiguous cache semantics, and unmatched service tiers remain `n/a`.

## Interactive reviews

Invoke `invariant-first-pr-review` in Claude, Codex, or Cursor.
Cursor also exposes `/peregrine-review`. The current host agent performs
the review using its session model and effort. Legacy `peregrineRouting`
blocks and plugin worker preferences have no effect. The host controls
interactive turns, budget, and timeout. Add `--verify` to request a fresh
verifier where the host permits one. Otherwise all findings stay visible
and the review reports that the independent check was unavailable.

## Limits and filters

- `maxEscalations` sets the target for full call-graph traces in classic mode. In that mode, `--deep` doubles the target and explicit escalations and changed-file coverage remain required.
- `maxDiffLines` gates the filtered diff. `--deep` bypasses this gate.
- `--deep` also doubles Claude's configured turn and dollar limits.
- `minConfidenceToPost` sets the minimum confidence for posting. The artifact retains findings below this threshold.
- `maxCommentsPerPr` caps posting after confidence filtering and deduplication.
- `filters.ignorePaths` removes matching file blocks before line counting, prompt construction, and inline mapping.

Every finding also carries `disposition: fix-in-pr|follow-up`. Both remain in
the review artifact. Only `fix-in-pr` findings that meet the confidence threshold
are eligible for GitHub comments. Code and type findings take priority under the cap.
Eligible `documentation` findings go in a separate section of the review body.

## CLI

```text
npm run review -- --runner <claude|codex|mock> --repo <path> --diff <path>
  [--base <ref>] [--head <ref>] [--profile <path>] [--deep] [--verify] [--output <path>] [--post]

npm run post -- --result <path> --diff <path> [--config <path>]
npm run doctor
```

`--post` remains available for local compatibility. CI uses separate `review` and `post` processes so provider and GitHub write credentials do not share a process.

The runner looks for an explicit `--profile` first, then the repository's
`.peregrine/profile.md` at the merge base, then the trusted external
`${PEREGRINE_HOME:-$HOME/.peregrine}/profiles/<repository-key>/profile.md`.
Peregrine uses an available profile as repository context. Repository paths require
both `--base` and `--head`. An explicit profile that cannot be read fails the
review before a provider starts. Profiles must be regular UTF-8 files of at
most 32,000 bytes. Lane definitions and regular expressions have no routing
effect in the default review.
