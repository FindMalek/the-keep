import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createVideoCollector } from "./video";

test("folds a series' new episodes into one row and logs in to qbittorrent again when the session expires", async () => {
  const dir = await mkdtemp(`${tmpdir()}/keep-video-`);
  await Bun.write(`${dir}/integrations.env`, "JELLYFIN_API_KEY=k\nQBITTORRENT_USER=admin\nQBITTORRENT_PASS=p\n");
  const previous = globalThis.fetch;
  let logins = 0;
  let expired = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/Items/Counts")) return Response.json({ MovieCount: 1, SeriesCount: 1, EpisodeCount: 2 });
    if (url.includes("/Sessions")) return Response.json([]);
    if (url.includes("/Items?"))
      return Response.json({
        Items: [
          { Id: "e2", Name: "Two", Type: "Episode", SeriesId: "s", SeriesName: "Show", ParentIndexNumber: 1, IndexNumber: 2, DateCreated: "2026-12-20T10:00:00Z" },
          { Id: "m", Name: "Film", Type: "Movie", ProductionYear: 2011, DateCreated: "2026-12-20T09:00:00Z" },
          { Id: "e1", Name: "One", Type: "Episode", SeriesId: "s", SeriesName: "Show", ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2026-12-20T08:00:00Z" },
        ],
      });
    if (url.endsWith("/auth/login")) {
      logins += 1;
      return new Response(null, { status: 204, headers: { "set-cookie": `SID=${logins}; path=/` } });
    }
    if (expired) {
      expired = false;
      return new Response(null, { status: 403 });
    }
    if (url.includes("/transfer/info")) return Response.json({ dl_info_speed: 100, up_info_speed: 5 });
    if (url.includes("/torrents/info")) return Response.json([{ state: "downloading" }, { state: "stalledUP" }, { state: "missingFiles" }]);
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const collect = createVideoCollector(dir);
    const first = await collect();
    expect(first.jellyfin.recentlyAdded).toEqual([
      { id: "s", title: "Show", subtitle: "2 episodes", addedAt: "2026-12-20T10:00:00Z" },
      { id: "m", title: "Film", subtitle: "2011", addedAt: "2026-12-20T09:00:00Z" },
    ]);
    expect(first.torrents).toMatchObject({ reachable: true, downloading: 1, seeding: 1, errored: 1, downBps: 100 });
    expired = true;
    expect((await collect()).torrents.reachable).toBe(true);
    expect(logins).toBe(2);
    expect(first.sonarr.reachable).toBe(false);
  } finally {
    globalThis.fetch = previous;
  }
});
