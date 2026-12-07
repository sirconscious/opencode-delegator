# OpenCode Delegator

A Claude Code plugin that turns Claude Code into an **orchestrator** and [OpenCode](https://opencode.ai) into the **implementer**. Claude plans, writes precise specs and verifies; OpenCode (on whatever cheaper model you choose) reads the code, writes it, and runs it. Claude only gets back a compact report, so its token usage drops sharply.

## How it saves tokens

| Without the plugin | With the plugin |
| --- | --- |
| Claude reads files, writes code, re-reads output | OpenCode does the reading and writing on its own model |
| Full tool transcripts land in Claude's context | Claude gets a ~10-line report: status, changed-file stats, tokens/cost, OpenCode's short summary |
| Reviewing means reading whole diffs | `task_diff` returns only the paths you ask for, capped at `max_lines` |
| | An optional `opencode-manager` subagent (Haiku) runs the delegate → verify → fix loop so the main context sees only the final summary |

## What's inside

```
.claude-plugin/plugin.json       manifest + user settings (model, timeout, ...)
.claude-plugin/marketplace.json  lets you install straight from this repo
server/index.mjs                 dependency-free MCP server wrapping `opencode run --format json`
skills/delegate/SKILL.md         /opencode-delegator:delegate  - the orchestration playbook
agents/opencode-manager.md       cheap subagent that manages OpenCode runs
commands/opencode-jobs.md        /opencode-delegator:opencode-jobs  - list jobs
test/                            end-to-end tests against a fake OpenCode CLI
```

### MCP tools (server `opencode`)

| Tool | What it does |
| --- | --- |
| `delegate_task` | Run a task in OpenCode (foreground or `background: true`). Takes `task`, `acceptance_criteria`, `context`, `files`, `cwd`, `model`, `agent`, `variant`, `session_id` (follow-up in the same OpenCode session), `timeout_sec`. Returns the compact report. |
| `task_status` | Report for a job; `wait: true` blocks until it finishes. |
| `task_diff` | Diff of exactly what the job changed, filtered by `paths`, capped by `max_lines`. |
| `list_tasks` | One line per recent job, with cost. |
| `cancel_task` | Stop a running job. |
| `opencode_doctor` | Check the OpenCode install and settings, list models. |

Changed files are computed by snapshotting the working tree into a git tree object before and after each run, using a throwaway index. Your own uncommitted work is not attributed to OpenCode and your git index is never touched.

## Install

Requirements: Node 18+, git, and OpenCode with at least one provider configured.

```bash
npm i -g opencode-ai        # or: curl -fsSL https://opencode.ai/install | bash
opencode auth login         # configure a provider (or use OpenCode's free models)
```

In Claude Code:

```
/plugin marketplace add sirconscious/opencode-delegator
/plugin install opencode-delegator@opencode-delegator
```

Claude Code asks for the plugin settings when you enable it. You can change them later in `/config`.

| Setting | Default | Notes |
| --- | --- | --- |
| `default_model` | OpenCode's default | `provider/model`, e.g. `opencode/big-pickle`, `openrouter/deepseek/deepseek-chat` |
| `default_agent` | OpenCode's default | e.g. `build` |
| `auto_approve` | `true` | Passes `--auto` so unattended runs can edit and run commands. Explicit denies in your `opencode.json` still apply. |
| `timeout_sec` | `900` | Per task |
| `attach_url` | empty | Point at a running `opencode serve` (e.g. `http://localhost:4096`) to skip cold starts |
| `opencode_bin` | `opencode` | Name or full path (`~` allowed). A bare name is looked up on PATH, then in `~/.opencode/bin`, `~/.local/bin`, the npm global bin, `/usr/local/bin`, `/opt/homebrew/bin` and similar, then via your login shell. So OpenCode is found even when Claude Code's PATH lacks your `.zshrc` additions. |

For local development: `claude --plugin-dir /path/to/opencode-delegator`.

## Usage

```
/opencode-delegator:delegate add pagination to the /users endpoint with tests
```

or just ask Claude to "delegate this to opencode". For bigger jobs: "use the opencode-manager agent to implement tasks 1-3 from the plan".

## Safety

Delegated runs edit files in your project and, with `auto_approve` on, run shell commands without asking. Use it in a git repo so every change is reviewable (`task_diff`, `git diff`) and revertible. Set `auto_approve` to `false` or add deny rules in `opencode.json` to restrict what OpenCode may do.

## Development

```bash
npm test                      # end-to-end MCP tests against test/fake-opencode.mjs
claude plugin validate .
```

## License

MIT
