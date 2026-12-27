"""Exercise both installed Linux formats inside a throwaway X11 and D-Bus session."""
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time

from portable_smoke import check_library


def run(*args):
    return sp.check_output(args, timeout=15, stderr=sp.DEVNULL)


def wait_for(check, label, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (ValueError, sp.CalledProcessError):
            pass
        time.sleep(0.3)
    raise RuntimeError(f"Timed out waiting for {label}")


def media(method, *args):
    return run("gdbus", "call", "--session", "--dest", "org.mpris.MediaPlayer2.truongflix",
               "--object-path", "/org/mpris/MediaPlayer2", "--method", method, *args).decode()


def prop(key):
    return media("org.freedesktop.DBus.Properties.Get", "org.mpris.MediaPlayer2.Player", key)


def position():
    return int(re.search(r"int64 (\d+)", prop("Position"))[1]) / 1_000_000


def pixels():
    return run("import", "-window", "root", "-resize", "800x500!", "-depth", "8", "rgb:-")


def colors(frame):
    return sum(max(r, g, b) - min(r, g, b) > 130
               for r, g, b in zip(frame[::3], frame[1::3], frame[2::3]))


def color_bars(frame):
    # testsrc's central bars are solid. A broken multipass renderer can still
    # produce moving colors while leaving a dark grid across most of the frame.
    xs = range(200, 600, 2)
    ys = range(165, 290, 3)
    samples = ((y * 800 + x) * 3 for y in ys for x in xs)
    dim = sum(max(frame[i:i + 3]) < 140 for i in samples)
    return dim < len(xs) * len(ys) // 10 and colors(frame) > 95000


def source(tmp, binary):
    report = tmp / "source.json"
    env = dict(os.environ, TRUONGFLIX_SOURCE_SMOKE_REPORT=str(report),
               TRUONGFLIX_WAIT_FOR_DISPLAY="1", CI="1")
    proc = sp.Popen([binary], env=env, start_new_session=True)
    try:
        for step in ("panel-ready", "manual-ready"):
            marker = report.with_suffix("." + step)
            wait_for(marker.exists, step, 45)
            def visible():
                frame = pixels()
                # The fixture's blue background must appear over the purple library.
                return sum(b > 44 and g > 21 and r < 27 and b > g and g > r
                           for r, g, b in zip(frame[::3], frame[1::3], frame[2::3])) > 16000
            try:
                wait_for(visible, f"embedded source view ({step})", 12)
            except Exception:
                if os.getenv("RUNNER_TEMP"):
                    dest = Path(os.environ["RUNNER_TEMP"]) / f"playback-{step}.png"
                    sp.run(["import", "-window", "root", str(dest)], timeout=10)
                raise
            marker.unlink()
        if proc.wait(timeout=50) != 0 or '"passed":true' not in report.read_text():
            raise RuntimeError("Source browser smoke failed")
    finally:
        if report.exists():
            print(report.read_text())
        stop(proc)


def stop(proc):
    # AppImage --extract-and-run leaves the launcher waiting on a child.
    # Stop both before the second installer claims the single-instance bus.
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=8)
    except sp.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
    except ProcessLookupError:
        proc.wait()


