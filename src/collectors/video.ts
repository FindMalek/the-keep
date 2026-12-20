import type { QueueItem, VideoStats } from "../shared/types";
import { json, secrets, type Secrets } from "./home";

const JELLYFIN = "http://jellyfin:8096";
const SONARR = "http://sonarr:8989";
const RADARR = "http://radarr:7878";
const QBITTORRENT = "http://qbittorrent:8080";
const TICKS_PER_SECOND = 10_000_000;

const emptyJellyfin: VideoStats["jellyfin"] = { reachable: false, movies: 0, series: 0, episodes: 0, playing: [], recentlyAdded: [] };

const episodeCode = (season: number | undefined, episode: number | undefined): string =>
  `s${String(season ?? 0).padStart(2, "0")}e${String(episode ?? 0).padStart(2, "0")}`;

interface JellyfinItem {
  Id: string;
  Name: string;
  Type: string;
  SeriesName?: string;
  SeriesId?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ProductionYear?: number;
  RunTimeTicks?: number;
  DateCreated?: string;
}

async function jellyfin(env: Secrets): Promise<VideoStats["jellyfin"]> {
  if (!env.JELLYFIN_API_KEY) return emptyJellyfin;
  const auth = { Authorization: `MediaBrowser Token="${env.JELLYFIN_API_KEY}"` };
  try {
    const [{ body: counts }, { body: sessions }, { body: latest }] = await Promise.all([
      json<{ MovieCount: number; SeriesCount: number; EpisodeCount: number }>(`${JELLYFIN}/Items/Counts`, auth),
      json<{
        UserName?: string; Client: string; DeviceName: string;
        NowPlayingItem?: JellyfinItem; PlayState?: { PositionTicks?: number; IsPaused?: boolean; PlayMethod?: string };
      }[]>(`${JELLYFIN}/Sessions?activeWithinSeconds=960`, auth),
      json<{ Items: JellyfinItem[] }>(
        `${JELLYFIN}/Items?SortBy=DateCreated&SortOrder=Descending&IncludeItemTypes=Movie,Episode&Recursive=true&Limit=60&Fields=DateCreated`,
        auth,
      ),
    ]);

    // A fresh season lands as a dozen episodes at once: fold them into one row per series.
    const recentlyAdded: VideoStats["jellyfin"]["recentlyAdded"] = [];
    const seriesRows = new Map<string, { row: VideoStats["jellyfin"]["recentlyAdded"][number]; episodes: JellyfinItem[] }>();
    for (const item of latest.Items) {
      if (item.Type === "Episode" && item.SeriesId) {
        const known = seriesRows.get(item.SeriesId);
        if (known) {
          known.episodes.push(item);
          continue;
        }
        if (recentlyAdded.length >= 8) continue;
        const row = { id: item.SeriesId, title: item.SeriesName ?? item.Name, subtitle: "", addedAt: item.DateCreated ?? "" };
        seriesRows.set(item.SeriesId, { row, episodes: [item] });
        recentlyAdded.push(row);
      } else if (recentlyAdded.length < 8) {
        recentlyAdded.push({ id: item.Id, title: item.Name, subtitle: item.ProductionYear ? String(item.ProductionYear) : "movie", addedAt: item.DateCreated ?? "" });
      }
    }
    for (const { row, episodes } of seriesRows.values()) {
      const [first] = episodes;
      row.subtitle = episodes.length === 1 && first ? `${episodeCode(first.ParentIndexNumber, first.IndexNumber)} · ${first.Name}` : `${episodes.length} episodes`;
    }

    return {
      reachable: true,
      movies: counts.MovieCount,
      series: counts.SeriesCount,
      episodes: counts.EpisodeCount,
      playing: sessions
        .filter((session) => session.NowPlayingItem)
        .map((session) => {
          const item = session.NowPlayingItem as JellyfinItem;
          const episode = item.Type === "Episode";
          return {
            user: session.UserName ?? "",
            title: episode ? (item.SeriesName ?? item.Name) : item.Name,
            subtitle: episode ? `${episodeCode(item.ParentIndexNumber, item.IndexNumber)} · ${item.Name}` : item.ProductionYear ? String(item.ProductionYear) : null,
            client: `${session.Client} · ${session.DeviceName}`,
            progress: item.RunTimeTicks ? Math.min(1, (session.PlayState?.PositionTicks ?? 0) / item.RunTimeTicks) : 0,
            paused: session.PlayState?.IsPaused ?? false,
            transcode: session.PlayState?.PlayMethod === "Transcode",
          };
        }),
      recentlyAdded,
    };
  } catch {
    return emptyJellyfin;
  }
}

