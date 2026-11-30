#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, relative } from "node:path";
import { parseClaudeSession } from "./claude-code";
import { isExcluded, machineContext, parseExcludes, withContext, writeMark } from "./context";
import { toClaudeJsonl, toHandoffMarkdown, toOpenCodeJson } from "./export";
import { parseOmpSession } from "./omp";
import { readOpenCode } from "./opencode";
import { SessionStore } from "./store";
import type { Conversation, ParsedSession } from "./types";

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = flag("data") ?? process.env.KEEP_SESSIONS_DIR ?? join(homedir(), ".local/share/keep-sessions");
const machine = flag("machine") ?? hostname().split(".")[0]!;
const excludes = parseExcludes(flag("exclude") ?? process.env.KEEP_SESSIONS_EXCLUDE);
const skipped = (session: { directory: string | null; repo?: string | null }) => isExcluded(session, excludes);

// Runs as a Claude Code SessionStart hook: silent, never fails, and stays off the database.
if (cmd === "mark") {
  try {
    writeMark(await Bun.stdin.text(), dataDir);
  } catch {
    // a hook must not break the session it starts
  }
  process.exit(0);
}

const store = new SessionStore(dataDir);
const context = machineContext(dataDir);
const home = homedir();
const fromHome = (path: string) => (path.startsWith(`${home}/`) ? relative(home, path) : path);
/** Stored with its context and not grown since. */
const upToDate = (id: string, path: string) => {
  const known = store.endedAt(id);
  return known !== null && store.hasContext(id) && known >= statSync(path).mtimeMs - 1000;
};

function keep(parsed: ParsedSession | null, path: string): boolean {
  if (!parsed) return false;
  const full = withContext(parsed, context, fromHome(path));
  if (skipped(full.session)) {
    // stored before the exclude or before its repo was known: never leave a sendable copy behind
    store.remove(full.session.id);
    return false;
  }
  store.upsert(full);
  return true;
}

