# BookOrbit

Private library at https://books.findmalek.engineer (tailnet only). Dokploy: "Personal" → compose "bookorbit".

| What | Where |
|---|---|
| Books | `/srv/bookorbit/books` |
| Manga, one folder per series | `/srv/bookorbit/manga` |
| Import folder (Library Dock) | `/srv/bookorbit/import` |
| Covers and app data | `/srv/bookorbit/data` |
| Database | `/srv/bookorbit/postgres` |
| Markdown notes, one file per book | `/srv/bookorbit/notes` |
| Secrets (root only, never in git) | `/srv/bookorbit/secrets` |
| Backups, 14 days | `/srv/backup-hdd/bookorbit/<date>` |

`keep-bookorbit-notes` runs at 02:05 UTC and `keep-bookorbit-backup` at 02:15 UTC. Kuma has three checks: `books`
(app and database), `books backup` and `books notes` (alert when a job has not succeeded for 26 hours).

The notes job uses a read-only API key that never expires, in `/srv/bookorbit/secrets/notes_api_key`. Journal entries
refuse API keys, so they are in the database backup but not in the Markdown files.

## Library inbox

Put files you bought or ripped in `/srv/library/inbox`. `keep-library-import` looks every 5 minutes and waits until a
file has not changed for 2 minutes.

| File | Goes to |
|---|---|
| EPUB, PDF | `books/<Author> - <Title>.epub`; a PDF keeps its name |
| CBZ, CBR named `Series v01` | `manga/<Series>/<Series> v01.cbz` |
| MKV, MP4 named `Title (Year)` | `/srv/data/media/movies/Title (Year)/` |
| MKV, MP4 named `Show S01E05` | `/srv/data/media/anime/<Show>/Season 01/`, if the show is there already or the file is in `inbox/anime` |

It never overwrites or deletes. Unclear, duplicate, damaged or DRM-locked files go to `/srv/library/review`, each with a
`.txt` that says why. To try again, rename the file and move it back to the inbox. A damaged CBR, or one
with a password on its pages only, is not detected.
Films and episodes are not in the nightly backup. The wishlist is `/srv/library/wishlist.md`.

BookOrbit has no reading direction per library: the comic default of the account is right to left, and a western comic
is switched in the reader.

## Install the jobs

```sh
install -m 755 host/keep-bookorbit-notes.py /usr/local/bin/keep-bookorbit-notes
install -m 755 host/keep-bookorbit-backup.py /usr/local/bin/keep-bookorbit-backup
install -d -o 1000 -g 1000 -m 750 /srv/bookorbit/manga /srv/library /srv/library/review /srv/library/inbox /srv/library/inbox/{anime,movies}
install -m 755 host/keep-library-import.py /usr/local/bin/keep-library-import
cp host/systemd/keep-bookorbit-* host/systemd/keep-library-import.* /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now keep-bookorbit-notes.timer keep-bookorbit-backup.timer keep-library-import.timer
```

## Update

1. `sudo systemctl start keep-bookorbit-backup` (a second backup on one day gets its own folder).
2. Change the image tag and digest in `docker-compose.yml`, paste it into Dokploy, deploy.

Going back to an older version needs a restore, because an update can change the database.

## Restore

Run as root. It replaces the current library; the old folder is kept beside it. `version.txt` in the backup names the
image: restore with that version or a newer one. Parking stops keep-bot from restarting the app halfway.

```sh
set -e
DAY=/srv/backup-hdd/bookorbit/2026-12-29
test -f $DAY/database.dump
P=compose-navigate-auxiliary-microchip-7j9cyl
echo "$P" >> /etc/keep/parked
docker stop $P-app-1 $P-db-1
mv /srv/bookorbit /srv/bookorbit.before-restore
install -d -m 755 /srv/bookorbit
install -d -o 1000 -g 1000 -m 750 /srv/bookorbit/manga
rsync -a $DAY/books $DAY/import $DAY/data $DAY/notes $DAY/secrets /srv/bookorbit/
if test -d $DAY/manga; then rsync -a $DAY/manga /srv/bookorbit/; fi
install -d -o 999 -g 999 -m 700 /srv/bookorbit/postgres
docker start $P-db-1
until docker exec $P-db-1 pg_isready -h 127.0.0.1 -U bookorbit -d bookorbit; do sleep 2; done
docker exec $P-db-1 dropdb -U bookorbit --maintenance-db=postgres --force bookorbit
docker exec $P-db-1 createdb -U bookorbit --maintenance-db=postgres bookorbit
docker exec -i $P-db-1 pg_restore -U bookorbit -d bookorbit --no-owner --single-transaction < $DAY/database.dump
docker start $P-app-1
sed -i "/^$P$/d" /etc/keep/parked
```

If a step fails, the app stays parked until the last line has run.

If the containers are gone: run the `install`, `rsync` and `install` lines first, deploy the backup's
`docker-compose.yml` in Dokploy, set `P` to the new app name, run the `echo` line, `docker stop $P-app-1`, then continue from `dropdb`. Put
the new name in `PROJECT` in `keep-bookorbit-backup.py` too.
