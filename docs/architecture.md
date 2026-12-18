# Architecture

Peregrine has one canonical skill implementation and thin host adapters. Claude, Codex, and Cursor receive the same review method, finding contract, and project-profile trust rules.

The GitHub repository is also the distribution boundary. `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` expose the root plugin from `main`; `.cursor-plugin/plugin.json` exposes the same skills with Cursor-native agents and commands. Native marketplace refresh plus plugin reinstall/update replaces disconnected copied-skill upgrade paths.

```mermaid
flowchart LR
    U[Untrusted PR metadata and diff] --> F[Filter and size gate]
    F --> I[One reviewer]
    C[Runner config and optional profile] --> I
    I --> V[Strict result validation]
    V -->|Default or no findings| A[Read-only result artifact]
    V -->|Verify with findings| B[Check original claims against base and head]
    B -->|Retained findings and audit| A
    A --> R[Artifact revalidation]
    R --> H[Head refresh and dedupe]
    H --> G[GitHub review]
```

## Boundaries

1. **Skills:** `skills/` is the only editable methodology source. `.claude-plugin/`, `.codex-plugin/`, and `.cursor-plugin/` package the same directories; installed copies are release artifacts, not sources.
2. **Core:** filtering, prompts, package paths, strict model-output parsing, and normalized `EngineResult` construction are provider-neutral.
3. **Review context.** The Node runner supplies the filtered diff and optional profile to the reviewer. Profile resolution checks the explicit path, the merge-base repository profile, then the trusted external profile. The reviewer checks profile facts against source. The classic modes retain the manifest and lane routing.
4. **Orchestration.** The current host agent performs interactive discovery. The automated runner reads the same `Review method` section from `SKILL.md`, starts one read-only provider session and validates its structured result. The artifact records `raw.mode` as `lite` and provider telemetry under `raw.investigation`. Explicit classic modes retain separate breadth and investigation sessions and per-stage telemetry. Historical matrix tools remain classic.
5. **Outbound trust gate:** structured output is reparsed, bounded, checked for credential patterns, and only then persisted or passed to the separate posting process.
6. **Artifact:** `review` writes a normalized result. `post` parses the artifact again and refuses invalid status/finding/usage shapes.
7. **Posting:** GitHub posting refreshes the PR head, applies the confidence threshold and comment cap, deduplicates root-cause fingerprints, validates inline locations against the diff, and falls back once to a body-only review on an inline `422`.
8. **Configuration.** `peregrine.config.json` and provider-scoped environment variables control the automated Node runner. Interactive model, effort, and session limits belong to the host.

## Status semantics

- `completed`: one or more validated findings.
- `clean`: the review completed with zero findings.
- `skipped`: the filtered diff exceeded the configured limit and `--deep` was not requested.

The default reviewer follows [the discovery schema](../schemas/lite-review-result.schema.json).
The runner accepts only `status: "completed"` with an empty `limitations` array.
An `unable-to-complete` response, a material limitation, missing or malformed output,
a timeout or a provider failure during discovery blocks posting.

## Optional second pass

`--verify` runs [v3](../skills/invariant-first-pr-review/references/verify.md)
after discovery succeeds with findings. The runner supplies the same filtered
diff and numbered claims. Each verifier invocation returns a strict response.
It can request one batch of up to four head reads, then one anchored question
about a specific claim at the merge base or head. The third response must
contain only comparisons. The Node runner performs the Git reads against
revisions resolved before discovery. The provider CLI transport uses the
configured model at medium effort.

Only complete, valid comparisons can suppress findings. Suppressed originals
and the comparison for each ID stay in `raw.verification`. The remaining
findings determine the report status and posting eligibility. Verification
failure preserves the original findings and records an incomplete check.
The [configuration guide](configuration.md#optional-verification) covers the
limits and audit fields.

The classic workflow lives in [classic-review.md](../skills/invariant-first-pr-review/classic-review.md).
The method-packet compiler retains the original logical filename in its source
digest so relocating those bytes does not change historical packet hashes.

## GitHub job isolation

Automatic and mention reviews have separate [opt-ins](configuration.md#github-review-settings).
Each workflow checks its opt-in before starting the analysis job and uses two jobs.

- `analyze` (or `deep-review` for mentions) has read-only GitHub permissions and only the selected model credential.
- `post` has pull-request write permission, no model credential, and accepts only the revalidated artifact.

The reviewed repository and Peregrine are sibling checkouts. Both jobs use the same pinned Peregrine commit. The diff uses the PR base and head commit IDs. Diff and result files live in the runner temporary directory, so tooling does not modify the target checkout.
