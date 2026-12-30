#!/usr/bin/env python3
"""Sort files from the library inbox into BookOrbit and Jellyfin. Guide: deploy/bookorbit/README.md.

Moves files and never overwrites or deletes one. Anything unclear, duplicate, damaged or DRM-locked goes to the
review folder with a text file that says why.
"""

import errno
import fcntl
import hashlib
import os
import re
import shutil
import struct
import sys
import time
import unicodedata
import xml.etree.ElementTree as ET
import zipfile

LIBRARY = os.environ.get("LIBRARY_ROOT", "/srv/library")
INBOX = f"{LIBRARY}/inbox"
REVIEW = f"{LIBRARY}/review"
BOOKS = os.environ.get("LIBRARY_BOOKS", "/srv/bookorbit/books")
MANGA = os.environ.get("LIBRARY_MANGA", "/srv/bookorbit/manga")
MEDIA = os.environ.get("LIBRARY_MEDIA", "/srv/data/media")
ANIME, MOVIES, TV = f"{MEDIA}/anime", f"{MEDIA}/movies", f"{MEDIA}/tv"

SETTLE_SECONDS = 120
UNFINISHED = (".part", ".partial", ".crdownload", ".download", ".tmp", ".!qb", ".filepart")
IGNORED = {"thumbs.db", "desktop.ini"}
VIDEO = (".mkv", ".mp4")
IMAGE = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".jxl", ".bmp")
FONT_SCRAMBLING = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}
MAX_UNPACKED = 8 * 1024**3
MAX_XML = 8 * 1024**2

# "Vagabond v01", "Ascension - Tome 3", "Vagabond Vol. 12", "Kingdom T05"
VOLUME = re.compile(r"^(?P<series>.*?)[\s,-]*(?<!\w)(?:volume|vol|tome|v|t)\.?\s*(?P<volume>\d{1,3})(?!\d)(?P<rest>.*)$", re.I)
SEVERAL = re.compile(r"^\s*(?:[-–—+&~,]|(?:to|à|a|et|and)(?!\w))\s*(?:volume|vol|tome|v|t)?\.?\s*\d", re.I)
HALF_VOLUME = re.compile(r"(?<![^\W_])(?:volume|vol|tome|v|t)\.?\s*\d+\.\d(?!\d)", re.I)
CHAPTER = re.compile(r"(?<![^\W_])(?:chapitre|chapter|chap|ch|c)\.?\s*\d", re.I)
# "Show S01E05", "Show s1e05-e06", "Show S01E05v2"
EPISODE = re.compile(r"^(?P<show>.*?)[\s-]*(?<!\w)S(?P<season>\d{1,2})\s?E(?P<first>\d{1,4})(?:(?:[-+]E?|E)(?P<last>\d{1,4}))?(?:v\d)?(?!\w)", re.I)
HALF_EPISODE = re.compile(r"S\d+\s?E\d+\.\d(?!\w)", re.I)
SEASON_IN_NAME = re.compile(r"(?<!\w)(?:(?:S|Season|Saison|Part|Cour)\s*\d+|\d+(?:st|nd|rd|th)\s+Season|Final\s+Season|OVAs?|OADs?|Specials?)(?!\w)", re.I)
# "Show - 05", "Show - 05v2"
NUMBERED = re.compile(r"^(?P<show>.+?)\s+-\s+(?P<first>\d{1,4})(?:v\d)?(?=\s|$|\[|\()", re.I)
FILM = re.compile(r"^(?P<title>.+?)\s*[(\[](?P<year>(?:19|20)\d{2})[)\]](?P<rest>.*)$")
FILM_PART = re.compile(r"(?<!\w)(?:(?:cd|dvd|disc|disk|part|pt)\s*\d|(?:trailer|sample|extras?|featurette|bonus|teaser|deleted|scenes?)(?!\w))", re.I)
# all that may follow "Title (Year)": tags in brackets that are not a number, and quality or language words
FILM_REST = re.compile(
    r"(?:[\s.,_-]++|\[(?!\W*(?:episode|ep|e)?\W*\d+(?:v\d)?\W*\])[^\]]*\]|\((?!\W*(?:episode|ep|e)?\W*\d+(?:v\d)?\W*\))[^)]*\)|(?<!\w)(?:\d{3,4}[pi]|[48]k|uhd|hd|sdr|hdr\d*\+?|dv|"
    r"blu-?ray|bd|bdrip|brrip|web|webrip|dl|web-?dl|dvd|dvdrip|remux|[xh][ .]?26[45]|hevc|avc|av1|aac|e?ac3|ddp?|dts|hd|ma|truehd|"
    r"atmos|flac|opus|[257][ .][01]|(?:8|10)-?bit|multi|vff?|vfi|vo|vost|vostfr|french|english|japanese|remastered|extended|"
    r"unrated|uncut|imax|repack|proper)(?!\w))*+", re.I)


