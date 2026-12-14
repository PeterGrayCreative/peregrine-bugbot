# Codex provider

The Lite runner uses one ephemeral `codex exec` session with the configured
investigation model and effort, the filtered diff, optional profile, and
`lite-review-result.schema.json`. It uses a read-only sandbox, strict config,
ignored user config, stdin prompts, and an output file outside the target
checkout. Missing, failed, timed-out, malformed, or incomplete results fail
the review.

Set `investigationPromptMode` to `legacy` or `method-packet` to use the
classic breadth and investigation stages. See [configuration](../configuration.md).

Local authentication is handled by Codex. CI passes `OPENAI_API_KEY` only to the Codex analysis step. Codex installs the root `.codex-plugin/plugin.json` through the Git-backed marketplace in `.agents/plugins/marketplace.json`. `npm run plugin:update:codex` refreshes the `main` snapshot and installed plugin.

Interactive calls use the current Codex session's model and effort.
Invoke `invariant-first-pr-review` as before.

Loose `.agents/skills` copies are compatibility-only and must not coexist with the plugin under the same names. See [configuration](../configuration.md), [installing from GitHub](../installing-from-github.md), and [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins).
