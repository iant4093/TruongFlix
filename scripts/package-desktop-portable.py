"""Package the Windows desktop executable and the same resources as its installer."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED


def package(root):
    tauri = root / "src-tauri"
    archive = root / "release-assets" / "TruongFlix-Windows-Portable-x64.zip"
    archive.parent.mkdir(exist_ok=True)
    # Stage only release inputs. The build tree can include test profiles, caches
    # and other tools that must never ship in a portable copy.
    files = {
        "TruongFlix.exe": tauri / "target/release/truongflix.exe",
        "libmpv-2.dll": tauri / "libmpv/libmpv-2.dll",
        "LICENSE": root / "LICENSE",
    }
    for name, source in [
        ("trailer-runtime", "bin/trailer-runtime"),
        ("remux-runtime", "bin/remux-runtime"),
        ("trailer-licenses", "bin/licenses"),
        ("source-filters", "resources/source-filters"),
    ]:
        folder = tauri / source
        for file in sorted(folder.rglob("*")):
            if file.is_symlink():
                raise ValueError(f"Unexpected link in Windows resources: {file}")
            if file.is_file():
                files[f"{name}/{file.relative_to(folder).as_posix()}"] = file

    for name in [
        "TruongFlix.exe", "libmpv-2.dll", "trailer-runtime/yt-dlp.exe", "trailer-runtime/deno.exe",
        "trailer-runtime/_internal/base_library.zip", "remux-runtime/ffmpeg.exe",
        "remux-runtime/FFmpeg-LICENSE.txt", "remux-runtime/FFmpeg-build.txt",
        "trailer-licenses/yt-dlp-LICENSE.txt", "trailer-licenses/deno-LICENSE.md",
        "source-filters/easylist.txt", "source-filters/easyprivacy.txt",
    ]:
        if name not in files or not files[name].stat().st_size:
            raise ValueError(f"Missing portable resource: {name}")

    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as out:
        out.writestr("TruongFlix/TruongFlix.portable", b"1\n")
        for name, file in files.items():
            out.write(file, f"TruongFlix/{name}")
    with ZipFile(archive) as saved:
        damaged = saved.testzip()
        if damaged:
            raise ValueError(f"Damaged portable file: {damaged}")
    print(f"Packaged {archive.name} ({archive.stat().st_size} bytes)")


if __name__ == "__main__":
    package(Path(__file__).resolve().parents[1])