class Review(Exception):
    pass


def clean(name, limit=180):
    name = unicodedata.normalize("NFC", name)
    name = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]+', " ", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    return name.encode()[:limit].decode(errors="ignore").strip(" .")


def key(name):
    name = re.sub(r"\[[^\]]*\]|\{[^}]*\}", " ", name)
    name = unicodedata.normalize("NFKD", name).casefold()
    name = "".join(c for c in name if not unicodedata.combining(c))
    return " ".join(re.sub(r"[^\w]+", " ", re.sub(r"['’]", "", name)).split())


def words(stem):
    stem = re.sub(r"^(?:\s*\[[^\]]*\])+", "", stem)
    if " " not in stem.strip():
        stem = re.sub(r"[._]", " ", stem)
    return re.sub(r"\s+", " ", stem.replace("_", " ")).strip()


def split_year(title):
    match = re.match(r"^(.*?)\s*\(((?:19|20)\d{2})\)", title)
    return (match.group(1).strip(), match.group(2)) if match else (title.strip(" -"), None)


def entries(folder):
    return sorted(os.listdir(folder)) if os.path.isdir(folder) else []


def open_archive(path):
    try:
        archive = zipfile.ZipFile(path)
        infos = archive.infolist()
    except (zipfile.BadZipFile, NotImplementedError, ValueError):
        raise Review("the file is damaged or is not what its extension says")
    if any(info.flag_bits & 1 for info in infos):
        raise Review("the file is password-protected")
    if sum(info.file_size for info in infos) > MAX_UNPACKED:
        raise Review("the file unpacks to more than 8 GB, which is not normal for a book")
    try:
        broken = archive.testzip()
    except Exception as error:
        raise Review(f"the file is damaged ({error})")
    if broken:
        raise Review(f"the file is damaged ({broken} does not unpack)")
    return archive


def read_xml(archive, name):
    if archive.getinfo(name).file_size > MAX_XML:
        raise Review(f"{name} inside the file is too large to be real")
    try:
        return ET.fromstring(archive.read(name))
    except (ET.ParseError, LookupError, ValueError):
        raise Review(f"{name} inside the file cannot be read")


def texts(root, tag):
    return [" ".join(node.text.split()) for node in root.iter() if node.tag.rpartition("}")[2] == tag and (node.text or "").strip()]


