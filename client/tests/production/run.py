"""Opt-in end-to-end test of the built app, using a private headless DerpDesign session."""

import contextlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
ROCKET = "http://127.0.0.1:4287"
HARNESS = (
    Path(os.environ.get("DERPDESIGN_ROOT", Path.home() / "Projects/DerpDesign"))
    / "packages/harness/src/index.ts"
)


def api(url, method="GET", body=None, headers=None, *, timeout=12, raw=False):
    req = Request(url, method=method, headers=headers or {})
    if body is not None:
        req.data = json.dumps(body).encode()
        req.add_header("Content-Type", "application/json")
    for attempt in range(3):
        try:
            with urlopen(req, timeout=timeout) as reply:
                data = reply.read()
                if raw:
                    return data
                return json.loads(data) if data else None
        except HTTPError as error:
            if error.code != 429 or attempt == 2:
                raise
            reset = int(error.headers.get("X-RateLimit-Reset", 0)) / 1000
            after = int(error.headers.get("Retry-After", 1))
            time.sleep(min(65, max(1, reset - time.time(), after)) + 0.25)


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def run(*cmd, check=True):
    return subprocess.run(
        cmd, cwd=ROOT, text=True, capture_output=True, check=check, timeout=120
    )


def write(path, data):
    path.write_text(json.dumps(data))
    path.chmod(0o600)
    return path


def dom(action, selector, **fields):
    return dict(action=action, selector=selector, framePath=["iframe"], **fields)


def click(selector):
    return dom("click", selector)


def exists(selector, **fields):
    return dom("assert", selector, timeoutMs=15000, **fields)


def action(name, value=None):
    return (
        '[data-action="'
        + name
        + '"]'
        + ("" if value is None else '[data-value="' + value + '"]')
    )


def capture_root(directory):
    snapshot = directory / "build-snapshot"
    assets = snapshot / "dist"
    shutil.copytree(ROOT / "dist", assets)
    run("git", "-C", str(snapshot), "init", "-q")
    run("git", "-C", str(snapshot), "add", "dist")
    run("git", "-C", str(snapshot), "-c", "user.name=UI test", "-c", "user.email=ui@localhost", "commit", "-qm", "Build under test")
    return assets


