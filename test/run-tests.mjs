// End-to-end test: drive the MCP server over stdio against the fake OpenCode CLI.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const repo = mkdtempSync(join(tmpdir(), "ocd-repo-"));
const state = mkdtempSync(join(tmpdir(), "ocd-state-"));
const argsLog = join(state, "args.log");
const g = (...a) => execFileSync("git", a, { cwd: repo });
g("init", "-q");
writeFileSync(join(repo, "calc.py"), "def add(a, b):\n    return a - b\n");
g("add", "-A"); g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
writeFileSync(join(repo, "notes.txt"), "user's uncommitted work\n"); // pre-existing change must not show up

const srv = spawn("node", [join(here, "..", "server", "index.mjs")], {
  env: { ...process.env, OPENCODE_BIN: join(here, "fake-opencode.mjs"), CLAUDE_PROJECT_DIR: repo,
    OPENCODE_DELEGATOR_STATE: state, OPENCODE_DEFAULT_MODEL: "${user_config.default_model}", FAKE_ARGS_LOG: argsLog },
  stdio: ["pipe", "pipe", "inherit"],
});
let buf = ""; const pending = new Map(); let nextId = 1;
srv.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); }
});
const rpc = (method, params) => new Promise((r) => { const id = nextId++; pending.set(id, r); srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args) => { const m = await rpc("tools/call", { name, arguments: args }); return { text: m.result.content[0].text, isError: m.result.isError }; };

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
assert.equal(init.result.serverInfo.name, "opencode-delegator");
srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const list = await rpc("tools/list", {});
assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ["cancel_task", "delegate_task", "list_tasks", "opencode_doctor", "task_diff", "task_status"]);

// 1. foreground delegation
const r1 = await call("delegate_task", { task: "Fix add() in calc.py", acceptance_criteria: "python test_calc.py passes" });
console.log("--- delegate_task report ---\n" + r1.text);
assert.match(r1.text, /status: completed \(stop\)/);
assert.match(r1.text, /opencode session: ses_fake123/);
assert.match(r1.text, /calc\.py/);
assert.match(r1.text, /test_calc\.py/);
assert.doesNotMatch(r1.text, /notes\.txt/, "pre-existing changes must not be attributed to the job");
assert.match(r1.text, /tokens in\/out: 1500\/220/);
assert.match(r1.text, /edit×1, bash×1/);
const jobId = r1.text.match(/job: (job_[0-9a-f]+)/)[1];
const firstArgs = JSON.parse(readFileSync(argsLog, "utf8").trim().split("\n")[0]);
assert.ok(!firstArgs.includes("--model"), "unset userConfig placeholder must not be passed as --model");
assert.ok(firstArgs.includes("--auto"));
// user's index untouched
assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).trim(), "");

// 2. targeted diff
const d = await call("task_diff", { job_id: jobId, paths: ["calc.py"] });
console.log("--- task_diff ---\n" + d.text);
assert.match(d.text, /\+    return a \+ b/);
assert.doesNotMatch(d.text, /test_calc/);

// 3. follow-up in the same session
const r2 = await call("delegate_task", { task: "Also handle floats", session_id: "ses_fake123", model: "opencode/big-pickle" });
const secondArgs = JSON.parse(readFileSync(argsLog, "utf8").trim().split("\n")[1]);
assert.deepEqual(secondArgs.slice(secondArgs.indexOf("--session"), secondArgs.indexOf("--session") + 2), ["--session", "ses_fake123"]);
assert.ok(secondArgs.includes("opencode/big-pickle"));
assert.match(r2.text, /changed files: none/);

// 4. background + wait
const b = await call("delegate_task", { task: "SLOW job", background: true });
const bid = b.text.match(/(job_[0-9a-f]+)/)[1];
const s1 = await call("task_status", { job_id: bid });
assert.match(s1.text, /status: running/);
const s2 = await call("task_status", { job_id: bid, wait: true });
assert.match(s2.text, /status: completed/);

// 5. failure surfaces the error
const f = await call("delegate_task", { task: "FAIL please" });
assert.match(f.text, /status: failed/);
assert.match(f.text, /model refused/);

// 6. list, doctor, bad id
const l = await call("list_tasks", {});
assert.equal(l.text.split("\n").length, 4);
const doc = await call("opencode_doctor", { list_models: true, filter: "haiku" });
assert.match(doc.text, /opencode: 0\.0\.0-fake/);
assert.match(doc.text, /models \(1\)/);
const bad = await call("task_status", { job_id: "../etc/passwd" });
assert.ok(bad.isError);

console.log("\nAll tests passed.");
srv.stdin.end();
