#!/usr/bin/env python3
"""Import a Stremio library into Sonarr.

Reads the library from the Stremio API (email/password or an auth key) or from
a JSON file (the "Export user data" file from Stremio settings, a raw
datastoreGet response, or a plain list of library items). Series go to Sonarr,
anime into the anime root folder with series type anime and the anime tag.
Movies are only listed in the report until there is a Radarr.

Dry run by default: only Sonarr lookups, nothing is added.

  sudo -n python3 stremio-import.py --email me@example.com          # dry run, prompts password
  sudo -n python3 stremio-import.py --file export.json              # dry run from a file
  sudo -n python3 stremio-import.py --file export.json --apply      # add, no searches
  sudo -n python3 stremio-import.py --file export.json --apply --search
"""
import argparse
import getpass
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

STREMIO_API = "https://api.strem.io/api/"
CINEMETA = "https://v3-cinemeta.strem.io/meta/{type}/{id}.json"
ANIME_LIST_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json"
COMPOSE_PROJECT = "compose-reboot-open-source-panel-9t9c35"
SONARR_CONFIG = "/srv/media-stack/sonarr/config.xml"
RADARR_CONFIG = "/srv/media-stack/radarr/config.xml"
MOVIE_ROOT = "/data/media/movies"
PROFILE_NAME = "720p"
ANIME_PROFILE_NAME = "Anime"
TV_ROOT = "/data/media/tv"
ANIME_ROOT = "/data/media/anime"
ANIME_TAG = "anime"
ANIME_PREFIXES = ("kitsu", "mal", "anilist", "anidb")
UA = "stremio-import/1.0"