def plan_epub(path, stem):
    with open_archive(path) as archive:
        names = set(archive.namelist())
        if names & {"META-INF/rights.xml", "META-INF/sinf.xml", "META-INF/license.lcpl"}:
            raise Review("the book is DRM-locked, BookOrbit cannot open it. Look for a DRM-free copy")
        if "META-INF/encryption.xml" in names:
            for node in read_xml(archive, "META-INF/encryption.xml").iter():
                if node.tag.endswith("}EncryptionMethod") and node.get("Algorithm") not in FONT_SCRAMBLING:
                    # the method of a wrapped key also lands here, which only DRM uses
                    raise Review("the book is DRM-locked, BookOrbit cannot open it. Look for a DRM-free copy")
        if "META-INF/container.xml" not in names:
            raise Review("the file is not a valid EPUB")
        opf = next((n.get("full-path") for n in read_xml(archive, "META-INF/container.xml").iter() if n.get("full-path")), None)
        if opf not in names:
            raise Review("the file is not a valid EPUB")
        package = read_xml(archive, opf)
    title, author = texts(package, "title"), texts(package, "creator")
    name = f"{author[0]} - {title[0]}" if title and author else stem
    return BOOKS, "", clean(name) or clean(stem)


def plan_pdf(path, stem):
    with open(path, "rb") as handle:
        head = handle.read(1024)
        if b"%PDF-" not in head:
            raise Review("the file is damaged or is not a PDF")
        handle.seek(0)
        tail = b""
        while chunk := handle.read(1 << 20):
            window = tail + chunk
            if re.search(rb"/Encrypt[\s\d<]", window):
                raise Review("the PDF is password-protected or DRM-locked")
            tail = window[-8192:]
    if b"%%EOF" not in tail:
        raise Review("the PDF is cut off, copy it again")
    return BOOKS, "", clean(stem)


def check_rar(path):
    with open(path, "rb") as handle:
        head = handle.read(32)
    if head.startswith(b"Rar!\x1a\x07\x01\x00"):
        size_bytes = next((i + 1 for i, b in enumerate(head[12:22]) if b < 128), 1)
        locked = head[12 + size_bytes] == 4
    elif head.startswith(b"Rar!\x1a\x07\x00") and len(head) >= 12:
        locked = struct.unpack("<H", head[10:12])[0] & 0x80
    else:
        raise Review("the file is damaged or is not a real CBR")
    if locked:
        raise Review("the file is password-protected")


def plan_comic(path, stem, folder, extension):
    if extension == ".cbz":
        with open_archive(path) as archive:
            if not any(name.lower().endswith(IMAGE) for name in archive.namelist()):
                raise Review("there are no pages in the file")
    else:
        check_rar(path)

    if CHAPTER.search(stem):
        raise Review("this looks like a chapter. The Manga library holds whole volumes, named 'Series v01'")
    match = VOLUME.match(words(stem))
    if match and (SEVERAL.match(match["rest"]) or HALF_VOLUME.search(stem)):
        raise Review("the file covers several volumes or a half volume. Rename it to 'Series v01' if one number fits")
    series = match and (split_year(match["series"])[0].strip(" -–—([,") or folder)
    if not series:
        raise Review("the series or volume number is not clear. Rename it to 'Series v01' and put it back in the inbox")
    volume = int(match["volume"])
    series = clean(series)
    if not key(series):
        raise Review("the series name is not clear. Rename it to 'Series v01' and put it back in the inbox")
    known = [name for name in entries(MANGA) if key(name) == key(series)]
    if len(known) > 1:
        raise Review(f"several manga folders match: {', '.join(known)}")
    series = known[0] if known else series
    for name in entries(f"{MANGA}/{series}"):
        existing = VOLUME.match(words(os.path.splitext(name)[0]))
        if existing and int(existing["volume"]) == volume:
            raise Review(f"volume {volume} is already in the library: {series}/{name}")
    return MANGA, series, f"{series} v{volume:02d}"


