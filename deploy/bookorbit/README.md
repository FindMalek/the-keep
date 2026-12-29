# BookOrbit

Private library at https://books.findmalek.engineer (tailnet only). Dokploy: "Personal" → compose "bookorbit".

| What | Where |
|---|---|
| Books | `/srv/bookorbit/books` |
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

## Install the jobs

```sh
install -m 755 host/keep-bookorbit-notes.py /usr/local/bin/keep-bookorbit-notes
install -m 755 host/keep-bookorbit-backup.py /usr/local/bin/keep-bookorbit-backup
cp host/systemd/keep-bookorbit-* /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now keep-bookorbit-notes.timer keep-bookorbit-backup.timer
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
rsync -a $DAY/books $DAY/import $DAY/data $DAY/notes $DAY/secrets /srv/bookorbit/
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