def http_json(url, body=None, headers=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    h = {"User-Agent": UA, "Accept": "application/json"}
    if data is not None:
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


# ---------- Stremio ----------

def stremio_call(method, body):
    try:
        res = http_json(STREMIO_API + method, body)
    except urllib.error.HTTPError as e:
        sys.exit(f"stremio {method}: HTTP {e.code}")
    if not isinstance(res, dict) or res.get("error"):
        err = (res or {}).get("error") if isinstance(res, dict) else res
        msg = err.get("message") if isinstance(err, dict) else err
        sys.exit(f"stremio {method} failed: {msg}")
    return res["result"]


def stremio_login(email, password):
    # body shape of stremio-core AuthRequest::Login
    res = stremio_call("login", {"type": "Login", "email": email, "password": password, "facebook": False})
    return res["authKey"]


def stremio_library(auth_key):
    return stremio_call("datastoreGet", {"authKey": auth_key, "collection": "libraryItem", "ids": [], "all": True})


def find_items(data):
    """Return library items from any of the known file shapes."""
    if isinstance(data, list):
        # web export: {"__id": "tt..", "_id": <row id>, "d": {<library item>}}
        if data and all(isinstance(x, dict) and isinstance(x.get("d"), dict) for x in data):
            return [x["d"] for x in data]
        if all(isinstance(x, dict) and "_id" in x for x in data):
            return data
        out = []
        for x in data:
            out.extend(find_items(x))
        return out
    if isinstance(data, dict):
        if "_id" in data and ("type" in data or "state" in data or "removed" in data):
            return [data]
        for key in ("result", "library", "libraryItem", "libraryItems", "items"):
            if key in data:
                found = find_items(data[key])
                if found:
                    return found
        vals = list(data.values())
        if vals and all(isinstance(v, dict) and "_id" in v for v in vals):
            return vals
    return []


def dedupe_items(items):
    """Keep the newest copy per _id (the export can repeat items)."""
    best = {}
    for it in items:
        key = it.get("_id")
        if not key:
            continue
        prev = best.get(key)
        if prev is None or str(it.get("_mtime") or "") >= str(prev.get("_mtime") or ""):
            best[key] = it
    return list(best.values())


def last_watched(it):
    return str((it.get("state") or {}).get("lastWatched") or it.get("_mtime") or "")


def cinemeta_fill(it):
    """Fill name/type for export items that only carry ids."""
    sid = it["_id"]
    if not sid.startswith("tt"):
        return
    for typ in ([it["type"]] if it.get("type") in ("series", "movie") else ["series", "movie"]):
        try:
            meta = (http_json(CINEMETA.format(type=typ, id=sid), timeout=20) or {}).get("meta")
        except (urllib.error.URLError, ValueError, TimeoutError):
            meta = None
        if meta and meta.get("name"):
            it.setdefault("name", meta["name"])
            if not it.get("type"):
                it["type"] = typ
            it.setdefault("year", meta.get("releaseInfo") or meta.get("year"))
            return


# ---------- anime mapping ----------

class AnimeList:
    def __init__(self, cache_dir):
        self.by_prefix = {p: {} for p in ANIME_PREFIXES}
        self.imdb = set()
        path = os.path.join(cache_dir, "anime-list-full.json")
        if not os.path.exists(path) or time.time() - os.path.getmtime(path) > 7 * 86400:
            os.makedirs(cache_dir, exist_ok=True)
            try:
                req = urllib.request.Request(ANIME_LIST_URL, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=120) as r:
                    raw = r.read()
                json.loads(raw)
                with open(path + ".tmp", "wb") as f:
                    f.write(raw)
                os.replace(path + ".tmp", path)
            except (urllib.error.URLError, ValueError, OSError, TimeoutError) as e:
                if not os.path.exists(path):
                    print(f"warn: anime list unavailable ({e}); kitsu/mal ids will not resolve", file=sys.stderr)
                    return
        with open(path) as f:
            rows = json.load(f)
        for row in rows:
            for p in ANIME_PREFIXES:
                v = row.get(f"{p}_id")
                if v is not None:
                    self.by_prefix[p][str(v)] = row
            imdb = row.get("imdb_id")
            for i in (imdb if isinstance(imdb, list) else [imdb] if imdb else []):
                self.imdb.add(i)

    def get(self, prefix, value):
        return self.by_prefix.get(prefix, {}).get(str(value))


# ---------- Sonarr ----------

class Sonarr:
    CONFIG, SERVICE, PORT = SONARR_CONFIG, "sonarr", 8989

    def __init__(self, url, key):
        self.url, self.key = url.rstrip("/"), key

    @classmethod
    def discover(cls, url=None, key=None):
        if not key:
            with open(cls.CONFIG) as f:
                key = re.search(r"<ApiKey>([^<]+)", f.read()).group(1)
        if not url:
            out = subprocess.run(
                ["docker", "inspect", f"{COMPOSE_PROJECT}-{cls.SERVICE}-1", "--format",
                 "{{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}"],
                capture_output=True, text=True, check=True).stdout
            ip = next(p.split("=", 1)[1] for p in out.split() if p.split("=", 1)[0].endswith("_default"))
            url = f"http://{ip}:{cls.PORT}"
        return cls(url, key)

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(self.url + path, data=data, method=method,
                                   headers={"X-Api-Key": self.key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(r, timeout=120) as resp:
                raw = resp.read()
            return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{self.SERVICE} {method} {path}: {e.code} {e.read().decode(errors='replace')[:300]}")

    def lookup(self, term):
        res = self.req("GET", "/api/v3/series/lookup?term=" + urllib.parse.quote(term)) or []
        return res[0] if res else None


def is_anime(look, anime_list, from_anime_id):
    if from_anime_id:
        return True
    genres = set(look.get("genres") or [])
    lang = ((look.get("originalLanguage") or {}).get("name") or "").lower()
    if "Anime" in genres:
        return True
    if lang == "japanese" and "Animation" in genres:
        return True
    return bool(anime_list and look.get("imdbId") in anime_list.imdb and ("Animation" in genres or lang == "japanese"))


# ---------- planning ----------

class Radarr(Sonarr):
    CONFIG, SERVICE, PORT = RADARR_CONFIG, "radarr", 7878

    def lookup_movie(self, imdb=None, tmdb=None):
        try:
            if imdb:
                return self.req("GET", "/api/v3/movie/lookup/imdb?imdbId=" + urllib.parse.quote(imdb))
            if tmdb:
                return self.req("GET", f"/api/v3/movie/lookup/tmdb?tmdbId={int(tmdb)}")
        except RuntimeError:
            return None
        return None


def classify(it, anime_list):
    """Return (kind, lookup_term, anime_hint, note). kind: series | movie | skip."""
    sid = it["_id"]
    typ = (it.get("type") or "").lower()
    prefix, _, rest = sid.partition(":")
    if prefix in ANIME_PREFIXES and rest:
        value = rest.split(":")[0]
        row = anime_list.get(prefix, value) if anime_list else None
        if not row:
            return "skip", None, True, f"no mapping for {prefix}:{value}"
        imdb = row.get("imdb_id")
        imdb = imdb[0] if isinstance(imdb, list) and imdb else imdb
        if (row.get("type") or "").upper() == "MOVIE" or typ == "movie":
            it["imdb"] = imdb
            tm = row.get("themoviedb_id")
            it["tmdb"] = tm.get("movie") if isinstance(tm, dict) else (tm if isinstance(tm, int) else None)
            return "movie", None, True, "anime movie"
        if row.get("tvdb_id"):
            return "series", f"tvdb:{row['tvdb_id']}", True, f"{prefix}->tvdb"
        if imdb:
            return "series", f"imdb:{imdb}", True, f"{prefix}->imdb"
        tmdb = (row.get("themoviedb_id") or {}).get("tv") if isinstance(row.get("themoviedb_id"), dict) else None
        if tmdb:
            return "series", f"tmdb:{tmdb}", True, f"{prefix}->tmdb"
        return "skip", None, True, f"{prefix}:{value} has no tvdb/imdb/tmdb id"
    if typ == "movie":
        return "movie", None, False, ""
    if typ not in ("series", "anime", ""):
        return "skip", None, False, f"type {typ}"
    m = re.match(r"^(tt\d+)", sid)
    if m:
        return "series", f"imdb:{m.group(1)}", typ == "anime", ""
    if prefix in ("tvdb", "tmdb") and rest.split(":")[0].isdigit():
        return "series", f"{prefix}:{rest.split(':')[0]}", typ == "anime", ""
    return "skip", None, False, f"unsupported id {sid}"


def main():
    ap = argparse.ArgumentParser(description="Import a Stremio library into Sonarr and Radarr (dry run by default).")
    src = ap.add_mutually_exclusive_group()
    src.add_argument("--file", help="Stremio export JSON / datastoreGet response / list of library items")
    src.add_argument("--email", help="Stremio account email (password is prompted)")
    src.add_argument("--auth-key", help="Stremio authKey instead of email/password")
    ap.add_argument("--password", help="avoid: visible in ps/history; prompted when omitted")
    ap.add_argument("--include-history", action="store_true",
                    help="also take removed/temp items (watch history, continue watching)")
    ap.add_argument("--apply", action="store_true", help="add series to Sonarr (default is a dry run)")
    ap.add_argument("--search", action="store_true",
                    help="with --apply: search for missing episodes of every added series")
    ap.add_argument("--monitor", default="all",
                    choices=["all", "future", "missing", "existing", "firstSeason", "lastSeason", "pilot", "none"])
    ap.add_argument("--limit", type=int, help="only the N most recently watched series")
    ap.add_argument("--only", help="comma-separated Stremio ids to import")
    ap.add_argument("--report", default="stremio-import-report.json", help="JSON report path (movies for Radarr later)")
    ap.add_argument("--save-library", help="save the fetched raw library to this file")
    ap.add_argument("--cache-dir", default=os.path.expanduser("~/.cache/stremio-import"))
    ap.add_argument("--sonarr-url")
    ap.add_argument("--sonarr-key")
    ap.add_argument("--no-movies", action="store_true", help="leave movies out (default: add them to Radarr)")
    ap.add_argument("--movies-monitored", action="store_true",
                    help="monitor added movies so Radarr downloads them (default: add as an unmonitored catalog)")
    args = ap.parse_args()

    if args.file:
        with open(args.file) as f:
            items = find_items(json.load(f))
        if not items:
            sys.exit(f"no library items found in {args.file}")
    else:
        key = args.auth_key
        if not key:
            email = args.email or input("Stremio email: ").strip()
            password = args.password or getpass.getpass("Stremio password: ")
            key = stremio_login(email, password)
            del password
        items = stremio_library(key)
        if args.save_library:
            with open(args.save_library, "w") as f:
                json.dump(items, f)
            os.chmod(args.save_library, 0o600)

    items = dedupe_items(items)
    total = len(items)
    if not args.include_history:
        items = [i for i in items if not i.get("removed") and not i.get("temp")]
    if args.only:
        wanted = {x.strip() for x in args.only.split(",")}
        items = [i for i in items if i["_id"] in wanted]
    items.sort(key=last_watched, reverse=True)
    print(f"library: {total} items, {len(items)} selected"
          f"{'' if args.include_history else ' (removed/temp skipped, --include-history to keep)'}")

    for it in items:
        if not it.get("name") or not it.get("type"):
            cinemeta_fill(it)

    need_anime = any(i["_id"].partition(":")[0] in ANIME_PREFIXES for i in items) or any(
        (i.get("type") or "") in ("series", "anime", "") for i in items)
    anime_list = AnimeList(args.cache_dir) if need_anime else None

    sonarr = Sonarr.discover(args.sonarr_url, args.sonarr_key)
    existing = {s["tvdbId"]: s for s in sonarr.req("GET", "/api/v3/series")}
    profiles = {p["name"]: p["id"] for p in sonarr.req("GET", "/api/v3/qualityprofile")}
    profile_id, anime_profile_id = profiles.get(PROFILE_NAME), profiles.get(ANIME_PROFILE_NAME)
    tag_id = next((t["id"] for t in sonarr.req("GET", "/api/v3/tag") if t["label"] == ANIME_TAG), None)
    roots = {r["path"] for r in sonarr.req("GET", "/api/v3/rootfolder")}
    if profile_id is None or anime_profile_id is None or TV_ROOT not in roots or ANIME_ROOT not in roots or tag_id is None:
        sys.exit(f"sonarr setup missing: profile={profile_id} anime profile={anime_profile_id} roots={sorted(roots)} anime tag={tag_id}")

    radarr = movie_profile = None
    movies_existing = {}
    if not args.no_movies:
        radarr = Radarr.discover()
        movies_existing = {m["tmdbId"]: m for m in radarr.req("GET", "/api/v3/movie")}
        movie_profile = next((p["id"] for p in radarr.req("GET", "/api/v3/qualityprofile") if p["name"] == PROFILE_NAME), None)
        if movie_profile is None or MOVIE_ROOT not in {r["path"] for r in radarr.req("GET", "/api/v3/rootfolder")}:
            sys.exit("radarr setup missing: profile or movies root folder")

    rows, movies, planned = [], [], {}
    series_count = 0
    for it in items:
        kind, term, anime_hint, note = classify(it, anime_list)
        row = {"id": it["_id"], "name": it.get("name") or "?", "type": it.get("type") or "?",
               "lastWatched": (it.get("state") or {}).get("lastWatched"),
               "timesWatched": (it.get("state") or {}).get("timesWatched"),
               "removed": bool(it.get("removed")), "temp": bool(it.get("temp")), "note": note}
        if kind == "movie":
            imdb_id = it.get("imdb") or (re.match(r"^(tt\d+)", it["_id"]).group(1) if re.match(r"^tt\d+", it["_id"]) else None)
            movies.append({"title": row["name"], "stremioId": it["_id"], "imdbId": imdb_id,
                           "year": it.get("year"), "lastWatched": row["lastWatched"],
                           "timesWatched": row["timesWatched"], "anime": anime_hint})
            if not radarr:
                row["decision"] = "movie-skipped"
                rows.append(row)
                continue
            mlook = radarr.lookup_movie(imdb_id, it.get("tmdb"))
            if isinstance(mlook, list):
                mlook = mlook[0] if mlook else None
            if not mlook or not mlook.get("tmdbId"):
                row["decision"] = "movie-not-found"
                rows.append(row)
                continue
            tmdb_id = mlook["tmdbId"]
            row.update(sonarrTitle=mlook.get("title"), year=mlook.get("year"), tmdbId=tmdb_id)
            if tmdb_id in movies_existing:
                row["decision"] = "already-in-radarr"
            elif ("movie", tmdb_id) in planned:
                row["decision"] = f"duplicate-of {planned[('movie', tmdb_id)]}"
            else:
                row["decision"] = "add-movie"
                planned[("movie", tmdb_id)] = it["_id"]
                if args.apply:
                    body = dict(mlook)
                    body.update({"rootFolderPath": MOVIE_ROOT, "qualityProfileId": movie_profile,
                                 "monitored": args.movies_monitored or args.search,
                                 "minimumAvailability": "released", "tags": [],
                                 "addOptions": {"searchForMovie": args.search, "monitor": "movieOnly" if (args.movies_monitored or args.search) else "none"}})
                    try:
                        added = radarr.req("POST", "/api/v3/movie", body)
                        row["decision"] += " (added)"
                        movies_existing[tmdb_id] = added
                    except RuntimeError as e:
                        row["decision"] += " (FAILED)"
                        row["note"] = str(e)[:200]
            rows.append(row)
            continue
        if kind == "skip":
            row["decision"] = "skipped"
            rows.append(row)
            continue
        if args.limit is not None and series_count >= args.limit:
            row["decision"] = "over-limit"
            rows.append(row)
            continue
        try:
            look = sonarr.lookup(term)
        except RuntimeError as e:
            look, row["note"] = None, str(e)[:120]
        row["lookup"] = term
        if not look or not look.get("tvdbId"):
            row["decision"] = "not-found"
            rows.append(row)
            continue
        series_count += 1
        tvdb = look["tvdbId"]
        row.update(sonarrTitle=look.get("title"), year=look.get("year"), tvdbId=tvdb)
        if tvdb in existing:
            row["decision"] = "already-in-sonarr"
        elif tvdb in planned:
            row["decision"] = f"duplicate-of {planned[tvdb]}"
        else:
            anime = is_anime(look, anime_list, anime_hint)
            row["decision"] = "add-anime" if anime else "add-standard"
            planned[tvdb] = it["_id"]
            if args.apply:
                body = dict(look)
                body.update({
                    "rootFolderPath": ANIME_ROOT if anime else TV_ROOT,
                    "qualityProfileId": anime_profile_id if anime else profile_id,
                    "seriesType": "anime" if anime else "standard",
                    "seasonFolder": True, "monitored": True, "monitorNewItems": "all",
                    "tags": [tag_id] if anime else [],
                    "addOptions": {"monitor": args.monitor, "searchForMissingEpisodes": args.search,
                                   "searchForCutoffUnmetEpisodes": False},
                })
                try:
                    added = sonarr.req("POST", "/api/v3/series", body)
                    row["decision"] += " (added)"
                    row["sonarrId"] = added.get("id")
                    existing[tvdb] = added
                except RuntimeError as e:
                    row["decision"] += " (FAILED)"
                    row["note"] = str(e)[:200]
        rows.append(row)

    w = [34, 7, 16, 22, 30]
    print(f"{'title':<{w[0]}} {'type':<{w[1]}} {'id':<{w[2]}} {'decision':<{w[3]}} {'sonarr match':<{w[4]}}")
    print("-" * (sum(w) + 4))
    for r in rows:
        match = (f"{r.get('sonarrTitle')} ({r.get('year')}) tvdb:{r.get('tvdbId')}" if r.get("tvdbId") else
                 f"{r.get('sonarrTitle')} ({r.get('year')}) tmdb:{r.get('tmdbId')}" if r.get("tmdbId") else r.get("note", ""))
        print(f"{r['name'][:w[0]]:<{w[0]}} {r['type'][:w[1]]:<{w[1]}} {r['id'][:w[2]]:<{w[2]}} "
              f"{r['decision'][:w[3]]:<{w[3]}} {match[:60]}")

    counts = {}
    for r in rows:
        k = r["decision"].split(" ")[0]
        counts[k] = counts.get(k, 0) + 1
    print("\nsummary:", ", ".join(f"{k}={v}" for k, v in sorted(counts.items())))
    if not args.apply:
        print("dry run: nothing added. re-run with --apply (and --search to start downloads).")
    elif not args.search:
        print("added with monitoring on but no searches; run with --search or use Sonarr 'Search Monitored'.")

    report = {"generated": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "applied": args.apply,
              "items": rows, "movies": movies}
    with open(args.report, "w") as f:
        json.dump(report, f, indent=2)
    print(f"report: {args.report} ({len(movies)} movies for later)")


if __name__ == "__main__":
    main()