def check_mp4(path):
    size = os.path.getsize(path)
    position, found = 0, set()
    with open(path, "rb") as handle:
        while position < size:
            handle.seek(position)
            header = handle.read(16)
            if len(header) < 8:
                raise Review("the video is cut off, copy it again")
            length, kind = struct.unpack(">I4s", header[:8])
            if length == 1 and len(header) == 16:
                length = struct.unpack(">Q", header[8:])[0]
            elif length == 0:
                length = size - position
            if position == 0 and kind not in (b"ftyp", b"moov", b"mdat", b"free", b"skip", b"wide"):
                raise Review("the file is damaged or is not an MP4")
            if length < 8 or position + length > size:
                raise Review("the video is cut off or damaged, copy it again")
            if kind == b"moov":
                handle.seek(position)
                # stsd lists the codecs: version, count and size come before the codec name
                if re.search(rb"(?s)stsd.{12}(?:encv|enca|drmi|drms)", handle.read(min(length, 256 * 1024**2))):
                    raise Review("the video is DRM-locked, Jellyfin cannot play it")
            found.add(kind)
            position += length
    if not {b"moov", b"mdat"} <= found:
        raise Review("the video is cut off or damaged, copy it again")


def check_mkv(path):
    def number(handle, keep_marker):
        first = handle.read(1)
        if not first or not first[0]:
            raise Review("the video is damaged")
        width = 9 - first[0].bit_length()
        raw = first + handle.read(width - 1)
        value = int.from_bytes(raw, "big")
        if keep_marker:
            return value
        value &= (1 << 7 * width) - 1
        return None if value == (1 << 7 * width) - 1 else value

    with open(path, "rb") as handle:
        if handle.read(4) != b"\x1a\x45\xdf\xa3":
            raise Review("the file is damaged or is not an MKV")
        handle.seek(number(handle, False) or 0, os.SEEK_CUR)
        if number(handle, True) != 0x18538067:
            raise Review("the video is damaged")
        length = number(handle, False)
        if length is not None and handle.tell() + length > os.path.getsize(path):
            raise Review("the video is cut off, copy it again")


def matching(folder, title, year):
    found = []
    for name in entries(folder):
        known_title, known_year = split_year(re.sub(r"\[[^\]]*\]|\{[^}]*\}", " ", name))
        if key(known_title) == key(title) and (not year or not known_year or year == known_year):
            found.append(name)
    return found


def videos(folder):
    return [name for _, _, files in os.walk(folder) for name in files if name.lower().endswith((*VIDEO, ".avi", ".m4v", ".ts", ".webm"))]


def plan_episode(match, hint, season, parent=None):
    shown = re.sub(r"\[[^\]]*\]|\((?!(?:19|20)\d{2}\))[^)]*\)", " ", match["show"])
    title, year = split_year(shown)
    if year and shown.partition(f"({year})")[2].strip(" -–—"):
        raise Review("the season is not clear. Use 'Show (Year) S02E05'")
    title = clean(title)
    if not key(title):
        raise Review("the show name is not clear. Use 'Show S01E05'")
    if SEASON_IN_NAME.search(title) or season is None and SEASON_IN_NAME.search(f"{match.string} / {parent or ''}"):
        raise Review("the season is not clear. Use 'Show S02E05'")
    known = matching(ANIME, title, year)
    if len(known) > 1:
        raise Review(f"several anime folders match: {', '.join(known)}")
    if hint != "anime":
        if not known:
            raise Review("this looks like an episode, but I cannot tell if it is anime. If it is, put it in inbox/anime")
        if matching(TV, title, year):
            raise Review("both Anime and TV Shows have a show with this name. If it is the anime, put it in inbox/anime")
    folder = known[0] if known else f"{title} ({year})" if year else title
    if season is None:
        numbers = [int(m.group(1)) for name in entries(f"{ANIME}/{folder}") if (m := re.fullmatch(r"Season (\d+)", name))]
        if any(number > 1 for number in numbers):
            raise Review("the season is not clear. Use 'Show S01E05'")
        season = 1
    first = int(match["first"])
    last = int(match.groupdict().get("last") or first)
    if not first <= last <= first + 10:
        raise Review("the episode number is not clear. Use 'Show S01E05'")
    for name in videos(f"{ANIME}/{folder}"):
        existing = EPISODE.match(words(os.path.splitext(name)[0]))
        if existing and int(existing["season"]) == season:
            start = int(existing["first"])
            if start <= last and first <= int(existing["last"] or start):
                raise Review(f"this episode is already in the library: {folder}/{name}")
    show = clean(re.sub(r"\s*(?:\[[^\]]*\]|\{[^}]*\})", "", folder))
    episode = f"S{season:02d}E{first:02d}" + (f"-E{last:02d}" if last != first else "")
    return ANIME, f"{folder}/Season {season:02d}", f"{show} {episode}"