def verify(width, password):
    mobile = width < 640
    username, peer_name = ("mira", "lev") if mobile else ("demo", "vera")
    with contextlib.ExitStack() as stack:
        directory = Path(
            stack.enter_context(tempfile.TemporaryDirectory(prefix="dm-ui-"))
        )
        assets = capture_root(directory)
        backend_port = port()
        backend = f"http://127.0.0.1:{backend_port}"
        process = subprocess.Popen(
            ["node", "server/start.mjs"],
            cwd=ROOT,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={
                **os.environ,
                "DERP_SANDBOX": "1",
                "DERP_PORT": str(backend_port),
                "DERP_DIST_DIR": str(assets),
                "ROCKET_URL": ROCKET,
                "DERP_DATA_DIR": str(directory / "db"),
            },
        )

        def stop_backend():
            process.terminate()
            process.wait(timeout=15)

        stack.callback(stop_backend)
        for _ in range(100):
            try:
                api(backend + "/api/config")
                break
            except OSError:
                if process.poll() is not None:
                    raise RuntimeError("production server exited")
                time.sleep(0.1)
        peer = api(
            ROCKET + "/api/v1/login", "POST", {"user": peer_name, "password": password}
        )["data"]
        headers = {"X-Auth-Token": peer["authToken"], "X-User-Id": peer["userId"]}

        def rocket(path, body):
            return api(ROCKET + "/api/v1/" + path, "POST", body, headers)

        stack.callback(rocket, "logout", {})
        name = "ui-" + uuid4().hex[:12]
        rid = rocket("groups.create", {"name": name, "members": [username]})["group"][
            "_id"
        ]
        stack.callback(rocket, "groups.delete", {"roomId": rid})
        seed = "Seed " + name
        sent = "Sent " + name
        confirm = {
            key: {"type": "plain_text", "text": text}
            for key, text in {
                "title": "Review action",
                "text": "Continue?",
                "confirm": "Confirm",
                "deny": "Cancel",
            }.items()
        }
        blocks = [
            {"type": "section", "text": {"type": "mrkdwn", "text": "*Release card*"}},
            {
                "type": "actions",
                "elements": [
                    {
                        "type": "button",
                        "appId": "ui-test",
                        "blockId": "card",
                        "actionId": "review",
                        "value": "release",
                        "text": {"type": "plain_text", "text": "Review"},
                        "confirm": confirm,
                    }
                ],
            },
        ]
        blocks[1]["elements"].append(
            {
                "type": "users_select",
                "appId": "ui-test",
                "blockId": "card",
                "actionId": "assignee",
                "placeholder": {"type": "plain_text", "text": "Assign to"},
            }
        )
        rocket(
            "chat.sendMessage", {"message": {"rid": rid, "msg": seed, "blocks": blocks}}
        )

        def logout():
            for account in api(backend + "/api/accounts"):
                api(
                    backend + "/api/accounts/" + quote(account["id"], safe=""),
                    "DELETE",
                    headers={"Origin": backend},
                )

        stack.callback(logout)
        session = json.loads(
            run(
                "derpdesign",
                "session",
                "start",
                "--state-dir",
                str(directory / "design"),
                "--scale",
                "1",
            ).stdout
        )["session"]
        stack.callback(run, "derpdesign", "session", "stop", "--session", session)

        def call(tool, data):
            reply = run(
                "derpdesign",
                "call",
                tool,
                "--session",
                session,
                "--file",
                str(write(directory / "args.json", data)),
                check=False,
            )
            if reply.returncode:
                raise RuntimeError(tool + ": " + reply.stdout + " " + reply.stderr)

        host = port()
        flag = directory / "offline"
        call(
            "project_register",
            dict(
                id="messenger-production",
                name="Messenger production",
                sourceRoot=str(assets),
                supportRoot=str(assets),
                server=dict(
                    command=[
                        "node",
                        str(HERE / "host.mjs"),
                        str(host),
                        backend,
                        str(HARNESS),
                        str(flag),
                    ],
                    cwd=str(ROOT),
                    url=f"http://127.0.0.1:{host}",
                ),
            ),
        )
        call(
            "demo_put",
            dict(
                id="messenger-production",
                projectId="messenger-production",
                name="Messenger production",
                description="Verify the production client",
                panes=[
                    dict(
                        id="app",
                        name="Messenger",
                        engine="ladybird",
                        viewport=dict(width=width, height=800, deviceScaleFactor=1),
                        position=dict(x=0, y=0),
                        route="/check.html",
                        conditions={},
                    )
                ],
            ),
        )
        call(
            "selection_set",
            dict(
                projectId="messenger-production",
                demoId="messenger-production",
                paneId="app",
            ),
        )

        def sequence(title, steps):
            path = write(directory / "steps.json", {"steps": steps})
            report = directory / "report.json"
            result = run(
                "derpdesign",
                "sequence",
                "--session",
                session,
                "--pane",
                "app",
                "--file",
                str(path),
                "--out",
                str(report),
                check=False,
            )
            path.unlink()
            if (
                result.returncode
                or not report.exists()
                or json.loads(report.read_text())["status"] != "passed"
            ):
                data = json.loads(report.read_text()) if report.exists() else {}
                capture = (
                    data.get("failureCapture") or (data.get("captures") or [{}])[-1]
                )
                png = capture.get("screenshotPath")
                dest = Path(tempfile.mkdtemp(prefix="dm-ui-failure-")) / "failure.png"
                if png:
                    shutil.copy(png, dest)
                else:
                    run(
                        "derpdesign",
                        "screenshot",
                        "--session",
                        session,
                        "--pane",
                        "app",
                        "--out",
                        str(dest),
                        check=False,
                    )
                reason = (
                    data.get("error")
                    or result.stderr.strip().replace(password, "[redacted]")
                    or "sequence failed"
                )
                raise AssertionError(
                    f"{width}px {title}: {reason}; screenshot: {dest if dest.exists() else 'unavailable'}"
                )
            if os.environ.get("DERP_UI_ARTIFACTS"):
                out = Path(os.environ["DERP_UI_ARTIFACTS"])
                out.mkdir(parents=True, exist_ok=True)
                for c in json.loads(report.read_text())["captures"]:
                    if c["label"] in ("onboarding", "rocket-login", "image-editor", "edited-attachment"):
                        shutil.copy(
                            c["screenshotPath"], out / f"{width}-{c['label']}.png"
                        )
            report.unlink()

        room = '[aria-label="' + name + ', Rocket.Chat"]'
        panel_ready = exists(
            ".inspector", styles={"opacity": "1", "margin-right": "0px"}
        )
        sequence(
            "sign in",
            [
                exists(".onboarding"),
                {"action":"assert", "selector":".sidebar, .inspector", "exists":False},
                {"action": "capture", "label": "onboarding"},
                click(action("login-provider", "rocket")),
                exists("[name=password]"),
                {"action": "capture", "label": "rocket-login"},
                dom("type", "[name=username]", text=username),
                dom("type", "[name=password]", text=password),
                exists("[name=password]:valid"),
                click("[data-form=rocket-login] [type=submit]"),
                exists('[data-action=account-filter][data-value]:not([data-value=""])'),
            ],
        )
        # A live workspace retries a rate-limited initial room list after the upstream reset.
        # Wait for that automatic recovery without submitting a second login.
        deadline = time.monotonic() + 95
        while True:
            reply = run(
                "derpdesign",
                "inspect",
                "--session",
                session,
                "--pane",
                "app",
                "--frame-path",
                '["iframe"]',
                "--selector",
                room,
                check=False,
            )
            if (
                reply.returncode == 0
                and json.loads(reply.stdout).get("element", {}).get("matchCount") == 1
            ):
                break
            if time.monotonic() >= deadline:
                break
            time.sleep(0.7)
        sequence(
            "read and send",
            [
                exists(room),
                click(room),
                exists(".timeline", contains=seed),
                exists(".rocket-block-section strong", contains="Release card"),
                click(action("rocket-block")),
                exists("dialog[open]", contains="Review action"),
                click(action("rocket-dismiss")),
                exists("dialog[open]", exists=False),
                click(action("rocket-picker")),
                dom("type", "[name=rocket-directory]", text=peer_name),
                exists(action("rocket-pick", peer_name)),
                click(action("rocket-dismiss")),
                exists("dialog[open]", exists=False),
                dom("type", "[name=message]", text=sent),
                {"action": "key", "key": "Enter"},
                exists(".timeline", contains=sent),
            ],
        )
        held_upload = Path(str(flag) + ".hold-upload")
        held_upload.touch()
        open_list = [click(action("list"))] if mobile else []
        sequence(
            "edit and upload",
            [
                click(action("attach")),
                exists("[data-action=edit-image]"),
                click(action("edit-image")),
                exists(".image-editor canvas"),
                click('[aria-label="Rotate right"]'),
                click('[aria-label="Draw"]'),
                exists('[aria-label="Draw"][aria-pressed=true]'),
                {
                    "action": "drag",
                    "from": {
                        "selector": ".image-editor canvas",
                        "framePath": ["iframe"],
                        "x": 0.2,
                        "y": 0.25,
                    },
                    "to": {
                        "selector": ".image-editor canvas",
                        "framePath": ["iframe"],
                        "x": 0.8,
                        "y": 0.75,
                    },
                    "steps": 12,
                },
                {"action": "capture", "label": "image-editor"},
                click(".image-editor .primary"),
                exists(".image-editor", exists=False),
                click(".composer [type=submit]"),
                exists(".composer progress"),
                *open_list,
                click('nav .room[aria-label="general, Rocket.Chat"]'),
                exists(".chat-title", contains="general"),
                exists(".composer progress", exists=False),
                *open_list, click(room),
                exists(".composer progress"),
            ],
        )
        held_upload.unlink()
        sequence("complete attachment after switching chats", [
                exists('.timeline img[alt*="editor-check"]'),
                {"action": "capture", "label": "edited-attachment"},
            ],
        )
        messages = api(
            ROCKET + "/api/v1/rooms.history?roomId=" + quote(rid), headers=headers
        )["messages"]
        uploaded = next(
            (
                m
                for m in messages
                if m.get("file", {}).get("name", "").startswith("editor-check")
            ),
            None,
        )
        assert uploaded, "edited image missing from Rocket.Chat history"
        local_room = next(c for c in api(backend + "/api/chats") if c["name"] == name)
        path = (
            "/api/chats/"
            + quote(local_room["id"], safe="")
            + "/messages/"
            + quote(uploaded["_id"], safe="")
            + "/attachment"
        )
        png = api(backend + path, timeout=10, raw=True)
        assert png[:8] == bytes.fromhex("89504e470d0a1a0a")
        assert (
            int.from_bytes(png[16:20], "big"),
            int.from_bytes(png[20:24], "big"),
        ) == (48, 96), "uploaded PNG did not contain the applied rotation"

        assert sum(m.get("msg") == sent for m in messages) == 1, (
            "peer did not receive exactly one send"
        )
        sent_id = next(m["_id"] for m in messages if m.get("msg") == sent)
        hit = json.dumps([local_room["id"], sent_id], separators=(",", ":"))
        sequence(
            "search and focus",
            [
                click(action("search")),
                exists("[name=term]:focus"),
                dom("type", "[name=term]", text=sent),
                dict(action="key", key="Enter"),
                exists(".search-hits", contains=sent),
                click(f"[data-action=search-result][data-value='{hit}']"),
                exists(f'.timeline [data-message="{sent_id}"].jump-highlight'),
                exists(".workspace-search", exists=not mobile),
                *([] if mobile else [
                    click(action("close-search")),
                    exists("[data-action=search][aria-expanded=false]:focus"),
                ]),
            ],
        )
        steps = ([click(action("list"))] if mobile else []) + [
            click(action("panel", "settings")),
            exists('.settings-dialog[open]'),
            exists(".inspector", exists=False),
            exists(".folder-rail", exists=False),
            click(action("folder-manager")),
            exists(".folder-dialog[open]"),
            click(action("folder-edit", "")),
            dom("type", "[name=folder-name]", text="QA channels"),
            click(action("folder-rules", "include")),
            click(action("folder-select-type", "Channels")),
            click(action("folder-apply")),
            click(action("folder-save")),
            exists('.folder-rail [aria-label="QA channels"]'),
            exists('.folder-rail [aria-label="All chats"]'),
            click('[data-action="folder-edit"]:not([data-value=""])'),
            click(action("folder-delete")),
            click(action("folder-confirm-delete")),
            exists(".folder-rail", exists=False),
            click(action("folder-close")),
            exists(action("setting", "density"), exists=False),
        ]
        steps.append(click(action("close-panel")))
        if mobile:
            steps.extend([exists(".inspector", exists=False), click(room)])
        steps.append(exists(".timeline", contains=sent))
        sequence("compact", steps)
        sequence("switch away from cached room", open_list + [
            click('nav .room[aria-label="general, Rocket.Chat"]'),
            exists(".timeline"),
        ])
        changed = "Updated while away " + name
        rocket("chat.sendMessage", {"message": {"rid": rid, "msg": changed}})
        sequence("inactive room receives a live update", [
            *open_list,
            exists(room),
            click(room),
            exists(".timeline", contains=changed),
            *open_list,
            click('nav .room[aria-label="general, Rocket.Chat"]'),
        ])
        sequence("return to room for failed delivery", [*open_list, click(room)])
        for recovery in ("cancel", "retry"):
            rejected = sent + " " + recovery
            Path(str(flag) + ".reject-send").touch()
            sequence("recover failed send with " + recovery, [
                dom("type", "[name=message]", text=rejected),
                {"action": "key", "key": "Enter"},
                exists(".timeline [role=status]", contains="Test delivery failure"),
                click(action(recovery + "-queued")),
                exists(".timeline [data-action=retry-queued]", exists=False),
                *([exists(".timeline article:not([data-message^='outbox:']):last-of-type", contains=rejected)] if recovery == "retry" else []),
            ])
        sequence("leave room before disconnect", [*open_list, click('nav .room[aria-label="general, Rocket.Chat"]')])
        flag.touch()
        sequence("reopen cached room offline", [
            exists(".connection-status", contains="Reconnecting"),
            *open_list,
            click(room),
            exists(".timeline", contains=changed),
        ])
        for text in (sent + " offline one", sent + " offline two"):
            sequence("compose while disconnected", [
                dom("type", "[name=message]", text=text),
                {"action": "key", "key": "Enter"},
                exists(".timeline article[data-message^='outbox:']:last-of-type", contains=text),
            ])
        sequence("switch chats and retain the pending preview without server replies", [
            *open_list,
            exists(room, contains=sent + " offline two"),
            click('nav .room[aria-label="general, Rocket.Chat"]'),
            exists(".chat-title", contains="general"),
            *open_list, click(room),
            exists(".timeline article[data-message^='outbox:']:last-of-type", contains=sent + " offline two"),
        ])
        call("pane_reset", dict(paneId="app"))
        sequence("restore inbox, history and unsent text after reload without API access", [
            exists(".chat-title", contains=name),
            exists(".timeline", contains=changed),
            exists(".timeline article[data-message^='outbox:']:last-of-type", contains=sent + " offline two"),
        ])
        flag.unlink()
        sequence("reconnect", [
            exists(".connection-status", exists=False),
            exists(".timeline article[data-message]:not([data-message^='outbox:']):last-of-type", contains=sent + " offline two"),
        ])
        delivered = api(ROCKET + "/api/v1/rooms.history?roomId=" + quote(rid), headers=headers)["messages"]
        expected = [sent + " offline two", sent + " offline one"]
        assert [m["msg"] for m in delivered if m.get("msg") in expected] == expected
        held_disconnect = Path(str(flag) + ".hold-disconnect")
        held_disconnect.touch()
        sequence("disconnect feedback during a held request", [
            *open_list, click(action("panel", "settings")), exists(".settings-dialog[open]"),
            click(".settings-dialog " + action("panel", "accounts")), exists(".accounts-dialog[open]"),
            click(action("disconnect")), click(action("confirm")),
            exists('.confirm-dialog [data-action="confirm"]:disabled', contains="Disconnecting"),
            exists('.confirm-dialog [data-action="cancel-confirm"]:disabled'),
            {"action": "key", "key": "Escape"},
            exists(".confirm-dialog[open]"),
        ])
        held_disconnect.unlink()
        sequence("last account disconnects", [exists(".onboarding"), exists(".confirm-dialog", exists=False)])
        print(
            f"PASS {width}px: login, rooms, message, search, focus, compact, offline/reconnect",
            flush=True,
        )


if __name__ == "__main__":
    if not HARNESS.is_file():
        raise SystemExit("Set DERPDESIGN_ROOT to the DerpDesign checkout.")
    env = (ROOT / "local-chat/.env").read_text().splitlines()
    password = next(
        line.split("=", 1)[1].strip().strip('"').strip("'")
        for line in env
        if line.startswith("DEMO_PASS=")
    )
    for width in (1200, 390):
        verify(width, password)
