---
description: Run an adversarial review through an interactive provider and model selection chain
argument-hint: "[<provider/model>|<provider>] [--engine codex|claude|direct] [--base <ref>] [--scope auto|working-tree|branch] [focus]"
allowed-tools: Bash(node:*), Bash(git:*), AskUserQuestion
---

Run an adversarial review after helping the user choose the provider/model. This is the review-focused semantic chain for users who want a selected model to challenge the current implementation while the main CLI model orchestrates the command.

Raw user request:
`$ARGUMENTS`

Selection rules:

- If the request contains `--model <provider/model>`, preserve it and skip model selection.
- If it contains a natural model token such as `zai/@flagship`, `zai/glm@latest`, or `opencode-go/kimi-k3`, convert that to `--model <token>`.
- Selectors are valid model tokens and must be passed through unchanged: `<provider>/@<tier>` (for example `zai/@flagship`, `zai/@fast`) and `<provider>/<line>@latest` (for example `zai/glm@latest`). The runtime resolves them to the provider's current model.
- If it contains only a provider id, run:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" models --provider <provider> --json
  ```
  Then ask the user to choose one option for that provider: list its tier slots first, as `<provider>/@<tier>` with the model each currently points at (from `slots` in the JSON), then reachable models.
- If it contains no provider/model, run:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" models --json
  ```
  Then ask the user to choose from up to three options. Prefer tier slots (`<provider>/@<tier>`, shown with the model each currently points at, from `slots` in the JSON) over raw model ids, because slots keep working when the provider ships or retires models.
- Ignore providers where `ok` is false or no models are returned.
- If no reachable model exists, return the models output verbatim and tell the user to run `/anymodel:setup`.

Review rules:

- Preserve runtime and review flags exactly: `--engine`, `--base`, `--scope`, `--wait`, `--background`, `--cwd`.
- Preserve any focus text exactly after removing provider/model selector words.
- This command is review-only. Do not fix issues, apply patches, or suggest that you are about to make changes.

Foreground dispatch:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" adversarial-review <final arguments>
```

Background dispatch:

- If the final arguments include `--background`, launch the Bash command in the background and do not wait for completion.
- Tell the user exactly: "AnyModel adversarial review started in the background. Check `/anymodel:status` for progress."

Return foreground stdout verbatim. Do not summarize, fix, or add commentary after the review.

