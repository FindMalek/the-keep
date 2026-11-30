import type { ParsedSession, SessionMessage, SessionModelUsage, ToolCall } from "./types";

type Json = Record<string, any>;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((b: Json) => b?.type === "text").map((b: Json) => String(b.text ?? "")).join("\n")
      : "";

/** Parses one omp session file (`~/.omp/agent/sessions/<project>/<time>_<id>.jsonl`). Reasoning tokens are inside `output`. */
export function parseOmpSession(jsonl: string, machine: string): ParsedSession | null {
  const messages: SessionMessage[] = [];
  const toolById = new Map<string, ToolCall>();
  const models = new Map<string, SessionModelUsage>();
  let head: Json | null = null;
  let title: string | null = null;
  let effort: string | null = null;
  let costUsd = 0;
  let lastResult = 0;
  let priced = false;

  for (const raw of jsonl.split("\n")) {
    if (!raw.trim()) continue;
    let l: Json;
    try {
      l = JSON.parse(raw);
    } catch {
      continue;
    }
    if (l.type === "session") head ??= l;
    else if (l.type === "title" && typeof l.title === "string" && l.title) title = l.title;
    else if (l.type === "thinking_level_change" && typeof l.thinkingLevel === "string") effort = l.thinkingLevel;
    if (l.type !== "message" || !l.message) continue;

    const m = l.message as Json;
    const at = num(m.timestamp) || Date.parse(l.timestamp ?? "") || 0;
    if (m.role === "toolResult") {
      const call = toolById.get(m.toolCallId);
      if (!call) continue;
      call.output = textOf(m.content);
      call.status = m.isError ? "error" : "completed";
      // A result landing after its call is new activity: endedAt must move or push never resends it.
      if (at) lastResult = Math.max(lastResult, at);
    } else if (m.role === "user") {
      const text = textOf(m.content);
      if (text.trim()) messages.push(blank("user", text, at));
    } else if (m.role === "assistant") {
      const msg = blank("assistant", "", at);
      const u = (m.usage ?? {}) as Json;
      msg.model = typeof m.model === "string" ? m.model : null;
      msg.provider = typeof m.provider === "string" ? m.provider : null;
      msg.tokensIn = num(u.input);
      msg.tokensOut = num(u.output);
      msg.tokensReasoning = num(u.reasoningTokens);
      msg.cacheRead = num(u.cacheRead);
      msg.cacheWrite = num(u.cacheWrite);
      msg.costUsd = typeof u.cost?.total === "number" ? u.cost.total : null;
      msg.latencyMs = typeof m.duration === "number" ? Math.round(m.duration) : null;
      for (const b of (Array.isArray(m.content) ? m.content : []) as Json[]) {
        if (b.type === "text") msg.text += (msg.text ? "\n" : "") + String(b.text ?? "");
        else if (b.type === "thinking" && b.thinking) msg.reasoning = (msg.reasoning ?? "") + String(b.thinking);
        else if (b.type === "toolCall") {
          const call: ToolCall = { name: String(b.name), input: b.arguments, output: null, status: "unknown" };
          msg.toolCalls.push(call);
          toolById.set(String(b.id), call);
        }
      }
      messages.push(msg);
      if (msg.costUsd !== null) (costUsd += msg.costUsd), (priced = true);
      if (msg.model) {
        const cur = models.get(msg.model) ?? { model: msg.model, tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costUsd: null };
        cur.tokensIn += msg.tokensIn;
        cur.tokensOut += msg.tokensOut;
        cur.cacheRead += msg.cacheRead;
        cur.cacheWrite += msg.cacheWrite;
        if (msg.costUsd !== null) cur.costUsd = (cur.costUsd ?? 0) + msg.costUsd;
        models.set(msg.model, cur);
      }
    }
  }
  if (!head || typeof head.id !== "string" || !messages.length) return null;

  const stamps = messages.map((m) => m.at).filter(Boolean);
  messages.forEach((m, i) => (m.seq = i));
  return {
    session: {
      id: `omp:${machine}:${head.id}`,
      nativeId: head.id,
      tool: "omp",
      machine,
      directory: typeof head.cwd === "string" ? head.cwd : null,
      branch: null,
      title,
      startedAt: Math.min(...stamps),
      endedAt: Math.max(...stamps, lastResult),
      costUsd: priced ? costUsd : null,
      models: [...models.values()],
      effort,
    },
    messages,
  };
}

function blank(role: SessionMessage["role"], text: string, at: number): SessionMessage {
  return {
    seq: 0, role, text, reasoning: null, toolCalls: [], model: null, provider: null,
    tokensIn: 0, tokensOut: 0, tokensReasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, latencyMs: null, at,
  };
}