def plan_video(path, stem, hint, parent, extension):
    (check_mp4 if extension == ".mp4" else check_mkv)(path)
    name = words(stem)
    if HALF_EPISODE.search(stem):
        raise Review("this is a half episode. Put it in the show's 'Season 00' folder by hand")
    episode = EPISODE.match(name)
    if episode:
        if hint == "movies":
            raise Review("this looks like an episode, not a film")
        return plan_episode(episode, hint, int(episode["season"]))
    numbered, film = NUMBERED.match(name), FILM.match(name)
    if numbered and (hint == "anime" or hint is None and (not film or matching(ANIME, *split_year(numbered["show"])))):
        return plan_episode(numbered, hint, None, parent)
    if not film:
        raise Review("the name is not clear. Use 'Title (Year)' for a film or 'Show S01E05' for an anime episode")
    if FILM_PART.search(film["rest"]):
        raise Review("this looks like a part, a trailer or an extra, not a whole film")
    if not FILM_REST.fullmatch(film["rest"]):
        raise Review("the text after the year is not clear. Use 'Title (Year)' for a film or 'Show S01E05' for an anime episode")
    title, year = clean(film["title"]), film["year"]
    if not key(title):
        raise Review("the film title is not clear. Use 'Title (Year)'")
    folder = f"{title} ({year})"
    for known in matching(MOVIES, title, year):
        if videos(f"{MOVIES}/{known}"):
            raise Review(f"this film is already in the library: {known}")
        folder = known
    return MOVIES, folder, f"{title} ({year})"


