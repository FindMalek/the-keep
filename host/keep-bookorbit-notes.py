#!/usr/bin/env python3
"""Nightly Markdown copy of BookOrbit highlights, notes and bookmarks, one file per book.

Reads the supported API with a read-only key and only writes into NOTES. A failed or empty answer never
removes a file: a book that has no notes any more keeps its last Markdown file.
"""

import json
import os
import re
import sys
import tempfile
import urllib.request

BASE = os.environ.get("BOOKORBIT_URL", "https://books.findmalek.engineer").rstrip("/") + "/api/v1"
KEY_FILE = os.environ.get("BOOKORBIT_KEY_FILE", "/srv/bookorbit/secrets/notes_api_key")
NOTES = os.environ.get("BOOKORBIT_NOTES", "/srv/bookorbit/notes")
PUSH_FILE = os.environ.get("BOOKORBIT_PUSH_FILE", "/srv/bookorbit/secrets/kuma_notes_push_url")
OWNER = 1000
EXPORT_LIMIT = 5000  # BookOrbit cuts an export here without saying so
PAGE_SIZE = 100
ID_LINE = re.compile(r"^bookorbit_id: (\d+)$", re.M)


def api(path, key, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(BASE + path, data=data, headers={"X-Api-Key": key, "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def export(key, query):
    rows = api(f"/annotations/export?format=json&sortBy=book&sortDir=asc{query}", key)
    if len(rows) >= EXPORT_LIMIT:
        raise RuntimeError(f"{len(rows)} highlights reach the export limit, some may be missing")
    return rows


def books(key):
    found = {}
    for library in api("/libraries", key):
        page = 0
        while True:
            answer = api(f"/libraries/{library['id']}/books", key, {"pagination": {"page": page, "size": PAGE_SIZE}})
            for item in answer["items"]:
                found[item["id"]] = item
            page += 1
            if not answer["items"] or page * PAGE_SIZE >= answer["total"]:
                break
    return found


def names(value):
    return ", ".join(a if isinstance(a, str) else a.get("name", "") for a in value or [])


def quote(text):
    return "\n>\n".join("> " + line.strip() for line in re.split(r"[\r\n]+", text or "") if line.strip())


def render(book_id, title, author, highlights, bookmarks, personal):
    lines = ["---", f"title: {json.dumps(title, ensure_ascii=False)}", f"author: {json.dumps(author, ensure_ascii=False)}",
             f"bookorbit_id: {book_id}", "---", "", f"# {title}", "", f"by {author or 'unknown author'}", ""]
    if personal:
        lines += ["## My note on this book", "", personal.strip(), ""]
    if highlights:
        lines += ["## Highlights and notes", ""]
    chapter = None
    for row in highlights:
        if row.get("chapterTitle") and row["chapterTitle"] != chapter:
            chapter = row["chapterTitle"]
            lines += [f"### {chapter}", ""]
        page = f", page {row['page']}" if row.get("page") is not None else ""
        lines += [quote(row.get("text")) or "(no text)", ""]
        if row.get("note"):
            lines += [f"**My note:** {row['note'].strip()}", ""]
        lines += [f"*{row['highlightedAt'][:10]}{page}*", ""]
    if bookmarks:
        lines += ["## Bookmarks", ""]
        for mark in bookmarks:
            page = f", page {mark['pageIndex'] + 1}" if mark.get("pageIndex") is not None else ""
            lines += [f"- {mark['title']}{page} ({str(mark['createdAt'])[:10]})"]
            if mark.get("note"):
                lines += [f"  My note: {' '.join(mark['note'].split())}"]
        lines += [""]
    return "\n".join(lines)


def file_name(title, author):
    name = f"{author} - {title}" if author else title
    name = re.sub(r"\s+", " ", re.sub(r'[/\\:*?"<>|\x00-\x1f]', " ", name)).strip(" .")
    return name.encode()[:200].decode(errors="ignore").strip() or "book"


def write(path, content):
    if os.path.exists(path):
        with open(path, encoding="utf-8") as current:
            if current.read() == content:
                return False
    fd, tmp = tempfile.mkstemp(dir=NOTES, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(content)
        os.chmod(tmp, 0o640)
        if os.geteuid() == 0:
            os.chown(tmp, OWNER, OWNER)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return True


def existing_files():
    known = {}
    for name in os.listdir(NOTES):
        if name.endswith(".md"):
            with open(os.path.join(NOTES, name), encoding="utf-8") as handle:
                match = ID_LINE.search(handle.read(4000))
            if match:
                known[int(match.group(1))] = name
    return known


def main():
    with open(KEY_FILE, encoding="utf-8") as handle:
        key = handle.read().strip()
    if len(key.split()) != 1:
        raise RuntimeError(f"{KEY_FILE} does not hold one key")
    library = books(key)
    if not library:
        raise RuntimeError("BookOrbit returned no books")
    by_book, failed = {}, []
    for book_id in library:
        try:
            by_book[book_id] = export(key, f"&bookId={book_id}")
        except Exception as error:
            failed.append(f"book {book_id}: {error}")
    rows = [row for found in by_book.values() for row in found]
    known = existing_files()
    taken = {name.lower() for name in known.values()}
    written = 0
    for book_id, highlights in sorted(by_book.items()):
        try:
            marks = api(f"/books/{book_id}/bookmarks", key) + api(f"/books/{book_id}/bookmarks?kind=page", key)
            personal = (api(f"/books/{book_id}/personal-note", key) or {}).get("personalNote")
        except Exception as error:
            failed.append(f"book {book_id}: {error}")
            continue
        if not (highlights or marks or personal):
            continue
        info = library[book_id]
        title = info.get("title") or f"Book {book_id}"
        author = names(info.get("authors"))
        wanted = file_name(title, author) + ".md"
        old = known.get(book_id)
        if old != wanted and wanted.lower() in taken:
            wanted = f"{file_name(title, author)} ({book_id}).md"
        if old and old != wanted:
            os.replace(os.path.join(NOTES, old), os.path.join(NOTES, wanted))
        taken.add(wanted.lower())
        written += write(os.path.join(NOTES, wanted), render(book_id, title, author, highlights, marks, personal))
    print(f"{len(library)} books, {len(rows)} highlights, {written} files changed")
    if failed:
        raise RuntimeError("; ".join(failed))
    write(os.path.join(NOTES, "annotations.json"), json.dumps(rows, ensure_ascii=False, indent=2))
    if os.path.exists(PUSH_FILE):
        with open(PUSH_FILE, encoding="utf-8") as handle:
            urllib.request.urlopen(handle.read().strip(), timeout=15).read()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(f"notes export incomplete, existing files kept: {error}")
