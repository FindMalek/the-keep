import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { touchedFiles } from "./export";
import type { ParsedSession, Profile, SessionAccount } from "./types";

type Json = Record<string, any>;

const COMPANY_OWNERS = new Set(["jobflow-io"]);
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The account Claude Code is signed in with, from `.claude.json` (`CLAUDE_CONFIG_DIR` moves that file). */
export function readClaudeAccount(env: Record<string, string | undefined> = process.env): SessionAccount | null {
  const path = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(env.HOME ?? homedir(), ".claude.json");
  try {
    return claudeAccount((JSON.parse(readFileSync(path, "utf8")) as Json).oauthAccount);
  } catch {
    return null;
  }
}

export function claudeAccount(oauth: Json | null | undefined): SessionAccount | null {
  if (!oauth || typeof oauth !== "object") return null;
  return {
    provider: "anthropic",
    email: text(oauth.emailAddress),
    org: text(oauth.organizationName),
    orgId: text(oauth.organizationUuid),
    plan: text(oauth.seatTier) ?? text(oauth.organizationType) ?? text(oauth.billingType),
  };
}

export interface Mark {
  sessionId: string;
  account: SessionAccount | null;
  hostname: string;
  at: number;
  cwd: string | null;
  model: string | null;
  /** Git context while the checkout still exists: ticket worktrees are deleted after merge. */
  repo?: string | null;
  worktree?: string | null;
  root?: string | null;
}

const markPath = (dataDir: string, sessionId: string) => join(dataDir, "marks", `${sessionId}.json`);

/** Records the signed-in account for a session from a Claude Code SessionStart hook payload. The first mark of a session wins. */
export function writeMark(payload: string, dataDir: string, env: Record<string, string | undefined> = process.env): void {
  const hook = JSON.parse(payload) as Json;
  if (typeof hook.session_id !== "string" || !/^[\w-]{1,100}$/.test(hook.session_id)) return;
  const account = readClaudeAccount(env);
  // An unreadable .claude.json (mid-rewrite, signed out) must not lock the session to "no account": a later mark may succeed.
  if (!account) return;
  const cwd = text(hook.cwd);
  const mark: Mark = {
    sessionId: hook.session_id,
    account,
    hostname: hostname(),
    at: Date.now(),
    cwd,
    model: text(hook.model),
    ...gitContext(cwd),
  };
  mkdirSync(join(dataDir, "marks"), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(markPath(dataDir, mark.sessionId), JSON.stringify(mark), { flag: "wx", mode: 0o600 });
  } catch {
    // already marked: a resumed session keeps the account it started with
  }
}

export function readMark(dataDir: string, sessionId: string): Mark | null {
  try {
    return JSON.parse(readFileSync(markPath(dataDir, sessionId), "utf8")) as Mark;
  } catch {
    return null;
  }
}

/** `git@github.com:Owner/name.git` or `https://github.com/Owner/name` → `Owner/name`. */
export function parseRepo(remote: string): string | null {
  const match = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?\s*$/.exec(remote.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** A repo's owner decides: a work laptop also holds personal repos. The machine's profile only covers sessions outside any repo. */
export function profileOf(repo: string | null, fallback: Profile | null): Profile | null {
  if (!repo) return fallback;
  return COMPANY_OWNERS.has(repo.split("/")[0]!.toLowerCase()) ? "company" : "personal";
}

export interface GitContext {
  repo: string | null;
  worktree: string | null;
  root: string | null;
}

function git(dir: string, ...args: string[]): string | null {
  const run = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 5000 });
  return run.status === 0 ? run.stdout.trim() : null;
}

const NO_GIT: GitContext = { repo: null, worktree: null, root: null };

