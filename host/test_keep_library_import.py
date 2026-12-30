import importlib.machinery
import importlib.util
import os
import pathlib
import struct
import tempfile
import unittest
import zipfile

path = str(pathlib.Path(__file__).with_name("keep-library-import.py"))
loader = importlib.machinery.SourceFileLoader("keep_library_import", path)
job = importlib.util.module_from_spec(importlib.util.spec_from_loader("keep_library_import", loader))
loader.exec_module(job)

MKV = b"\x1a\x45\xdf\xa3\x80\x18\x53\x80\x67\x84data"


def mp4(sample=b"avc1"):
    box = lambda kind, body: struct.pack(">I4s", 8 + len(body), kind) + body
    return box(b"ftyp", b"isom") + box(b"moov", sample) + box(b"mdat", b"data")


def epub(path, title="Poems", author="W. E. Henley", extra=()):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("META-INF/container.xml", '<c><rootfile full-path="a.opf"/></c>')
        z.writestr("a.opf", f'<p xmlns:dc="d"><dc:title>{title}</dc:title><dc:creator>{author}</dc:creator></p>')
        for name, body in extra:
            z.writestr(name, body)


def cbz(path, page=b"page"):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("001.jpg", page)


class Import(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        job.LIBRARY, job.INBOX, job.REVIEW = (str(self.root / p) for p in ("l", "l/inbox", "l/review"))
        job.BOOKS, job.MANGA = str(self.root / "books"), str(self.root / "manga")
        job.ANIME, job.MOVIES, job.TV = (str(self.root / "media" / p) for p in ("anime", "movies", "tv"))
        for p in ("l/inbox/anime", "l/inbox/movies", "l/review", "books", "manga", "media/anime", "media/movies", "media/tv"):
            (self.root / p).mkdir(parents=True)
        job.SETTLE_SECONDS = -1
        self.inbox = self.root / "l/inbox"

    def put(self, name, body):
        target = self.inbox / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(body) if isinstance(body, bytes) else body(target)

    def files(self):
        return sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*") if p.is_file())

    def reason(self, name):
        return (self.root / "l/review" / f"{name}.txt").read_text()

    def assertReviewed(self, name, body, words):
        self.put(name, body)
        self.assertEqual(job.main(), 0)
        kept = self.root / "l/review" / os.path.basename(name)
        self.assertTrue(kept.exists(), self.files())
        self.assertIn(words, self.reason(os.path.basename(name)))

    def test_files_are_named_and_placed(self):
        (self.root / "media/anime/JoJo's Bizarre Adventure (2012) [tvdbid-262954]/Season 06").mkdir(parents=True)
        self.put("x.epub", epub)
        self.put("notes.pdf", b"%PDF-1.4\n%%EOF")
        self.put("[G] Vagabond Vol. 3 (2002).cbz", cbz)
        self.put("Ascension/Tome 1.cbr", b"Rar!\x1a\x07\x00\0\0\x73\0\0" + b"\0" * 20)
        self.put("300 (2006) 1080p.mp4", mp4())
        self.put("JoJos.Bizarre.Adventure.S06E02.mkv", MKV)
        self.put("anime/[G] Hajime no Ippo - 05 [720p].mkv", MKV + b"\0")
        self.assertEqual(job.main(), 0)
        self.assertEqual(self.files(), sorted([
            "books/W. E. Henley - Poems.epub",
            "books/notes.pdf",
            "manga/Ascension/Ascension v01.cbr",
            "manga/Vagabond/Vagabond v03.cbz",
            "media/anime/Hajime no Ippo/Season 01/Hajime no Ippo S01E05.mkv",
            "media/anime/JoJo's Bizarre Adventure (2012) [tvdbid-262954]/Season 06/JoJo's Bizarre Adventure (2012) S06E02.mkv",
            "media/movies/300 (2006)/300 (2006).mp4",
        ]))

    def test_locked_files_go_to_review(self):
        aes = '<e xmlns:n="x"><n:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></e>'
        self.assertReviewed("a.epub", lambda p: epub(p, extra=[("META-INF/encryption.xml", aes)]), "DRM")
        self.assertReviewed("b.epub", lambda p: epub(p, extra=[("META-INF/rights.xml", "<r/>")]), "DRM")
        self.assertReviewed("c.pdf", b"%PDF-1.4\ntrailer <</Encrypt 5 0 R>>\n%%EOF", "protected")
        self.assertReviewed("d (2001).mp4", mp4(b"stsd" + b"\0" * 12 + b"encv"), "DRM")

    def test_scrambled_fonts_are_not_drm(self):
        fonts = '<e xmlns:n="x"><n:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/></e>'
        self.put("a.epub", lambda p: epub(p, extra=[("META-INF/encryption.xml", fonts)]))
        job.main()
        self.assertEqual(self.files(), ["books/W. E. Henley - Poems.epub"])

    def test_duplicates_keep_the_library_copy(self):
        old = self.root / "books/W. E. Henley - Poems.epub"
        old.write_bytes(b"old")
        self.assertReviewed("a.epub", epub, "already")
        self.assertEqual(old.read_bytes(), b"old")
        (self.root / "manga/Vagabond").mkdir()
        (self.root / "manga/Vagabond/Vagabond v01.cbr").write_bytes(b"old")
        self.assertReviewed("vagabond t1.cbz", cbz, "olume 1 is already")
        self.put("Film (2001).mkv", MKV)
        job.main()
        self.assertReviewed("film (2001).mp4", mp4(), "already")
        self.put("anime/Show S01E01-E02.mkv", MKV)
        job.main()
        self.assertReviewed("anime/Show S01E02.mkv", MKV + b"\0", "already")

    def test_same_name_twice_in_review_keeps_both(self):
        self.assertReviewed("a.txt", b"one", "not handled")
        self.put("a.txt", b"two")
        job.main()
        self.assertEqual((self.root / "l/review/a.txt").read_bytes(), b"one")
        self.assertEqual((self.root / "l/review/a (2).txt").read_bytes(), b"two")

    def test_unclear_and_damaged_files_go_to_review(self):
        self.assertReviewed("Vagabond.cbz", cbz, "not clear")
        self.assertReviewed("Vagabond v01-03.cbz", lambda p: cbz(p, b"b"), "several volumes")
        self.assertReviewed("Some Show S01E01.mkv", MKV, "inbox/anime")
        self.assertReviewed("holiday.mp4", mp4(), "not clear")
        self.assertReviewed("Film (2001) cd1.mp4", mp4(), "part")
        self.assertReviewed("cut (2001).mkv", MKV[:-1], "cut off")
        self.assertReviewed("cut (2002).mp4", mp4()[:-1], "cut off")
        self.assertReviewed("bad.epub", b"nope", "damaged")
        self.assertReviewed("Akira v01.cbr", b"nope", "damaged")

    def test_misleading_names_go_to_review(self):
        for number, (name, words) in enumerate({
            "Film (2001) - Trailer.mkv": "trailer",
            "Film.(2002).sample.mkv": "trailer",
            "anime/Vinland Saga (2019) 05.mkv": "not clear",
            "anime/Show (2019) Season 2 - 05.mkv": "season",
            "anime/Show (2019) S2 - 05.mkv": "season",
            "anime/Show (2019) OVA - 05.mkv": "season",
            "anime/Show S2 [1080p] - 05.mkv": "season",
            "anime/Show Final Season - 05.mkv": "season",
            "anime/Show/Season 2/Show - 05.mkv": "season",
            "anime/Show (Season 2) - 05.mkv": "season",
            "anime/Show [S2] - 05.mkv": "season",
            "anime/Show - 05 (2nd Season).mkv": "season",
            "anime/[G] Show S2 (BD 1080p)/[G] Show - 05.mkv": "season",
            "anime/Show (2019) [Ep 05].mkv": "not clear",
            "anime/Show (2019) 1x05.mkv": "not clear",
            "anime/Show (2019) 05v2.mkv": "not clear",
            "anime/Show (2019) [05].mkv": "not clear",
            "anime/Show (2019) Ep.05.mkv": "not clear",
            "anime/Show (2019) - S01 - E05.mkv": "not clear",
            "Film (2001) - Teaser.mkv": "trailer",
            "Film (2001) Trailer1.mkv": "not clear",
            "Film (2001) Behind the Scenes.mkv": "trailer",
            "Dune (2021) Part Two.mkv": "not clear",
            "Vagabond v01~v03.cbz": "several",
            "Vagabond v01 to v03.cbz": "several",
            "Vagabond Tome 1 à 3.cbz": "several",
            "Vagabond Tome 1 et 2.cbz": "several",
            "Vagabond v01, v02.cbz": "several",
            "anime/Show S2 - 05.mkv": "season",
            "anime/Show S01E05.5.mkv": "half",
            "Kingdom - c001 (v01).cbz": "chapter",
            "Vagabond_v01.5.cbz": "half",
            "Batman v2016 001.cbz": "not clear",
        }.items()):
            body = (lambda p, n=number: cbz(p, bytes([n]))) if name.endswith("cbz") else MKV + bytes([number])
            with self.subTest(name):
                self.assertReviewed(name, body, words)

    def test_names_that_only_look_misleading_are_added(self):
        self.put("Vagabond (v01).cbz", cbz)
        self.put("Ascension – Tome 3.cbz", lambda p: cbz(p, b"b"))
        self.put("Blade Runner - 2049 (2017).mkv", MKV)
        self.put("anime/Show S01E01-02.mkv", MKV + b"\0")
        self.put("Other.(2003).1080p.BluRay.x264.DTS [Group].mkv", MKV + b"abc")
        self.put("anime/Show S01E07+E08.mkv", MKV + b"abcd")
        self.put("anime/JoJo (2012) - S06E01 [1080p].mkv", MKV + b"abcde")
        self.put("anime/Show S01E05v2.mkv", MKV + b"\0\0")
        self.put("Film (2001).mp4", mp4(b"udta encased"))
        self.put("C# Primer.pdf", b"%PDF-1.4\n%%EOF")
        self.put("C++ Primer.pdf", b"%PDF-1.4\n%%EOF\n")
        job.main()
        self.assertEqual(self.files(), sorted([
            "books/C# Primer.pdf", "books/C++ Primer.pdf",
            "manga/Ascension/Ascension v03.cbz", "manga/Vagabond/Vagabond v01.cbz",
            "media/anime/Show/Season 01/Show S01E01-E02.mkv", "media/anime/Show/Season 01/Show S01E05.mkv",
            "media/anime/Show/Season 01/Show S01E07-E08.mkv", "media/anime/JoJo (2012)/Season 06/JoJo (2012) S06E01.mkv",
            "media/movies/Other (2003)/Other (2003).mkv",
            "media/movies/Blade Runner - 2049 (2017)/Blade Runner - 2049 (2017).mkv",
            "media/movies/Film (2001)/Film (2001).mp4",
        ]))

    def test_cut_off_pdf_and_odd_xml_go_to_review(self):
        self.assertReviewed("a.pdf", b"%PDF-1.4\n%%EOF" + b"x" * 9000, "cut off")
        def odd(p):
            with zipfile.ZipFile(p, "w") as z:
                z.writestr("META-INF/container.xml", b'<?xml version="1.0" encoding="shift_jis"?><c/>')
        self.assertReviewed("b.epub", odd, "cannot be read")

    def test_file_that_cannot_be_removed_is_not_copied(self):
        self.put("locked/a.pdf", b"%PDF-1.4\n%%EOF")
        os.chmod(self.inbox / "locked", 0o555)
        self.addCleanup(os.chmod, self.inbox / "locked", 0o755)
        self.assertEqual(job.main(), 1)
        self.assertEqual(self.files(), ["l/inbox/locked/a.pdf"])

    def test_files_still_copying_wait(self):
        job.SETTLE_SECONDS = 120
        self.put("a.pdf", b"%PDF-1.4\n%%EOF")
        job.SETTLE_SECONDS, kept = -1, job.SETTLE_SECONDS
        self.put("b.pdf.part", b"%PDF")
        job.SETTLE_SECONDS = kept
        job.main()
        self.assertEqual(self.files(), ["l/inbox/a.pdf", "l/inbox/b.pdf.part"])

    def test_copies_to_another_disk_without_replacing(self):
        real = os.link
        def link(source, target, **options):
            if not os.path.basename(source).endswith(".importing"):
                raise OSError(18, "cross-device")
            real(source, target, **options)
        job.os.link = link
        self.addCleanup(setattr, job.os, "link", real)
        self.put("a.pdf", b"%PDF-1.4\n%%EOF")
        job.main()
        self.assertEqual(self.files(), ["books/a.pdf"])


if __name__ == "__main__":
    unittest.main()
