"""Run after building linux/target/messenger. Uses a private headless seat and fixture."""
from contextlib import ExitStack
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import select
import subprocess as sp
from tempfile import TemporaryDirectory
import sys
import time
from urllib.parse import urlsplit

root = Path(__file__).resolve().parents[1]
rune = Path(os.environ.get("DERPL", root.parents[1] / "DerpL")) / "tests/rune"
output = Path(os.environ.get("DERP_TEST_OUTPUT", root / "target/parity"))
output.mkdir(parents=True, exist_ok=True)


def controls(tmp):
    sources = []
    for protocol in ("input-method-unstable-v2", "virtual-keyboard-unstable-v1", "wlr-virtual-pointer-unstable-v1"):
        for mode, suffix in (("client-header", ".h"), ("private-code", ".c")):
            sp.run(["wayland-scanner", mode, rune / "xml" / (protocol + ".xml"),
                    tmp / (protocol + suffix)], check=True)
        sources.append(tmp / (protocol + ".c"))
    sp.run(["cc", "-I", tmp, rune / "ime.c", *sources, "-lwayland-client", "-lxkbcommon",
            "-o", tmp / "controls"], check=True)


def wait_for(get, expected=bool):
    limit = time.monotonic() + 6
    while True:
        actual = get()
        if expected(actual):
            return actual
        if time.monotonic() >= limit:
            raise TimeoutError(str(actual)[:200])
        time.sleep(.04)


