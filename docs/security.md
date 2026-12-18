# Security

PR titles, bodies, diffs, repository files, existing comments, and model output are untrusted.

Controls:

- Automatic and mention reviews require separate [Actions variables](configuration.md#github-review-settings). Both exclude forks, drafts, closed PRs and heads from other repositories.
- Workflows check out the review tool at a pinned commit and disable checkout credential persistence.
- Automated reviews request read-only repository inspection. Review instructions prohibit executing target code. Interactive sessions follow their host permissions.
- Optional verification gets numbered claims and the filtered diff. It uses bounded reads of committed Git blobs, skips ignored and sensitive paths, and checks evidence and responses for credential patterns. It cannot add findings or change their text or confidence. Suppressed reports and comparisons stay in the result artifact, outside the GitHub comment body.
- Peregrine reads repository profiles from the merge base. It treats profile facts as untrusted context and skips lane activation. Explicit external profiles and the private profile store must be operator-controlled.
- Target and tool checkouts are separate, and temporary artifacts stay outside both.
- Only the selected provider secret enters the analysis step.
- Model subprocess environments remove unrelated variables whose names indicate tokens, keys, passwords, credentials, or connection strings; only the selected provider's authentication variable is retained.
- Analysis has no pull-request write permission.
- Posting has no provider secret and reparses the result artifact.
- Provider review outputs are checked for common token, private-key, and credential-assignment patterns before they are retained. Posting repeats this check immediately before any GitHub call.
- Raw telemetry is size-bounded; full provider envelopes are not persisted.
- The current PR head must match both the trigger head and reviewed head before posting.
- Finding paths must be safe repository-relative Git paths.
- Inline comments must map to context/addition lines in the supplied diff; a GitHub `422` triggers one body-only fallback.
- Mention review requires a standalone `@peregrine-bugbot` comment from an owner, member or collaborator.
- Re-push concurrency cancels superseded automatic runs.

Peregrine posts advisory `COMMENT` reviews. It does not approve, request changes, merge, edit code, execute migrations, or create tickets.
