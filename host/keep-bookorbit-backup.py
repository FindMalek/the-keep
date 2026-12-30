#!/usr/bin/env python3
"""Nightly BookOrbit backup to the HDD: database dump, books, manga, app data, notes and secrets. Keeps 14 days.

Each day is a full folder; unchanged files are hardlinks to the previous day. Restore steps: deploy/bookorbit/README.md.
"""

import os
import re
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone

SOURCE = os.environ.get("BOOKORBIT_SOURCE", "/srv/bookorbit")
MOUNT = "/srv/backup-hdd"
DEST = os.environ.get("BOOKORBIT_DEST", f"{MOUNT}/bookorbit")
PROJECT = os.environ.get("BOOKORBIT_PROJECT", "compose-navigate-auxiliary-microchip-7j9cyl")
PUSH_FILE = f"{SOURCE}/secrets/kuma_backup_push_url"
FOLDERS = ("books", "manga", "import", "data", "notes", "secrets")
EXCLUDES = (".kepub-cache", ".delivery-cache")
KEEP = 14
DAY = re.compile(r"^(\d{4}-\d{2}-\d{2})(-\d{6})?$")


def run(*cmd, **kwargs):
    return subprocess.run(cmd, check=True, **kwargs)


def container(service, *options):
    out = run("docker", "ps", "-q", *options, "--filter", f"label=com.docker.compose.project={PROJECT}",
              "--filter", f"label=com.docker.compose.service={service}", capture_output=True, text=True).stdout.split()
    if len(out) != 1:
        raise RuntimeError(f"expected one {service} container, found {len(out)}")
    return out[0]


def main():
    os.umask(0o077)
    # fstab uses nofail: without this check a missing HDD would silently fill the system disk
    if not os.path.ismount(MOUNT):
        raise RuntimeError(f"{MOUNT} is not mounted")
    os.makedirs(DEST, mode=0o700, exist_ok=True)
    for name in os.listdir(DEST):
        if name.startswith(".partial-"):
            shutil.rmtree(os.path.join(DEST, name))
    now = datetime.now(timezone.utc)
    final = os.path.join(DEST, now.strftime("%Y-%m-%d"))
    if os.path.exists(final):
        final = os.path.join(DEST, now.strftime("%Y-%m-%d-%H%M%S"))
    partial = os.path.join(DEST, f".partial-{os.path.basename(final)}")
    os.mkdir(partial)

    db, app = container("db"), container("app", "-a")
    dump = os.path.join(partial, "database.dump")
    with open(dump, "wb") as out:
        run("docker", "exec", db, "pg_dump", "-U", "bookorbit", "-d", "bookorbit", "-Fc", stdout=out)
    with open(dump, "rb") as source:
        run("docker", "exec", "-i", db, "pg_restore", "-f", "/dev/null", stdin=source)
    image = run("docker", "inspect", "-f", "{{.Config.Image}}", app, capture_output=True, text=True).stdout
    with open(os.path.join(partial, "version.txt"), "w") as out:
        out.write(image)
    for path in (f"/etc/dokploy/compose/{PROJECT}/code/docker-compose.yml", "/etc/dokploy/traefik/dynamic/bookorbit.yml"):
        if os.path.exists(path):
            shutil.copy2(path, partial)

    days = sorted(name for name in os.listdir(DEST) if DAY.match(name))
    link = [f"--link-dest={os.path.join(DEST, days[-1])}"] if days else []
    run("rsync", "-aR", "--numeric-ids", *link, *(f"--exclude={name}" for name in EXCLUDES),
        *(f"./{name}" for name in FOLDERS), partial + "/", cwd=SOURCE)

    os.rename(partial, final)
    os.sync()

    copies = [name for name in os.listdir(DEST) if DAY.match(name)]
    kept = sorted({DAY.match(name).group(1) for name in copies})[-KEEP:]
    for name in copies:
        if DAY.match(name).group(1) not in kept:
            shutil.rmtree(os.path.join(DEST, name))
    print(f"backup {final}: database {os.path.getsize(os.path.join(final, 'database.dump'))} bytes")

    if os.path.exists(PUSH_FILE):
        with open(PUSH_FILE) as handle:
            urllib.request.urlopen(handle.read().strip(), timeout=15).read()


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"backup failed: {error.cmd[0:3]} exited {error.returncode}")
    except Exception as error:
        sys.exit(f"backup failed: {error}")
