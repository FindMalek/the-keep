import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { AiUsageEntry, SessionListRow, UsageDay } from "../../shared/types";
import { DitherBars } from "../components/dither-bars";
import { FilterBar, Select } from "../components/filter-bar";
import { HeatMatrix } from "../components/heat";
import { PageHeader, Tabs } from "../components/page-header";
import { Empty, Panel } from "../components/panel";
import { SessionDetail } from "../components/session-detail";
import { StatTiles, type Tile } from "../components/stat-tiles";
import { cleanTitle, compact, percent, projectOf, usd } from "../lib/format";
import { navigate, setQuery, useSearch } from "../lib/router";
import { clock, dayLabel, since } from "../lib/time";
import { useFacets, useSessionList, type SessionQuery } from "../lib/use-sessions";

const RANGES = ["7d", "30d", "90d", "all"] as const;
type Range = (typeof RANGES)[number];
const DAY = 86_400_000;

/** Days the range covers, today included; "all" reaches back to the first day with usage. */
function spanOf(range: Range, usage: UsageDay[]): number {
  if (range !== "all") return { "7d": 7, "30d": 30, "90d": 90 }[range];
  const first = usage.reduce<string | null>((min, row) => (min === null || row.day < min ? row.day : min), null);
  if (!first) return 30;
  return Math.max(7, Math.round((dayStart(isoDay(Date.now())) - dayStart(first)) / DAY) + 1);
}

const tokensOf = (row: { tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number }) => row.tokensIn + row.tokensOut + row.cacheRead + row.cacheWrite;
const shortModel = (model: string) => model.replace(/^claude-/, "").replace(/^anthropic\//, "");

function isoDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).getTime();
}

/** The last `span` calendar days, oldest first. Stepped by date, not 24 h: a DST day is 23 or 25 hours. */
function lastDays(span: number, end = new Date()): string[] {
  return Array.from({ length: span }, (_, index) => isoDay(new Date(end.getFullYear(), end.getMonth(), end.getDate() - (span - 1 - index)).getTime()));
}

interface DayTotal {
  usd: number;
  tokens: number;
  sessions: number;
}

function byDay(usage: UsageDay[]): Map<string, DayTotal> {
  const days = new Map<string, DayTotal>();
  for (const row of usage) {
    const entry = days.get(row.day) ?? { usd: 0, tokens: 0, sessions: 0 };
    entry.usd += row.costUsd;
    entry.tokens += tokensOf(row);
    // A session can use several models in a day; the busiest model's count is the closest honest number.
    entry.sessions = Math.max(entry.sessions, row.sessions);
    days.set(row.day, entry);
  }
  return days;
}

