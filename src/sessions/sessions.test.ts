import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeSession } from "./claude-code";
import { guessGitContext, isExcluded, parseExcludes, parseRepo, readMark, withContext, writeMark, type MachineContext } from "./context";
import { toClaudeJsonl, toHandoffMarkdown, toOpenCodeJson } from "./export";
import { parseOmpSession } from "./omp";
import { parseOpenCodeMessage } from "./opencode";
import { SessionStore } from "./store";
import { isParsedSession } from "./validate";

const line = (o: unknown) => JSON.stringify(o);
const base = { sessionId: "s1", cwd: "/work/app", gitBranch: "main" };

const claudeFixture = [
  line({ ...base, type: "user", timestamp: "2026-11-01T10:00:00Z", uuid: "u1", message: { role: "user", content: "fix the bug" } }),
  // one API reply streamed as two lines sharing message.id: usage must count once
  line({ ...base, type: "assistant", timestamp: "2026-11-01T10:00:02Z", uuid: "a1", message: { id: "m1", model: "claude-x", content: [{ type: "text", text: "looking" }], usage: { input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 100 } } }),
  line({ ...base, type: "assistant", timestamp: "2026-11-01T10:00:03Z", uuid: "a2", message: { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } }], usage: { input_tokens: 5, output_tokens: 40, cache_read_input_tokens: 100 } } }),
  line({ ...base, type: "user", timestamp: "2026-11-01T10:00:04Z", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] } }),
  line({ ...base, type: "cost-state", startTime: 1, totalCostUSD: 0.5, modelUsage: { "claude-x": { inputTokens: 5, outputTokens: 40, costUSD: 0.5 } } }),
  line({ ...base, type: "cost-state", startTime: 1, totalCostUSD: 0.75, modelUsage: { "claude-x": { inputTokens: 9, outputTokens: 50, costUSD: 0.75 } } }),
  line({ ...base, type: "cost-state", startTime: 2, totalCostUSD: 0.25, modelUsage: { "claude-x": { inputTokens: 1, outputTokens: 5, costUSD: 0.25 } } }),
  '{"type":"assistant","half written',
].join("\n");

