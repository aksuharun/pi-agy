# pi-agy

Select Antigravity CLI models in Pi with `/model` or **Ctrl+P**. The provider sends your prompt directly to `agy` over stdin. No intermediary model, API key, or OAuth token export is needed.

## Features

- Groups effort variants from `agy models` into one entry per model.
- Streams text into Pi and reports per-turn input, output, and cache reads.
- Shows the selected model's remaining five-hour and weekly quota in the terminal footer.
- Reuses a running CLI process and resumes the saved conversation after Pi restarts.
- Keeps conversations separate by Pi session, working directory, and model.

## Installation

Tested with Pi 1.10.0 and Antigravity CLI 1.5.30. Use an `agy` version with `agy acp` (including session resume), `--input-format stream-json`, `--output-format stream-json`, and `-r`.

```sh
agy login  # only if not already signed in
agy models
pi install git:github.com/aksuharun/pi-agy
```

Restart Pi or run `/reload`. If you previously installed a local checkout, remove it with `pi remove /path/to/pi-agy` to avoid loading the extension twice. To try a local checkout without installing it, run `pi -e .` from that directory. No `npm install` is needed to use the extension.

## Usage

Open `/scoped-models`, select the `agy/` models you want alongside your existing models, and save. Press **Ctrl+P** to cycle. To select one directly:

```text
/model agy/gemini-4-neon
```

Use **Shift+Tab** to cycle reasoning levels or **`/thinking`** to pick one. Pi offers only levels listed by `agy` for that model. For example, Neon can offer low, medium, high, and xhigh, while Carbon stops at high. Models without effort variants keep their original IDs and have no level selector.

If you previously saved a suffixed ID like `agy/gemini-4-neon-medium`, select `agy/gemini-4-neon` in `/scoped-models` instead.

Or set a temporary scope in the shell after installation:

```sh
pi --models 'agy/gemini-4-neon,agy/gemini-4-carbon'
```

Model availability depends on your account. The model list is cached for one hour in `cache/agy-models.tsv` under Pi's agent directory. To force rediscovery, remove that cache file and run `/reload`.

### Remaining quota

`Gemini usage: 5h 96% | 7d 79%` shows percentages **remaining**, not consumed. Gemini and Orchestrator models share one pool. Claude and GPT share another.

While an Antigravity model is selected in the TUI, the extension checks `agy usage --json` in the background every five minutes and after a turn if at least a minute has passed. This does not send a model prompt. Offline mode, unavailable quota data, and switching away from Antigravity hide the label.

The standard Pi footer displays the `agy-usage` status. Custom footers can read this key from `data.getExtensionStatuses()` to place it above the model name instead.

### Tools and permissions

This is a **text bridge to the Antigravity agent**, not a raw Gemini API. Antigravity runs its own tools in Pi's working directory. Pi's tool restrictions, approval hooks, and `--no-tools` do not control those tools. Use trusted projects only.

In Pi's interactive terminal, the extension uses `agy acp`. When Antigravity asks for permission, Pi shows the tool arguments. Select **Allow once** to approve that request only. **Deny** (the default) or Esc rejects it. The extension never saves approvals. Antigravity's own rules still apply: the default `accept-edits` mode can change ordinary workspace files without prompting.

Use `/agy-auto-approve` to toggle automatic approvals, or set them explicitly with `/agy-auto-approve on` or `/agy-auto-approve off`. This applies to **all projects**, including newly opened repositories: it selects **Allow once** for each eligible tool request, including destructive commands. The setting is saved in `~/.pi/agent/agy-settings.json` (or your custom Pi agent directory). All running sessions read it on each permission request, and it survives restarts.

Before a preference is saved, the default is off unless you run `PI_AGY_AUTO_APPROVE=true pi`. A saved preference takes precedence. This setting only applies to interactive `accept-edits` sessions. Requests without tool arguments or an **Allow once** option are still denied.

Print and RPC sessions use the headless streaming CLI, which denies requests that require interactive approval. Background requests such as compaction use plan mode. To use plan mode for chats too, start Pi with:

```sh
PI_AGY_MODE=plan pi
```

Plan mode is not a filesystem sandbox. The extension never passes `--dangerously-skip-permissions`. Pi streams assistant text and thinking when available. In the TUI, the working line shows plan steps and tool activity reported by ACP.

Pi uses ACP's reported context usage and window when available. Otherwise the TUI estimates context from public conversation text (excluding Antigravity's internal tool history), and headless mode uses the last model step when available. The input, output and cache counters still cover the whole turn, so their sum can exceed the context size. Since `agy models` does not publish limits or prices, the initial budgets are 200K context and 32K output, with zero monetary cost. Your Antigravity quota still applies.

### Conversation reuse

- On first use, the provider sends applicable Pi instructions, current user/assistant text history, and the new prompt to `agy`. It omits historical tool results and private thinking blocks.
- Ordinary follow-ups send only the new prompt. Switching back to a model sends the intervening text, not the whole transcript.
- Changing the thinking level starts a worker with the matching CLI variant and resumes the same conversation. It does not replay the transcript.
- After five idle minutes the worker closes. The next turn uses ACP `session/resume` in the TUI or `agy -r` in headless mode with the exact conversation ID stored in the Pi assistant message. It never uses the account-wide `agy -c`.
- Forks, rewinds past later turns, context edits, or compaction that removes the checkpoint can require a new conversation. `/agy-reset` starts fresh on the next turn with the current Pi text history; `/new` starts without that history.
- Cache hits depend on the service. The extension does not send background prompts to keep a cache warm.

## Contributing

Fork the project, create a branch, and open a pull request. With Node.js 22.20 or newer, run `npm ci`, `npm run typecheck`, and `npm test`. Tests use a temporary fake `agy` executable and do not spend model quota.

## License

Distributed under the [MIT License](LICENSE).