interface ArrQueueRecord {
  title: string;
  size: number;
  sizeleft: number;
  status: string;
  estimatedCompletionTime?: string;
}

function queueItem(record: ArrQueueRecord, title: string): QueueItem {
  return {
    title,
    progress: record.size ? Math.max(0, Math.min(1, 1 - record.sizeleft / record.size)) : 0,
    size: record.size,
    eta: record.estimatedCompletionTime ? Date.parse(record.estimatedCompletionTime) : null,
    status: record.status.toLowerCase(),
  };
}

const emptySonarr: VideoStats["sonarr"] = { reachable: false, upcoming: [], queue: [] };

async function sonarr(env: Secrets): Promise<{ stats: VideoStats["sonarr"]; disk: VideoStats["disk"] }> {
  if (!env.SONARR_API_KEY) return { stats: emptySonarr, disk: null };
  const auth = { "X-Api-Key": env.SONARR_API_KEY };
  const start = new Date();
  const end = new Date(start.getTime() + 7 * 86_400_000);
  try {
    const [{ body: calendar }, { body: queue }, { body: disks }] = await Promise.all([
      json<{ seasonNumber: number; episodeNumber: number; title: string; airDateUtc: string; hasFile: boolean; series?: { title: string } }[]>(
        `${SONARR}/api/v3/calendar?start=${start.toISOString()}&end=${end.toISOString()}&includeSeries=true`,
        auth,
      ),
      json<{ records: (ArrQueueRecord & { series?: { title: string }; episode?: { seasonNumber: number; episodeNumber: number } })[] }>(
        `${SONARR}/api/v3/queue?pageSize=50&includeSeries=true&includeEpisode=true`,
        auth,
      ),
      json<{ path: string; freeSpace: number; totalSpace: number }[]>(`${SONARR}/api/v3/diskspace`, auth),
    ]);
    const data = disks.find((disk) => disk.path === "/data") ?? disks.find((disk) => disk.path === "/");
    return {
      stats: {
        reachable: true,
        upcoming: calendar
          .map((entry) => ({
            series: entry.series?.title ?? "",
            episode: episodeCode(entry.seasonNumber, entry.episodeNumber),
            title: entry.title,
            airsAt: entry.airDateUtc,
            hasFile: entry.hasFile,
          }))
          .sort((a, b) => Date.parse(a.airsAt) - Date.parse(b.airsAt)),
        queue: queue.records.map((record) =>
          queueItem(record, record.series && record.episode ? `${record.series.title} ${episodeCode(record.episode.seasonNumber, record.episode.episodeNumber)}` : record.title),
        ),
      },
      disk: data ? { free: data.freeSpace, total: data.totalSpace } : null,
    };
  } catch {
    return { stats: emptySonarr, disk: null };
  }
}

const emptyRadarr: VideoStats["radarr"] = { reachable: false, movies: 0, onDisk: 0, queue: [], recentlyAdded: [] };