/** Remote, repo root and linked-worktree name of a directory; all null when it is gone or not a repo. */
export function gitContext(dir: string | null): GitContext {
  const paths = dir ? git(dir, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir")?.split("\n") : null;
  if (!dir || !paths || paths.length < 3) return NO_GIT;
  const [root, gitDir, commonDir] = paths as [string, string, string];
  const remote = git(dir, "remote", "get-url", "origin");
  return {
    repo: remote ? parseRepo(remote) : null,
    worktree: resolve(dir, gitDir) === resolve(dir, commonDir) ? null : basename(root),
    root,
  };
}

/** Paths the session's edit tools wrote, relative to `root` when inside it. */
export function changedFiles(parsed: ParsedSession, root: string | null): string[] {
  const files = [...touchedFiles(parsed.messages.flatMap((m) => m.toolCalls)).values()].filter((file) => file.edits > 0);
  const base = root ?? parsed.session.directory;
  return [
    ...new Set(
      files.map(({ path }) => {
        const inside = base && path.startsWith("/") ? relative(base, path) : path;
        return inside && !inside.startsWith("..") ? inside : path;
      }),
    ),
  ];
}

export interface MachineContext {
  dataDir: string;
  /** `~/.dotfiles-profile` on this machine. */
  profile: Profile | null;
  /** The account signed in now, used when a session has no mark. */
  claudeAccount: SessionAccount | null;
  git: (dir: string | null) => GitContext;
}

/**
 * Best guess for a directory that no longer exists, from the two worktree layouts in use:
 * `<repo>/.claude/worktrees/<name>` (nearest existing ancestor that is a checkout) and a sibling
 * `<parent>/<repo>-<ticket>` (the longest `-` prefix that names a checkout next to it).
 */
export function guessGitContext(dir: string | null, lookup: (dir: string) => GitContext = gitContext): GitContext {
  if (!dir || existsSync(dir)) return NO_GIT;
  for (let up = dirname(dir); up !== dirname(up); up = dirname(up)) {
    if (!existsSync(up)) continue;
    const found = lookup(up);
    if (found.repo) return { repo: found.repo, worktree: basename(dir), root: null };
    break;
  }
  const name = basename(dir);
  for (let cut = name.lastIndexOf("-"); cut > 0; cut = name.lastIndexOf("-", cut - 1)) {
    const sibling = join(dirname(dir), name.slice(0, cut));
    if (!existsSync(sibling)) continue;
    const found = lookup(sibling);
    if (found.repo) return { repo: found.repo, worktree: name, root: null };
  }
  return NO_GIT;
}

export function machineContext(dataDir: string, env: Record<string, string | undefined> = process.env): MachineContext {
  let profile: Profile | null = null;
  try {
    const value = readFileSync(join(env.HOME ?? homedir(), ".dotfiles-profile"), "utf8").trim();
    if (value === "company" || value === "personal") profile = value;
  } catch {
    // no profile file on this machine
  }
  const cache = new Map<string | null, GitContext>();
  return {
    dataDir,
    profile,
    claudeAccount: readClaudeAccount(env),
    git: (dir) => {
      if (!cache.has(dir)) {
        const live = gitContext(dir);
        cache.set(dir, live.repo || live.root ? live : guessGitContext(dir));
      }
      return cache.get(dir)!;
    },
  };
}

/** Adds what only the machine that ran the session knows: account, profile, repo, worktree, changed files and the source file. */
export function withContext(parsed: ParsedSession, context: MachineContext, rawPath: string | null): ParsedSession {
  const s = parsed.session;
  // A subagent run is marked under its conversation's session id.
  const mark = s.tool === "claude-code" ? readMark(context.dataDir, (s.parentId ?? s.id).split(":").slice(2).join(":")) : null;
  const live = context.git(s.directory);
  const { repo, worktree, root } = mark?.repo && !live.root ? { repo: mark.repo, worktree: mark.worktree ?? null, root: mark.root ?? null } : live;
  let account: SessionAccount | null;
  let accountInferred = false;
  if (s.tool === "claude-code") {
    account = mark?.account ?? context.claudeAccount;
    accountInferred = !mark?.account && account !== null;
  } else {
    const provider = parsed.messages.find((m) => m.provider)?.provider ?? null;
    account = provider ? { provider, email: null, org: null, orgId: null, plan: null } : null;
  }
  return {
    session: { ...s, account, accountInferred, profile: profileOf(repo, context.profile), repo, worktree, filesChanged: changedFiles(parsed, root), rawPath },
    messages: parsed.messages,
  };
}

export const parseExcludes = (value: string | undefined): string[] => (value ?? "").split(",").map((e) => e.trim()).filter(Boolean);

/** `KEEP_SESSIONS_EXCLUDE`: a session whose directory or repo contains one of these never leaves the machine. */
export function isExcluded({ directory, repo }: { directory: string | null; repo?: string | null }, excludes: string[]): boolean {
  return excludes.some((e) => directory?.includes(e) || repo?.includes(e));
}