def digest(path):
    with open(path, "rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def same_content(path, root):
    size = os.path.getsize(path)
    mine = None
    for folder, _, files in os.walk(root):
        for name in files:
            other = os.path.join(folder, name)
            if not os.path.islink(other) and os.path.getsize(other) == size:
                mine = mine or digest(path)
                if digest(other) == mine:
                    return os.path.relpath(other, root)
    return None


def plan(path):
    parts = os.path.relpath(path, INBOX).split(os.sep)
    hint = parts[0].lower() if len(parts) > 1 and parts[0].lower() in ("anime", "movies") else None
    folder = parts[-2] if len(parts) > (2 if hint else 1) else None
    stem, extension = os.path.splitext(parts[-1])
    extension = extension.lower()
    try:
        os.path.relpath(path, INBOX).encode()
    except UnicodeEncodeError:
        raise Review("the file or folder name has broken characters. Rename it")
    if os.path.islink(path) or not os.path.isfile(path):
        raise Review("this is a link, not a file")
    if os.path.getsize(path) == 0:
        raise Review("the file is empty")
    if extension == ".epub":
        root, subfolder, name = plan_epub(path, stem)
    elif extension == ".pdf":
        root, subfolder, name = plan_pdf(path, stem)
    elif extension in (".cbz", ".cbr"):
        root, subfolder, name = plan_comic(path, stem, folder and words(folder), extension)
    elif extension in VIDEO:
        root, subfolder, name = plan_video(path, stem, hint, folder and words(folder), extension)
    else:
        raise Review(f"files of type '{extension or 'none'}' are not handled. The inbox takes EPUB, PDF, CBZ, CBR, MKV and MP4")
    if not name:
        raise Review("the file name is not clear")
    copy = same_content(path, root)
    if copy:
        raise Review(f"the same file is already in the library: {copy}")
    if any(unicodedata.normalize("NFC", n).casefold() == (name + extension).casefold() for n in entries(os.path.join(root, subfolder))):
        raise Review(f"a file with this name is already in the library: {name}{extension}")
    return root, subfolder, name + extension


def move(source, target):
    """Never replaces target: link() fails when it exists, unlike rename()."""
    # without this, a source that cannot be removed would be copied again on every run
    if not os.access(os.path.dirname(source), os.W_OK | os.X_OK):
        raise PermissionError(f"no permission to move files out of {os.path.dirname(source)}")
    try:
        os.link(source, target, follow_symlinks=False)
    except OSError as error:
        # another disk, or a file that belongs to another user
        if error.errno not in (errno.EXDEV, errno.EPERM):
            raise
        folder, name = os.path.split(target)
        temporary = os.path.join(folder, f".{hashlib.sha256(name.encode()).hexdigest()[:16]}.importing")
        if os.path.lexists(temporary):
            os.unlink(temporary)
        try:
            shutil.copy2(source, temporary, follow_symlinks=False)
            os.sync()
            os.link(temporary, target, follow_symlinks=False)
        finally:
            if os.path.lexists(temporary):
                os.unlink(temporary)
    os.unlink(source)


def to_review(path, reason):
    stem, extension = os.path.splitext(os.path.basename(path))
    stem = stem.encode(errors="surrogateescape")[:180].decode(errors="ignore")
    for count in range(1, 10000):
        name = f"{stem}{f' ({count})' if count > 1 else ''}{extension}"
        note = f"{REVIEW}/{name}.txt"
        if os.path.lexists(f"{REVIEW}/{name}") or os.path.lexists(note):
            continue
        move(path, f"{REVIEW}/{name}")
        with open(note, "x", errors="replace") as out:
            out.write(f"{reason[0].upper()}{reason[1:]}.\n\nFrom: {os.path.relpath(path, INBOX)}\nOn: {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())}\n")
        return name
    raise RuntimeError(f"no free name in review for {path}")


def open_files():
    found = set()
    for pid in filter(str.isdigit, os.listdir("/proc") if os.path.isdir("/proc") else []):
        try:
            for handle in os.listdir(f"/proc/{pid}/fd"):
                found.add(os.path.realpath(f"/proc/{pid}/fd/{handle}"))
        except OSError:
            continue
    return found


def waiting():
    busy, now = open_files(), time.time()
    for folder, folders, files in os.walk(INBOX):
        folders[:] = sorted(name for name in folders if not name.startswith("."))
        for name in sorted(files):
            path = os.path.join(folder, name)
            if name.startswith(".") or name.lower() in IGNORED or name.lower().endswith(UNFINISHED):
                continue
            info = os.lstat(path)
            if now - info.st_ctime < SETTLE_SECONDS or os.path.realpath(path) in busy:
                continue
            yield path


def main():
    os.umask(0o002)
    lock = os.open(LIBRARY, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.makedirs(REVIEW, exist_ok=True)
        return sort_inbox()
    except BlockingIOError:
        return 0
    finally:
        os.close(lock)


def sort_inbox():
    failed = 0
    for path in waiting():
        shown = os.path.relpath(path, INBOX)
        try:
            try:
                root, subfolder, name = plan(path)
                if not os.path.isdir(root):
                    raise RuntimeError(f"{root} is missing")
                os.makedirs(os.path.join(root, subfolder), exist_ok=True)
                target = os.path.join(root, subfolder, name)
                move(path, target)
                print(f"added {shown!r} -> {target!r}")
            except FileExistsError:
                print(f"review {to_review(path, 'a file with this name is already in the library')!r}: name taken")
            except Review as reason:
                print(f"review {to_review(path, str(reason))!r}: {reason}")
        except Exception as error:
            failed += 1
            print(f"left in the inbox {shown!r}: {error}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
