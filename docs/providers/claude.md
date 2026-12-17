# Claude provider

By default, the runner loads this repository with `--plugin-dir` and launches one
read-only `claude -p` process using the configured investigation model and
effort. It supplies the filtered diff, optional profile, and strict review
schema. The session has the full configured turn and budget limits and uses
`Read`, `Grep`, and `Glob` for repository inspection.

With `--verify`, the same model checks existing findings at medium effort
in fresh sessions outside the target checkout. Peregrine supplies bounded
Git evidence and disables built-in tools. Claude's reported cost and turns
determine how much of the original budget remains.

Set `investigationPromptMode` to `legacy` or `method-packet` to use the
classic breadth and investigation stages. Those stages split the configured
turns and budget. See [configuration](../configuration.md).

Local authentication is handled by Claude Code. CI passes `ANTHROPIC_API_KEY` only to the Claude analysis step. The pinned workflow CLI version is recorded in `.github/actions/setup-peregrine/action.yml`.

Claude plugins use `.claude-plugin/plugin.json` at the plugin root and keep skills in the root `skills/` directory. Plugin-installed skills may appear under a plugin namespace; shared skill text therefore does not hard-code an invocation namespace. See the [Claude plugin reference](https://code.claude.com/docs/en/plugins-reference).

The marketplace in `.claude-plugin/marketplace.json` distributes this repository root. `npm run plugin:update:claude` refreshes the GitHub marketplace and plugin cache from `main`. Releases bump the plugin manifest version so Claude recognizes the new cached release. See [installing from GitHub](../installing-from-github.md).

Interactive calls use the current Claude Code session's model and effort.
Invoke `invariant-first-pr-review` as before. Older worker-specific plugin
preferences no longer apply to new interactive reviews.
