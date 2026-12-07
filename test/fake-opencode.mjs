#!/usr/bin/env node
// Stand-in for the `opencode` CLI used by the tests. Emits --format json events
// shaped like real OpenCode output and makes a small edit in the cwd.
import { writeFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("0.0.0-fake"); process.exit(0); }
if (args[0] === "models") { console.log("opencode/big-pickle\nanthropic/claude-haiku-5-5"); process.exit(0); }
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(args) + "\n");
const prompt = args[args.length - 1];
const sid = args.includes("--session") ? args[args.indexOf("--session") + 1] : "ses_fake123";
const out = (o) => process.stdout.write(JSON.stringify({ timestamp: Date.now(), sessionID: sid, ...o }) + "\n");
if (prompt.includes("FAIL")) {
  out({ type: "error", error: { name: "UnknownError", data: { message: "model refused" } } });
  process.exit(1);
}
const delay = prompt.includes("SLOW") ? 1500 : 0;
setTimeout(() => {
  out({ type: "step_start", part: { type: "step-start" } });
  out({ type: "tool_use", part: { type: "tool", callID: "c1", tool: "edit", state: { status: "completed", input: {}, output: "ok" } } });
  writeFileSync("calc.py", "def add(a, b):\n    return a + b\n");
  writeFileSync("test_calc.py", "from calc import add\nassert add(1, 2) == 3\n");
  out({ type: "tool_use", part: { type: "tool", callID: "c2", tool: "bash", state: { status: "completed", input: {}, output: "passed" } } });
  out({ type: "text", part: { type: "text", text: "Fixed add() in calc.py and added test_calc.py. Ran python test_calc.py: passed." } });
  out({ type: "step_finish", part: { type: "step-finish", reason: "stop", cost: 0.0012, tokens: { input: 1500, output: 220, reasoning: 0, cache: { read: 300, write: 0 } } } });
}, delay);