function safeDir(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

function ingest(): void {
  let added = 0;
  // An exclude added later must also catch sessions the freshness checks below would skip.
  if (excludes.length) for (const id of store.matching((session) => skipped(session))) store.remove(id);
  const claudeRoot = flag("claude") ?? join(homedir(), ".claude/projects");
  for (const proj of safeDir(claudeRoot)) {
    const projectDir = join(claudeRoot, proj);
    const entries = safeDir(projectDir);
    const files = entries.filter((n) => n.endsWith(".jsonl")).map((n) => ({ path: join(projectDir, n), id: n.slice(0, -6), sidechain: false }));
    // Subagent runs live next to their conversation: <session>/subagents/agent-<id>.jsonl
    for (const dir of entries.filter((n) => !n.endsWith(".jsonl"))) {
      for (const n of safeDir(join(projectDir, dir, "subagents")).filter((n) => n.startsWith("agent-") && n.endsWith(".jsonl"))) {
        files.push({ path: join(projectDir, dir, "subagents", n), id: `agent:${n.slice(6, -6)}`, sidechain: true });
      }
    }
    for (const { path, id, sidechain } of files) {
      if (upToDate(`claude-code:${machine}:${id}`, path)) continue;
      if (keep(parseClaudeSession(readFileSync(path, "utf8"), machine, sidechain), path)) added++;
    }
  }
  const ompRoot = flag("omp") ?? join(homedir(), ".omp/agent/sessions");
  for (const proj of safeDir(ompRoot)) {
    // <start time>_<session id>.jsonl
    for (const n of safeDir(join(ompRoot, proj)).filter((n) => n.endsWith(".jsonl") && !n.startsWith("."))) {
      const path = join(ompRoot, proj, n);
      if (upToDate(`omp:${machine}:${n.slice(n.indexOf("_") + 1, -6)}`, path)) continue;
      if (keep(parseOmpSession(readFileSync(path, "utf8"), machine), path)) added++;
    }
  }
  const ocDb = flag("opencode") ?? join(homedir(), ".local/share/opencode/opencode.db");
  try {
    for (const parsed of readOpenCode(ocDb, machine)) {
      if (store.hasContext(parsed.session.id) && (store.endedAt(parsed.session.id) ?? 0) >= parsed.session.endedAt) continue;
      if (keep(parsed, ocDb)) added++;
    }
  } catch (e) {
    console.error(`opencode: ${(e as Error).message}`);
  }
  console.log(`ingested ${added} sessions`);
}

function opencodeProjectId(dbPath: string, directory: string | null): string | null {
  if (!directory) return null;
  try {
    const db = new Database(dbPath, { readonly: true });
    const row = db.query("SELECT id FROM project WHERE worktree = ?").get(directory) as { id: string } | null;
    db.close();
    return row?.id ?? null;
  } catch {
    return null;
  }
}

function exportTo(p: Conversation, target: string | undefined): void {
  if (target === "claude") {
    const cwd = flag("cwd") ?? p.session.directory ?? process.cwd();
    const { id: newId, jsonl } = toClaudeJsonl(p, { cwd });
    const dir = join(homedir(), ".claude/projects", cwd.replaceAll("/", "-").replaceAll(".", "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${newId}.jsonl`), jsonl);
    console.log(`written. resume with: cd ${cwd} && claude --resume ${newId}`);
  } else if (target === "opencode") {
    const projectID = flag("project") ?? opencodeProjectId(flag("opencode") ?? join(homedir(), ".local/share/opencode/opencode.db"), p.session.directory);
    if (!projectID) {
      console.error("no OpenCode project for that directory yet: run `opencode` once in it, or pass --project <id>");
      process.exit(1);
    }
    const { json } = toOpenCodeJson(p, { projectID });
    const out = flag("out") ?? join(dataDir, "export-opencode.json");
    writeFileSync(out, json);
    console.log(`written ${out}. import with: opencode session import ${out}${p.session.directory ? ` --directory ${p.session.directory}` : ""}`);
  } else if (target === "markdown") console.log(toHandoffMarkdown(p));
  else {
    console.error("usage: export|pull <session-id> claude|opencode|markdown");
    process.exit(1);
  }
}

const keepUrl = () => {
  const url = flag("url") ?? process.env.KEEP_URL;
  if (!url) {
    console.error("set KEEP_URL (the dashboard's tailnet address) or pass --url");
    process.exit(1);
  }
  return url.replace(/\/$/, "");
};

/**
 * Sends sessions that are new or grew since the last push. Remembers what it sent in `pushed-2.json`; the name changed
 * when sessions gained account and repo, so everything is sent once more with them.
 */
async function push(): Promise<void> {
  const url = keepUrl();
  const markerPath = join(dataDir, "pushed-2.json");
  let pushed: Record<string, number> = {};
  try {
    pushed = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    // first run
  }
  let sent = 0;
  for (const row of store.index()) {
    if ((pushed[row.id] ?? 0) >= row.endedAt) continue;
    const parsed = store.get(row.id)!;
    // checked again with the repo resolved now: a row stored by an older client has none
    if (skipped(parsed.session) || skipped({ directory: parsed.session.directory, repo: context.git(parsed.session.directory).repo })) continue;
    // One slow or failed upload must not stop the rest; it is retried on the next run.
    let res: { status: number; body: string };
    try {
      res = await request(`${url}/api/sessions`, JSON.stringify(parsed));
    } catch (error) {
      console.error(`push ${row.id}: ${(error as Error).message}`);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      console.error(`push ${row.id}: ${res.status}`);
      continue;
    }
    pushed[row.id] = row.endedAt;
    sent++;
    writeFileSync(markerPath, JSON.stringify(pushed));
  }
  console.log(`pushed ${sent} sessions`);
}

/** Big sessions are several MB, so uploads get minutes, not seconds. */
const REQUEST_TIMEOUT_S = 300;

/**
 * GET, or POST with a body. `KEEP_SESSIONS_SOCKS_PROXY` (a local `host:port`) sends it through curl's SOCKS5
 * instead, for machines that reach the tailnet only through a userspace proxy.
 */
async function request(url: string, body?: string): Promise<{ status: number; body: string }> {
  const proxy = process.env.KEEP_SESSIONS_SOCKS_PROXY;
  if (!proxy) {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-keep-action": "1", "content-type": "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_S * 1000),
    });
    return { status: response.status, body: await response.text() };
  }
  if (!/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(proxy)) throw new Error("KEEP_SESSIONS_SOCKS_PROXY must be a local host:port");
  const args = ["curl", "--silent", "--show-error", "--compressed", "--socks5-hostname", proxy, "--connect-timeout", "10", "--max-time", String(REQUEST_TIMEOUT_S),
    "--header", "x-keep-action: 1", "--header", "content-type: application/json", "--write-out", "\n%{http_code}"];
  if (body !== undefined) args.push("--data-binary", "@-");
  args.push(url);
  const child = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  if (body !== undefined) child.stdin.write(body);
  child.stdin.end();
  const [exit, output, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`curl via ${proxy} failed (${exit}): ${stderr.trim()}`);
  const match = /\n(\d{3})$/.exec(output);
  if (!match) throw new Error("no status from curl");
  return { status: Number(match[1]), body: output.slice(0, match.index) };
}

async function pull(id: string | undefined, target: string | undefined): Promise<void> {
  const res = await request(`${keepUrl()}/api/session?id=${encodeURIComponent(id ?? "")}`);
  if (res.status !== 200) {
    console.error(`pull: ${res.status}`);
    process.exit(1);
  }
  exportTo(JSON.parse(res.body) as Conversation, target);
}

function need(id: string | undefined) {
  const p = id ? store.conversation(id) : null;
  if (!p) {
    console.error("session not found; run `list` for ids");
    process.exit(1);
  }
  return p;
}

if (cmd === "ingest") ingest();
else if (cmd === "list") {
  for (const s of store.list({ limit: Number(flag("limit") ?? 20) }))
    console.log(
      `${s.id}  ${new Date(s.startedAt).toISOString().slice(0, 16)}  ${String(s.messageCount).padStart(4)} msgs  ${(s.tokensIn + s.tokensOut + s.cacheRead + s.cacheWrite).toLocaleString()} tok  ${s.costUsd == null ? "-" : `$${s.costUsd.toFixed(2)}`}  ${s.account ?? "-"}  ${s.title ?? ""}`,
    );
} else if (cmd === "export") exportTo(need(args[0]), args[1]);
else if (cmd === "push") {
  ingest();
  await push();
} else if (cmd === "pull") await pull(args[0], args[1]);
else {
  console.error("usage: keep-sessions ingest|list|push|mark|export <id> claude|opencode|markdown|pull <id> claude|opencode|markdown [--url ...] [--data dir] [--machine name] [--exclude a,b]");
  process.exit(1);
}
