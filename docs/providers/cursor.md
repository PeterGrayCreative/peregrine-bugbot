# Cursor provider

Peregrine's Cursor integration is an interactive native Cursor Plugin adapter around the same shared review methodology used by Claude and Codex. Automated reviews use the Claude or Codex runner.

## Package layout

Cursor loads `.cursor-plugin/plugin.json` from the repository root. The manifest exposes the following paths.

- `skills/` as the canonical shared Peregrine skills.
- `cursor/agents/peregrine-breadth.md` as a classic breadth reference.
- `cursor/agents/peregrine-investigation.md` as a classic investigation reference.
- `cursor/commands/peregrine-review.md` as the explicit Cursor review entrypoint.

The Cursor-specific files are kept outside the default `agents/` and `commands/` directories and are referenced explicitly from the manifest. That prevents Cursor-only agent definitions from being discovered by the Claude plugin while still reusing the root `skills/` tree.

## Review execution

The current Cursor agent performs the review using the shared Peregrine skill.
The retained classic worker definitions still declare `composer-2.5[]` for
breadth and `grok-4.6[effort=xhigh]` for investigation. The default review uses the current
session model and effort.

## Install and test locally

Until the repository is listed in the public Cursor Marketplace, test it from Cursor's local plugin directory. From a clone of this repository:

```bash
mkdir -p "$HOME/.cursor/plugins/local"
ln -s '/absolute/path/to/peregrine-bugbot' "$HOME/.cursor/plugins/local/peregrine"
```

Restart Cursor or run **Developer: Reload Window**, then open **Customize** and confirm that the Peregrine skills, two subagents, and `peregrine-review` command are visible.

For a non-symlinked installation, copy the repository into `$HOME/.cursor/plugins/local/peregrine` instead. A marketplace installation with the same plugin name takes precedence over a local copy.

## Invocation

Invoke Peregrine through the Cursor command.

```text
/peregrine-review review this pull request
```

The shared `invariant-first-pr-review` skill can also be invoked by name.
Peregrine ignores legacy `peregrineRouting` blocks.

Use `/peregrine-review --verify` to request an independent check of the findings.
If Cursor cannot start a separate verifier, the review keeps the original
findings and reports the limitation.