with TemporaryDirectory(prefix="dm-input-") as directory, ExitStack() as stack:
    tmp = Path(directory)
    controls(tmp)
    env = dict(PATH=os.environ["PATH"], HOME=directory, XDG_RUNTIME_DIR=directory,
               XDG_CONFIG_HOME=directory, LANG="C.UTF-8", XKB_DEFAULT_LAYOUT="us",
               DBUS_SESSION_BUS_ADDRESS="unix:path=" + directory + "/absent",
               PULSE_SERVER="unix:" + directory + "/absent")

    paste_text = sys.argv[1:] in (["--paste-us"], ["--paste-ru"])
    if paste_text:
        env["XKB_DEFAULT_LAYOUT"] = sys.argv[1].split("-")[-1]

    def start(args, **options):
        process = stack.enter_context(sp.Popen(args, cwd=root, env=env.copy(), **options))
        stack.callback(process.terminate)
        return process

    config = tmp / "sway.conf"
    picker_latency = sys.argv[1:] == ["--picker-latency"]
    frames = picker_latency or sys.argv[1:] == ["--frame-latency"]
    scaled_wheel = sys.argv[1:] == ["--wheel-scaled"]
    mode = "1649x1225 scale 1.6" if frames or scaled_wheel else "937x696"
    config.write_text(f"swaybg_command -\noutput * mode {mode}\ndefault_border none\nseat seat0 fallback true\nxwayland disable\n")
    env.update(WLR_BACKENDS="headless", WLR_RENDERER="pixman", WLR_LIBINPUT_NO_DEVICES="1")
    sway = start(["sway", "-c", config], stdout=sp.DEVNULL)
    env["SWAYSOCK"] = str(wait_for(lambda: next(tmp.glob(f"sway-ipc.*.{sway.pid}.sock"), None)))
    env["WAYLAND_DISPLAY"] = wait_for(lambda: next((p.name for p in tmp.glob("wayland-*") if p.is_socket()), None))
    # Keep one keyboard connected throughout. Creating it for each word may
    # send the first key before the client binds wl_keyboard.
    seat = start([tmp / "controls", "--controls"], stdin=sp.PIPE, stdout=sp.PIPE, text=True)
    if not select.select([seat.stdout], [], [], 4)[0] or seat.stdout.readline().strip() != "ready":
        raise RuntimeError("Rune virtual seat unavailable")
    log = tmp / "fixture.log"
    env.update(DERP_TEST_PORT="0", DERP_TEST_SEND_RETRY="1", DERP_TEST_DRAFT_RETRY="1", DERP_TEST_DELIVERY="1")
    link_entities = sys.argv[1:] == ["--link-entities"]
    thread_links = sys.argv[1:] == ["--thread-links"]
    if thread_links:
        env["DERP_TEST_THREAD_LINKS"] = "1"
    if link_entities:
        env["DERP_TEST_LINK_ENTITIES"] = "1"
    edit_switch = sys.argv[1:] in (["--edit-switch-success"], ["--edit-switch-failure"], ["--edit-switch-early"])
    if edit_switch:
        env["DERP_TEST_EDIT_SWITCH"] = "success" if sys.argv[1].endswith("success") else "failure"
    if sys.argv[1:] == ["--planner"]:
        env.update(DERP_TEST_KIT="1", DERP_TEST_FORM="1")
    if sys.argv[1:] == ["--chat-matrix"]:
        env.update(DERP_TEST_KIT="1", DERP_TEST_FORM="1", DERP_TEST_MEDIA="1", DERP_TEST_RICH="1")
    if sys.argv[1:] in (["--prepend"], ["--wheel"]) or scaled_wheel:
        env.update(DERP_TEST_HISTORY="prepend")
    if sys.argv[1:] == ["--history-edit"]:
        env.update(DERP_TEST_HISTORY="edit")
    if sys.argv[1:] == ["--thread-refresh"]:
        env.update(DERP_TEST_TOPICS="1", DERP_TEST_DEEP="1")
    if sys.argv[1:] in (["--thread-position"], ["--thread-edit-switch"], ["--paste-ru"], ["--paste-us"]):
        env.update(DERP_TEST_THREAD_POSITION="1")
    if sys.argv[1:] == ["--thread-retry"]:
        env.update(DERP_TEST_THREAD_RETRY="1")
    if sys.argv[1:] in (["--thread-denied"], ["--thread-twice"]):
        env.update(DERP_TEST_THREAD_RETRY=sys.argv[1].split("-")[-1])
    if sys.argv[1:] == ["--dates"]:
        env.update(DERP_TEST_DATE_RANGE="1", TZ="Europe/Moscow")
    headers = sys.argv[1:] in (["--headers-dark"], ["--headers-light"])
    panes = sys.argv[1:] in (["--panes-dark"], ["--panes-light"])
    splitter = sys.argv[1:] in (["--split-dark"], ["--split-light"])
    if headers or panes or splitter:
        theme = sys.argv[1].split("-")[-1]
        env.update(DERP_TEST_LIGHT="1" if theme == "light" else "0")
    still_gifs = sys.argv[1:] == ["--gifs-reduced"]
    if still_gifs:
        env["GSETTINGS_BACKEND"] = "keyfile"
        sp.run(["gsettings", "set", "org.gnome.desktop.interface", "enable-animations", "false"],
               env=env, check=True)
    if sys.argv[1:] == ["--rails"]:
        env["DERP_TEST_RAILS"] = "1"
    if headers or still_gifs or sys.argv[1:] in (["--gallery"], ["--expressions"], ["--rails"], ["--copy-image"]):
        env.update(DERP_TEST_MEDIA="1")
    if still_gifs or sys.argv[1:] == ["--expressions"]:
        env["DERP_TEST_GIF_GRID"] = "1"
    if sys.argv[1:] == ["--cached-pins"]:
        env.update(DERP_TEST_PINS="4", DERP_TEST_PIN_DELAY="760")
    gif_state = sys.argv[1:] in (["--gifs-error"], ["--gifs-empty"])
    if gif_state:
        env["DERP_TEST_GIF_STATE"] = sys.argv[1].split("-")[-1]
    if sys.argv[1:] == ["--folder-return"]:
        env.update(DERP_TEST_FOLDERS="1", DERP_TEST_ARCHIVE="1")
    fixture = start(["node", "tests/parity.mjs"], stdout=stack.enter_context(log.open("w")))
    origin = wait_for(lambda: next((line[8:] for line in log.read_text().splitlines() if line.startswith("fixture ")), None))
    env["DERP_PORT"] = str(urlsplit(origin).port)
    opener = "/usr/bin/false"
    def launch(*args):
        return start(["bwrap", "--bind", "/", "/", "--dev", "/dev", "--ro-bind", opener,
                      "/usr/bin/xdg-open",
                      "--", os.environ.get("DERP_TEST_BINARY", "./target/messenger"), *args])

    def click(x, y, width=937, height=696):
        for state in (1, 0):
            print(round(x * 800 / width), round(y * 450 / height), state, file=seat.stdin, flush=True)

    def drafts():
        conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
        try:
            conn.request("GET", "/api/chats/rc%3A3/drafts")
            return {d["thread"]: d["text"] for d in json.load(conn.getresponse())}
        finally:
            conn.close()

    def type_draft(scope, name):
        for code in (32, 19, 30, 33, 20):  # draft
            print(-1, code, 0, file=seat.stdin, flush=True)
        result = wait_for(drafts, lambda rows: rows.get(scope) == "draft")
        sp.run(["grim", output / f"native-input-{name}.png"], env=env, check=True, timeout=3)
        print(name, result)

    def close(app):
        sp.run(["swaymsg", '[title="^DerpMessenger$"] kill'], env=env, check=True,
               stdout=sp.DEVNULL, timeout=3)
        if app.wait(timeout=6) != 0:
            raise RuntimeError(f"Client exited with {app.returncode}")

    if sys.argv[1:] == ["--chat-matrix"]:
        from PIL import Image, ImageChops, ImageStat
        from urllib.parse import quote
        pairs = Path(os.environ.get("DERP_TEST_OUTPUT", root / "target/chat-matrix"))
        pairs.mkdir(exist_ok=True)
        rooms = dict(zip("weekend notes photos albums documents polls contacts format blocks spoilers clips video audio rich".split(),
                         [f"tg:{i}" for i in (1, 2, *range(5, 16), 25)], strict=True))
        rooms.update(team="rc:3", releases="rc:4", planner="rc:22", sam="rc:dm-sam")
        for name, room in rooms.items():
            before = log.read_text().count(f"GET {room} open")
            app = launch(origin + "/?chat=" + quote(room, safe=""))
            wait_for(log.read_text, lambda s: s.count(f"GET {room} open") > before)
            print(798,448,-1,file=seat.stdin,flush=True)
            for width, height in ((937,696),(428,690)):
                sp.run(["swaymsg","output","*","mode",f"{width}x{height}"],env=env,check=True,stdout=sp.DEVNULL)
                time.sleep(.8 if width == 937 else .45)
                path = pairs / f"{name}-{width}.png"
                sp.run(["grim", path], env=env, check=True)
                with Image.open(path) as raw, Image.open(root / "target/parity" / ("web-current-" + path.name)) as ref:
                    assert raw.size == (width, height) and abs(ref.width/ref.height-width/height)<.01
                    region = (312 if width == 937 else 0, 0, width, height)
                    web = ref.convert("RGB").resize(raw.size,Image.Resampling.LANCZOS).crop(region)
                    native = raw.convert("RGB").crop(region)
                    pair = Image.new("RGB", (web.width*2,height))
                    pair.paste(web)
                    pair.paste(native,(web.width,0))
                    pair.save(pairs / ("compare-" + path.name), compress_level=1)
                    print(path.stem,round(sum(ImageStat.Stat(ImageChops.difference(web,native)).mean)/3,3),flush=True)
            close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--folder-return"]:
        from PIL import Image
        def enter(*args):
            app = launch(*args)
            wait_for(lambda: b"DerpMessenger" in sp.check_output(["swaymsg","-t","get_tree","-r"],env=env))
            time.sleep(.65)
            return app

        def sidebar(name):
            print(750, 300, -1, file=seat.stdin, flush=True)
            time.sleep(.4)
            path = output / f"native-folder-return-{name}.png"
            sp.run(["grim", path], env=env, check=True)
            return Image.open(path).convert("RGB").crop((0,0,311,696))

        def search_empty(scope, *line_tops):
            click(143, 23)
            for _ in range(4):
                print(-1, 44, 0, file=seat.stdin, flush=True)  # zzzz
            empty = sidebar(scope + "-empty")
            click(198, 23)  # clear search
            # DerpBird at 937x696. Measure the ink inside each expected
            # line, allowing fractional placement and rasterizer differences.
            for top in line_tops:
                line = empty.crop((80, top, 300, top + 30)).convert("L")
                ink = line.point(lambda v: 255 if v > 110 else 0).getbbox()
                assert ink and 2 <= ink[1] <= 8 and ink[3] <= 21 and ink[2] - ink[0] > 95, (scope, top, ink)

        app = enter()
        search_empty("split", 100, 427)
        time.sleep(.25)
        click(290,64)
        time.sleep(.2)
        click(290,391)
        archives = sidebar("archives")
        click(35,90)
        team = sidebar("team")
        search_empty("team", 59)
        time.sleep(.25)
        click(35,30)
        returned = sidebar("all")
        click(35,90)
        time.sleep(.25)
        click(150,133)
        wait_for(log.read_text, lambda s: "GET rc:3 open" in s)
        click(240,24)
        filtered = sidebar("filtered")
        close(app)
        before = log.read_text().count("GET rc:3 open")
        app = enter()
        restored = sidebar("restored")
        close(app)
        print("archives preserved", archives == returned, "filters restored", filtered == restored, flush=True)
        assert archives != team and archives == returned
        assert filtered != team and filtered == restored
        assert log.read_text().count("GET rc:3 open") > before
        app = enter(origin + "/?account=tg&archive=1&chat=tg%3A100")
        scoped = sidebar("scoped")
        assert "GET tg:100 open" in log.read_text()
        search_empty("archive", 96)
        time.sleep(.25)
        click(130,70)
        active = sidebar("active")
        assert scoped != active
        click(130,120)
        wait_for(log.read_text,lambda s: "GET tg:1 open" in s)
        close(app)
        def resize(width):
            sp.run(["swaymsg","output","*","mode",f"{width}x696"],env=env,check=True,stdout=sp.DEVNULL)
            time.sleep(.2)
        resize(390)
        before = log.read_text().count("GET tg:1 open")
        app = enter(origin + "/?dialogs=1")
        sidebar("narrow")
        assert log.read_text().count("GET tg:1 open") == before
        close(app)
        app = enter()
        assert log.read_text().count("GET tg:1 open") == before
        resize(937)
        wait_for(log.read_text,lambda s: s.count("GET tg:1 open") > before)
        sidebar("wide")
        close(app)
        sys.exit(0)

    if frames:
        import re
        import statistics

        # Use the client-side timestamps for both boundaries. The first
        # surface commit is not a presentation timestamp or a completed animation.
        prefs = tmp / "derp-messenger/layout/window.json"
        prefs.parent.mkdir(parents=True, exist_ok=True)
        prefs.write_text('{"csd":false,"zoom":110}')
        trace = tmp / "events.log"
        env["WAYLAND_DEBUG"] = "client"
        app = start([os.environ.get("DERP_TEST_BINARY", "./target/messenger")],
                    stderr=stack.enter_context(trace.open("w")))
        del env["WAYLAND_DEBUG"]
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.6)
        click(95, 110)
        time.sleep(.6)
        actions = [("settings", 286, 24), ("details", 910, 24), ("emoji", 864, 665)]
        cycles = 6
        if picker_latency:
            click(864, 665)
            time.sleep(.21)
            sp.run(["grim", output / "native-frame-first-emoji.png"], env=env, check=True)
            actions = [("stickers", 735, 606), ("emoji-return", 620, 606)]
            cycles = 3
        for cycle in range(cycles):
            for name, x, y in actions:
                click(x, y)
                time.sleep((.37 if name == "stickers" else .30) if picker_latency else .41)
                if cycle == 0:
                    sp.run(["grim", output / f"native-frame-{name}.png"], env=env, check=True)
                if not picker_latency:
                    print(-1, 1, 0, file=seat.stdin, flush=True)
                    time.sleep(.36)
        close(app)
        lines = trace.read_text()
        surface = re.search(r"get_xdg_surface\(.*?, (wl_surface#\d+)\)", lines)[1]
        rows = []
        released = None
        for line in lines.splitlines():
            match = re.match(r"\[(\d+):(\d+):([.\d]+)\]", line)
            if not match:
                continue
            h, m, sec = map(float, match.groups())
            tick = (3600 * h + 60 * m + sec) * 1000
            if re.search(r"wl_pointer#\d+\.button\(.*272, 0\)", line):
                released = tick
            elif released is not None and surface + ".commit()" in line:
                rows.append(round((tick - released) % 86400000, 2))
                released = None
        assert len(rows) == 1 + int(picker_latency) + cycles * len(actions), rows
        if picker_latency:
            print("first emoji release to commit (ms)", rows.pop(1))
        for i, (name, _, _) in enumerate(actions):
            values = rows[i + 1::len(actions)]
            print(name, "release to commit (ms)", values, "median", statistics.median(values))
        sys.exit(0)

    def open_chat():
        before = log.read_text().count("GET rc:3 open")
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        time.sleep(.45)
        click(96, 438)
        wait_for(log.read_text, lambda s: s.count("GET rc:3 open") > before)
        time.sleep(.25)
        return app

    def resize(width, height=696):
        sp.run(["swaymsg", "output", "*", "mode", f"{width}x{height}"], env=env,
               stdout=sp.DEVNULL, check=True, timeout=3)
        time.sleep(.3)

    def write_video(frames, name):
        movie = tmp / "frames.txt"
        movie.write_text("".join(
            f"file '{a}'\noption framerate 120\nduration {b.stat().st_mtime - a.stat().st_mtime:.6f}\n"
            for a, b in zip(frames, frames[1:])) + f"file '{frames[-1]}'\n")
        sp.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", movie,
                "-vf", "fps=60,pad=ceil(iw/2)*2:ih", "-pix_fmt", "yuv420p", "-c:v", "libx264",
                output / name], check=True, env=env, timeout=20)

    if sys.argv[1:] == ["--cached-pins"]:
        from PIL import Image, ImageChops
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        def snapshot(name, delay):
            time.sleep(delay)
            path = output / f"native-{name}.png"
            sp.run(["grim", path], env=env, check=True, timeout=3)
            with Image.open(path) as im:
                return im.convert("RGB").crop((315, 47, 935, 625))
        time.sleep(.48)
        click(87, 111)
        initial = snapshot("pinned-bar", 1.15)
        click(87, 111)
        repeated = snapshot("same-room", .16)
        assert not ImageChops.difference(initial, repeated).getbbox()
        assert log.read_text().count("GET tg:1 open") == 1
        click(93, 163)
        other = snapshot("other-chat", .38)
        assert ImageChops.difference(initial, other).getbbox()
        click(87, 111)
        cached = snapshot("cached-chat-pins", .2)
        refreshed = snapshot("cached-pins-refreshed", .94)
        assert log.read_text().count("GET tg:1 open") == 2
        for frame in (cached, refreshed):
            assert not ImageChops.difference(initial, frame).getbbox()
        click(910, 69)
        next_pin = snapshot("pinned-bar-next", .35)
        assert ImageChops.difference(initial, next_pin).crop((0, 0, 485, 44)).getbbox()
        close(app)
        sys.exit(0)

    if still_gifs or sys.argv[1:] == ["--expressions"] or gif_state:
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.5)
        click(87, 111)
        wait_for(log.read_text, lambda lines: "GET tg:1 open" in lines)
        time.sleep(.45)
        click(87, 111)
        time.sleep(.35)
        assert log.read_text().count("GET tg:1 open") == 1
        if still_gifs:
            from io import BytesIO
            from PIL import Image, ImageChops
            def grid():
                data = sp.check_output(["grim", "-t", "ppm", "-g", "570,248 330x270", "-"], env=env)
                return Image.open(BytesIO(data)).convert("RGB")
            for attempt in range(2):
                click(864 if not attempt else 623, 665 if not attempt else 606)
                time.sleep(.45)
                click(853, 606)
                time.sleep(.95)
                shot = grid()
                shot.save(output / f"native-reduced-gifs-{attempt}.png")
                for left in (10, 184):
                    for top in (5, 110, 228):
                        tile = shot.crop((left, top, left+130, top+35))
                        assert len(tile.getcolors(5000)) > 100, ("Missing GIF poster", left, top)
                if attempt:
                    assert not ImageChops.difference(original, shot).getbbox(), "Changed after reopen"
                original = shot
                time.sleep(.47)
                assert not ImageChops.difference(shot, grid()).getbbox(), "Autoplay with reduced motion"
            close(app)
            sys.exit(0)
        if gif_state:
            from PIL import Image, ImageChops
            click(864, 665)
            time.sleep(.4)
            click(853, 606)
            def capture_picker(name):
                path = output / f"native-{name}.png"
                sp.run(["grim", path], env=env, check=True, timeout=3)
                with Image.open(path) as image:
                    return image.convert("RGB")
            time.sleep(.4)
            loading = capture_picker("expression-loading")
            time.sleep(.85)
            error = env["DERP_TEST_GIF_STATE"] == "error"
            result = capture_picker("expression-error" if error else "gifs-empty")
            diff = ImageChops.difference(loading, result)
            assert diff.crop((630, 225, 870, 305)).getbbox()
            assert bool(diff.crop((745, 640, 902, 671)).getbbox()) == error
            close(app)
            sys.exit(0)
        for tab, x, y in (("emoji", 864, 665), ("stickers", 735, 606), ("gifs", 853, 606)):
            click(x, y)
            time.sleep(.7)
            sp.run(["grim", output / f"native-picker-{tab}.png"], env=env, check=True)
        # Observe the first painted emoji row instead of sleeping through a stall.
        from io import BytesIO
        from PIL import Image
        def emoji_visible():
            data = sp.check_output(["grim", "-t", "ppm", "-g", "566,252 348x224", "-"],
                                   env=env, timeout=2)
            with Image.open(BytesIO(data)) as frame:
                return sum(n for n, (r,g,b) in frame.resize((174,112)).getcolors(174*112)
                           if r > 218 and g > 130 and b < 100) > 500

        assert not emoji_visible()
        started = time.monotonic()
        click(622, 606)
        wait_for(emoji_visible)
        elapsed = time.monotonic() - started
        print(f"GIFs → Emoji, first visible grid: {elapsed*1000:.0f} ms")
        assert elapsed < .5, "Emoji grid stalled after leaving GIFs"
        click(853, 606)
        wait_for(emoji_visible, lambda visible: not visible)
        for code in (46, 30, 20):
            print(-1, code, 0, file=seat.stdin, flush=True)
        wait_for(log.read_text, lambda lines: "gif search" in lines)
        time.sleep(.7)
        sp.run(["grim", output / "native-picker-search.png"], env=env, check=True)
        click(625, 272)
        wait_for(log.read_text, lambda lines: "sent animation" in lines)
        time.sleep(.5)
        sp.run(["grim", output / "native-picker-sent.png"], env=env, check=True)
        close(app)
        sys.exit(0)

    if thread_links or link_entities or sys.argv[1:] in (["--links"], ["--links-gio"]):
        # Only the test handler is available, even when testing the real gio binary.
        apps = tmp / "data/applications"
        apps.mkdir(parents=True)
        env.update(XDG_DATA_HOME=str(tmp/"data"), XDG_DATA_DIRS=str(tmp/"data"),
                   GIO_USE_VFS="local", GSETTINGS_BACKEND="memory", NO_AT_BRIDGE="1",
                   GSETTINGS_SCHEMA_DIR="/usr/share/glib-2.0/schemas")
        handler = tmp / "browser"
        handler.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$HOME/portal.log"\n')
        handler.chmod(0o755)
        (apps / "test.desktop").write_text(f"[Desktop Entry]\nType=Application\nName=Test\nExec={handler} %U\nMimeType=x-scheme-handler/https;\n")
        (tmp / "mimeapps.list").write_text("[Default Applications]\nx-scheme-handler/https=test.desktop;\n")
        assert "test.desktop" in sp.check_output(["gio","mime","x-scheme-handler/https"],env=env,text=True).splitlines()[0]
        if sys.argv[1] == "--links-gio":
            env["TEST_NO_OPEN_URI"] = "1"
        # Private bus with a recording portal. Never launch a desktop browser.
        bus = start(["dbus-daemon", "--session", "--nofork", "--print-address=1"], stdout=sp.PIPE, text=True)
        env["DBUS_SESSION_BUS_ADDRESS"] = bus.stdout.readline().strip()
        assert env["DBUS_SESSION_BUS_ADDRESS"].startswith("unix:")
        calls = tmp / "portal.log"
        portal = start([sys.executable, "-c", """
import os, dbus, dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib
DBusGMainLoop(set_as_default=True)
class Portal(dbus.service.Object):
    @dbus.service.method("org.freedesktop.portal.OpenURI", in_signature="ssa{sv}", out_signature="o")
    def OpenURI(self, parent, uri, options):
        print(uri, flush=True)
        return "/org/freedesktop/portal/desktop/request/test/link"
name = dbus.service.BusName("org.freedesktop.portal.Desktop", dbus.SessionBus())
# Match a desktop with a running portal that doesn't export OpenURI.
service = dbus.service.Object if os.getenv("TEST_NO_OPEN_URI") else Portal
portal = service(name, "/org/freedesktop/portal/desktop")
print("ready", flush=True)
GLib.MainLoop().run()
"""], stdout=stack.enter_context(calls.open("w")))
        wait_for(calls.read_text)
        opener = tmp / "old-opener"
        opener.write_text('#!/bin/sh\necho "xdg-open $1" >> "$HOME/portal.log"\n')
        opener.chmod(0o755)
        if thread_links:
            app = open_chat()
            click(413,489)
            time.sleep(.65)
            sp.run(["grim", output / "native-thread-links.png"], env=env, check=True)
            targets = [(590,188,"https://example.org/plan!"), (883,237,"https://example.org/notes?"),
                       (800,280,"https://example.org/help")]
        else:
            app = launch()
            wait_for(lambda: b"DerpMessenger" in sp.check_output(["swaymsg","-t","get_tree","-r"],env=env))
            time.sleep(.5)
            click(87, 111)
            wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
            time.sleep(.5)
            targets = [(662,284,"https://example.org/maps/park"),(600,460,"https://example.org/notes")]
        for i, (x, y, url) in enumerate(targets):
            click(x,y)
            time.sleep(.35)
            print("link events", calls.read_text(), flush=True)
            for state in (3, 2):
                print(round(x*800/937), round(y*450/696), state, file=seat.stdin, flush=True)
            time.sleep(.4)
            sp.run(["grim", output / f"native-{sys.argv[1][2:]}-menu-{i}.png"], env=env, check=True)
            assert calls.read_text().splitlines()[-1] == url
            click(min(x,937-186)+65,y+52)
            time.sleep(.25)
            assert sp.check_output(["wl-paste","--no-newline"],env=env,timeout=3).decode() == url
        assert calls.read_text().splitlines()[1:] == [url for _,_,url in targets]
        if thread_links:
            close(app)
            sys.exit(0)
        for state in (3, 2):
            print(round(525*800/937), round(284*450/696), state, file=seat.stdin, flush=True)
        time.sleep(.35)
        sp.run(["grim", output / f"native-{sys.argv[1][2:]}-message.png"], env=env, check=True)
        click(360,420)
        time.sleep(.25)
        assert sp.check_output(["wl-paste","--no-newline"],env=env,timeout=3).decode() == (
            "Here is the route through example.org/maps/park. Bring a jacket!" if link_entities else
            "Here is the route https://example.org/maps/park. Bring a jacket!")
        for state in (3, 2):
            print(round(662*800/937), round(284*450/696), state, file=seat.stdin, flush=True)
        time.sleep(.25)
        click(706,305)
        wait_for(calls.read_text, lambda s: len(s.splitlines()) == 4)
        assert calls.read_text().splitlines()[-1] == "https://example.org/maps/park"
        close(app)
        sys.exit(0)

    if paste_text:
        app = launch()
        wait_for(lambda: b"DerpMessenger" in sp.check_output(["swaymsg","-t","get_tree","-r"],env=env))
        time.sleep(.5)
        click(87, 111)
        time.sleep(.55)
        click(505, 663)
        layout = env["XKB_DEFAULT_LAYOUT"]
        def paste_string(value, name, mime=None):
            args = ["wl-copy"] + (["--type", mime] if mime else [])
            sp.run(args, input=value.encode(), env=env, check=True, timeout=3)
            time.sleep(.15)
            print(-1, 47, 4, file=seat.stdin, flush=True)
            time.sleep(1.05)
            sp.run(["grim", output / f"native-paste-{layout}-{name}.png"], env=env, check=True)
        def fetch(path):
            conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
            try:
                conn.request("GET", "/api/chats/" + path)
                return json.load(conn.getresponse())
            finally:
                conn.close()

        def chat_draft():
            return [d["text"] for d in fetch("tg%3A1/drafts") if not d.get("thread") and not d.get("editing")]

        def history():
            return [m["text"] for m in fetch("tg%3A1/open?count=50")["history"]["messages"]]

        def press(code, mods=0):
            print(-1, code, mods, file=seat.stdin, flush=True)
            time.sleep(.15)

        value = "Привет, мир! 🌍\nSecond line"
        if layout == "ru":
            click(68, 23)
            paste_string("Weekend", "search")
            assert not chat_draft(), "Search paste leaked into composer"
            press(30, 4)
            press(14)
            press(1)
            click(820, 550)
        paste_string(value, "text")
        assert chat_draft() == [value], chat_draft()
        press(30, 4)
        paste_string("замена", "replace", "text/plain;charset=utf-8")
        assert chat_draft() == ["замена"], chat_draft()
        press(28)
        wait_for(history, lambda rows: rows[-1] == "замена")
        time.sleep(.35)
        press(103)
        press(30, 4)
        paste_string(value, "edit", "text/plain; charset=UTF-8")
        press(28)
        wait_for(history, lambda rows: rows[-1] == value)
        click(96, 438)
        wait_for(log.read_text, lambda s: "GET rc:3 open" in s)
        time.sleep(.5)
        click(413, 489)
        time.sleep(.6)
        click(690, 665)
        paste_string(value, "thread", "text/plain;charset=UTF-8")
        assert drafts().get("6") == value, drafts()
        press(28)
        wait_for(lambda: fetch("rc%3A3/messages/6/thread")["messages"], lambda rows: rows[-1]["text"] == value)
        close(app)
        assert "6" not in drafts(), drafts()
        print(layout, "paste, replace, send, edit and thread passed")
        sys.exit(0)

    surface = sys.argv[1:] in (["--paste-chat-surface"], ["--paste-thread-surface"])
    if surface or sys.argv[1:] in (["--paste-mixed"], ["--paste-path"], ["--paste-thread-image"]):
        uri = sys.argv[1] in ("--paste-path", "--paste-chat-surface")
        thread = sys.argv[1] in ("--paste-thread-image", "--paste-thread-surface")
        mime = "text/uri-list" if uri else "image/png"
        # Give the source a seat serial on this private compositor, then
        # start Messenger. GTK is only the test clipboard owner.
        photo = tmp / "photo.png"
        sp.run(["magick","-size","96x96","gradient:orange-purple",photo],check=True)
        caption = "Привет 🌍"
        payload = tmp / "payload"
        payload.write_bytes((photo.as_uri()+"\r\n").encode() if uri else photo.read_bytes())
        owner = start([sys.executable, "-c", """
import gi, sys
gi.require_version("Gtk","4.0")
from gi.repository import Gtk, Gdk, GLib
Gtk.init()
window = Gtk.Window(title="Mixed clipboard")
window.present()
loop = GLib.MainLoop()
def offer(*args):
    provider = Gdk.ContentProvider.new_for_bytes
    data = Gdk.ContentProvider.new_union([
        provider("text/plain;charset=utf-8", GLib.Bytes.new(sys.argv[2].encode())),
        provider(sys.argv[3], GLib.Bytes.new(open(sys.argv[1],"rb").read()))])
    assert window.get_clipboard().set_content(data)
    print("ready",flush=True)
    return False
keys=Gtk.EventControllerKey.new()
keys.connect("key-pressed",offer)
window.add_controller(keys)
loop.run()
""",payload,str(photo) if uri else caption,mime],stdout=sp.PIPE,text=True)
        wait_for(lambda:b"Mixed clipboard" in sp.check_output(["swaymsg","-t","get_tree","-r"],env=env))
        time.sleep(.15)
        print(-1,46,4,file=seat.stdin,flush=True)
        assert select.select([owner.stdout],[],[],4)[0] and owner.stdout.readline().strip()=="ready"
        time.sleep(.15)
        types = sp.check_output(["wl-paste","--list-types"],env=env,timeout=3).decode().splitlines()
        assert mime in types and "text/plain;charset=utf-8" in types, types
        sp.run(["swaymsg",'[title="^Mixed clipboard$"] floating enable, move position -900 -900'],env=env,check=True)
        app = launch()
        wait_for(lambda:b"DerpMessenger" in sp.check_output(["swaymsg","-t","get_tree","-r"],env=env))
        time.sleep(.5)
        chat = "rc:3" if thread else "tg:1"
        click(96,438 if thread else 111)
        wait_for(log.read_text,lambda s:f"GET {chat} open" in s)
        time.sleep(.5)
        if thread:
            click(413,489)
            time.sleep(.6)
        if surface:
            click(820,550)
        else:
            click(690 if thread else 505,663)
        print(-1,47,4,file=seat.stdin,flush=True)
        time.sleep(1)
        sp.run(["grim",output/f"native-{sys.argv[1][2:]}.png"],env=env,check=True)
        print(-1,28,0,file=seat.stdin,flush=True)
        expected = "attachments rc:3 1 null true" if thread else "attachments tg:1 1 media false"
        wait_for(log.read_text,lambda s:expected in s)
        conn = HTTPConnection("127.0.0.1",int(env["DERP_PORT"]),timeout=3)
        try:
            path = "rc%3A3/messages/6/thread" if thread else "tg%3A1/open?count=50"
            conn.request("GET","/api/chats/" + path)
            data = json.load(conn.getresponse())
            last = (data if thread else data["history"])["messages"][-1]
        finally:
            conn.close()
        close(app)
        print(last["kind"],last["text"])
        assert (last["kind"],last["text"]) == ("photo","" if uri else caption)
        sys.exit(0)

    if sys.argv[1:] == ["--paste"]:
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg","-t","get_tree","-r"],env=env),lambda t:b"DerpMessenger" in t)
        time.sleep(.5)
        click(87,111)
        time.sleep(.6)
        click(505,663)
        def paste(mime, data, name):
            sp.run(["wl-copy","--type",mime],input=data,env=env,check=True,timeout=3)
            time.sleep(.15)
            print(-1,47,4,file=seat.stdin,flush=True)
            time.sleep(.5)
            sp.run(["grim",output / ("native-paste-"+name+".png")],env=env,check=True)
        files = [tmp / "first file.txt",tmp / "second.txt"]
        for file in files:
            file.write_text("test upload")
        paste("text/uri-list","".join(file.as_uri()+"\r\n" for file in files).encode(),"files")
        for x, state in [(398, 1), (448, -1), (590, -1), (680, -1), (680, 0), (850, -1)]:
            print(round(x * 800 / 937), round(595 * 450 / 696), state, file=seat.stdin, flush=True)
            time.sleep(.09)
        sp.run(["grim", output / "native-album-order.png"], env=env, check=True)
        click(505,663)
        paste("image/png",sp.check_output(["magick","-size","96x96","gradient:orange-purple","png:-"]),"image")
        paste("text/plain","Caption".encode(),"caption")
        print(-1,28,0,file=seat.stdin,flush=True)
        wait_for(log.read_text,lambda text: "attachments tg:1 2 file false second.txt,first file.txt" in text and "attachments tg:1 1 media" in text)
        time.sleep(.6)
        sp.run(["grim",output / "native-paste-sent.png"],env=env,check=True)
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--window"]:
        trace = tmp / "window.log"
        prefs = tmp / "derp-messenger/layout/window.json"

        def open_settings():
            env["WAYLAND_DEBUG"] = "client"
            app = start([os.environ.get("DERP_TEST_BINARY", "./target/messenger")], stderr=stack.enter_context(trace.open("a")))
            del env["WAYLAND_DEBUG"]
            wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                     lambda tree: b"DerpMessenger" in tree)
            time.sleep(.45)
            click(286, 24)
            time.sleep(.4)
            return app

        def expect_window(csd, zoom):
            wait_for(lambda: json.loads(prefs.read_text()) if prefs.exists() else None,
                     lambda value: value == {"csd": csd, "zoom": zoom})
            time.sleep(.25)

        app = open_settings()
        click(560, 222)
        expect_window(True, 100)
        click(625, 263)
        expect_window(True, 105)
        close(app)
        app = open_settings()
        # A restored zoom changes hit regions as well as drawing.
        click(619, 216)
        expect_window(False, 105)
        click(590, 258)
        expect_window(False, 100)
        click(546, 262)
        expect_window(False, 95)
        close(app)
        modes = [line.split(".set_mode(")[1][0] for line in trace.read_text().splitlines()
                 if "toplevel_decoration_v1" in line and ".set_mode(" in line]
        assert modes.count("1") == 2 and modes[-1] == "2", modes
        sys.exit(0)

    if sys.argv[1:] == ["--settings-scroll"]:
        from PIL import Image, ImageChops

        trace = tmp / "wayland.log"
        env["WAYLAND_DEBUG"] = "client"
        app = start([os.environ.get("DERP_TEST_BINARY", "./target/messenger")], stderr=stack.enter_context(trace.open("w")))
        del env["WAYLAND_DEBUG"]
        time.sleep(.8)
        def move(y, action=-1, x=132):
            print(x, round(y * 450 / 696), action, file=seat.stdin, flush=True)
            time.sleep(.25)

        def cursors():
            return trace.read_text().count(".set_cursor(")

        move(210)
        initial = cursors()
        move(372)
        resize_count = cursors()
        move(210)
        restored = cursors()
        print("cursor changes", initial, resize_count, restored)
        click(286, 24)
        time.sleep(.4)
        move(331, -1, 415)
        def dialog(name):
            path = output / f"native-settings-{name}.png"
            sp.run(["grim", path], env=env, check=True)
            with Image.open(path) as frame:
                return frame.convert("RGB").crop((275, 84, 662, 611))

        top = dialog("top")
        move(331, -2, 415)
        diff = ImageChops.difference(top, dialog("wheel")).getbbox()
        print("settings changed region", diff)
        close(app)
        assert initial < resize_count < restored
        assert diff is None
        sys.exit(0)

    if edit_switch or sys.argv[1:] == ["--edit-draft"]:
        def history_text():
            conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
            try:
                conn.request("GET", "/api/chats/tg%3A1/open?count=50")
                rows = json.load(conn.getresponse())["history"]["messages"]
                return [(row["id"], row.get("text")) for row in rows]
            finally:
                conn.close()

        app = launch()
        wait_for(lambda: b"DerpMessenger" in sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env))
        time.sleep(.5)
        click(96, 110)
        wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
        time.sleep(.4)
        before = history_text()
        assert dict(before)["4"].endswith("jacket!")
        for code in (103, 107, 45):  # Up, End, x
            print(-1, code, 0, file=seat.stdin, flush=True)
            time.sleep(.12)
        if edit_switch:
            outcome = sys.argv[1].split("-")[-1]
            def capture_edit(state):
                time.sleep(.35)
                sp.run(["grim", output / f"native-edit-{outcome}-{state}.png"], env=env, check=True, timeout=3)
            print(-1, 28, 0, file=seat.stdin, flush=True)
            wait_for(log.read_text, lambda s: "edit pending" in s)
            click(95, 435)
            wait_for(log.read_text, lambda s: "GET rc:3 open" in s)
            assert "edit resumed" not in log.read_text()
            if outcome == "early":
                capture_edit("other")
                click(95, 110)
                wait_for(log.read_text, lambda s: s.count("GET tg:1 open") >= 3)
                assert "edit resumed" not in log.read_text()
                wait_for(log.read_text, lambda s: "edit resumed" in s)
            else:
                type_draft("", "parallel-edit")
                wait_for(log.read_text, lambda s: "edit resumed" in s)
                capture_edit("other")
                click(95, 110)
            capture_edit("back")
            if outcome == "early":
                from PIL import Image
                def visible_save(stage):
                    with Image.open(output / f"native-edit-early-{stage}.png") as shot:
                        return sum(b > 215 and r < 140 for r, g, b in shot.convert("RGB").crop((874, 645, 921, 678)).get_flattened_data()) > 300
                assert not visible_save("back"), "Missing failure banner"
                time.sleep(4.5)
                capture_edit("pending")
                assert not visible_save("pending"), "Transient error disappeared early"
                time.sleep(.95)
                capture_edit("expired")
                assert visible_save("expired"), "Transient error still covers Save"
            if outcome != "success":
                assert history_text() == before
                print(-1, 28, 0, file=seat.stdin, flush=True)
            expected = [(i, text + "x" if i == "4" else text) for i, text in before]
            wait_for(history_text, lambda rows: rows == expected)
            def edits():
                conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
                try:
                    conn.request("GET", "/api/chats/tg%3A1/drafts")
                    return [d for d in json.load(conn.getresponse()) if d.get("editing") == "4"]
                finally:
                    conn.close()
            wait_for(edits, lambda rows: not rows)
            capture_edit("done")
            if outcome != "early":
                assert drafts().get("") == "draft"
            close(app)
            sys.exit(0)
        for name, pos in (("edit", None), ("other", 435), ("back", 110), ("sent", None)):
            if pos:
                click(95, pos)
            if name == "sent":
                print(-1, 28, 0, file=seat.stdin, flush=True)
                expected = [(i, text + "x" if i == "4" else text) for i, text in before]
                wait_for(history_text, lambda rows: rows == expected)
            time.sleep(.42)
            sp.run(["grim", output / f"native-edit-draft-{name}.png"], env=env, check=True, timeout=3)
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--reply-draft"]:
        from PIL import Image, ImageChops

        app = launch()
        wait_for(lambda: b"DerpMessenger" in sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env))
        time.sleep(.45)
        click(96, 110)
        wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
        time.sleep(.4)
        print(399, 344, -1, file=seat.stdin, flush=True)
        time.sleep(.2)
        click(571, 535)
        time.sleep(.18)
        for code in (32, 19, 30, 33, 20):
            print(-1, code, 0, file=seat.stdin, flush=True)

        def reply_bar(name):
            time.sleep(.45)
            path = output / f"native-reply-draft-{name}.png"
            sp.run(["grim", path], env=env, check=True, timeout=3)
            with Image.open(path) as frame:
                return frame.convert("RGB").crop((340, 596, 899, 635))

        original = reply_bar("selected")
        for name in ("restored", "cleared"):
            click(95, 435)
            time.sleep(.45)
            click(95, 110)
            changed = ImageChops.difference(original, reply_bar(name)).getbbox()
            if name == "restored":
                assert not changed, "Reply lost after switching chats"
                print(-1, 28, 0, file=seat.stdin, flush=True)
                wait_for(log.read_text, lambda s: "reply tg:1 other parent 1" in s)
                time.sleep(.4)
            else:
                assert changed, "Sent reply was restored"
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--wheel"] or scaled_wheel:
        from PIL import Image, ImageChops, ImageStat

        if scaled_wheel:
            prefs = tmp / "derp-messenger/layout/window.json"
            prefs.parent.mkdir(parents=True, exist_ok=True)
            prefs.write_text('{"csd":false,"zoom":110}')
        # Output scale changes physical pixels. UI zoom changes layout only.
        notch = 192 if scaled_wheel else 120
        x, y = (580, 178) if scaled_wheel else (330, 100)
        reading = (x, y, x + 575, y + 360)
        def strip(frame, dy, height):
            return frame.crop((x, y + dy, x + 575, y + dy + height))
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(96, 214)
        wait_for(log.read_text, lambda s: "GET tg:11 open" in s)
        time.sleep(.45)

        def capture(name):
            path = output / f"native-wheel-{name}.png"
            sp.run(["grim", path], env=env, check=True, timeout=3)
            with Image.open(path) as frame:
                return frame.convert("RGB")

        before = capture("start").crop(reading)
        print(610, 245, -4, file=seat.stdin, flush=True)
        time.sleep(.35)
        after = capture("step")
        click(96, 110)
        wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
        time.sleep(.35)
        click(96, 214)
        wait_for(log.read_text, lambda s: s.count("GET tg:11 open") == 2)
        time.sleep(.45)
        restored = capture("return")
        assert not ImageChops.difference(after.crop(reading), restored.crop(reading)).getbbox(), "Lost reading position"
        def error(dy):
            shifted = strip(after, dy, 360)
            return sum(ImageStat.Stat(ImageChops.difference(before, shifted)).mean)
        distance = min(range(notch + 41), key=error)
        print("One wheel notch:", distance, "px")
        assert abs(distance - notch) <= int(scaled_wheel)
        # Send consecutive pointer frames without sleeping between notches.
        def burst(code, count):
            for _ in range(count):
                print(610, 245, code, file=seat.stdin, flush=True)
            # Move off message hover controls before comparing pixels.
            print(40, 390, -1, file=seat.stdin, flush=True)
            time.sleep(.35)

        burst(-4, 3)
        fast = capture("burst")
        reference = strip(restored, 0, 170)
        def burst_error(dy):
            return sum(ImageStat.Stat(ImageChops.difference(reference, strip(fast, dy, 170))).mean)
        distance = min(range(3 * notch + 41), key=burst_error)
        print("Three consecutive notches:", distance, "px")
        assert abs(distance - 3 * notch) <= int(scaled_wheel)
        burst(-5, 3)
        reverse = capture("reverse")
        assert not ImageChops.difference(restored.crop(reading), reverse.crop(reading)).getbbox(), "Reverse drift"
        print(-3, 0, 1, file=seat.stdin, flush=True)
        burst(-4, 1)
        print(-3, 0, 0, file=seat.stdin, flush=True)
        shifted = capture("shift")
        close(app)
        assert not ImageChops.difference(reverse.crop(reading), shifted.crop(reading)).getbbox(), "Shift moved the vertical timeline"
        sys.exit(0)

    if sys.argv[1:] in (["--prepend"], ["--history-edit"]):
        from PIL import Image, ImageChops, ImageStat

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(96, 214)
        wait_for(log.read_text, lambda s: "GET tg:11 open" in s)
        time.sleep(.45)
        editing = sys.argv[1:] == ["--history-edit"]
        scenario = "history-edit" if editing else "prepend"
        for _ in range(2 if editing else 8):
            print(610, 245, -3, file=seat.stdin, flush=True)
            time.sleep(.04)
            if "prepend " in log.read_text():
                break
        if editing:
            time.sleep(.28)
        else:
            wait_for(log.read_text, lambda s: "prepend 900" in s)
        frames = []
        end = time.monotonic() + 1.15
        while time.monotonic() < end:
            if editing and len(frames) == 5:
                conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
                try:
                    conn.request("POST", "/fixture/edit-history", headers={"Origin": origin})
                    assert json.load(conn.getresponse()) == {"updated": True}
                finally:
                    conn.close()
            path = tmp / f"{scenario}-{len(frames)}.png"
            sp.run(["grim", "-l", "1", path], env=env, check=True, timeout=3)
            frames.append(path)
        if editing:
            assert "history read Updated launch plan" in log.read_text()
        else:
            # The loaded page must actually extend the scroll range.
            print(610, 245, -3, file=seat.stdin, flush=True)
            time.sleep(.25)
            older = tmp / "older.png"
            sp.run(["grim", older], env=env, check=True, timeout=3)
        close(app)
        write_video(frames, f"native-live-{scenario}.mp4")
        for stage, path in (("loading", frames[0]), ("loaded", frames[-1])):
            (output / f"native-live-{scenario}-{stage}.png").write_bytes(path.read_bytes())
        def contents(path):
            with Image.open(path) as frame:
                return frame.crop((330, 160, 880, 600))
        first = contents(frames[0])
        errors = [sum(ImageStat.Stat(ImageChops.difference(first, contents(path))).mean) / 3 for path in frames]
        worst = errors.index(max(errors))
        print(len(frames), "frames, largest mean difference", errors[worst], "at", worst)
        assert errors[worst] < .1, (scenario, worst, errors[worst])
        if not editing:
            assert ImageChops.difference(first, contents(older)).getbbox()
        sys.exit(0)

    if sys.argv[1:] == ["--thread-edit-switch"]:
        app = open_chat()
        def thread_rows():
            conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
            try:
                conn.request("GET", "/api/chats/rc%3A3/messages/6/thread")
                return [(m["id"], m["text"]) for m in json.load(conn.getresponse())["messages"]]
            finally:
                conn.close()

        def thread_frame(name):
            time.sleep(.5)
            sp.run(["grim", output / f"native-thread-edit-{name}.png"], env=env, check=True, timeout=3)

        before = thread_rows()
        assert len(before) == 32
        click(413, 489)
        time.sleep(.6)
        for code in (103, 107, 45):
            print(-1, code, 0, file=seat.stdin, flush=True)
            time.sleep(.13)
        thread_frame("editing")
        click(913, 24)
        time.sleep(.4)
        click(95, 110)
        time.sleep(.5)
        click(95, 435)
        time.sleep(.5)
        click(413, 489)
        thread_frame("back")
        print(-1, 28, 0, file=seat.stdin, flush=True)
        expected = before[:-1] + [(before[-1][0], before[-1][1] + "x")]
        wait_for(thread_rows, lambda rows: rows == expected)
        thread_frame("sent")
        key = '["rc:3","6","reply-5-31"]'
        assert f"draft rejected {key}" in log.read_text()
        close(app)
        assert f"draft saved {key} 0" in log.read_text()
        sys.exit(0)

    if sys.argv[1:] == ["--thread-position"]:
        from PIL import Image, ImageChops, ImageStat

        resize(936)
        app = open_chat()
        click(413, 489, 936)
        time.sleep(.65)
        print(675, 260, -3, file=seat.stdin, flush=True)
        def capture_position(name):
            time.sleep(.75)
            path = output / f"native-live-position-{name}.png"
            sp.run(["grim", path], env=env, check=True)
            return path
        wide = capture_position("wide")
        click(912, 24, 936)
        closed = capture_position("closed")
        resize(345)
        click(109, 484, 345)
        narrow = capture_position("narrow")
        def editor_focused(path, x, top):
            with Image.open(path) as shot:
                # The focused input has a blue border, idle inputs a gray one.
                r, g, b = shot.convert("RGB").getpixel((x, top))
                return b - r > 20
        assert editor_focused(wide, 690, 641), "Desktop thread did not take focus"
        assert editor_focused(closed, 600, 641), "Closing the thread did not focus the chat"
        assert not editor_focused(narrow, 182, 639), "Narrow thread opened with input focus"
        # Compare the reply number in "Update 15", allowing for fractional glyph positioning.
        with Image.open(wide) as desktop, Image.open(narrow) as phone:
            number = desktop.crop((565, 91, 592, 111))
            assert number.convert("L").getextrema()[1] > 170
            difference = min(
                ImageStat.Stat(ImageChops.difference(number, phone.crop((x, y, x + 27, y + 20)))).mean[0]
                for x in range(68, 71) for y in range(90, 93)
            )
            assert difference < 10, f"Reading position changed after reflow ({difference})"
        # A thread-bar button keeps focus on narrow screens. Like the web
        # keydown handler, leave keystrokes on that button until the field is selected.
        print(-1, 30, 0, file=seat.stdin, flush=True)
        time.sleep(.15)
        click(120, 665, 345)
        type_draft("6", "narrow-thread")
        assert not drafts().get(""), "Typing in the narrow thread changed the main chat"
        close(app)
        sys.exit(0)

    if env.get("DERP_TEST_THREAD_RETRY"):
        app = open_chat()
        def replies(stage):
            time.sleep(.28)
            path = output / f"native-live-thread-{stage}.png"
            sp.run(["grim", path], env=env, check=True)
            return sp.check_output(["magick", path, "-crop", "390x320+530+65", "rgb:-"])
        click(413, 489)
        wait_for(log.read_text, lambda s: "thread-attempt 1 " in s)
        if env["DERP_TEST_THREAD_RETRY"] != "1":
            twice = env["DERP_TEST_THREAD_RETRY"] == "twice"
            count = 2 if twice else 1
            wait_for(log.read_text, lambda s: f"thread-attempt {count} " in s)
            time.sleep(.65)
            error = replies("twice" if twice else "error")
            assert log.read_text().count("thread-attempt ") == count
            click(885, 193)
            wait_for(log.read_text, lambda s: f"thread-attempt {count + 1} " in s)
            assert error != replies("recovered" if twice else "manual")
            close(app)
            sys.exit(0)
        replies("loading")
        log_text = wait_for(log.read_text, lambda s: "thread-attempt 2 " in s)
        times = [int(line.split()[-1]) for line in log_text.splitlines() if line.startswith("thread-attempt ")]
        assert times[1] - times[0] >= 600, times
        loaded = replies("retried")
        click(913, 24)
        time.sleep(.35)
        click(413, 489)
        wait_for(log.read_text, lambda s: "thread-attempt 3 " in s)
        cached = replies("cached")
        assert "thread-refreshed" not in log.read_text()
        wait_for(log.read_text, lambda s: "thread-refreshed 3" in s)
        updated = replies("updated")
        assert loaded == cached and cached != updated
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--thread-refresh"]:
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        time.sleep(.5)
        click(105, 265)
        wait_for(log.read_text, lambda s: "GET tg:u:4455 open" in s)
        time.sleep(.35)
        click(443, 406)

        def thread_frame(stage):
            wait_for(log.read_text, lambda s: f"thread 4201 {stage} prior" in s)
            time.sleep(.65)
            path = output / f"native-thread-refresh-{stage}.png"
            sp.run(["grim", path], env=env, check=True)
            return path

        before = thread_frame("initial")
        conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
        try:
            conn.request("POST", "/fixture/thread-refresh", headers={"Origin": origin})
            assert json.load(conn.getresponse()) == {"updated": True}
        finally:
            conn.close()
        after = thread_frame("updated")
        def line(path, y):
            # Ignore the temporary blue highlight around the deep-linked reply.
            return sp.check_output(["magick", path, "-crop", f"205x18+556+{y}",
                                    "-colorspace", "gray", "-threshold", "60%", "-depth", "8", "gray:-"])
        assert 0 < sum(line(after, 228)) < sum(line(before, 228)), "Expected a shorter edited comment"
        assert line(before, 321) == line(after, 321), "Newest page moved during refresh"
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--schedule"]:
        def schedule():
            conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
            try:
                conn.request("GET", "/api/settings")
                policy = json.load(conn.getresponse()).get("notificationSchedule") or {}
                windows = policy.get("windows") or []
                if windows:
                    return windows[0]["start"], windows[0]["end"]
            finally:
                conn.close()

        def schedule_keys(*codes):
            for code in codes:
                print(-1, code, 0, file=seat.stdin, flush=True)
                time.sleep(.05)

        def scroll_schedule():
            for _ in range(2):
                print(228, 291, -2, file=seat.stdin, flush=True)
                time.sleep(.28)

        def schedule_shot(stage):
            time.sleep(.3)
            sp.run(["grim", output / f"native-schedule-{stage}.png"], env=env, check=True, timeout=3)

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(295, 22)
        time.sleep(.35)
        click(422, 464)
        time.sleep(.4)
        scroll_schedule()
        schedule_shot("before")
        click(320, 626)
        wait_for(schedule, lambda row: row == ("22:00", "09:00"))
        time.sleep(.35)
        scroll_schedule()
        schedule_shot("enabled")
        click(229, 572)
        schedule_shot("picker")
        schedule_keys(103, 106, 4, 1)
        time.sleep(.3)
        assert schedule() == ("22:00", "09:00")
        click(229, 572)
        time.sleep(.3)
        schedule_keys(103, 106, 4, 3, 28)
        wait_for(schedule, lambda row: row == ("23:32", "09:00"))
        time.sleep(.35)
        click(273, 570)
        time.sleep(.12)
        schedule_keys(108, 106, 5, 6, 25, 28)
        wait_for(schedule, lambda row: row == ("23:32", "20:45"))
        schedule_shot("saved")
        # Moving directly between segments of different controls commits the old value.
        click(73, 572)
        time.sleep(.15)
        schedule_keys(108)
        click(273, 572)
        wait_for(schedule, lambda row: row == ("22:32", "20:45"))
        schedule_shot("switched")
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--dates"]:
        from datetime import datetime
        from zoneinfo import ZoneInfo

        def date_keys(*codes):
            for code in codes:
                print(-1, code, 0, file=seat.stdin, flush=True)
                time.sleep(.04)

        def date_click(x, y):
            click(x, y, 1359, 843)
            time.sleep(.25)

        def capture_date(name):
            sp.run(["grim", output / f"native-search-{name}.png"], env=env, check=True, timeout=3)

        def queries():
            return [line for line in log.read_text().splitlines() if line.startswith("search dates ")]

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(90, 106)
        wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
        resize(1359, 843)
        date_click(1298, 25)
        date_click(294, 25)
        date_click(177, 127)
        digits = (2, 11, 2, 5, 3, 11, 3, 7)  # 10/14/2026
        date_keys(*digits[:4])
        capture_date("partial")
        assert not queries(), queries()
        date_keys(*digits[4:])
        start = int(datetime(2026, 10, 14, tzinfo=ZoneInfo(env["TZ"])).timestamp())
        wait_for(queries, lambda q: q == [f"search dates {start} null"])
        date_keys(15, *digits)
        first_range = f"search dates {start} {start + 86399}"
        wait_for(queries, lambda q: q[-1] == first_range)
        capture_date("range")
        date_click(286, 127)
        capture_date("calendar")
        date_keys(103, 1)
        time.sleep(.25)
        assert queries()[-1] == first_range
        date_click(139, 186)
        date_keys(106, 103, 28)
        wait_for(queries, lambda q: q[-1] == f"search dates {start} {start + 172799}")
        resize(428, 545)
        capture_date("applied")
        close(app)
        (output / "native-search-dates.log").write_text("\n".join(queries()) + "\n")
        sys.exit(0)

    if sys.argv[1:] == ["--copy-image"]:
        from PIL import Image, ImageChops, ImageStat
        from io import BytesIO

        def verify_png(name, source):
            time.sleep(.25)
            types = sp.check_output(["wl-paste", "--list-types"], env=env, timeout=3).splitlines()
            assert b"image/png" in types and b"text/plain" not in types, types
            data = sp.check_output(["wl-paste", "--no-newline", "--type", "image/png"], env=env, timeout=4)
            actual = Image.open(BytesIO(data))
            expected = Image.open(root.parent / "telegram/server/fixture-media" / (source + ".jpg"))
            if profile := expected.info.get("icc_profile"):
                from PIL import ImageCms
                expected = ImageCms.profileToProfile(expected, BytesIO(profile), ImageCms.createProfile("sRGB"))
            assert actual.format == "PNG" and actual.size == expected.size, (name,actual.size,expected.size)
            diff = ImageChops.difference(actual.convert("RGB"), expected.convert("RGB"))
            error = max(ImageStat.Stat(diff).mean)
            assert error < 2, (name, error)
            print(name, actual.size, "mean channel error", error, flush=True)
            (output / (name + ".png")).write_bytes(data)

        def menu(x, y, name, source):
            sp.run(["wl-copy", "--clear"], env=env, check=True, timeout=3)
            for state in (3, 2):
                print(round(x*800/937), round(y*450/696), state, file=seat.stdin, flush=True)
            time.sleep(.3)
            sp.run(["grim", output / (name+"-menu.png")], env=env, check=True)
            click(x+55,y+20)
            verify_png(name, source)

        app = launch(origin + "/?chat=tg%3A5")
        wait_for(log.read_text, lambda s: "GET tg:5 open" in s)
        time.sleep(.8)
        menu(605, 523, "outgoing", "launch-wide")
        menu(495, 351, "incoming", "horizon")
        click(605, 523)
        time.sleep(.45)
        print(-1,46,4,file=seat.stdin,flush=True)
        verify_png("viewer-ctrl-c","launch-wide")
        menu(450,360,"viewer","launch-wide")
        print(-1,1,0,file=seat.stdin,flush=True)
        time.sleep(.4)
        click(829,24)
        time.sleep(.65)
        menu(115,210,"shared","launch-wide")
        click(115,210)
        time.sleep(.45)
        menu(412,340,"preview","launch-wide")
        for _ in range(2):
            print(-1,1,0,file=seat.stdin,flush=True)
            time.sleep(.35)
        click(505,663)
        print(-1,47,4,file=seat.stdin,flush=True)
        time.sleep(.6)
        sp.run(["grim",output / "pasted.png"],env=env,check=True)
        print(-1,28,0,file=seat.stdin,flush=True)
        wait_for(log.read_text,lambda text: "attachments tg:5 1 media" in text)
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--rails"]:
        from PIL import Image, ImageChops

        def verify_rail(name, width, height, y, rail, content):
            def shot(stage):
                print(20, 420, -1, file=seat.stdin, flush=True)
                time.sleep(.45)
                path = output / f"{name}-{stage}.png"
                sp.run(["grim", path], env=env, check=True, timeout=3)
                with Image.open(path) as frame:
                    return frame.convert("RGB")

            first = shot("start")
            for code, stage in ((-5, "right"), (-4, "return")):
                print(round((rail[0]+60)*800/width), round(y*450/height), code, file=seat.stdin, flush=True)
                current = shot(stage)
                diff = ImageChops.difference(first, current)
                assert not diff.crop(content).getbbox(), (name, stage, "content moved")
                assert bool(diff.crop(rail).getbbox()) == (code == -5), (name, stage)

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(87, 111)
        wait_for(log.read_text, lambda lines: "GET tg:1 open" in lines)
        time.sleep(.45)
        click(864, 665)
        time.sleep(.45)
        click(735, 606)
        time.sleep(.8)
        verify_rail("stickers", 937, 696, 556, (570,538,903,575), (570,230,900,520))
        click(435, 420)
        time.sleep(.25)
        click(90, 214)
        wait_for(log.read_text, lambda s: "GET tg:5 open" in s)
        click(829, 24)
        time.sleep(.7)
        verify_rail("media", 937, 696, 41, (35,29,465,54), (55,94,880,360))
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--gallery"]:
        from PIL import Image, ImageChops, ImageStat

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda tree: b"DerpMessenger" in tree)
        time.sleep(.45)
        click(90, 214)
        wait_for(log.read_text, lambda s: "GET tg:5 open" in s)
        time.sleep(.45)

        def transition(stage, x, y):
            frames = []
            for i in range(26):
                if i == 2:
                    tick = time.monotonic()
                    click(x, y)
                path = tmp / f"{stage}-{i}.png"
                sp.run(["grim", "-l", "1", path], env=env, check=True, timeout=3)
                if i >= 2:
                    print(stage, i, round((time.monotonic() - tick) * 1000), flush=True)
                frames.append(path)
                time.sleep(.012)
            write_video(frames, f"native-current-{stage}.mp4")
            with Image.open(frames[-1]) as frame:
                frame.save(output / f"native-current-{stage}.png")
                return frame.convert("RGB")

        grid = transition("shared", 829, 24)
        first = transition("gallery", 109, 205)
        second = transition("next", 886, 373)
        restored = transition("close", 880, 51)
        close(app)

        # Compare actual content, excluding the pointer, arrow hover and focus ring.
        def difference(a, b, box):
            diff = ImageChops.difference(a.crop(box), b.crop(box))
            return sum(ImageStat.Stat(diff).mean) / 3

        tile = (46, 155, 176, 258)
        assert difference(grid, first, tile) > 30, "first photo did not open"
        assert difference(first, second, (245, 180, 680, 460)) > 8, "next photo did not load"
        assert difference(grid, restored, tile) < 3, "close did not restore the grid"
        sys.exit(0)

    if sys.argv[1:] == ["--planner"]:
        def snap(stage):
            time.sleep(.2)
            sp.run(["grim", output / f"native-planner-keys-{stage}.png"], env=env, check=True, timeout=3)

        def keys(*codes):
            for code in codes:
                print(-1, code, 0, file=seat.stdin, flush=True)
                time.sleep(.035)

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        time.sleep(.45)
        click(85, 543)
        time.sleep(.3)
        click(422, 328)
        time.sleep(.2)
        snap("confirm")
        click(442, 131)
        time.sleep(.42)
        snap("form")
        frames = []

        def record(seconds):
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                frames.append(tmp / f"date-{len(frames)}.png")
                sp.run(["grim", "-l", "1", frames[-1]], env=env, check=True, timeout=3)

        record(.1)
        click(198, 382)
        record(.33)
        snap("calendar")
        click(633, 277)
        record(.3)
        snap("november")
        click(304, 262)
        record(.3)
        click(315, 424)
        record(.28)
        snap("nineteenth")
        click(613, 502)
        record(.35)
        snap("applied")
        write_video(frames, "native-planner-keys-apply.mp4")
        click(198, 382)
        time.sleep(.4)
        for width, height in ((640, 696), (390, 696), (390, 330)):
            resize(width, height)
            snap(f"date-{width}x{height}")
        # Leave the three date parts, pass two month buttons and reach October 31.
        keys(*([15] * 35))
        snap("last-day")
        keys(28)
        snap("last-selected")
        resize(937)
        keys(1)  # Return focus to the date after the form has regained its full height.
        time.sleep(.2)
        click(198, 382)
        time.sleep(.4)
        keys(111, 28)  # Delete month, attempt to apply the incomplete date
        snap("incomplete")
        keys(1)  # cancel
        time.sleep(.65)
        click(198, 382)
        time.sleep(.4)
        click(418, 393)  # restore October 14 before repeating the recorded browser keys
        time.sleep(.1)
        click(613, 502)
        time.sleep(.35)
        snap("restored")
        click(67, 103)
        keys(20, 18, 31, 20)  # test
        click(38, 382)
        keys(103, 108, 106, 103, 2, 10)  # month up/down, right, day up, 19
        snap("day")
        keys(15, 103, 15, 5, 6, 30)  # next field, hour up, minute 45, AM
        snap("am")
        keys(25, 15, 15)  # PM, Close, Save
        snap("pm")
        for _ in range(2):
            print(-1, 15, 1, file=seat.stdin, flush=True)  # Shift+Tab
            time.sleep(.06)
        snap("back")
        click(198, 362)
        snap("clock")
        resize(390, 330)
        snap("time-390x330")
        resize(937)
        keys(103, 106, 108)
        snap("clock-changed")
        keys(1)
        snap("clock-cancelled")
        click(458, 447)
        snap("saved")
        close(app)
        trace = log.read_text()
        saved = [json.loads(line.removeprefix("Launch plan saved ")) for line in trace.splitlines()
                 if line.startswith("Launch plan saved ")]
        assert saved == [{"name": {"title": "test"}, "priority": {"level": "normal"},
                          "date": {"day": "2026-10-19"}, "time": {"clock": "15:45"}}], saved
        (output / "native-planner-keys.log").write_text("Launch plan saved " + json.dumps(saved[0]) + "\n")
        sys.exit(0)

    if splitter:
        prefix = f"native-split-{theme}"
        saved = tmp / "derp-messenger/layout/split.json"
        frames = []

        def move_split(y, state=-1):
            print(132, round(y * 450 / 696), state, file=seat.stdin, flush=True)

        def shot(name):
            time.sleep(.21)
            sp.run(["grim", output / f"{prefix}-{name}.png"], env=env, check=True, timeout=3)

        def record(seconds):
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                frames.append(tmp / f"split-{len(frames)}.png")
                sp.run(["grim", "-l", "1", frames[-1]], env=env, check=True, timeout=3)

        app = launch()
        time.sleep(.75)
        shot("idle")
        record(.1)
        move_split(372)
        record(.23)
        shot("hover")
        move_split(372, 1)
        record(.22)
        move_split(398)
        record(.15)
        shot("elastic")
        move_split(429)
        record(.22)
        shot("snapped")
        print(-1, 1, 0, file=seat.stdin, flush=True)
        time.sleep(.08)
        move_split(429, 0)
        record(.24)
        shot("escape")
        assert not saved.exists()
        move_split(372, 1)
        time.sleep(.12)
        move_split(429)
        time.sleep(.16)
        move_split(429, 0)
        shot("committed")
        assert abs(json.loads(saved.read_text())["splitRatio"] - .6) < .0001
        move_split(429, 1)
        alt = start(["wtype", "-M", "alt", "-s", "900", "-m", "alt"])
        time.sleep(.2)
        move_split(453)
        record(.25)
        shot("free")
        move_split(453, 0)
        alt.wait(timeout=3)
        shot("released")
        ratio = json.loads(saved.read_text())["splitRatio"]
        assert .635 < ratio < .645, ratio
        close(app)
        app = launch()
        time.sleep(.75)
        shot("restored")
        for _ in range(2):
            move_split(453, 1)
            time.sleep(.05)
            move_split(453, 0)
            time.sleep(.06)
        shot("reset")
        assert json.loads(saved.read_text())["splitRatio"] == .5
        click(104, 64)
        shot("collapsed")
        assert json.loads(saved.read_text())["tgCollapsed"]
        close(app)
        app = launch()
        time.sleep(.75)
        shot("collapsed-restored")
        click(104, 64)
        shot("expanded")
        assert not json.loads(saved.read_text())["tgCollapsed"]
        write_video(frames, f"{prefix}-motion.mp4")
        close(app)
        sys.exit(0)

    if panes:
        from PIL import Image

        prefix = f"native-panes-{theme}"
        widths = tmp / "derp-messenger/layout/widths.json"
        edge = (214, 214, 220) if theme == "light" else (59, 59, 63)
        focus = (0, 105, 181) if theme == "light" else (104, 185, 255)
        frames = []

        def capture_pane(name, edges=(), focused=()):
            time.sleep(.16)
            path = output / f"{prefix}-{name}.png"
            sp.run(["grim", path], env=env, check=True, timeout=3)
            with Image.open(path) as image:
                for x, color in [(x, edge) for x in edges] + [(x, focus) for x in focused]:
                    value = image.getpixel((x, 23))[:3]
                    assert max(abs(a - b) for a, b in zip(value, color)) <= 1, (name, x, value)
                if focused:
                    for x in (min(focused) - 2, max(focused) + 2):
                        r, g, b = image.getpixel((x, 23))[:3]
                        assert b - r < 15, (name, x, "extra focus ring")
                if name == "hover" and theme == "light":
                    assert image.getpixel((318, 23))[:3] == (119, 119, 128)

        def pointer(x, button=-1):
            print(round(x * 800 / 1289), 130, button, file=seat.stdin, flush=True)
            time.sleep(.05)
            frames.append(tmp / f"pane-{len(frames)}.png")
            sp.run(["grim", "-l", "1", frames[-1]], env=env, check=True, timeout=3)

        def key(code, shift=0):
            print(-1, code, shift, file=seat.stdin, flush=True)
            time.sleep(.1)

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        time.sleep(.42)
        click(95, 106)
        time.sleep(.32)
        click(914, 24)
        time.sleep(.28)
        for width, edges in [(937, (311, 497)), (640, (0,)), (941, (247, 501)),
                             (1140, (295, 700)), (1141, (296, 701)), (1289, (319, 849))]:
            resize(width)
            capture_pane(width, edges)
        pointer(319)
        capture_pane("hover")
        pointer(319, 1)
        for x in range(330, 470, 10):
            pointer(x)
        capture_pane("drag")
        key(1)
        pointer(460, 0)
        capture_pane("escape", (319, 849))
        assert not widths.exists()
        pointer(850, 1)
        for x in range(840, 730, -15):
            pointer(x)
        pointer(735, 0)
        capture_pane("limit", (319, 769))
        assert json.loads(widths.read_text()) == {"sidebar": 320, "inspector": 520}
        key(106, 1)
        capture_pane("key", (319,), (801, 802))
        assert json.loads(widths.read_text()) == {"sidebar": 320, "inspector": 488}
        pointer(319, 1)
        pointer(319, 0)
        key(102)
        capture_pane("avatars", (801,), (58, 59))
        key(106)
        capture_pane("list", (801,), (246, 247))
        assert json.loads(widths.read_text()) == {"sidebar": 248, "inspector": 488}
        write_video(frames, f"{prefix}-drag.mp4")
        close(app)
        sys.exit(0)

    if headers:
        from PIL import Image

        def header(stage, samples):
            time.sleep(.42)
            path = output / f"native-header-{theme}-{stage}.png"
            sp.run(["grim", path], env=env, check=True, timeout=3)
            with Image.open(path) as frame:
                expected = (214, 214, 220) if theme == "light" else (59, 59, 63)
                for x in samples:
                    pixel = frame.getpixel((x, 47))[:3]
                    assert max(abs(a - b) for a, b in zip(pixel, expected)) <= 1, (stage, x, pixel)
                if stage == "details":
                    fill = (231, 231, 235) if theme == "light" else (58, 58, 65)
                    assert frame.getpixel((905, 23))[:3] == fill

        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        header("empty", [120, 650])
        click(95, 438)
        time.sleep(.45)
        click(793, 24)
        header("threads", [120, 750])
        click(914, 24)
        time.sleep(.35)
        click(95, 106)
        header("chat", [120, 650])
        frames = []
        for x, state in ((914, 0), (700, -1), (914, -1)):
            if state == 0:
                click(x, 24)
            else:
                print(round(x * 800 / 937), 16, state, file=seat.stdin, flush=True)
            end = time.monotonic() + (.42 if state == 0 else .30)
            while time.monotonic() < end:
                frames.append(tmp / f"hover-{len(frames)}.png")
                sp.run(["grim", "-l", "1", frames[-1]], env=env, check=True, timeout=3)
        write_video(frames, f"native-header-{theme}-hover.mp4")
        header("details", [120, 750])
        click(914, 24)
        time.sleep(.3)
        click(99, 212)
        time.sleep(.5)
        click(723, 531)
        header("gallery", [650])
        print(-1, 1, 0, file=seat.stdin, flush=True)
        time.sleep(.25)
        click(290, 389)
        time.sleep(.25)
        click(85, 474)
        time.sleep(.45)
        resize(428, 545)
        header("format", [190])
        close(app)
        sys.exit(0)

    if sys.argv[1:] == ["--drawers"]:
        app = launch()
        wait_for(lambda: sp.check_output(["swaymsg", "-t", "get_tree", "-r"], env=env),
                 lambda t: b"DerpMessenger" in t)
        time.sleep(.45)
        click(95, 106)
        time.sleep(.35)

        def capture(path):
            sp.run(["grim", "-l", "1", path], env=env, check=True, timeout=3)

        for width in (480, 481, 560, 561, 641, 642, 716, 717, 780, 781, 820, 821, 940, 941, 1080, 1081, 1140, 1141, 937, 640, 1289):
            resize(width)
            capture(output / f"native-header-{width}.png")
            if width not in (937, 640, 1289):
                continue
            frames = []
            for state in ("open", "closed"):
                frames.append(tmp / f"{width}-{state}-before.png")
                capture(frames[-1])
                click(width - 23, 24, width)
                start_time = time.monotonic()
                while time.monotonic() - start_time < .42:
                    frames.append(tmp / f"{width}-{len(frames)}.png")
                    capture(frames[-1])
                capture(output / f"native-drawer-{width}-{state}.png")
                assert app.poll() is None
            write_video(frames, f"native-drawer-{width}.mp4")
            print(width, len(frames), "frames")
        from PIL import Image, ImageChops
        # The visible conversation must not move when Details opens or closes.
        for w in (937, 1289):
            def exposed(stage):
                with Image.open(output / f"native-drawer-{w}-{stage}.png") as im:
                    return im.convert("RGB").crop((321, 0, w - 440 - 70, 620))
            assert not ImageChops.difference(exposed("open"), exposed("closed")).getbbox(), w
        click(width - 24, 24, width)
        time.sleep(.35)
        capture(output / "native-drawer-before-reversal.png")
        click(width - 24, 24, width)
        time.sleep(.1)
        click(width - 30, 24, width)
        time.sleep(.35)
        capture(output / "native-drawer-reversed.png")
        def background(state):
            return sp.check_output(["magick", output / f"native-drawer-{state}.png",
                                    "-format", "%[pixel:p{1260,100}]", "info:"], env=env)
        assert background("1289-closed") != background("1289-open")
        assert background("before-reversal") == background("reversed") == background("1289-open")
        close(app)
        sys.exit(0)

    app = open_chat()
    click(567, 664)
    type_draft("", "chat")
    click(413, 489)
    time.sleep(.45)
    click(637, 665)
    type_draft("6", "thread")
    wait_for(log.read_text, lambda s: "typing rc:3 6 false" in s)
    events = [line.split("typing ")[1] for line in log.read_text().splitlines() if "typing " in line]
    for scope in ("-", "6"):
        assert [e for e in events if e.startswith(f"rc:3 {scope} ")] == [
            f"rc:3 {scope} true", f"rc:3 {scope} false"
        ], events
    print(events)
    close(app)
    assert drafts() == {"": "draft", "6": "draft"}

    app = open_chat()
    click(413, 489)
    time.sleep(.45)
    sp.run(["grim", output / "native-drafts-restored.png"], env=env, check=True, timeout=3)
    for x, scope in ((637, "6"), (402, "")):
        click(x, 664)
        print(-1, 30, 4, file=seat.stdin, flush=True)  # Ctrl+A
        print(-1, 14, 0, file=seat.stdin, flush=True)  # Backspace
        wait_for(log.read_text, lambda s: f'draft rejected ["rc:3","{scope}",""]' in s)
    assert drafts() == {"": "draft", "6": "draft"}
    time.sleep(.25)
    sp.run(["grim", output / "native-drafts-rejected.png"], env=env, check=True, timeout=3)
    # A new keystroke supersedes the failed deletion only in the main chat.
    print(-1, 45, 0, file=seat.stdin, flush=True)
    ready = log.read_text().count("draft stream ready")
    conn = HTTPConnection("127.0.0.1", int(env["DERP_PORT"]), timeout=2)
    try:
        conn.request("POST", "/api/chats/rc%3A3/test-reconnect", headers={"Origin": origin})
        assert conn.getresponse().status == 200
    finally:
        conn.close()
    wait_for(log.read_text, lambda s: s.count("draft stream ready") > ready)
    wait_for(drafts, lambda rows: rows == {"": "x"})
    sp.run(["grim", output / "native-drafts-reconnected.png"], env=env, check=True, timeout=3)
    close(app)
    assert drafts() == {"": "x"}
    (output / "native-drafts.log").write_text(log.read_text())
    print("New chat draft persisted, stale thread draft removed after reconnect")

    def reply(x, y, button):
        print(round(x * 800 / 937), round(y * 450 / 696), -1, file=seat.stdin, flush=True)
        time.sleep(.18)
        click(button, y)
        time.sleep(.15)

    def post(word):
        for char in word:
            if char == "*":
                print(-1, 9, 1, file=seat.stdin, flush=True)
                continue
            code = {"qwertyuiop": 16, "asdfghjkl": 30, "zxcvbnm": 44}
            key = next(base + row.index(char) for row, base in code.items() if char in row)
            print(-1, key, 0, file=seat.stdin, flush=True)
        print(-1, 28, 0, file=seat.stdin, flush=True)

    def shot(name):
        time.sleep(.25)
        sp.run(["grim", output / f"native-send-{name}.png"], env=env, check=True, timeout=3)

    app = open_chat()
    click(96, 110)
    wait_for(log.read_text, lambda s: "GET tg:1 open" in s)
    time.sleep(.25)
    reply(445, 532, 570)
    click(517, 664)
    post("manual")
    wait_for(log.read_text, lambda s: "post tg:1 manual 1" in s)
    shot("manual")
    click(759, 535)
    shot("tg-jump")
    click(800, 611)
    wait_for(log.read_text, lambda s: "accepted tg:1 manual 2" in s)
    shot("retried")
    click(517, 664)
    post("retry")
    wait_for(log.read_text, lambda s: "post tg:1 retry 1" in s)
    shot("pending")
    wait_for(log.read_text, lambda s: "accepted tg:1 retry 2" in s)
    shot("accepted")
    post("reject")
    wait_for(log.read_text, lambda s: "post tg:1 reject 1" in s)
    shot("rejected")
    click(861, 611)
    shot("cancelled")
    saved = tmp / "derp-messenger" / "pending-sends"
    assert not list(saved.glob("*.json")), "Cancelled message left in local queue"
    click(517, 664)
    post("drop")
    wait_for(log.read_text, lambda s: "accepted tg:1 drop 2" in s)
    shot("reconnected")
    post("slow")
    wait_for(log.read_text, lambda s: "post tg:1 slow 1" in s)
    post("later")
    time.sleep(.15)
    click(96, 160)
    wait_for(log.read_text, lambda s: "GET tg:2 open" in s)
    time.sleep(.25)
    click(517, 664)
    post("other")
    wait_for(log.read_text, lambda s: "accepted tg:2 other 1" in s)
    shot("parallel")
    wait_for(log.read_text, lambda s: "accepted tg:1 other 1" in s)
    # The sidebar is re-sorted by the workspace refresh after acceptance.
    before = log.read_text().count("GET tg:1 open")
    time.sleep(.35)
    click(96, 110)
    wait_for(log.read_text, lambda s: s.count("GET tg:1 open") > before)
    shot("ordered")
    click(92, 489)
    wait_for(log.read_text, lambda s: "GET rc:4 open" in s)
    time.sleep(.4)
    reply(454, 564, 649)
    click(478, 664)
    post("retry")
    wait_for(log.read_text, lambda s: "post rc:4 retry 1" in s)
    shot("rc-pending")
    wait_for(log.read_text, lambda s: "accepted rc:4 retry 2" in s)
    shot("rc-success")
    post("*slow*")
    wait_for(log.read_text, lambda s: "post rc:4 formatted 1" in s)
    shot("rc-formatting")
    wait_for(log.read_text, lambda s: "accepted rc:4 formatted 1" in s)
    shot("rc-formatted")
    post("settled")
    wait_for(log.read_text, lambda s: "accepted rc:4 settled 1" in s)
    wait_for(lambda: not list(saved.glob("*.json")))
    shot("ack-wait")
    assert "history visible rc:4" not in log.read_text()
    wait_for(log.read_text, lambda s: "history visible rc:4" in s)
    shot("ack-loaded")
    for scenario in ("history", "event"):
        post(scenario)
        wait_for(log.read_text, lambda s: f"accepted rc:4 {scenario} 1" in s)
        wait_for(lambda: not list(saved.glob("*.json")))
        shot(f"ack-{scenario}")
    post("late")
    wait_for(log.read_text, lambda s: "post rc:4 late 1" in s)
    assert list(saved.glob("*.json"))
    click(96, 110)
    shot("ack-away")
    wait_for(log.read_text, lambda s: "accepted rc:4 late 1" in s)
    wait_for(lambda: not list(saved.glob("*.json")))
    shot("ack-background")
    before = log.read_text().count("GET rc:4 open")
    click(95, 438)
    wait_for(log.read_text, lambda s: s.count("GET rc:4 open") > before)
    shot("ack-return")
    click(478, 664)
    post("restart")
    wait_for(log.read_text, lambda s: "post rc:4 restart 1" in s)
    shot("restart-before")
    close(app)
    path, = saved.glob("*.json")
    assert path.stat().st_mode & 0o777 == 0o600
    stored = json.loads(path.read_text())
    assert len(stored) == 1 and stored[0]["chat"] == "rc:4"
    assert json.loads(stored[0]["body"])["text"] == "restart"
    app = launch()
    wait_for(log.read_text, lambda s: "accepted rc:4 restart 2" in s)
    wait_for(lambda: not path.exists())
    time.sleep(.45)
    shot("restart-restored")
    # Start from a different conversation even if the client restored Releases.
    click(96, 110)
    time.sleep(.35)
    shot("restart-away")
    before = log.read_text().count("GET rc:4 open")
    click(95, 438)
    wait_for(log.read_text, lambda s: s.count("GET rc:4 open") > before)
    shot("restart-after")
    close(app)
    trace = log.read_text()
    def when(event):
        matches = [int(line.split()[0]) for line in trace.splitlines() if line.endswith(" " + event)]
        assert len(matches) == 1, (event, matches)
        return matches[0]
    for attempt in (1, 2):
        assert f"reply tg:1 manual parent {attempt}" in trace
        assert f"reply rc:4 retry quote {attempt}" in trace
    assert 2450 <= when("post tg:1 retry 2") - when("post tg:1 retry 1") < 4000
    assert when("post tg:1 drop 2") - when("post tg:1 drop 1") < 2450
    assert "post tg:1 reject 2" not in trace
    for scenario in ("history", "event", "late", "settled"):
        assert trace.count(f"post rc:4 {scenario} ") == 1
    assert trace.count("post rc:4 restart") == 2 and trace.count("accepted rc:4 restart") == 1
    assert when("post tg:1 slow 1") < when("accepted tg:2 other 1") < when("accepted tg:1 slow 1")
    assert when("post tg:1 other 1") >= when("accepted tg:1 slow 1")
    print("Retry, cancel, reconnect and per-chat ordering OK")
    (output / "native-send.log").write_text(log.read_text())