def playback(tmp, binary, mode, *, label=None):
    label = label or mode
    print(f"Testing {binary.name} ({label})", flush=True)
    work = tmp / label
    work.mkdir()
    env = dict(os.environ, TRUONGFLIX_PLAYBACK_PROBE=str(work), TRUONGFLIX_PLAYER_DEBUG="1",
               TRUONGFLIX_AUTOPLAY=str(tmp / "Colors.mp4"), XDG_CONFIG_HOME=str(work / "config"),
               XDG_DATA_HOME=str(work / "data"), XDG_CACHE_HOME=str(work / "cache"))
    if mode != "auto":
        env["TRUONGFLIX_SOFTWARE_VIDEO"] = "1" if mode == "software" else "0"
    if mode == "Zink":
        # Exercise GTK's video-to-WebView transition over Mesa's Vulkan backend.
        env["MESA_LOADER_DRIVER_OVERRIDE"] = "zink"
    log = work / "player.log"
    with log.open("wb") as stderr:
        proc = sp.Popen([binary, "--playback-smoke"], env=env, stderr=stderr, start_new_session=True)
    try:
        def playing():
            if proc.poll() is not None:
                raise RuntimeError(f"{binary.name} exited during startup ({proc.returncode})")
            return "Playing" in prop("PlaybackStatus")
        wait_for(playing, "playing media", 75)
        renderer = "OpenGL" if mode in ("OpenGL", "Zink") else "software"
        output = log.read_text(errors="replace")
        if mode == "Zink" and "OpenGL renderer: zink" not in output:
            raise RuntimeError("Mesa Zink was not active")
        if f"[player] Using {renderer} video" not in output:
            raise RuntimeError(f"{mode} playback did not use the expected {renderer} renderer")
        wait_for(lambda: run("pactl", "list", "short", "sink-inputs").strip(), "audio stream")
        wait_for(lambda: color_bars(pixels()), "native video", 30)
        # MPRIS reports the position at the last state change. Check the
        # moving test pattern directly while the media session is playing.
        def picture():
            return pixels()[175 * 2400:395 * 2400:17]
        start = picture()
        time.sleep(1)
        wait_for(lambda: sum(abs(a - b) > 40 for a, b in zip(start, picture())) > 350, "moving picture")
        media("org.mpris.MediaPlayer2.Player.Pause")
        wait_for(lambda: "Paused" in prop("PlaybackStatus") and position() > 0, "system pause")
        paused = position()
        window = run("xdotool", "search", "--onlyvisible", "--name", "^TruongFlix$").decode().splitlines()[-1]
        run("xdotool", "windowactivate", "--sync", window, "key", "Right")
        # With a long GOP, a keyframe-only skip can miss by several seconds.
        # Check both the remote/keyboard path and the MPRIS offset in microseconds.
        def seeked(target):
            wait_for(lambda: abs(position() - target) < 0.3, f"seek to {target:.2f}s")
            # Let mpv settle on the actual frame after reporting the requested time.
            time.sleep(0.7)
            actual = position()
            if abs(actual - target) >= 0.3:
                raise RuntimeError(f"Seek to {target:.2f}s settled at {actual:.2f}s")

        seeked(paused + 10)
        media("org.mpris.MediaPlayer2.Player.Seek", "4250000")
        seeked(paused + 14.25)
        run("xdotool", "key", "Left")
        seeked(paused + 4.25)
        run("xdotool", "mousemove", "--window", window, "655", "622")

        def controls():
            # Pause/seek icons in the toolbar occupy the letterbox below the frame.
            bottom = pixels()[450 * 800 * 3:]
            return sum(min(rgb) > 160 for rgb in zip(bottom[::3], bottom[1::3], bottom[2::3])) > 35

        wait_for(controls, "controls over picture", 3)
        run("xdotool", "key", "space")
        wait_for(lambda: "Playing" in prop("PlaybackStatus"), "keyboard resume")
        run("xdotool", "key", "Escape")
        def library():
            frame = pixels()
            return colors(frame) < 14000 and max(frame[135 * 2400:350 * 2400]) > 160
        wait_for(library, "return to library")
        assert proc.poll() is None, "The player exited unexpectedly"
        print(f"{mode} video, audio, media keys, seek, overlay and return to library passed")
    except Exception:
        # This is the isolated Xvfb desktop showing only our generated fixture.
        if os.getenv("RUNNER_TEMP"):
            dest = Path(os.environ["RUNNER_TEMP"]) / f"playback-{label}.png"
            sp.run(["import", "-window", "root", str(dest)], timeout=10)
        sp.run(["xdotool", "search", "--onlyvisible", "--name", "^TruongFlix$", "getwindowgeometry"])
        print(f"Window frame contains {colors(pixels())} saturated pixels of 400000")
        raise
    finally:
        stop(proc)
        print(log.read_text(errors="replace"), file=sys.stderr)


with tempfile.TemporaryDirectory() as directory:
    tmp = Path(directory)
    if sys.argv[1] == "source":
        source(tmp, Path(sys.argv[2]).resolve())
    else:
        sp.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24",
                "-f", "lavfi", "-i", "sine=frequency=440", "-t", "70", "-pix_fmt", "yuv420p",
                "-c:v", "libx264", "-preset", "ultrafast", "-g", "240", "-c:a", "aac", str(tmp / "Colors.mp4")],
               check=True, timeout=90)
        failures = []
        cases = [(sys.argv[2], "auto"), (sys.argv[3], "software"),
                 (sys.argv[2], "OpenGL"), (sys.argv[3], "Zink")]
        for file, mode in cases:
            try:
                playback(tmp, Path(file).resolve(), mode)
            except Exception as failure:
                failures.append(failure)
        if failures:
            raise ExceptionGroup("Installed Linux playback", failures)

        # Exercise the same AppImage with portable storage explicitly enabled.
        # Give each launch fresh desktop XDG paths so neither can reuse the
        # other's library unless it actually uses the adjacent .home folder.
        image = tmp / "Portable drive" / "TruongFlix.AppImage"
        image.parent.mkdir()
        shutil.copy2(sys.argv[2], image)
        image.with_suffix(".AppImage.home").mkdir()
        for label in ("portable", "portable-restart"):
            if label == "portable-restart":
                image = image.parent.rename(tmp / "Moved drive") / image.name
            playback(tmp, image, "software", label=label)
            check_library(image.with_suffix(".AppImage.home") / "TruongFlix", restart=label == "portable-restart")
            if (tmp / label / "data/TruongFlix/data/truongflix.db").exists():
                raise RuntimeError("Portable AppImage opened the desktop library")
