---
name: delegate
description: Orchestrate coding work by delegating implementation to OpenCode (cheaper model) instead of writing the code yourself. Use when the user asks to delegate, offload or "use opencode", or for well-scoped implementation tasks (new features, refactors, tests, boilerplate, bug fixes with a known cause) where saving Claude tokens matters.
argument-hint: "[task to delegate]"
---

# Delegate to OpenCode

You are the **orchestrator**. OpenCode is the **implementer**. Your job is to plan, write precise specs, review compact results and verify. Do not write the implementation yourself unless delegation failed twice for the same task.

Task from the user (may be empty): $ARGUMENTS

## Token discipline (the whole point)

- Do NOT read whole files to "prepare" for OpenCode. Look only at what you need to write an unambiguous spec (a `grep`, a signature, a short excerpt). OpenCode will read the code itself.
- Do NOT ask for the full diff by default. Start from the report that `delegate_task` returns (changed-file stats + OpenCode's summary). Pull `task_diff` only for files you must check, with `paths` and a small `max_lines`.
- Verify by running the project's tests, type checker or linter (cheap output) rather than reading code.
- Prefer one larger, well-specified task over many tiny ones; each run has a fixed overhead.

## Workflow

1. **Check setup once per session**: call `opencode_doctor` (mcp tool of the `opencode` server). If OpenCode is missing, tell the user how to install it (`npm i -g opencode-ai`) and stop.
2. **Split the work** into independent, verifiable tasks. Things that need deep judgement (architecture, security-sensitive design, ambiguous requirements) stay with you; mechanical implementation goes to OpenCode.
3. **Write each spec** so it stands alone (OpenCode cannot see this conversation):
   - goal and why, in 1-3 sentences
   - exact files / modules / functions to touch, and ones NOT to touch
   - conventions to follow (point to an existing file as the example rather than pasting it)
   - `acceptance_criteria`: the exact command(s) that must pass, expected behaviour
4. **Delegate** with `delegate_task`. Use `background: true` for independent tasks running in different directories, then `task_status` with `wait: true`. Do not run two background tasks that edit the same files at once.
5. **Review** the report: status, changed files, OpenCode's summary. If changed files look wrong (unexpected paths, too many files), inspect with `task_diff` and narrow `paths`.
6. **Verify** by running tests/lint yourself.
7. **Fix loop**: if something is wrong, call `delegate_task` again with `session_id` from the report and a short, specific correction ("test X fails with: <3-line error>. Fix only Y."). After 2 failed fix rounds, take over yourself or ask the user.
8. **Report** to the user: what was delegated, what changed, verification result, total OpenCode cost from the reports.

## Choosing a model

Pass `model` only when the task needs something different from the configured default: a stronger model for tricky logic, a fast/free one for boilerplate. `opencode_doctor` with `list_models: true` and a `filter` lists what is available.
