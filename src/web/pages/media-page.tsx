import type { MusicStats, QueueItem, ReadingStats, Snapshot, VideoStats } from "../../shared/types";
import { Chip } from "../components/chip";
import { Meter } from "../components/meter";
import { PageHeader } from "../components/page-header";
import { BoxFoot, Empty, Link, Panel, Subhead } from "../components/panel";
import { bytes, percent, rate } from "../lib/format";
import { levelClass, type Thresholds } from "../lib/level";
import { clock, dayLabel, since, until } from "../lib/time";

const count = (value: number): string => value.toLocaleString("en-US");

function albumHref(link: string | null, id: string | undefined): string | null {
  return link && id ? `${link}/app/#/album/${id}/show` : null;
}

/** Media fills the data disk: orange under 20% free, red under 10%. */
const MEDIA_DISK: Thresholds = { warn: 0.8, crit: 0.9 };
/** Progress bars are not pressure: never orange or red. */
const PROGRESS: Thresholds = { warn: 2, crit: 2 };

function NowPlaying({ music, video, link }: { music: MusicStats; video: VideoStats["jellyfin"] | undefined; link: string | null }) {
  const watching = video?.playing ?? [];
  const meta = [music.nowPlaying.length && `${music.nowPlaying.length} listening`, watching.length && `${watching.length} watching`].filter(Boolean).join(" · ");
  return (
    <Panel id="playing" title="now playing" span={12} meta={meta || "navidrome · jellyfin"} href={link ?? undefined}>
      {watching.length > 0 && (
        <ul className="list">
          {watching.map((entry) => (
            <li className="watching" key={`${entry.user}-${entry.client}`}>
              <span className="line">
                <span className="ellipsis">
                  <Chip tone="solid">{entry.paused ? "paused" : "live"}</Chip> {entry.title}
                  {entry.subtitle && <span className="muted"> · {entry.subtitle}</span>}
                </span>
                <span className="muted small">
                  {entry.user} · {entry.client} · {entry.transcode ? "transcoding" : "direct play"}
                </span>
              </span>
              <span className="queue-progress">
                <Meter value={entry.progress} thresholds={PROGRESS} label={`${entry.title} progress`} />
                <span className="n-pct">{percent(entry.progress)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {music.nowPlaying.length === 0 ? (
        watching.length > 0 ? null : (
        <p className="muted">
          nothing playing{music.lastImport ? ` · last import ${since(Date.parse(music.lastImport.at))}` : ""}
          {link && (
            <>
              {" · "}
              <Link href={link}>open navidrome</Link>
            </>
          )}
        </p>
        )
      ) : (
        <ul className="list">
          {music.nowPlaying.map((entry) => (
            <li className="line" key={`${entry.user}-${entry.title}`}>
              <span className="ellipsis">
                <Chip tone="solid">live</Chip> {entry.title} <span className="muted">· {entry.artist} · {entry.album}</span>
              </span>
              <span className="muted small">
                {entry.user} · {entry.player}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function AlbumList({ albums, link, aside }: { albums: { id?: string; album: string; artist: string }[]; link: string | null; aside: (index: number) => string }) {
  return (
    <ul className="albums">
      {albums.map((album, index) => {
        const href = albumHref(link, album.id);
        const body = (
          <>
            <span className="album-title ellipsis">{album.album}</span>
            <span className="album-artist ellipsis">{album.artist}</span>
            <span className="album-aside">{aside(index)}</span>
          </>
        );
        return (
          <li key={`${album.artist}-${album.album}`}>
            {href ? (
              <a className="album row-link" href={href} target="_blank" rel="noreferrer">
                {body}
              </a>
            ) : (
              <span className="album">{body}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Library({ music, link, span }: { music: MusicStats; link: string | null; span: 8 | 12 }) {
  const imported = music.lastImport;
  return (
    <Panel id="library" title="library" span={span} meta="navidrome" href={link ?? undefined}>
      {!music.reachable ? (
        <Empty>navidrome not reachable</Empty>
      ) : (
        <>
          <dl className="figures">
            <div>
              <dt>tracks</dt>
              <dd>{count(music.songs)}</dd>
            </div>
            <div>
              <dt>albums</dt>
              <dd>{count(music.albums)}</dd>
            </div>
            <div>
              <dt>artists</dt>
              <dd>{count(music.artists)}</dd>
            </div>
          </dl>
          <Subhead>recently added</Subhead>
          <AlbumList albums={music.recentlyAdded} link={link} aside={(index) => String(music.recentlyAdded[index]?.year ?? "")} />
          <Subhead>most played</Subhead>
          {music.frequent && music.frequent.length > 0 ? (
            <AlbumList albums={music.frequent} link={link} aside={(index) => `${music.frequent?.[index]?.plays ?? 0} plays`} />
          ) : (
            <p className="small muted">{music.frequent ? "no play counts yet: navidrome records them as you listen" : "not collected by this server version yet"}</p>
          )}
          <BoxFoot>
            {imported ? (
              <>
                last import {since(Date.parse(imported.at))}: {imported.imported} tracks
                {imported.leftInInbox > 0 && <span className="level-warn"> · {imported.leftInInbox} left in inbox</span>}
              </>
            ) : (
              "the inbox is checked every 11 min"
            )}
          </BoxFoot>
        </>
      )}
    </Panel>
  );
}

function jellyfinHref(link: string | null, id: string): string | null {
  return link ? `${link}/web/#/details?id=${id}` : null;
}

function Rows({ rows }: { rows: { key: string; title: string; detail: string; aside: string; href?: string | null }[] }) {
  return (
    <ul className="albums">
      {rows.map((row) => {
        const body = (
          <>
            <span className="album-title ellipsis">{row.title}</span>
            <span className="album-artist ellipsis">{row.detail}</span>
            <span className="album-aside">{row.aside}</span>
          </>
        );
        return (
          <li key={row.key}>
            {row.href ? (
              <a className="album row-link" href={row.href} target="_blank" rel="noreferrer">
                {body}
              </a>
            ) : (
              <span className="album">{body}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const airs = (iso: string): string => {
  const at = Date.parse(iso);
  const day = new Date(at).toDateString() === new Date(Date.now() + 86_400_000).toDateString() ? "tomorrow" : dayLabel(at);
  return `${day} ${clock(at)}`;
};

function TvAndFilms({ video, links }: { video: VideoStats; links: Snapshot["links"] }) {
  const { jellyfin, sonarr, radarr } = video;
  const jellyfinLink = links.jellyfin ?? null;
  return (
    <Panel id="video" title="tv & films" span={8} meta="jellyfin · sonarr · radarr" href={jellyfinLink ?? undefined}>
      {!jellyfin.reachable ? (
        <Empty>jellyfin not reachable</Empty>
      ) : (
        <>
          <dl className="figures">
            <div>
              <dt>films</dt>
              <dd>{count(jellyfin.movies)}</dd>
            </div>
            <div>
              <dt>series</dt>
              <dd>{count(jellyfin.series)}</dd>
            </div>
            <div>
              <dt>episodes</dt>
              <dd>{count(jellyfin.episodes)}</dd>
            </div>
          </dl>
          <Subhead>recently added</Subhead>
          {jellyfin.recentlyAdded.length === 0 ? (
            <p className="small muted">nothing in the library yet</p>
          ) : (
            <Rows
              rows={jellyfin.recentlyAdded.map((item) => ({
                key: item.id, title: item.title, detail: item.subtitle, aside: item.addedAt ? since(Date.parse(item.addedAt)) : "", href: jellyfinHref(jellyfinLink, item.id),
              }))}
            />
          )}
        </>
      )}
      <Subhead aside={links.sonarr ? <Link href={links.sonarr}>sonarr</Link> : "next 7 days"}>coming up</Subhead>
      {!sonarr.reachable ? (
        <p className="small muted">sonarr not reachable</p>
      ) : sonarr.upcoming.length === 0 ? (
        <p className="small muted">no episodes in the next 7 days</p>
      ) : (
        <Rows
          rows={sonarr.upcoming.map((entry) => ({
            key: `${entry.series}-${entry.episode}`, title: entry.series, detail: `${entry.episode} · ${entry.title}`, aside: entry.hasFile ? "ready" : airs(entry.airsAt),
          }))}
        />
      )}
      <Subhead aside={radarr.reachable ? `${count(radarr.onDisk)} of ${count(radarr.movies)} on disk` : undefined}>films</Subhead>
      {!radarr.reachable ? (
        <p className="small muted">radarr not reachable</p>
      ) : radarr.recentlyAdded.length === 0 ? (
        <p className="small muted">
          {radarr.movies ? `${count(radarr.movies)} wanted, none downloaded yet` : "no films added"}
          {links.radarr && (
            <>
              {" · "}
              <Link href={links.radarr}>open radarr</Link>
            </>
          )}
        </p>
      ) : (
        <Rows rows={radarr.recentlyAdded.map((movie) => ({ key: movie.title, title: movie.title, detail: movie.year ? String(movie.year) : "", aside: since(Date.parse(movie.addedAt)) }))} />
      )}
    </Panel>
  );
}

const QUEUE_ROWS = 8;

function QueueRow({ item }: { item: QueueItem }) {
  const eta = item.eta && item.eta > Date.now() ? until(item.eta) : null;
  return (
    <li className="queue-item">
      <span className="line">
        <span className="ellipsis">{item.title}</span>
        <span className="muted small">{eta ?? item.status}</span>
      </span>
      <span className="queue-progress">
        <Meter value={item.progress} thresholds={PROGRESS} label={`${item.title} downloaded`} />
        <span className="n-pct">{percent(item.progress)}</span>
      </span>
    </li>
  );
}

function Downloads({ video, link }: { video: VideoStats; link: string | null }) {
  const { torrents, disk } = video;
  const queue = [...video.sonarr.queue, ...video.radarr.queue].sort((a, b) => b.progress - a.progress);
  const used = disk && disk.total ? 1 - disk.free / disk.total : 0;
  return (
    <Panel
      id="downloads"
      title="downloads"
      span={4}
      meta={torrents.reachable ? `${torrents.downloading} downloading · ${torrents.seeding} seeding` : "qbittorrent"}
      href={link ?? undefined}
    >
      {!torrents.reachable ? (
        <Empty>qbittorrent not reachable</Empty>
      ) : (
        <dl className="figures">
          <div>
            <dt>down</dt>
            <dd>{rate(torrents.downBps)}</dd>
          </div>
          <div>
            <dt>up</dt>
            <dd>{rate(torrents.upBps)}</dd>
          </div>
          <div>
            <dt>errors</dt>
            <dd className={torrents.errored ? "level-crit" : undefined}>{torrents.errored}</dd>
          </div>
        </dl>
      )}
      <Subhead aside={queue.length ? String(queue.length) : undefined}>queue</Subhead>
      {queue.length === 0 ? (
        <p className="small muted">{video.sonarr.reachable || video.radarr.reachable ? "nothing downloading" : "sonarr and radarr not reachable"}</p>
      ) : (
        <ul className="list">
          {queue.slice(0, QUEUE_ROWS).map((item) => (
            <QueueRow key={item.title} item={item} />
          ))}
          {queue.length > QUEUE_ROWS && <li className="small muted">and {queue.length - QUEUE_ROWS} more</li>}
        </ul>
      )}
      {disk && (
        <BoxFoot>
          <span className="queue-progress">
            <Meter value={used} thresholds={MEDIA_DISK} label="media disk used" ticks />
            <span className={`n-pct ${levelClass(used, MEDIA_DISK)}`}>{percent(used)}</span>
          </span>
          <span className={levelClass(used, MEDIA_DISK)}>{bytes(disk.free)} free</span> of {bytes(disk.total)} on the media disk
        </BoxFoot>
      )}
    </Panel>
  );
}

function Reading({ reading, link }: { reading: ReadingStats; link: string | null }) {
  return (
    <Panel id="reading" title="reading" span={4} meta={`${count(reading.unread)} unread · ${reading.feeds} feeds`} href={link ?? undefined}>
      {!reading.reachable ? (
        <Empty>miniflux not reachable</Empty>
      ) : reading.latest.length === 0 ? (
        <Empty action={link ? <Link href={link}>{reading.feeds === 0 ? "add feeds in miniflux" : "open miniflux"}</Link> : undefined}>
          {reading.feeds === 0 ? "no feeds yet" : "all caught up"}
        </Empty>
      ) : (
        <ul className="articles">
          {reading.latest.map((entry) => (
            <li key={entry.url}>
              <a className="article row-link" href={entry.url} target="_blank" rel="noreferrer">
                <span className="article-title">{entry.title}</span>
                <span className="article-meta">
                  {entry.feed.toLowerCase()} · {since(Date.parse(entry.publishedAt))}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** What i watch, listen to and read: jellyfin and its downloaders, navidrome and miniflux. */
export function MediaPage({ snapshot }: { snapshot: Snapshot }) {
  const { music, reading } = snapshot.home;
  const { video } = snapshot;
  const hasReading = reading.reachable && (reading.feeds > 0 || reading.latest.length > 0);
  return (
    <>
      <PageHeader
        title="media"
        meta={`${video?.jellyfin.reachable ? `${count(video.jellyfin.episodes)} episodes · ` : ""}${count(music.songs)} tracks · ${count(reading.unread)} unread`}
      />
      <div className="grid">
        <NowPlaying music={music} video={video?.jellyfin} link={snapshot.links.navidrome} />
        {video && (
          <>
            <TvAndFilms video={video} links={snapshot.links} />
            <Downloads video={video} link={snapshot.links.qbittorrent ?? null} />
          </>
        )}
        <Library music={music} link={snapshot.links.navidrome} span={hasReading ? 8 : 12} />
        {hasReading && <Reading reading={reading} link={snapshot.links.miniflux} />}
      </div>
    </>
  );
}