describe("claude code", () => {
  const parsed = parseClaudeSession(claudeFixture, "mac")!;

  test("merges streamed lines, attaches tool results, ignores a torn last line", () => {
    expect(parsed.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const reply = parsed.messages[1]!;
    expect(reply.tokensOut).toBe(40);
    expect(reply.cacheRead).toBe(100);
    expect(reply.toolCalls).toEqual([{ name: "Read", input: { path: "a.ts" }, output: "file body", status: "completed" }]);
  });

  test("session cost sums each process run's last reading", () => {
    expect(parsed.session.costUsd).toBeCloseTo(1.0);
    expect(parsed.session.models[0]!.tokensOut).toBe(55);
  });

  test("title falls back to the first prompt when the session has no ai-title yet", () => {
    expect(parsed.session.title).toBe("fix the bug");
  });

  test("an exported Claude file parses back to the same conversation", () => {
    const { jsonl } = toClaudeJsonl(parsed);
    const back = parseClaudeSession(jsonl, "other")!;
    expect(back.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(back.messages[1]!.text).toContain("[tool Read]");
    expect(back.session.directory).toBe("/work/app");
  });
});

describe("opencode", () => {
  test("reads tokens, cost, reasoning and tool output from an assistant message", () => {
    const m = parseOpenCodeMessage(
      "assistant",
      {
        time: { created: 1000, completed: 1900 },
        model: { id: "gemini", providerID: "openrouter" },
        tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
        cost: 0.01,
        content: [
          { type: "reasoning", text: "hmm" },
          { type: "text", text: "done" },
          { type: "tool", name: "bash", state: { status: "completed", input: { cmd: "ls" }, content: [{ type: "text", text: "a\nb" }] } },
        ],
      },
      0,
    )!;
    expect(m).toMatchObject({ tokensIn: 10, tokensOut: 2, tokensReasoning: 3, cacheRead: 4, cacheWrite: 5, costUsd: 0.01, latencyMs: 900, provider: "openrouter", reasoning: "hmm" });
    expect(m.toolCalls[0]).toMatchObject({ name: "bash", output: "a\nb", status: "completed" });
  });
});

describe("store and exports", () => {
  const parsed = parseClaudeSession(claudeFixture, "mac")!;

  test("upsert replaces a growing session instead of duplicating it", () => {
    const store = new SessionStore(mkdtempSync(join(tmpdir(), "keep-sessions-")));
    store.upsert(parsed);
    store.upsert({ ...parsed, messages: parsed.messages.slice(0, 1) });
    expect(store.list()).toHaveLength(1);
    expect(store.get(parsed.session.id)!.messages).toHaveLength(1);
    store.close();
  });

  test("OpenCode export uses time-ordered ids and the given project", () => {
    const { id, json } = toOpenCodeJson(parsed, { projectID: "abc" });
    const out = JSON.parse(json);
    expect(id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(out.info.projectID).toBe("abc");
    expect(out.messages.map((m: { type: string }) => m.type)).toEqual(["user", "assistant"]);
    expect(out.messages[0].id < out.messages[1].id).toBe(true);
  });

  test("handoff keeps the newest turns when over the size limit", () => {
    const md = toHandoffMarkdown(parsed, 60);
    expect(md).toContain("earlier turns omitted");
    expect(md).toContain("[tool Read]");
  });
});

describe("subagent runs", () => {
  const parent = [
    line({ ...base, type: "user", timestamp: "2026-11-01T10:00:00Z", uuid: "u1", message: { role: "user", content: "look into it" } }),
    line({ ...base, type: "assistant", timestamp: "2026-11-01T10:00:01Z", uuid: "a1", message: { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t1", name: "Agent", input: { prompt: "find the slow query" } }], usage: { input_tokens: 1, output_tokens: 1 } } }),
    line({ ...base, type: "user", timestamp: "2026-11-01T10:00:09Z", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "it is the join\nagentId: abc123def (internal)" }] } }),
  ].join("\n");
  const run = (prompt: string) =>
    [
      line({ ...base, agentId: "abc123def", isSidechain: true, type: "user", timestamp: "2026-11-01T10:00:02Z", uuid: "c1", message: { role: "user", content: prompt } }),
      line({ ...base, agentId: "abc123def", isSidechain: true, type: "assistant", timestamp: "2026-11-01T10:00:05Z", uuid: "c2", message: { id: "n1", model: "claude-x", content: [{ type: "text", text: "it is the join" }, { type: "tool_use", id: "t9", name: "Edit", input: { file_path: "/work/app/db.ts" } }], usage: { input_tokens: 7, output_tokens: 3 } } }),
    ].join("\n");
  const newStore = () => new SessionStore(mkdtempSync(join(tmpdir(), "keep-sessions-")));

  test("a subagent file parses as its own run that names its conversation", () => {
    const child = parseClaudeSession(run("find the slow query"), "mac", true)!;
    expect(child.session.id).toBe("claude-code:mac:agent:abc123def");
    expect(child.session.parentId).toBe("claude-code:mac:s1");
    expect(child.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("runs are grouped under their conversation at the spawning call, whichever arrives first", () => {
    for (const order of [0, 1]) {
      const store = newStore();
      // Runs pushed by older clients carry no parentId; the Agent result's agentId still places them.
      const child = parseClaudeSession(run("find the slow query"), "mac", true)!;
      delete child.session.parentId;
      const host = parseClaudeSession(parent, "mac")!;
      for (const p of order ? [host, child] : [child, host]) store.upsert(p);
      const rows = store.list();
      expect(rows.map((r) => r.id)).toEqual([host.session.id]);
      expect(rows[0]!.subagents).toBe(1);
      expect(rows[0]!.tokensIn).toBe(8);
      const runs = store.conversation(host.session.id)!.subagents!;
      expect(runs.map((r) => [r.id, r.parentSeq, r.callIndex])).toEqual([[child.session.id, 1, 0]]);
      expect(store.page(child.session.id, 0, 10)!.parent?.id).toBe(host.session.id);
      store.close();
    }
  });

  test("a run without an agentId in the result is matched by its prompt", () => {
    const store = newStore();
    store.upsert(parseClaudeSession(parent.replace("\\nagentId: abc123def (internal)", ""), "mac")!);
    store.upsert(parseClaudeSession(run("find the slow query"), "mac", true)!);
    expect(store.conversation("claude-code:mac:s1")!.subagents!.map((r) => r.parentSeq)).toEqual([1]);
    store.close();
  });

  test("search finds a word that only a run of a run said", () => {
    const store = newStore();
    const host = parseClaudeSession(parent, "mac")!;
    const child = parseClaudeSession(run("find the slow query"), "mac", true)!;
    const grandchild = parseClaudeSession(run("dig deeper").replaceAll("abc123def", "fed321cba").replace("it is the join", "zanzibarword"), "mac", true)!;
    for (const p of [host, child, grandchild]) store.upsert(p);
    store["db"].run("INSERT OR REPLACE INTO links VALUES (?,?,?,?)", [grandchild.session.id, child.session.id, null, null]);
    expect(store.list({ q: "zanzibarword" }).map((r) => r.id)).toEqual([host.session.id]);
    store.close();
  });

  test("an underscore query matches the words it joins", () => {
    const store = newStore();
    store.upsert(parseClaudeSession(parent.replace("look into it", "authenticate handler"), "mac")!);
    expect(store.list({ q: "auth_hand" })).toHaveLength(1);
    store.close();
  });

  test("removing a run updates its conversation's totals", () => {
    const store = newStore();
    const host = parseClaudeSession(parent, "mac")!;
    const child = parseClaudeSession(run("find the slow query"), "mac", true)!;
    store.upsert(host);
    store.upsert(child);
    expect(store.conversation(host.session.id)!.subagents).toHaveLength(1);
    store.remove(child.session.id);
    expect(store.conversation(host.session.id)!.subagents ?? []).toHaveLength(0);
    store.close();
  });

  test("removing a session drops it from list and search", () => {
    const store = newStore();
    const host = parseClaudeSession(parent, "mac")!;
    store.upsert(host);
    store.remove(host.session.id);
    expect(store.list()).toHaveLength(0);
    expect(store.get(host.session.id)).toBeNull();
    store.close();
  });

  test("an orphan run stays listed on its own", () => {
    const store = newStore();
    const child = parseClaudeSession(run("anything"), "mac", true)!;
    store.upsert(child);
    expect(store.list().map((r) => [r.id, r.agentRun])).toEqual([[child.session.id, true]]);
    store.close();
  });

  test("pages slice messages and only the first carries the summary, runs included", () => {
    const store = newStore();
    store.upsert(parseClaudeSession(parent, "mac")!);
    store.upsert(parseClaudeSession(run("find the slow query"), "mac", true)!);
    const first = store.page("claude-code:mac:s1", 0, 1)!;
    expect(first.total).toBe(2);
    expect(first.messages.map((m) => m.seq)).toEqual([0]);
    expect(first.summary!.subagents).toHaveLength(1);
    expect(first.summary!.files).toEqual([{ path: "/work/app/db.ts", edits: 1, reads: 0 }]);
    expect(first.summary!.tools.map((t) => t.name).sort()).toEqual(["Agent", "Edit"]);
    const second = store.page("claude-code:mac:s1", 1, 1)!;
    expect(second.messages.map((m) => m.seq)).toEqual([1]);
    expect(second.summary).toBeUndefined();
    store.close();
  });

  test("exports of a grouped conversation carry what each run did at its call", () => {
    const store = newStore();
    store.upsert(parseClaudeSession(parent, "mac")!);
    store.upsert(parseClaudeSession(run("find the slow query"), "mac", true)!);
    const conversation = store.conversation("claude-code:mac:s1")!;
    const md = toHandoffMarkdown(conversation);
    expect(md).toContain("[subagent run");
    expect(md).toContain("files changed: /work/app/db.ts");
    const { jsonl } = toClaudeJsonl(conversation);
    const back = parseClaudeSession(jsonl, "other")!;
    expect(back.messages[1]!.text).toContain("files changed: /work/app/db.ts");
    const oc = JSON.parse(toOpenCodeJson(conversation, { projectID: "p" }).json);
    expect(JSON.stringify(oc.messages)).toContain("[subagent run");
    store.close();
  });
});

describe("omp", () => {
  test("reads tokens, reported cost, effort and tool results", () => {
    const parsed = parseOmpSession(
      [
        line({ type: "session", id: "o1", cwd: "/work/app", timestamp: "2026-11-01T10:00:00Z" }),
        line({ type: "thinking_level_change", thinkingLevel: "high" }),
        line({ type: "message", message: { role: "user", content: [{ type: "text", text: "add a file" }], timestamp: 1000 } }),
        line({ type: "message", message: { role: "assistant", provider: "openrouter", model: "anthropic/claude-x", timestamp: 2000, duration: 900.4, content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "/work/app/a.ts" } }], usage: { input: 10, output: 4, cacheRead: 3, cacheWrite: 2, cost: { total: 0.02 } } } }),
        line({ type: "message", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "wrote" }], isError: false, timestamp: 2100 } }),
      ].join("\n"),
      "mac",
    )!;
    expect(parsed.session).toMatchObject({ id: "omp:mac:o1", tool: "omp", directory: "/work/app", effort: "high", costUsd: 0.02, endedAt: 2100 });
    expect(parsed.messages[1]).toMatchObject({ tokensIn: 10, tokensOut: 4, cacheRead: 3, cacheWrite: 2, provider: "openrouter", latencyMs: 900 });
    expect(parsed.messages[1]!.toolCalls[0]).toMatchObject({ name: "write", output: "wrote", status: "completed" });
    expect(isParsedSession(parsed)).toBe(true);
  });
});

