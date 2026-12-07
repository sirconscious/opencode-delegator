#!/usr/bin/env node
// opencode-delegator MCP server.
// Dependency-free stdio MCP server that lets Claude Code delegate coding tasks to
// the OpenCode CLI (`opencode run --format json`) and get back compact results
// (summary, changed files, token/cost stats) instead of full transcripts.

import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, accessSync, statSync, constants as fsc } from "node:fs";
import { join, resolve, dirname, delimiter, isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";
import { tmpdir, homedir } from "node:os";

const SERVER_INFO = { name: "opencode-delegator", version: "0.1.1" };
const PROTOCOL_VERSION = "2025-06-18";

// ---------- config (from env, set via plugin userConfig) ----------
const env = (k, d = "") => {
  const v = process.env[k];
  // Unset userConfig values may arrive as the literal placeholder; treat as empty.
  if (v === undefined || v === "" || /^\$\{.*\}$/.test(v)) return d;
  return v;
};
const CFG = {
  bin: env("OPENCODE_BIN", "opencode"),
  model: env("OPENCODE_DEFAULT_MODEL"),
  agent: env("OPENCODE_DEFAULT_AGENT"),
  autoApprove: env("OPENCODE_AUTO_APPROVE", "true") !== "false",
  timeoutSec: Number(env("OPENCODE_TIMEOUT_SEC", "900")) || 900,
  attach: env("OPENCODE_ATTACH_URL"),
  stateDir: env("OPENCODE_DELEGATOR_STATE", join(env("CLAUDE_PLUGIN_DATA", join(tmpdir(), "opencode-delegator")), "jobs")),
  projectDir: env("CLAUDE_PROJECT_DIR", process.cwd()),
};
mkdirSync(CFG.stateDir, { recursive: true });

// ---------- locating the opencode binary ----------
// MCP servers inherit Claude Code's environment, which often lacks the PATH entries a
// user's shell rc adds (e.g. ~/.opencode/bin from the official installer). So we look
// in the usual install locations too, and finally ask the user's login shell.
const HOME = homedir();
const IS_WIN = process.platform === "win32";
const expandHome = (p) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);
function isExecutable(p) {
  try { if (!statSync(p).isFile()) return false; accessSync(p, IS_WIN ? fsc.F_OK : fsc.X_OK); return true; } catch { return false; }
}
function candidateDirs() {
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  dirs.push(
    join(HOME, ".opencode", "bin"), join(HOME, ".local", "bin"), join(HOME, "bin"),
    join(HOME, ".bun", "bin"), join(HOME, ".npm-global", "bin"), join(HOME, ".volta", "bin"),
    join(HOME, ".local", "share", "pnpm"), join(HOME, "Library", "pnpm"),
    "/usr/local/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/bin",
  );
  if (IS_WIN && process.env.APPDATA) dirs.push(join(process.env.APPDATA, "npm"));
  try {
    const prefix = execFileSync(IS_WIN ? "npm.cmd" : "npm", ["prefix", "-g"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (prefix) dirs.push(IS_WIN ? prefix : join(prefix, "bin"));
  } catch {}
  return [...new Set(dirs)];
}
function fromLoginShell(name) {
  if (IS_WIN) return null;
  const sh = process.env.SHELL || "/bin/sh";
  // -i so zsh/bash read the rc files where installers usually add PATH entries.
  for (const flags of [["-lc"], ["-lic"]]) {
    try {
      const out = execFileSync(sh, [...flags, `command -v ${name}`], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      const p = out.trim().split("\n").pop();
      if (p && isAbsolute(p) && isExecutable(p)) return p;
    } catch {}
  }
  return null;
}
let resolvedBin = null;
function resolveBin() {
  if (resolvedBin && isExecutable(resolvedBin.path)) return resolvedBin;
  const configured = expandHome(CFG.bin);
  if (configured.includes("/") || configured.includes("\\")) {
    const p = resolve(configured);
    if (!isExecutable(p)) throw new Error(`Configured OpenCode binary not found or not executable: ${p}. Fix the "OpenCode binary" plugin setting (/config).`);
    return (resolvedBin = { path: p, via: "plugin setting" });
  }
  const names = IS_WIN ? [configured + ".exe", configured + ".cmd", configured] : [configured];
  for (const dir of candidateDirs()) for (const n of names) {
    const p = join(dir, n);
    if (isExecutable(p)) return (resolvedBin = { path: p, via: (process.env.PATH || "").split(delimiter).includes(dir) ? "PATH" : "known install location" });
  }
  const p = fromLoginShell(configured);
  if (p) return (resolvedBin = { path: p, via: "login shell" });
  throw new Error(
    `Could not find '${configured}' on PATH or in common install locations (~/.opencode/bin, ~/.local/bin, npm global bin, /usr/local/bin, /opt/homebrew/bin). ` +
    `Install it (npm i -g opencode-ai, or curl -fsSL https://opencode.ai/install | bash) or set the "OpenCode binary" plugin setting to its full path.`);
}
// Environment for the opencode child: make sure its own directory is on PATH.
function childEnv(binPath) {
  return { ...process.env, PATH: [dirname(binPath), process.env.PATH || ""].filter(Boolean).join(delimiter) };
}

// ---------- helpers ----------
const truncate = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s || "");
const tail = (s, n) => (s && s.length > n ? `…[${s.length - n} chars omitted]\n` + s.slice(-n) : s || "");
const now = () => new Date().toISOString();
const newId = () => "job_" + randomBytes(4).toString("hex");

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}
function isGitRepo(cwd) {
  try { return git(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true"; } catch { return false; }
}
// Snapshot the working tree (tracked + untracked, honouring .gitignore) into a tree
// object using a throwaway index, so the user's real index is never touched.
function snapshotTree(cwd) {
  if (!isGitRepo(cwd)) return null;
  const idx = join(tmpdir(), `ocd-index-${process.pid}-${randomBytes(3).toString("hex")}`);
  try {
    try { git(cwd, ["read-tree", "HEAD"], { GIT_INDEX_FILE: idx }); } catch { /* no HEAD yet */ }
    git(cwd, ["add", "-A", "."], { GIT_INDEX_FILE: idx });
    return git(cwd, ["write-tree"], { GIT_INDEX_FILE: idx });
  } catch { return null; } finally { try { rmSync(idx, { force: true }); } catch {} }
}

// ---------- job store ----------
const jobPath = (id) => join(CFG.stateDir, `${id}.json`);
const logPath = (id) => join(CFG.stateDir, `${id}.events.jsonl`);
const running = new Map(); // id -> child process

function saveJob(job) { writeFileSync(jobPath(job.id), JSON.stringify(job, null, 2)); }
function loadJob(id) {
  if (!/^job_[0-9a-f]+$/.test(id || "")) throw new Error(`Invalid job id: ${id}`);
  if (!existsSync(jobPath(id))) throw new Error(`Unknown job: ${id}`);
  return JSON.parse(readFileSync(jobPath(id), "utf8"));
}

// ---------- event parsing (opencode run --format json) ----------
function applyEvent(job, ev) {
  if (ev.sessionID && !job.sessionId) job.sessionId = ev.sessionID;
  const p = ev.part || {};
  switch (ev.type) {
    case "text":
      if (p.text) job.lastText = p.text;
      break;
    case "tool_use": {
      const tool = p.tool || "tool";
      job.tools[tool] = (job.tools[tool] || 0) + 1;
      const st = p.state || {};
      if (st.status === "error") job.toolErrors.push(`${tool}: ${truncate(String(st.error || st.output || ""), 300)}`);
      break;
    }
    case "step_finish": {
      job.steps += 1;
      if (typeof p.cost === "number") job.cost += p.cost;
      const t = p.tokens || {};
      job.tokens.input += t.input || 0;
      job.tokens.output += t.output || 0;
      job.tokens.reasoning += t.reasoning || 0;
      job.tokens.cacheRead += (t.cache && t.cache.read) || 0;
      if (p.reason) job.finishReason = p.reason;
      break;
    }
    case "error": {
      const e = ev.error || {};
      job.errors.push(truncate((e.data && e.data.message) || e.message || ev.message || JSON.stringify(e), 500));
      break;
    }
  }
}

// ---------- running a delegated task ----------
function buildArgs(job) {
  const a = ["run", "--format", "json"];
  if (job.model) a.push("--model", job.model);
  if (job.agent) a.push("--agent", job.agent);
  if (job.variant) a.push("--variant", job.variant);
  if (job.continueSession) a.push("--session", job.continueSession);
  if (CFG.autoApprove) a.push("--auto");
  if (CFG.attach) a.push("--attach", CFG.attach, "--dir", job.cwd);
  for (const f of job.files || []) a.push("--file", f);
  a.push("--title", job.title);
  // yargs would treat a leading "-" as a flag, so make sure the prompt never starts with one.
  a.push(job.prompt.startsWith("-") ? "Task: " + job.prompt : job.prompt);
  return a;
}

function startJob(params) {
  const cwd = resolve(CFG.projectDir, params.cwd || ".");
  if (!existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
  const bin = resolveBin().path; // throws a helpful error before any job is recorded
  const id = newId();
  const job = {
    id, status: "running", createdAt: now(), finishedAt: null,
    title: params.title || params.task.split("\n")[0].slice(0, 60),
    task: params.task, cwd,
    model: params.model || CFG.model || null,
    agent: params.agent || CFG.agent || null,
    variant: params.variant || null,
    files: params.files || [],
    continueSession: params.session_id || null,
    sessionId: params.session_id || null,
    prompt: composePrompt(params),
    beforeTree: snapshotTree(cwd), afterTree: null,
    lastText: "", tools: {}, toolErrors: [], errors: [], steps: 0, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
    finishReason: null, exitCode: null, stderrTail: "",
  };
  saveJob(job);

  const child = spawn(bin, buildArgs(job), { cwd, env: childEnv(bin), stdio: ["ignore", "pipe", "pipe"] });
  running.set(id, child);
  let buf = "", stderr = "";
  const done = new Promise((res) => {
    const timer = setTimeout(() => { job.errors.push(`Timed out after ${params.timeout_sec || CFG.timeoutSec}s`); child.kill("SIGTERM"); },
      (params.timeout_sec || CFG.timeoutSec) * 1000);
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { writeFileSync(logPath(id), line + "\n", { flag: "a" }); } catch {}
        try { applyEvent(job, JSON.parse(line)); } catch { /* non-JSON line */ }
      }
    });
    child.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    child.on("error", (err) => { job.errors.push(`Failed to start ${bin}: ${err.message}`); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (buf.trim()) { try { applyEvent(job, JSON.parse(buf.trim())); } catch {} }
      running.delete(id);
      job.exitCode = code;
      job.stderrTail = tail(stderr, 1500);
      job.afterTree = snapshotTree(cwd);
      job.finishedAt = now();
      if (job.status === "cancelled") { /* keep */ }
      else if (code === 0 && job.errors.length === 0) job.status = "completed";
      else job.status = "failed";
      if (signal && job.status !== "cancelled") job.errors.push(`Killed by ${signal}`);
      saveJob(job);
      res(job);
    });
  });
  return { job, done };
}

function composePrompt(p) {
  const parts = [p.task.trim()];
  if (p.acceptance_criteria) parts.push(`\nAcceptance criteria:\n${p.acceptance_criteria.trim()}`);
  if (p.context) parts.push(`\nContext:\n${p.context.trim()}`);
  parts.push(
    "\nWhen finished, reply with a SHORT report (max ~15 lines): what you changed (file list), " +
    "how you verified it (commands run and results), and anything left undone or uncertain. " +
    "Do not paste whole files or long diffs in the report."
  );
  return parts.join("\n");
}

// ---------- reporting ----------
function changedFiles(job) {
  if (!job.beforeTree || !job.afterTree) return null;
  if (job.beforeTree === job.afterTree) return { stat: "", files: [] };
  const stat = git(job.cwd, ["diff", "--stat=120", "--stat-count=60", job.beforeTree, job.afterTree]);
  const files = git(job.cwd, ["diff", "--name-status", job.beforeTree, job.afterTree]).split("\n").filter(Boolean);
  return { stat, files };
}

function summarize(job, { maxChars = 2500 } = {}) {
  const lines = [];
  lines.push(`job: ${job.id}  status: ${job.status}${job.finishReason ? ` (${job.finishReason})` : ""}`);
  lines.push(`opencode session: ${job.sessionId || "n/a"}  model: ${job.model || "(opencode default)"}${job.agent ? `  agent: ${job.agent}` : ""}`);
  lines.push(`cwd: ${job.cwd}`);
  if (job.status !== "running") {
    lines.push(`steps: ${job.steps}  tokens in/out: ${job.tokens.input}/${job.tokens.output}  cost: $${job.cost.toFixed(4)}`);
    const tools = Object.entries(job.tools).map(([k, v]) => `${k}×${v}`).join(", ");
    if (tools) lines.push(`tools used: ${tools}`);
    let ch = null; try { ch = changedFiles(job); } catch (e) { lines.push(`(diff unavailable: ${e.message})`); }
    if (ch === null) lines.push("changed files: unknown (not a git repo)");
    else if (!ch.files.length) lines.push("changed files: none");
    else { lines.push(`changed files (${ch.files.length}):`); lines.push(ch.stat); }
  } else {
    lines.push(`running since ${job.createdAt}; steps so far: ${job.steps}`);
  }
  if (job.errors.length) lines.push(`errors:\n- ${job.errors.slice(-5).join("\n- ")}`);
  if (job.toolErrors.length) lines.push(`tool errors (${job.toolErrors.length}):\n- ${job.toolErrors.slice(-3).join("\n- ")}`);
  if (job.status === "failed" && job.stderrTail) lines.push(`stderr tail:\n${truncate(job.stderrTail, 800)}`);
  if (job.lastText) lines.push(`\nopencode report:\n${truncate(job.lastText.trim(), maxChars)}`);
  return lines.join("\n");
}

function diffFor(job, { paths = [], maxLines = 300, context = 3 } = {}) {
  if (!job.beforeTree || !job.afterTree) return "Diff unavailable (not a git repo or job still running).";
  const args = ["diff", `-U${context}`, job.beforeTree, job.afterTree];
  if (paths.length) args.push("--", ...paths);
  const out = git(job.cwd, args);
  if (!out) return "No changes.";
  const ls = out.split("\n");
  return ls.length > maxLines
    ? ls.slice(0, maxLines).join("\n") + `\n…[${ls.length - maxLines} more lines; narrow with paths or raise max_lines]`
    : out;
}

// ---------- tools ----------
const TOOLS = [
  {
    name: "delegate_task",
    description:
      "Delegate a self-contained coding task to OpenCode (a separate coding agent, usually on a cheaper model). " +
      "OpenCode edits files in the working directory itself. Returns a compact report: status, changed-file stats, " +
      "token/cost usage and OpenCode's short summary — NOT the full transcript. Write a precise, standalone spec: " +
      "OpenCode cannot see this conversation. Set background=true to get a job id immediately and poll with task_status. " +
      "Pass session_id from a previous job to send a follow-up/fix request into the same OpenCode session.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Full, self-contained instructions: goal, files/areas involved, constraints, conventions." },
        acceptance_criteria: { type: "string", description: "How OpenCode should verify success (tests/commands to run, expected behaviour)." },
        context: { type: "string", description: "Extra context: relevant snippets, API shapes, decisions already made." },
        files: { type: "array", items: { type: "string" }, description: "Files to attach to the prompt (paths relative to cwd)." },
        cwd: { type: "string", description: "Working directory, relative to the project root. Default: project root." },
        model: { type: "string", description: "provider/model, e.g. 'anthropic/claude-haiku-5-5' or 'opencode/big-pickle'. Default: plugin setting or OpenCode's default." },
        agent: { type: "string", description: "OpenCode agent name (e.g. 'build', 'plan')." },
        variant: { type: "string", description: "Model variant / reasoning effort (provider-specific, e.g. high, minimal)." },
        session_id: { type: "string", description: "Continue an existing OpenCode session (from a previous job) instead of starting fresh." },
        title: { type: "string", description: "Short title for the job." },
        background: { type: "boolean", description: "Return immediately with a job id (default false: wait for completion)." },
        timeout_sec: { type: "number", description: "Kill the run after this many seconds (default from plugin settings, 900)." },
      },
      required: ["task"],
    },
  },
  {
    name: "task_status",
    description: "Compact status/report for a delegated job (same format as delegate_task). Set wait=true to block until it finishes.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        wait: { type: "boolean", description: "Block until the job finishes (up to wait_timeout_sec)." },
        wait_timeout_sec: { type: "number", description: "Max seconds to wait (default 600)." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "task_diff",
    description: "Unified diff of what a finished job changed. Prefer narrowing with `paths` and keep max_lines small to save tokens.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        paths: { type: "array", items: { type: "string" }, description: "Limit to these paths (relative to the job cwd)." },
        max_lines: { type: "number", description: "Truncate after this many lines (default 300)." },
        context: { type: "number", description: "Context lines around each hunk (default 3)." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "list_tasks",
    description: "List recent delegated jobs with one line each.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Default 20." } } },
  },
  {
    name: "cancel_task",
    description: "Stop a running delegated job.",
    inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
  },
  {
    name: "opencode_doctor",
    description: "Check that the OpenCode CLI is installed and show the effective plugin settings. Optionally list available models.",
    inputSchema: { type: "object", properties: { list_models: { type: "boolean" }, filter: { type: "string", description: "Substring filter for the model list." } } },
  },
];