function CostPanel({ usage, range, onDay }: { usage: UsageDay[]; range: Range; onDay: (day: string) => void }) {
  const days = byDay(usage);
  // A calendar of mostly empty squares says nothing; it appears once there are two weeks of history.
  const showCalendar = days.size >= 14 && range !== "7d";
  const span = spanOf(range, usage);
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  // Weeks run Monday to Sunday; the last column holds this week.
  const weekday = (today.getDay() + 6) % 7;
  const weeks = range === "30d" ? 5 : Math.max(13, Math.ceil(span / 7));
  // A year of weeks still fits the box: squares shrink once there are more than a quarter's worth.
  const cell = weeks > 13 ? 12 : 16;
  const firstMonday = todayStart - weekday * DAY - (weeks - 1) * 7 * DAY;
  const cellDay = (row: number, column: number) => firstMonday + (column * 7 + row) * DAY;
  const matrix = Array.from({ length: 7 }, (_, row) =>
    Array.from({ length: weeks }, (_, column) => {
      const start = cellDay(row, column);
      return start > todayStart ? null : (days.get(isoDay(start))?.usd ?? 0);
    }),
  );
  const months = Array.from({ length: weeks }, (_, column) => {
    const start = new Date(cellDay(0, column));
    const previous = new Date(cellDay(0, column - 1));
    // The first column's month only when it has room before the next month starts.
    const label = start.toLocaleDateString([], { month: "short" }).toLowerCase();
    if (column === 0) return new Date(cellDay(0, 2)).getMonth() === start.getMonth() ? label : "";
    return start.getMonth() !== previous.getMonth() ? label : "";
  });
  const series = Array.from({ length: span }, (_, index) => todayStart - (span - 1 - index) * DAY);

  return (
    <Panel id="cost" title="cost per day" span={8} meta={`${showCalendar ? `${weeks} weeks · ` : ""}pick a day to list its sessions`}>
      {showCalendar && (
      <HeatMatrix
        matrix={matrix}
        rowLabels={["mon", "", "wed", "", "fri", "", "sun"]}
        columnLabels={months}
        cell={cell}
        gap={cell > 12 ? 4 : 3}
        format={usd}
        tip={(row, column) => {
          const start = cellDay(row, column);
          const total = days.get(isoDay(start));
          const label = new Date(start).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }).toLowerCase();
          return total ? `${label} · ${usd(total.usd)} · ${compact(total.tokens)} tokens · ${total.sessions}+ sessions` : `${label} · nothing`;
        }}
        onPick={(row, column) => onDay(isoDay(cellDay(row, column)))}
        label={`cost per day, last ${weeks} weeks`}
      />
      )}
      <DitherBars
        values={series.map((start) => days.get(isoDay(start))?.usd ?? 0)}
        height={showCalendar ? 48 : 72}
        format={usd}
        label={`cost per day, last ${span} days`}
        labels={series.map((start) => new Date(start).toLocaleDateString([], { day: "numeric", month: "short" }).toLowerCase())}
        onPick={(index) => onDay(isoDay(series[index] ?? todayStart))}
      />
      {!showCalendar && (
        <table className="table table-compact">
          <colgroup>
            <col />
            <col style={{ width: "9ch" }} />
            <col style={{ width: "9ch" }} />
            <col style={{ width: "10ch" }} />
          </colgroup>
          <thead>
            <tr>
              <th>recent days</th>
              <th className="right">tokens</th>
              <th className="right">sessions</th>
              <th className="right">cost</th>
            </tr>
          </thead>
          <tbody>
            {[...days]
              .sort((a, b) => b[0].localeCompare(a[0]))
              .slice(0, 5)
              .map(([day, total]) => (
                <tr key={day} className="row-click" onClick={() => onDay(day)}>
                  <td>{new Date(dayStart(day)).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }).toLowerCase()}</td>
                  <td className="num right muted">{compact(total.tokens)}</td>
                  <td className="num right muted">{total.sessions}+</td>
                  <td className="num right">{usd(total.usd)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

function ModelsPanel({ usage, range, onModel }: { usage: UsageDay[]; range: Range; onModel: (model: string) => void }) {
  const models = new Map<string, { tokensIn: number; tokensOut: number; cache: number; usd: number; unpriced: number }>();
  for (const row of usage) {
    const entry = models.get(row.model) ?? { tokensIn: 0, tokensOut: 0, cache: 0, usd: 0, unpriced: 0 };
    entry.tokensIn += row.tokensIn;
    entry.tokensOut += row.tokensOut;
    entry.cache += row.cacheRead + row.cacheWrite;
    entry.usd += row.costUsd;
    entry.unpriced += row.unpriced;
    models.set(row.model, entry);
  }
  const rows = [...models].sort((a, b) => b[1].usd - a[1].usd);
  const unpriced = rows.filter(([, entry]) => entry.unpriced > 0);
  return (
    <Panel id="models" title="by model" span={4} meta={`${range === "all" ? "all time" : range} · in · out · cache · cost`}>
      {rows.length === 0 ? (
        <Empty>no usage in this range</Empty>
      ) : (
        <table className="table table-compact">
          <colgroup>
            <col />
            <col style={{ width: "7ch" }} />
            <col style={{ width: "7ch" }} />
            <col style={{ width: "7ch" }} />
            <col style={{ width: "9ch" }} />
          </colgroup>
          <thead>
            <tr>
              <th>model</th>
              <th className="right">in</th>
              <th className="right">out</th>
              <th className="right">cache</th>
              <th className="right">cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([model, entry]) => (
              <tr key={model} className="row-click" onClick={() => onModel(model)} title={`show ${model} sessions`}>
                <td className="ellipsis">{shortModel(model)}</td>
                <td className="num right muted">{compact(entry.tokensIn)}</td>
                <td className="num right muted">{compact(entry.tokensOut)}</td>
                <td className="num right muted">{compact(entry.cache)}</td>
                <td className="num right">{entry.unpriced ? <span className="level-warn">—</span> : usd(entry.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="small muted box-foot">
        {unpriced.length ? (
          <span className="level-warn">{unpriced.length} unpriced: add it to prices.json in the data dir</span>
        ) : (
          "computed from token counts × stored prices; cache read and write included"
        )}
      </p>
    </Panel>
  );
}

interface Share {
  tokens: number;
  usd: number;
  /** messages with tokens but no price: the cost shown is a floor, not the total */
  unpriced: number;
}

function sharesBy(usage: UsageDay[], keyOf: (row: UsageDay) => string | null): [string | null, Share][] {
  const shares = new Map<string | null, Share>();
  for (const row of usage) {
    const entry = shares.get(keyOf(row)) ?? { tokens: 0, usd: 0, unpriced: 0 };
    entry.tokens += tokensOf(row);
    entry.usd += row.costUsd;
    entry.unpriced += row.unpriced;
    shares.set(keyOf(row), entry);
  }
  return [...shares].sort((a, b) => b[1].usd - a[1].usd || b[1].tokens - a[1].tokens);
}

function ShareTable({ head, rows, onPick }: { head: string; rows: [string | null, Share][]; onPick: (value: string) => void }) {
  return (
    <table className="table table-compact">
      <colgroup>
        <col />
        <col style={{ width: "8ch" }} />
        <col style={{ width: "9ch" }} />
      </colgroup>
      <thead>
        <tr>
          <th>{head}</th>
          <th className="right">tokens</th>
          <th className="right">cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, share]) => (
          <tr key={name ?? ""} className={name ? "row-click" : undefined} onClick={name ? () => onPick(name) : undefined}>
            <td className={`ellipsis${name ? "" : " muted"}`}>
              {name ? (
                <button type="button" className="cell-button ellipsis" onClick={(event) => (event.stopPropagation(), onPick(name))} title={`show ${name} sessions`}>
                  {name}
                </button>
              ) : (
                <span title="recorded before accounts were tracked">not recorded</span>
              )}
            </td>
            <td className="num right muted">{compact(share.tokens)}</td>
            <td className="num right">
              {share.unpriced ? (
                <span className="level-warn" title={`${share.unpriced} messages have no price, so this is a floor`}>≥{usd(share.usd)}</span>
              ) : (
                usd(share.usd)
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AccountsPanel({ usage, range, onAccount, onProfile }: { usage: UsageDay[]; range: Range; onAccount: (account: string) => void; onProfile: (profile: string) => void }) {
  return (
    <Panel id="accounts" title="by account" span={4} meta={`${range === "all" ? "all time" : range} · tokens · cost`}>
      {usage.length === 0 ? (
        <Empty>no usage in this range</Empty>
      ) : (
        <>
          <ShareTable head="account" rows={sharesBy(usage, (row) => row.account)} onPick={onAccount} />
          <ShareTable head="profile" rows={sharesBy(usage, (row) => row.profile)} onPick={onProfile} />
        </>
      )}
      <p className="small muted box-foot">subscription sessions are priced as the same tokens would cost on the API</p>
    </Panel>
  );
}

const TREND_BY = ["model", "account"] as const;
const TREND_METRIC = ["cost", "tokens"] as const;
const TREND_ROWS = 6;

function TrendPanel({ usage, span }: { usage: UsageDay[]; span: number }) {
  const [by, setBy] = useState<(typeof TREND_BY)[number]>("model");
  const [metric, setMetric] = useState<(typeof TREND_METRIC)[number]>("cost");
  const days = lastDays(span);
  const first = days[0] ?? "";
  const format = metric === "cost" ? usd : compact;
  const groups = new Map<string, { total: number; days: Map<string, number> }>();
  for (const row of usage) {
    if (row.day < first) continue;
    const name = by === "model" ? shortModel(row.model) : (row.account ?? "not recorded");
    const value = metric === "cost" ? row.costUsd : tokensOf(row);
    const group = groups.get(name) ?? { total: 0, days: new Map<string, number>() };
    group.total += value;
    group.days.set(row.day, (group.days.get(row.day) ?? 0) + value);
    groups.set(name, group);
  }
  const rows = [...groups].sort((a, b) => b[1].total - a[1].total).slice(0, TREND_ROWS);
  // One scale for every row, so a tall bar means the same amount in each.
  const max = Math.max(0, ...rows.flatMap(([, group]) => [...group.days.values()]));
  const labels = days.map((day) => new Date(dayStart(day)).toLocaleDateString([], { day: "numeric", month: "short" }).toLowerCase());
  const tabs: ReactNode = (
    <>
      <Tabs options={TREND_BY} value={by} onChange={setBy} label="group by" />
      <Tabs options={TREND_METRIC} value={metric} onChange={setMetric} label="measure" />
    </>
  );
  return (
    <Panel id="trend" title="per day" span={8} meta={`${metric} by ${by} · last ${span} days${groups.size > rows.length ? ` · top ${rows.length} of ${groups.size}` : ""}`} actions={tabs}>
      {rows.length === 0 ? (
        <Empty>no usage in this range</Empty>
      ) : (
        <ul className="trend">
          {rows.map(([name, group], index) => (
            <li key={name} className="trend-row">
              <span className="ellipsis" title={name}>
                {name}
              </span>
              <span className="num right muted">{format(group.total)}</span>
              <DitherBars
                values={days.map((day) => group.days.get(day) ?? 0)}
                max={max || undefined}
                height={24}
                format={format}
                labels={labels}
                axis={index === rows.length - 1}
                label={`${metric} per day for ${name}`}
              />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function SessionRow({ row }: { row: SessionListRow }) {
  const tokens = tokensOf(row);
  const differs = row.costUsd !== null && row.reportedUsd !== null && row.reportedUsd > 0 && Math.abs(row.costUsd - row.reportedUsd) / row.reportedUsd > 0.05;
  return (
    <li className="session row-target">
      <span className="session-when">{clock(row.startedAt)}</span>
      <a className="session-title ellipsis" href={`/sessions?s=${encodeURIComponent(row.id)}`} onClick={navigate}>
        {row.agentRun && <span className="session-chip is-lead" title="a subagent run whose conversation isn't stored">run</span>}
        {cleanTitle(row.title) || row.id.split(":").at(-1)}
        {row.subagents > 0 && (
          <span className="session-chip" title={`${row.subagents} subagent runs, included in tokens and cost`}>
            +{row.subagents} {row.subagents === 1 ? "subagent" : "subagents"}
          </span>
        )}
      </a>
      <span className="session-project ellipsis muted" title={[row.repo, row.directory, row.profile].filter(Boolean).join(" · ") || undefined}>
        {row.repo?.split("/").at(-1) ?? projectOf(row.directory)}
        {row.branch && ` · ${row.branch}`}
      </span>
      <span
        className="session-tool ellipsis muted"
        title={[row.machine, row.account, row.plan, row.profile, row.accountInferred ? "account not recorded at start: the one signed in when it was read" : null].filter(Boolean).join(" · ")}
      >
        {row.tool.replace("claude-code", "claude")}
        {row.account && ` · ${row.accountInferred ? "~" : ""}${row.account.split("@")[0]}`}
      </span>
      <span className="session-model ellipsis muted">{row.models.map(shortModel).join(", ") || "—"}</span>
      <span className="n-count">{compact(tokens)}</span>
      <span className="n-usd" title={row.costEstimated ? "estimate: tokens × list prices; the tool reported no cost" : row.reportedUsd !== null ? `tool reported ${usd(row.reportedUsd)}` : "tool reported no cost"}>
        {differs && <span className="muted">≠ </span>}
        {row.costEstimated && <span className="muted">~</span>}
        {row.costUsd === null ? <span className="muted">—</span> : usd(row.costUsd)}
      </span>
    </li>
  );
}

function limitTiles(aiUsage: AiUsageEntry[]): Tile[] {
  return aiUsage.slice(0, 2).flatMap((entry) => [
    { key: `${entry.tool}-5h`, label: `${entry.tool} 5h`, value: entry.fiveHourPct === null ? "—" : `${Math.round(entry.fiveHourPct)}%`, sub: entry.machine, ratio: (entry.fiveHourPct ?? 0) / 100, target: "list" },
    { key: `${entry.tool}-wk`, label: `${entry.tool} week`, value: entry.weeklyPct === null ? "—" : `${Math.round(entry.weeklyPct)}%`, sub: entry.machine, ratio: (entry.weeklyPct ?? 0) / 100, target: "list" },
  ]);
}

export function SessionsPage({ aiUsage }: { aiUsage: AiUsageEntry[] }) {
  const search = useSearch();
  const selected = search.get("s");
  const range: Range = (RANGES as readonly string[]).includes(search.get("range") ?? "") ? (search.get("range") as Range) : "30d";
  const query: SessionQuery = {
    tool: search.get("tool") ?? "",
    machine: search.get("machine") ?? "",
    project: search.get("project") ?? "",
    model: search.get("model") ?? "",
    account: search.get("account") ?? "",
    profile: search.get("profile") ?? "",
    repo: search.get("repo") ?? "",
    q: search.get("q") ?? "",
    from: search.get("from") ? Number(search.get("from")) : null,
    to: search.get("to") ? Number(search.get("to")) : null,
  };
  const [text, setText] = useState(query.q);
  // The list follows the range unless a day is picked; "all" lists everything.
  const rangeFrom = range === "all" ? null : dayStart(isoDay(Date.now() - (spanOf(range, []) - 1) * DAY));
  const list = useSessionList({ ...query, from: query.from ?? rangeFrom });
  const facets = useFacets();
  const more = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = setTimeout(() => text !== query.q && setQuery({ q: text }), 300);
    return () => clearTimeout(id);
  }, [text, query.q]);

  useEffect(() => {
    const node = more.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && list.more(), { rootMargin: "400px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [list.more, list.rows.length]);

  if (selected) return <SessionDetail id={selected} />;

  const usage = list.usage ?? [];
  const span = spanOf(range, usage);
  const cutoff = isoDay(Date.now() - (span - 1) * DAY);
  const inRange = usage.filter((row) => row.day >= cutoff);
  const cost = inRange.reduce((sum, row) => sum + row.costUsd, 0);
  const tokens = inRange.reduce((sum, row) => sum + tokensOf(row), 0);
  const prompt = inRange.reduce((sum, row) => sum + row.tokensIn + row.cacheRead + row.cacheWrite, 0);
  const cacheHit = prompt ? inRange.reduce((sum, row) => sum + row.cacheRead, 0) / prompt : 0;
  const today = byDay(usage).get(isoDay(Date.now()));
  // Divide by days that actually have sessions: a 30-day average over 2 days of history would be fiction.
  const activeDays = new Set(inRange.map((row) => row.day)).size;
  const perDay = activeDays ? cost / activeDays : 0;

  const tiles: Tile[] = [
    { key: "cost", label: range === "all" ? "cost all time" : `cost ${range}`, value: usd(cost), sub: `${usd(perDay)}/day · ${activeDays} active`, series: [...byDay(inRange).values()].map((day) => day.usd), target: "cost" },
    { key: "today", label: "today", value: usd(today?.usd ?? 0), sub: `${compact(today?.tokens ?? 0)} tokens`, target: "list" },
    { key: "tokens", label: range === "all" ? "tokens all time" : `tokens ${range}`, value: compact(tokens), sub: "in + out + cache", target: "models" },
    { key: "cache", label: "cache hit", value: percent(cacheHit), sub: "of prompt tokens", ratio: cacheHit, thresholds: { warn: 2, crit: 2 }, target: "models" },
    ...limitTiles(aiUsage),
  ];

  const option = (values: string[] | undefined, all: string) => [{ value: "", label: all }, ...(values ?? []).map((value) => ({ value, label: value }))];
  const dayFilter = query.from && query.to && query.to - query.from <= DAY + 3600_000 ? new Date(query.from).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }).toLowerCase() : null;

  return (
    <>
      <PageHeader title="sessions" meta={`${list.total.toLocaleString()} conversations ${query.q || query.tool || query.model || query.project || query.machine || query.account || query.profile || query.repo || query.from ? "match" : range === "all" ? "logged" : `in ${range}`} · prices from models.dev${list.pricesUpdatedAt ? `, ${since(list.pricesUpdatedAt)}` : ""}`}>
        <Tabs options={RANGES} value={range} onChange={(next) => setQuery({ range: next === "30d" ? null : next })} label="range" />
      </PageHeader>
      <div className="grid">
        <StatTiles tiles={tiles} label="ai usage" />
        <CostPanel usage={usage} range={range} onDay={(day) => setQuery({ from: dayStart(day), to: dayStart(day) + DAY })} />
        <ModelsPanel usage={inRange} range={range} onModel={(model) => setQuery({ model })} />
        <TrendPanel usage={usage} span={span} />
        <AccountsPanel usage={inRange} range={range} onAccount={(account) => setQuery({ account })} onProfile={(profile) => setQuery({ profile })} />
        <Panel id="list" title="sessions" meta={`${list.rows.length} of ${list.total}`} flush>
          <div className="box-pad">
            <FilterBar query={text} onQuery={setText} placeholder="search messages, titles, repos, branches" className="session-filters">
              {dayFilter && (
                <button type="button" className="filter-chip" aria-pressed="true" onClick={() => setQuery({ from: null, to: null })}>
                  {dayFilter} ×
                </button>
              )}
              <Select label="tool" value={query.tool} onChange={(value) => setQuery({ tool: value })} options={option(facets?.tools, "all")} />
              <Select label="machine" value={query.machine} onChange={(value) => setQuery({ machine: value })} options={option(facets?.machines, "all")} />
              <Select label="project" value={query.project} onChange={(value) => setQuery({ project: value })} options={option(facets?.projects, "all")} />
              <Select label="repo" value={query.repo} onChange={(value) => setQuery({ repo: value })} options={option(facets?.repos, "all")} />
              <Select label="model" value={query.model} onChange={(value) => setQuery({ model: value })} options={option(facets?.models, "all")} />
              <Select label="account" value={query.account} onChange={(value) => setQuery({ account: value })} options={option(facets?.accounts, "all")} />
              <Select label="profile" value={query.profile} onChange={(value) => setQuery({ profile: value })} options={option(facets?.profiles, "all")} />
            </FilterBar>
          </div>
          {list.rows.length === 0 ? (
            <div className="box-pad">
              <Empty>{list.loading ? "loading…" : "no sessions match"}</Empty>
            </div>
          ) : (
            <ul className="sessions">
              <li className="session session-head" aria-hidden="true">
                <span>time</span>
                <span>session</span>
                <span>repo · branch</span>
                <span>tool · account</span>
                <span>model</span>
                <span className="right">tokens</span>
                <span className="right">cost</span>
              </li>
              {list.rows.map((row, index) => {
                const previous = list.rows[index - 1];
                const newDay = !previous || dayLabel(previous.startedAt) !== dayLabel(row.startedAt);
                return (
                  <Fragment key={row.id}>
                    {newDay && <li className="event-day session-day">{dayLabel(row.startedAt)}</li>}
                    <SessionRow row={row} />
                  </Fragment>
                );
              })}
            </ul>
          )}
          <div ref={more} className="log-more small muted">
            {list.rows.length < list.total ? (list.loading ? "loading more…" : "scroll for more") : list.rows.length ? "that's all" : ""} · cost is computed from tokens × stored prices; ~ marks an estimate
            for a session whose tool reported no cost, ≠ one where the tool reported a different amount (hover the cost to see it)
          </div>
        </Panel>
      </div>
    </>
  );
}