describe("account and context", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "keep-sessions-"));
  const edit = [
    line({ ...base, type: "user", timestamp: "2026-11-01T10:00:00Z", uuid: "u1", entrypoint: "claude-desktop", message: { role: "user", content: "fix it" } }),
    line({ ...base, type: "assistant", timestamp: "2026-11-01T10:00:02Z", uuid: "a1", effort: "medium", message: { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/work/app/src/a.ts" } }, { type: "tool_use", id: "t2", name: "Write", input: { file_path: "/work/app/src/a.ts" } }], usage: { input_tokens: 1, output_tokens: 1 } } }),
  ].join("\n");
  const context = (dataDir: string, repo: string | null): MachineContext => ({
    dataDir,
    profile: "personal",
    claudeAccount: { provider: "anthropic", email: "now@example.com", org: null, orgId: null, plan: null },
    git: () => ({ repo, worktree: repo ? "app-123" : null, root: repo ? "/work/app" : null }),
  });

  test("the parser reads effort and entrypoint", () => {
    expect(parseClaudeSession(edit, "mac")!.session).toMatchObject({ effort: "medium", entrypoint: "claude-desktop" });
  });

  test("mark records the signed-in account and the session is joined to it", () => {
    const data = dir();
    const config = dir();
    writeFileSync(join(config, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "me@example.com", organizationName: "Acme", organizationUuid: "org-1", organizationType: "claude_max" } }));
    writeMark(JSON.stringify({ session_id: "s1", cwd: "/work/app" }), data, { CLAUDE_CONFIG_DIR: config });
    // A resumed session keeps the account it started with.
    writeMark(JSON.stringify({ session_id: "s1" }), data, { CLAUDE_CONFIG_DIR: dir() });
    expect(readMark(data, "s1")!.account).toEqual({ provider: "anthropic", email: "me@example.com", org: "Acme", orgId: "org-1", plan: "claude_max" });
    const { session } = withContext(parseClaudeSession(edit, "mac")!, context(data, "Jobflow-io/app"), ".claude/projects/p/s1.jsonl");
    expect(session).toMatchObject({ accountInferred: false, profile: "company", repo: "Jobflow-io/app", worktree: "app-123", filesChanged: ["src/a.ts"], rawPath: ".claude/projects/p/s1.jsonl" });
    expect(session.account!.email).toBe("me@example.com");
  });

  test("a personal repo on a company machine is personal", () => {
    const company = { ...context(dir(), "FindMalek/app"), profile: "company" as const };
    expect(withContext(parseClaudeSession(edit, "mac")!, company, null).session.profile).toBe("personal");
    expect(withContext(parseClaudeSession(edit, "mac")!, { ...company, git: () => ({ repo: null, worktree: null, root: null }) }, null).session.profile).toBe("company");
  });

  test("no mark is written while the account cannot be read, so a later one can still land", () => {
    const data = dir();
    writeMark(JSON.stringify({ session_id: "s2" }), data, { CLAUDE_CONFIG_DIR: dir() });
    expect(readMark(data, "s2")).toBeNull();
  });

  test("the repo recorded at session start wins once the worktree is gone", () => {
    const data = dir();
    mkdirSync(join(data, "marks"), { recursive: true });
    const account = { provider: "anthropic", email: "me@example.com", org: null, orgId: null, plan: null };
    writeFileSync(join(data, "marks", "s1.json"), JSON.stringify({ sessionId: "s1", account, hostname: "mac", at: 0, cwd: null, model: null, repo: "FindMalek/app", worktree: "app-9", root: null }));
    const { session } = withContext(parseClaudeSession(edit, "mac")!, { ...context(data, null), profile: "company" }, null);
    expect(session).toMatchObject({ repo: "FindMalek/app", worktree: "app-9", profile: "personal", accountInferred: false });
  });

  test("a deleted worktree is matched to the checkout next to it", () => {
    const root = dir();
    mkdirSync(join(root, "app", ".claude", "worktrees"), { recursive: true });
    const lookup = (d: string) => (d === join(root, "app") || d === join(root, "app", ".claude", "worktrees") ? { repo: "Jobflow-io/app", worktree: null, root: d } : { repo: null, worktree: null, root: null });
    expect(guessGitContext(join(root, "app", ".claude", "worktrees", "gone"), lookup)).toEqual({ repo: "Jobflow-io/app", worktree: "gone", root: null });
    expect(guessGitContext(join(root, "app-JFD-12-fix"), lookup)).toEqual({ repo: "Jobflow-io/app", worktree: "app-JFD-12-fix", root: null });
    expect(guessGitContext(join(root, "other-1"), lookup).repo).toBeNull();
  });

  test("an excluded directory or repo never leaves the machine", () => {
    const excludes = parseExcludes(" /Projects/secret , Acme/");
    expect(isExcluded({ directory: "/Users/me/Projects/secret-2", repo: null }, excludes)).toBe(true);
    expect(isExcluded({ directory: "/tmp/x", repo: "Acme/api" }, excludes)).toBe(true);
    expect(isExcluded({ directory: "/tmp/x", repo: "FindMalek/app" }, excludes)).toBe(false);
  });

  test("an older client pushing the same session keeps the recorded account and repo", () => {
    const store = new SessionStore(dir());
    const full = withContext(parseClaudeSession(edit, "mac")!, context(dir(), "FindMalek/app"), ".claude/projects/p/s1.jsonl");
    store.upsert(full);
    const { account, accountInferred, profile, repo, worktree, filesChanged, effort, entrypoint, rawPath, ...bare } = full.session;
    store.upsert({ session: bare as typeof full.session, messages: full.messages });
    expect(store.get(full.session.id)!.session).toMatchObject({ repo: "FindMalek/app", profile: "personal", rawPath: ".claude/projects/p/s1.jsonl" });
    expect(store.get(full.session.id)!.session.account!.email).toBe("now@example.com");
  });

  test("mark exits 0 and prints nothing on garbage input", () => {
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), "mark", "--data", dir()], { stdin: Buffer.from("not json") });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe("");
  });

  test("a mark with a path as its session id is ignored", () => {
    const data = dir();
    writeMark(JSON.stringify({ session_id: "../x" }), data, {});
    expect(readMark(data, "../x")).toBeNull();
  });

  test("without a mark the current account is used and flagged as inferred", () => {
    const { session } = withContext(parseClaudeSession(edit, "mac")!, context(dir(), null), null);
    expect(session).toMatchObject({ accountInferred: true, profile: "personal", repo: null, worktree: null, filesChanged: ["src/a.ts"] });
    expect(session.account!.email).toBe("now@example.com");
  });

  test("other tools get their provider as the account", () => {
    const parsed = parseClaudeSession(edit, "mac")!;
    parsed.session.tool = "opencode";
    parsed.messages[1]!.provider = "openrouter";
    expect(withContext(parsed, context(dir(), null), null).session).toMatchObject({ account: { provider: "openrouter", email: null }, accountInferred: false });
  });

  test("repo is owner/name from ssh and https remotes", () => {
    expect(parseRepo("git@github.com:FindMalek/the-keep.git\n")).toBe("FindMalek/the-keep");
    expect(parseRepo("https://github.com/FindMalek/the-keep")).toBe("FindMalek/the-keep");
    expect(parseRepo("not a remote")).toBeNull();
  });

  test("a payload with a malformed account is refused", () => {
    const parsed = parseClaudeSession(edit, "mac")!;
    expect(isParsedSession({ ...parsed, session: { ...parsed.session, account: { email: "x" } } })).toBe(false);
  });

  test("account, profile and repo are stored, filter the list and split usage", () => {
    const data = dir();
    const store = new SessionStore(data);
    const mine = withContext(parseClaudeSession(edit, "mac")!, context(data, "FindMalek/app"), "raw.jsonl");
    const other = parseClaudeSession(edit.replaceAll('"s1"', '"s2"'), "mac")!;
    store.upsert(mine);
    store.upsert(other);
    expect(store.get(mine.session.id)!.session).toMatchObject({ repo: "FindMalek/app", worktree: "app-123", filesChanged: ["src/a.ts"], accountInferred: true, rawPath: "raw.jsonl" });
    expect(store.list({ account: "now@example.com" }).map((r) => [r.id, r.account, r.profile, r.repo])).toEqual([[mine.session.id, "now@example.com", "personal", "FindMalek/app"]]);
    expect(store.list({ profile: "company" })).toHaveLength(0);
    expect(store.count({ repo: "FindMalek/app" })).toBe(1);
    expect(store.facets()).toMatchObject({ accounts: ["now@example.com"], profiles: ["personal"], repos: ["FindMalek/app"] });
    expect(store.usageByDay(0).map((d) => d.account).sort()).toEqual(["now@example.com", null]);
    store.close();
  });

  test("search finds words in message text, of a subagent run too", () => {
    const store = new SessionStore(dir());
    store.upsert(parseClaudeSession(claudeFixture, "mac")!);
    const child = parseClaudeSession(line({ ...base, agentId: "abc123def", isSidechain: true, type: "user", timestamp: "2026-11-01T10:00:02Z", uuid: "c1", message: { role: "user", content: "inspect the zebra-crossing" } }), "mac", true)!;
    store.upsert(child);
    expect(store.list({ q: "look" }).map((r) => r.id)).toEqual(["claude-code:mac:s1"]);
    expect(store.list({ q: "zebra cross" }).map((r) => r.id)).toEqual(["claude-code:mac:s1"]);
    expect(store.list({ q: "giraffe" })).toHaveLength(0);
    expect(store.list({ q: '"*' })).toHaveLength(0);
    store.upsert({ ...parseClaudeSession(claudeFixture, "mac")!, messages: [] });
    expect(store.list({ q: "looking" })).toHaveLength(0);
    store.close();
  });

  test("a sessions.db from before accounts opens, keeps its rows and becomes searchable", () => {
    const data = dir();
    const old = new Database(join(data, "sessions.db"), { create: true });
    old.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, tool TEXT NOT NULL, machine TEXT NOT NULL, native_id TEXT NOT NULL, directory TEXT, branch TEXT, title TEXT, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, cost_usd REAL, models TEXT NOT NULL)");
    old.run("CREATE TABLE messages (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, reasoning TEXT, tool_calls TEXT NOT NULL, model TEXT, provider TEXT, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, tokens_reasoning INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL, latency_ms INTEGER, at INTEGER NOT NULL, PRIMARY KEY (session_id, seq)) WITHOUT ROWID");
    old.run("INSERT INTO sessions VALUES ('claude-code:mac:old','claude-code','mac','old','/work/app','main','old one',1,2,NULL,'[]')");
    old.run("INSERT INTO messages VALUES ('claude-code:mac:old',0,'user','migrate the walrus',NULL,'[]',NULL,NULL,0,0,0,0,0,NULL,NULL,1)");
    old.run("PRAGMA user_version = 1");
    old.close();
    for (const _ of [0, 1]) {
      const store = new SessionStore(data);
      expect(store.list({ q: "walrus" }).map((r) => [r.id, r.account, r.repo])).toEqual([["claude-code:mac:old", null, null]]);
      expect(store.hasContext("claude-code:mac:old")).toBe(false);
      store.close();
    }
  });
});