async function radarr(env: Secrets): Promise<VideoStats["radarr"]> {
  if (!env.RADARR_API_KEY) return emptyRadarr;
  const auth = { "X-Api-Key": env.RADARR_API_KEY };
  try {
    const [{ body: movies }, { body: queue }] = await Promise.all([
      json<{ title: string; year?: number; hasFile: boolean; movieFile?: { dateAdded: string } }[]>(`${RADARR}/api/v3/movie`, auth),
      json<{ records: (ArrQueueRecord & { movie?: { title: string; year?: number } })[] }>(`${RADARR}/api/v3/queue?pageSize=50&includeMovie=true`, auth),
    ]);
    const onDisk = movies.filter((movie) => movie.hasFile && movie.movieFile);
    return {
      reachable: true,
      movies: movies.length,
      onDisk: onDisk.length,
      queue: queue.records.map((record) => queueItem(record, record.movie ? `${record.movie.title}${record.movie.year ? ` (${record.movie.year})` : ""}` : record.title)),
      recentlyAdded: onDisk
        .map((movie) => ({ title: movie.title, year: movie.year ?? null, addedAt: movie.movieFile?.dateAdded ?? "" }))
        .sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt))
        .slice(0, 8),
    };
  } catch {
    return emptyRadarr;
  }
}

const emptyTorrents: VideoStats["torrents"] = { reachable: false, downloading: 0, seeding: 0, errored: 0, downBps: 0, upBps: 0 };
const DOWNLOADING = new Set(["downloading", "forcedDL", "metaDL", "forcedMetaDL", "stalledDL", "queuedDL", "checkingDL", "allocating"]);
const SEEDING = new Set(["uploading", "forcedUP", "stalledUP", "queuedUP", "checkingUP"]);
const ERRORED = new Set(["error", "missingFiles"]);

// qBittorrent's session cookie, kept between polls so each one isn't a new login.
let qbCookie = "";

async function qbLogin(env: Secrets): Promise<void> {
  const response = await fetch(`${QBITTORRENT}/api/v2/auth/login`, {
    method: "POST",
    headers: { Referer: QBITTORRENT },
    body: new URLSearchParams({ username: env.QBITTORRENT_USER ?? "", password: env.QBITTORRENT_PASS ?? "" }),
    signal: AbortSignal.timeout(6000),
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!response.ok || !cookie) throw new Error(`qbittorrent login: ${response.status}`);
  qbCookie = cookie;
}

async function torrents(env: Secrets): Promise<VideoStats["torrents"]> {
  if (!env.QBITTORRENT_USER) return emptyTorrents;
  const load = () =>
    Promise.all([
      json<{ dl_info_speed: number; up_info_speed: number }>(`${QBITTORRENT}/api/v2/transfer/info`, { Cookie: qbCookie }),
      json<{ state: string }[]>(`${QBITTORRENT}/api/v2/torrents/info`, { Cookie: qbCookie }),
    ]);
  try {
    if (!qbCookie) await qbLogin(env);
    // An expired session answers 403: log in again once.
    const [{ body: transfer }, { body: list }] = await load().catch(async () => {
      await qbLogin(env);
      return load();
    });
    return {
      reachable: true,
      downloading: list.filter((torrent) => DOWNLOADING.has(torrent.state)).length,
      seeding: list.filter((torrent) => SEEDING.has(torrent.state)).length,
      errored: list.filter((torrent) => ERRORED.has(torrent.state)).length,
      downBps: transfer.dl_info_speed,
      upBps: transfer.up_info_speed,
    };
  } catch {
    qbCookie = "";
    return emptyTorrents;
  }
}

export const emptyVideo: VideoStats = { jellyfin: emptyJellyfin, sonarr: emptySonarr, radarr: emptyRadarr, torrents: emptyTorrents, disk: null };

/** Jellyfin, Sonarr, Radarr and qBittorrent, each optional: keys come from `integrations.env`. */
export function createVideoCollector(dataDir: string): () => Promise<VideoStats> {
  return async () => {
    const env = await secrets(`${dataDir}/integrations.env`);
    const [jellyfinStats, sonarrResult, radarrStats, torrentStats] = await Promise.all([jellyfin(env), sonarr(env), radarr(env), torrents(env)]);
    return { jellyfin: jellyfinStats, sonarr: sonarrResult.stats, radarr: radarrStats, torrents: torrentStats, disk: sonarrResult.disk };
  };
}