const waiters = new Map(); // id -> promise

async function callTool(name, args = {}) {
  switch (name) {
    case "delegate_task": {
      if (!args.task || !String(args.task).trim()) throw new Error("task is required");
      const { job, done } = startJob(args);
      waiters.set(job.id, done);
      done.finally(() => waiters.delete(job.id));
      if (args.background) return `Started ${job.id} in background (cwd ${job.cwd}). Poll with task_status.`;
      return summarize(await done);
    }
    case "task_status": {
      let job = loadJob(args.job_id);
      if (args.wait && job.status === "running") {
        const p = waiters.get(job.id);
        const limit = (args.wait_timeout_sec || 600) * 1000;
        if (p) job = await Promise.race([p, new Promise((r) => setTimeout(() => r(loadJob(args.job_id)), limit))]);
      }
      if (job.status === "running" && !running.has(job.id) && !waiters.has(job.id)) {
        job.status = "lost"; job.errors.push("Server restarted while job was running; result unknown."); saveJob(job);
      }
      return summarize(job);
    }
    case "task_diff": {
      const job = loadJob(args.job_id);
      if (job.status === "running") return "Job still running; diff available when it finishes.";
      return diffFor(job, { paths: args.paths || [], maxLines: args.max_lines || 300, context: args.context ?? 3 });
    }
    case "list_tasks": {
      const ids = readdirSync(CFG.stateDir).filter((f) => /^job_[0-9a-f]+\.json$/.test(f)).map((f) => f.slice(0, -5));
      const jobs = ids.map((id) => { try { return loadJob(id); } catch { return null; } }).filter(Boolean)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, args.limit || 20);
      if (!jobs.length) return "No delegated jobs yet.";
      return jobs.map((j) => `${j.id}  ${j.status.padEnd(9)}  ${j.createdAt}  $${(j.cost || 0).toFixed(4)}  ${j.title}`).join("\n");
    }
    case "cancel_task": {
      const job = loadJob(args.job_id);
      const child = running.get(job.id);
      if (!child) return `${job.id} is not running (status: ${job.status}).`;
      job.status = "cancelled"; saveJob(job);
      child.kill("SIGTERM");
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5000);
      return `Cancelling ${job.id}.`;
    }
    case "opencode_doctor": {
      const out = [];
      let bin = null;
      try {
        resolvedBin = null; // re-resolve so a fresh install is picked up
        const r = resolveBin(); bin = r.path;
        const v = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 20000, env: childEnv(bin) }).trim();
        out.push(`opencode: ${v} (${bin}, found via ${r.via})`);
      } catch (e) {
        out.push(`opencode NOT runnable: ${e.message.split("\n")[0]}`);
      }
      out.push(`default model: ${CFG.model || "(opencode default)"}  agent: ${CFG.agent || "(default)"}  auto-approve: ${CFG.autoApprove}`);
      out.push(`timeout: ${CFG.timeoutSec}s  attach: ${CFG.attach || "(none, spawns local)"}  state: ${CFG.stateDir}`);
      out.push(`project dir: ${CFG.projectDir}  git: ${isGitRepo(CFG.projectDir)}`);
      if (args.list_models) {
        try {
          if (!bin) throw new Error("opencode not found");
          let ms = execFileSync(bin, ["models"], { encoding: "utf8", timeout: 60000, env: childEnv(bin) }).split("\n").filter(Boolean);
          if (args.filter) ms = ms.filter((m) => m.toLowerCase().includes(String(args.filter).toLowerCase()));
          out.push(`models (${ms.length}):\n${ms.slice(0, 80).join("\n")}${ms.length > 80 ? "\n…" : ""}`);
        } catch (e) { out.push(`could not list models: ${e.message.split("\n")[0]}`); }
      }
      return out.join("\n");
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- minimal MCP stdio JSON-RPC ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: "Delegate implementation work to OpenCode with delegate_task; review with task_status / task_diff (narrow paths). Keep specs self-contained.",
        };
        break;
      case "ping": result = {}; break;
      case "tools/list": result = { tools: TOOLS }; break;
      case "tools/call":
        try {
          const text = await callTool(params.name, params.arguments || {});
          result = { content: [{ type: "text", text }] };
        } catch (e) {
          result = { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
        }
        break;
      default:
        if (!isRequest) return; // notifications (initialized, cancelled, ...)
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
    if (isRequest) send({ jsonrpc: "2.0", id, result });
  } catch (e) {
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
  }
}

let inbuf = "";
process.stdin.on("data", (d) => {
  inbuf += d.toString();
  let i;
  while ((i = inbuf.indexOf("\n")) >= 0) {
    const line = inbuf.slice(0, i).trim(); inbuf = inbuf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
process.stdin.on("end", () => {
  for (const c of running.values()) { try { c.kill("SIGTERM"); } catch {} }
  process.exit(0);
});
