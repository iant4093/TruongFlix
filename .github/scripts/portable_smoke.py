"""Check the disposable library after each packaged portable playback test."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys


def check_library(root, restart):
    database = root / "data/truongflix.db"
    movies = root / "downloads/Test movies"
    if not (root / "data/webview").is_dir() or not (root / "data/.portable-id").is_file():
        raise RuntimeError("The portable copy did not isolate its webview and credential namespace")
    # Open only an existing file. Creating a new SQLite file can mask a launch
    # that accidentally used the installed application's library.
    with closing(sqlite3.connect(database.as_uri() + "?mode=rw", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise RuntimeError("Portable library failed its integrity check")
        name = db.execute("SELECT name FROM profiles ORDER BY id LIMIT 1").fetchone()
        if not name:
            raise RuntimeError("The desktop app did not initialize the portable library")
        if restart:
            if name != ("Portable test",):
                raise RuntimeError("The portable profile was lost on the next launch")
            saved = db.execute("SELECT value FROM settings WHERE key='torrent_movies_dir'").fetchone()
            if not saved or not movies.samefile(saved[0]):
                raise RuntimeError("The portable library did not follow its new location")
        else:
            # A second playback test after moving the folder must reuse this
            # profile and update the old absolute download location.
            movies.mkdir(parents=True)
            with db:
                db.execute("UPDATE profiles SET name='Portable test' WHERE id=(SELECT MIN(id) FROM profiles)")
                db.execute("INSERT OR REPLACE INTO settings VALUES ('torrent_movies_dir', ?)", (str(movies),))


if __name__ == "__main__":
    folder = Path(sys.argv[1]).resolve()
    if os.getenv("GITHUB_ACTIONS") != "true" or not folder.is_relative_to(Path(os.environ["RUNNER_TEMP"]).resolve()):
        raise RuntimeError("Only use the temporary CI fixture")
    check_library(folder, restart=sys.argv[2] == "restart")
