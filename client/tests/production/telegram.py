"""Verify the shipped EffectWeb against the upstream Telegram fixture transport."""

import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import quote

sys.dont_write_bytecode = True

from run import ROOT, HERE, HARNESS, capture_root, action, api, click, dom, exists, port, run, write


def badge_contribution(chat):
    if chat.get("muted") or chat.get("archived"):
        return 0
    unread = chat.get("unread", 0)
    if chat["source"] == "Telegram":
        return unread or int(bool(chat.get("unreadMark")))
    threads = len(chat.get("unreadThreads", []))
    if chat.get("type") == "Direct message":
        return unread + threads or int(bool(chat.get("unreadMark")))
    # Rocket.Chat rooms badge mentions and threads, not general traffic.
    direct = chat.get("userMentions", chat.get("unreadMentions", 0))
    group = 0 if chat.get("muteGroupMentions") else chat.get("groupMentions", 0)
    return direct + group + threads


def verify():
    with (
        tempfile.TemporaryDirectory(prefix="dm-telegram-ui-") as work,
        contextlib.ExitStack() as cleanup,
    ):
        work = Path(work)
        assets = capture_root(work)
        fixture_port = port()
        origin = f"http://127.0.0.1:{fixture_port}"
        srv = subprocess.Popen(
            ["node", *(["--import", "./server/tests/sandbox-rate-limit.mjs"]
                       if os.environ.get("DERP_TEST_MIXED_UI") == "1" else []),
             "telegram/server/serve-fixture.mjs", str(fixture_port)],
            cwd=ROOT,
            env={**os.environ, "DERP_TEST_QR": "1", "DERP_DIST_DIR": str(assets)},
            stdout=subprocess.DEVNULL,
        )

        def stop():
            srv.terminate()
            srv.wait(timeout=10)

        cleanup.callback(stop)
        for _ in range(120):
            try:
                api(origin + "/api/config")
                break
            except OSError:
                if srv.poll() is not None:
                    raise RuntimeError("Telegram fixture exited during startup")
                time.sleep(0.1)
        else:
            raise RuntimeError("Telegram fixture did not start")
        session = json.loads(
            run(
                "derpdesign",
                "session",
                "start",
                "--state-dir",
                str(work / "design"),
                "--scale",
                "1",
            ).stdout
        )["session"]
        cleanup.callback(run, "derpdesign", "session", "stop", "--session", session)

        def call(tool, params):
            run(
                "derpdesign",
                "call",
                tool,
                "--session",
                session,
                "--file",
                str(write(work / "args.json", params)),
            )

        host = port()
        fixture = "telegram-production"
        call(
            "project_register",
            dict(
                id=fixture,
                name="Telegram production",
                sourceRoot=str(assets),
                supportRoot=str(assets),
                server=dict(
                    command=[
                        "node",
                        str(HERE / "host.mjs"),
                        str(host),
                        origin,
                        str(HARNESS),
                        str(work / "offline"),
                        "widget",
                    ],
                    cwd=str(ROOT),
                    url=f"http://127.0.0.1:{host}",
                ),
            ),
        )
        demo_config = dict(
                id=fixture,
                projectId=fixture,
                name="Telegram production",
                description="Exercise the production client with the upstream fixture",
                panes=[
                    dict(
                        id="app",
                        name="Messenger",
                        engine="ladybird",
                        viewport=dict(width=1200, height=800, deviceScaleFactor=1),
                        position=dict(x=0, y=0),
                        route="/check.html",
                        conditions={},
                    )
                ],
            )
        call("demo_put",demo_config)
        call("selection_set", dict(projectId=fixture, demoId=fixture, paneId="app"))

        def sequence(name, steps):
            result = work / "report.json"
            run(
                "derpdesign",
                "sequence",
                "--session",
                session,
                "--pane",
                "app",
                "--file",
                str(write(work / "steps.json", {"steps": steps})),
                "--out",
                str(result),
                check=False,
            )
            report = json.loads(result.read_text())
            if os.environ.get("DERP_UI_ARTIFACTS"):
                target = Path(os.environ["DERP_UI_ARTIFACTS"])
                target.mkdir(parents=True, exist_ok=True)
                for shot in report.get("captures", []):
                    if shot["label"] in {"mention-picker", "saved-chat", "chat-theme", "readers", "reactors", "unread-options", "poll-results", "offline-pins", "emoji-search", "compact-attention"}:
                        shutil.copy(shot["screenshotPath"], target / (shot["label"] + ".png"))
            if report["status"] != "passed":
                if name == "Topics and bot callback":
                    inspection = work / "widget-inspection.json"
                    run(
                        "derpdesign",
                        "inspect",
                        "--session",
                        session,
                        "--pane",
                        "app",
                        "--frame-path",
                        '["iframe"]',
                        "--selector",
                        ".widget-dialog",
                        "--out",
                        str(inspection),
                        check=False,
                    )
                    if inspection.exists():
                        print(
                            json.loads(inspection.read_text())
                            .get("element", {})
                            .get("text", ""),
                            flush=True,
                        )
                png = (report.get("failureCapture") or {}).get("screenshotPath")
                if png:
                    dest = Path(tempfile.mkdtemp(prefix="dm-telegram-ui-failure-")) / "failure.png"
                    shutil.copy(png, dest)
                    print(dest, flush=True)
                raise AssertionError(name + ": " + str(report.get("error")))

        ready = exists(".inspector", styles={"margin-right": "0px"})
        sequence(
            "QR",
            [
                exists(".onboarding"),
                click(action("login-provider", "telegram")),
                exists("[name=phone]"),
                click(action("telegram-qr")),
                exists(".telegram-login-qr"),
                exists('[aria-label="Fixture Helper Bot, Telegram"]'),
            ],
        )
        badge_count = sum(badge_contribution(chat) for chat in api(origin + "/api/workspace")["chats"])
        assert badge_count == 4  # Alice and Fixture Group have two each. Release Channel is muted.
        sequence("Exclude muted chats from the application badge", [
            dict(action="assert", selector=f'iframe[data-app-badge="{badge_count}"]'),
        ])
        if os.environ.get("DERP_TEST_MIXED_UI") == "1":
            headers = {"Origin": origin}
            password = next(line.split("=", 1)[1].strip().strip('"').strip("'")
                for line in (ROOT / "local-chat/.env").read_text().splitlines() if line.startswith("DEMO_PASS="))
            account = api(origin + "/api/accounts/rocket/login", "POST", {"username":"lev","password":password}, headers)
            cleanup.callback(api, origin + "/api/accounts/" + account["id"], "DELETE", None, headers)
            snapshot = api(origin + "/api/workspace", timeout=150)
            chats = snapshot["chats"]
            rocket = next(c for c in chats if c["accountId"] == account["id"] and c["name"] == "product-team")
            bot = next(c for c in chats if c["name"] == "Fixture Helper Bot")
            folder = api(origin + "/api/folders", "POST", {"name":"Both", "include":{
                "types":[], "chats":[rocket["id"],bot["id"]]}, "exclude":{"types":[],"chats":[]}}, headers)
            combined_count = sum(badge_contribution(chat) for chat in chats)
            room = '[aria-label="product-team, Rocket.Chat"]'
            bot_room = '[aria-label="Fixture Helper Bot, Telegram"]'
            sequence("Open conversations from a mixed folder", [
                exists(action("folder",folder["id"])), click(action("folder",folder["id"])),
                dict(action="assert", selector=f'iframe[data-app-badge="{combined_count}"]'),
                exists(room), exists(bot_room), exists('[aria-label="Fixture Group, Telegram"]',exists=False),
                click(room), exists(".chat-title",contains="product-team"), exists(".timeline [data-message]"),
                click(bot_room), exists(".chat-title",contains="Fixture Helper Bot"), exists(".timeline [data-message]"),
            ])
            split = dict(selector=".stacked-splitter", framePath=["iframe"])
            sequence("Cancel a provider split and keep compact chats visible", [
                click('[aria-label="All chats"]'), exists(".stacked-splitter"),
                dict(action="pointerDown", at=split),
                dict(action="pointerMove", at=dict(x=160, y=630)),
                exists(".stacked-tg", styles={"flex-grow": "0.8"}),
                dict(action="key", key="Escape"),
                dict(action="pointerUp", at=dict(x=160, y=630)),
                exists(".stacked-tg", styles={"flex-grow": "0.5"}),
                click('[aria-label="Resize chat list"]'), dict(action="key", key="Home"),
                exists(".avatar-list .list-controls", styles={"display": "none"}),
                dom("assertVisible", ".avatar-list .stacked-tg .room:first-child .room-identity"),
                dom("assertVisible", ".avatar-list .stacked-rc .room:first-child .room-identity"),
            ])
            print("PASS mixed production UI: shared folder and both message histories", flush=True)
            return
        field = "textarea[name=message]"
        def composer_value(value, *, contains=False):
            operator = "*=" if contains else "="
            return dict(action="assert", selector="iframe[data-composer-value" + operator + json.dumps(value, ensure_ascii=False) + "]")

        alice = '[aria-label="Alice Fixture, Telegram"]'
        channel = '[aria-label="Release Channel, Telegram"]'
        pending_text = "Telegram pending preview"
        bot_row = '[aria-label="Fixture Helper Bot, Telegram"]'
        room_menu = '[role=menu][aria-label="Fixture Helper Bot"][data-positioned]'
        alice_menu = '[role=menu][aria-label="Alice Fixture"][data-positioned]'
        sequence("Unread counts survive search, muting, archiving and compact mode", [
            exists(alice + '[aria-description*="2 unread messages"] .unread-count', text="2"),
            dom("type", "[name=search]", text="Alice Fixture"),
            exists(alice + " .unread-count", text="2"), exists(bot_row, exists=False),
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
            exists(bot_row), dom("click", alice, button="right"), exists(alice_menu),
            click(alice_menu + ' [data-value=muted]'),
            exists(alice + '[aria-description*="Muted"] .unread-count.muted', text="2"),
            dict(action="assert", selector='iframe[data-app-badge="2"]'),
            exists(alice + " strong .icon", styles={"width":"12px","height":"12px"}),
            dict(action="assert", selector='iframe[data-readable-badge="dark"]'),
            click(action("panel", "settings")), exists(".settings-dialog[open]"), click(action("setting", "theme")),
            dict(action="assert", selector='iframe[data-readable-badge="light"]'),
            click(action("setting", "theme")), dict(action="assert", selector='iframe[data-readable-badge="dark"]'),
            click(".settings-dialog " + action("close-panel")),
            dom("click", alice, button="right"), exists(alice_menu),
            click(alice_menu + ' [data-value=archived]'), exists(alice, exists=False),
            click('[aria-label="Archived chats"]'), exists(alice + " .unread-count.muted", text="2"),
            click('[aria-label="Resize chat list"]'), dict(action="key", key="Home"),
            exists(".avatar-list " + alice + " .unread-count.muted", text="2",
                   styles={"position":"absolute","min-width":"20px","height":"20px"}),
            dict(action="key", key="End"), dom("click", alice, button="right"), exists(alice_menu),
            click(alice_menu + ' [data-value=archived]'), exists(alice, exists=False),
            click('[aria-label="Back to chats"]'), dom("click", alice, button="right"), exists(alice_menu),
            click(alice_menu + ' [data-value=muted]'), exists(alice + " .unread-count:not(.muted)", text="2"),
            dict(action="assert", selector='iframe[data-app-badge="4"]'),
        ])
        # Opening the bot in the manual unread test clears its initial notifications.
        attention = bot_row + " .room-attention"
        sequence("Unread indicators follow the inbox width", [
            exists(attention + ' [title="1 unread reply or mention"]'),
            exists(attention + ' [title="1 unread reaction"]'),
            click('[aria-label="Resize chat list"]'), dict(action="key", key="Home"),
            exists(".avatar-list " + attention, styles={"position":"absolute","display":"flex"}),
            exists(".avatar-list " + alice + " .room-identity"),
            dict(action="assert", selector='iframe[data-attention-clear="true"]'),
            {"action":"capture", "label":"compact-attention"},
            click('[aria-label="Resize chat list"]'),
            dict(action="key", key="End"),
            exists(attention, styles={"position":"static"}),
        ])
        # The short bot history fits on screen. Hold its automatic read receipt
        # while exercising the two explicit notification actions.
        receipt = work / "offline.hold-read"
        receipt.touch()
        sequence("Unread mentions and reactions", [
            click('[aria-label="Fixture Helper Bot, Telegram"]'),
            exists(action("tg-notification", "mention")),
            click(action("tg-notification", "mention")),
            exists(".timeline [data-message='1'].jump-highlight"),
            exists(action("tg-notification", "mention"), exists=False),
            dom("click", action("tg-notification", "reaction"), button="right"),
            exists('[role=menuitem][data-action=tg-notification-all]'),
            {"action": "capture", "label":"unread-options"},
            click(action("tg-notification-all")),
            exists(".tg-notifications", exists=False), exists(attention, exists=False),
            click(alice), exists(".chat-title", contains="Alice Fixture"),
        ])
        receipt.unlink()
        unread_folder = api(origin + "/api/folders", "POST", {
            "name": "Unread", "include": {"types": ["Bots"], "chats": []},
            "exclude": {"types": ["Read"], "chats": []},
        }, {"Origin": origin})
        sequence("A manual unread mark is independent of the count", [
            dom("click", bot_row, button="right"), exists(room_menu),
            click(room_menu + ' [data-action=unread]'), exists(bot_row + ' .unread-indicator'),
            exists(bot_row + ' .unread-count', exists=False),
        ])
        marked = next(c for c in api(origin + "/api/workspace")["chats"] if c["name"] == "Fixture Helper Bot")
        assert marked["unreadMark"] and marked["unread"] == 0
        sequence("Reopening removes the chat from the unread folder", [
            click(action("folder", unread_folder["id"])), exists(bot_row), click(bot_row),
            exists(bot_row, exists=False), click(action("folder", "")),

            exists(bot_row + ' .unread-indicator', exists=False),
            # Selecting a chat focuses its composer. Dismiss the context menu to focus the row.
            dom("click", bot_row, button="right"), exists(room_menu + ' [data-action=unread]:focus'),
            dict(action="key", key="Escape"), exists(bot_row + ":focus"),
            dict(action="key", key="F10", modifiers=["shift"]),
            exists(room_menu + ' [data-action=unread]:focus'),
            dict(action="key", key="ArrowDown"), exists(room_menu + ' [data-value=pinned]:focus'),
            dict(action="key", key="ArrowDown"), exists(room_menu + ' [data-value=muted]:focus'),
            dict(action="key", key="Escape"), exists(bot_row + ":focus"),
            dict(action="key", key="F10", modifiers=["shift"]), exists(room_menu + ' [data-action=unread]:focus'),
            dict(action="key", key="Enter"), exists(bot_row + ' .unread-indicator'),
            dom("click", bot_row, button="right"), exists(room_menu),
            click(room_menu + ' [data-action=read]'), exists(bot_row + ' .unread-indicator', exists=False),
        ])
        api(origin + "/api/folders/" + unread_folder["id"], "DELETE", headers={"Origin": origin})
        peer = next(c for c in api(origin + "/api/workspace")["chats"] if c["name"] == "Alice Fixture")
        alice_api = origin + "/api/chats/" + quote(peer["id"], safe="")
        sequence("Cache both conversations", [click(channel), exists(".timeline [data-message]"), click(action("topics-close")),
                                               click(alice), exists(".timeline [data-message]"),
                                               exists(".conversation > .top",styles={"padding-top":"0px","padding-bottom":"0px","padding-right":"8px","padding-left":"8px","column-gap":"8px"}),
                                               exists('[aria-label="Chat details"]',styles={"width":"32px","height":"32px"})])
        header_status = ".conversation > header [role=status]"
        for kind, label in [("typing", "typing…"), ("uploading", "uploading…"),
                            ("recording", "recording…"), ("choosing-sticker", "choosing a sticker…")]:
            api(origin + "/test-activity/" + kind, "POST", headers={"Origin": origin})
            sequence("Show Telegram " + kind + " in the active chat header", [
                exists(header_status, text=label), exists(".composer [role=status]", exists=False),
            ])
        api(origin + "/test-activity/ended", "POST", headers={"Origin": origin})
        sequence("Clear the completed activity", [exists(header_status, exists=False)])
        count_url = origin + "/test-activity-count"
        initial_count = api(count_url)
        sequence("Rapid typing reports one activity to Telegram", [
            click(field), *[dict(action="key", key=key) for key in "typing"],
            composer_value('typing'),
        ])
        assert api(count_url) == initial_count + 1, "Rapid typing must publish once"
        sequence("Clearing the composer cancels typing", [
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
            composer_value(''),
        ])
        assert api(count_url) == initial_count + 2, "Clearing must publish the cancellation"
        sequence("Jump to present above a multiline draft", [
            click(field), dict(action="key", key="F7"),
            exists('[aria-label="Jump to present"]', styles={"display":"grid"}),
            dom("type", field, text="first"), *[step for _ in range(5) for step in (
                dict(action="key", key="Enter", modifiers=["shift"]), dom("type", field, text="next"))],
            dict(action="assert", selector='iframe[data-jump-above-draft="true"]'),
            click('[aria-label="Jump to present"]'),
            dict(action="assert", selector='iframe[data-at-latest="true"]'),
            exists('[aria-label="Jump to present"]', styles={"display":"none"}),
            click(field), dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
        ])
        sequence("Composer growth keeps the last message visible", [
            click(field), dom("type", field, text="line"),
            *[step for _ in range(4) for step in (
                dict(action="key", key="Enter", modifiers=["shift"]), dict(action="key", key="x"),
                dict(action="assert", selector='iframe[data-at-latest="true"]'),
                exists('[aria-label="Jump to present"]', styles={"display":"none"}))],
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
        ])
        sequence("Long drafts wrap, scroll inside the field and collapse on clear", [
            dict(action="assert", selector='iframe[data-draft-layout="single"]'),
            dom("type", field, text="ы" * 300),
            dict(action="assert", selector='iframe[data-draft-layout]:not([data-draft-layout="single"])[data-draft-fits="true"]'),
            *[dict(action="key", key="Enter", modifiers=["shift"]) for _ in range(20)],
            dict(action="assert", selector='iframe[data-draft-layout="scroll"][data-draft-fits="true"]'),
            click('[aria-label="Fixture Helper Bot, Telegram"]'), exists(".chat-title", contains="Fixture Helper Bot"),
            composer_value(''), dict(action="assert", selector='iframe[data-draft-layout="single"]'),
            click(alice), composer_value("ы" * 300, contains=True),
            dict(action="assert", selector='iframe[data-draft-layout="scroll"][data-draft-fits="true"]'),
            click(field), dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
            dict(action="assert", selector='iframe[data-draft-layout="single"]'),
        ])
        offline = work / "offline"
        offline.touch()
        try:
            sequence("Type, send and navigate while Telegram cannot acknowledge", [
                exists(".connection-status", contains="Reconnecting"),
                dom("type", field, text=pending_text), dict(action="key", key="Enter"),
                exists(".timeline [data-message^='outbox:']", contains=pending_text),
                exists(alice, contains=pending_text), click(channel),
                exists(".timeline [data-message]"), click(action("topics-close")), click(alice),
                exists(".timeline [data-message^='outbox:']", contains=pending_text),
            ])
        finally:
            offline.unlink()
        for _ in range(100):
            history = api(origin + "/api/chats/" + quote(peer["id"], safe="") + "/messages?count=50")
            confirmed = next((m for m in history["messages"] if m["text"] == pending_text), None)
            if confirmed:
                break
            time.sleep(.1)
        assert confirmed, "Telegram history did not receive the queued message"
        sequence("Telegram acknowledges the pending message", [
            exists('.timeline article[data-message="' + confirmed["id"] + '"]', contains=pending_text),
            exists(".timeline [data-message^='outbox:']", exists=False),
        ])
        sequence("Up edits the latest outgoing message only from an empty composer", [
            click(field), dict(action="key", key="ArrowUp"),
            exists(action("cancel-edit")), exists(field + ":focus"), composer_value(pending_text, contains=True),
            dict(action="key", key="Escape"), exists(action("cancel-edit"), exists=False),
            exists(field + ":focus"), composer_value(""),
            dom("click", 'article[data-message="' + confirmed["id"] + '"] p', button="right"),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".live-message-menu " + action("reply", confirmed["id"])), exists(action("cancel-reply")),
            dict(action="key", key="ArrowUp"), exists(action("cancel-edit"), exists=False),
            dict(action="key", key="Escape"), exists(action("cancel-reply"), exists=False),
            exists(field + ":focus"), composer_value(""),
        ])
        sequence("A deferred edit focus preserves a subsequent chat-search focus", [
            click(field), dict(action="key", key="F6"),
            dict(action="assert", selector='iframe[data-focus-frame="done"]'),
            exists(action("cancel-edit")),
            exists('[aria-label="Search chats"]:focus'),
            *[dict(action="key", key=key) for key in "helper"],
            exists('[aria-label="Search chats"]:focus'),
            dict(action="assert", selector='iframe[data-search-value="helper"]'),
            composer_value(pending_text),
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
            click(action("cancel-edit")),
        ])
        sequence("Search expressions and restore keyboard focus", [
            dom("type", field, text="x"), click(action("emoji")), exists('[name="expression-search"]:focus'),
            dom("type", '[name="expression-search"]', text="flower"),
            dict(action="key", key="Enter"), composer_value("x"),
            {"action":"capture", "label":"emoji-search"},
            exists(action("insert-emoji", "🌹")), exists(action("insert-emoji", "🐶"), exists=False),
            dict(action="key", key="Escape"), exists(action("insert-emoji", "😀")),
            dict(action="key", key="Escape"), exists(".expression-picker", exists=False),
            exists('[data-action="emoji"]:focus'), click(field), dict(action="key", key="Backspace"),
        ])
        sequence("Insert an emoji into the selected part of a draft and send", [
            dom("type", field, text="aXb"), dict(action="key", key="ArrowLeft"),
            dict(action="key", key="ArrowLeft", modifiers=["shift"]),
            click(action("emoji")), dom("type", '[name="expression-search"]', text="🐶"),
            click(action("insert-emoji", "🐶")), exists(field + ":focus"), composer_value("a🐶b"),
            dict(action="key", key="Enter"), exists(".timeline", contains="a🐶b"), exists(alice, contains="a🐶b"),
            composer_value(''),
        ])
        sequence("Search and send a Telegram GIF while retaining the text draft", [
            dom("type", field, text="GIF draft"),
            dom("click", 'article[data-message="' + confirmed["id"] + '"] p', button="right"),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".live-message-menu " + action("reply", confirmed["id"])), click(action("emoji")),
            click(action("expression-tab", "gifs")), exists(action("expression-send", "gif-1")),
            dom("type", '[name="expression-search"]', text="otter"),
            exists(action("expression-send", "gif-search-otter")),
        ])
        offline.touch()
        try:
            sequence("Send the selected GIF while the API is held", [
                click(action("expression-send", "gif-search-otter")),
                exists(".expression-picker", exists=False), exists(action("cancel-reply"), exists=False),
                composer_value("GIF draft"), click(channel), exists(".timeline [data-message]"),
                click(action("topics-close")), click(alice), composer_value("GIF draft"),
            ])
        finally:
            offline.unlink()
        sequence("The confirmed GIF reply appears in the original chat", [
            exists('.timeline .picture[aria-label*="gif-search-otter"]'),
            click(field), dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
        ])
        gif_history = api(origin + "/api/chats/" + quote(peer["id"], safe="") + "/messages?count=5")
        assert any(m.get("media", {}).get("mimeType") == "image/gif" and
                   "gif-search-otter" in m["media"]["name"] and m.get("parent") == confirmed["id"] for m in gif_history["messages"])
        sequence("Whitespace and IME confirmation keep the composer draft", [
            dom("type", field, text="   "), dict(action="key", key="Enter"),
            exists(field + ":focus"), composer_value("   "),
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
            dom("type", field, text="composing"), dict(action="key", key="F8"),
            dict(action="assert", selector='iframe[data-composition-draft="composing"]'),
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
        ])
        sequence("Editing focuses the composer and Escape restores the unsent draft", [
            dom("type", field, text="Retained draft"), dict(action="key", key="ArrowUp"),
            exists(action("cancel-edit"), exists=False), composer_value("Retained draft", contains=True),
            dom("click", 'article[data-message="' + confirmed["id"] + '"] p', button="right"),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(action("edit", confirmed["id"])),
            exists(field + ":focus"), composer_value(pending_text, contains=True),
            exists(action("cancel-edit")),
            dict(action="key", key="Escape"),
            exists(action("cancel-edit"), exists=False),
            composer_value("Retained draft", contains=True),
        ])
        sequence("Pin, jump to and unpin a Telegram message", [
            dom("click", 'article[data-message="' + confirmed["id"] + '"] p', button="right"),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".message-extra summary"), exists(".message-extra[open][data-settled]"),
            click(action("pin", confirmed["id"])),
            exists(".pinned-bar button", contains=pending_text),
            exists(".pinned-copy span", styles={"white-space-collapse": "collapse", "text-wrap-mode": "nowrap", "text-overflow": "ellipsis", "overflow-x": "hidden", "overflow-y": "hidden"}),
            exists('article[data-message="' + confirmed["id"] + '"] [title=Pinned]'),
            click(".pinned-bar " + action("jump-quote", confirmed["id"])),
            dom("click", 'article[data-message="' + confirmed["id"] + '"] p', button="right"),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".message-extra summary"), exists(".message-extra[open][data-settled]"),
            exists(action("pin", confirmed["id"]), contains="Unpin"),
            click(action("pin", confirmed["id"])),
            exists(".pinned-bar", exists=False),
        ])
        sequence("Delete a Telegram message for me", [
            click(action("message-menu", confirmed["id"])),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(action("delete-confirm", confirmed["id"])),
            exists('dialog[open] button[data-action=confirm]:not([data-value])', contains="Delete for everyone"),
            click(action("confirm", "self")),
            exists("dialog.confirm-dialog", exists=False),
            exists('article.removed-message[data-message="' + confirmed["id"] + '"] .deleted-message-head',
                   contains="Message removed"),
            exists('article[data-message="' + confirmed["id"] + '"] .deleted-saved-box', exists=False),
        ])
        draft_url = alice_api + "/drafts"
        api(draft_url, "PUT", {"text":"Draft from another client"}, {"Origin":origin})
        sequence("Remote draft changes are applied on entry", [
            composer_value('Retained draft'), click('[aria-label="Fixture Helper Bot, Telegram"]'),
            click(alice), composer_value('Draft from another client'),
            click(field), dict(action="key", key="a", modifiers=["control"]),
            dict(action="key", key="Backspace"), dom("type", field, text="Local draft survives"),
            composer_value("Local draft survives"),
        ])
        for _ in range(100):
            if any(row["text"] == "Local draft survives" for row in api(draft_url)):
                break
            time.sleep(0.05)
        else:
            raise AssertionError("Edited draft never reached persistent storage")
        def set_pins(selected):
            for message_id in ["5", "79"]:
                api(alice_api + "/messages/" + message_id + "/pin", "PUT",
                    {"selected": selected}, {"Origin": origin})

        set_pins(True)
        pins = api(alice_api + "/pinned")["messages"]
        old_index = next(i for i, item in enumerate(pins) if item["id"] == "5")
        # A live pin update includes the message itself. Open a new client after pinning
        # so the first history page does not already contain the jump target.
        demo_config["panes"][0]["route"] = "/check.html?pins=1"
        call("demo_put", demo_config)
        sequence("Open a pinned message outside loaded history", [
            click(alice), exists('article[data-message="80"]'),
            exists('article[data-message="5"]', exists=False),
            exists('[aria-label="Next pinned message"]'),
            click('[aria-label="Next pinned message"]'),
            *([] if old_index == 1 else [click('[aria-label="Previous pinned message"]')]),
            click(".pinned-bar " + action("jump-quote", "5")),
            exists('article[data-message="5"]', contains="Fixture message 5"),
            click('.jump-latest.anchored'), exists('article[data-message="80"]'),
        ])
        offline.touch()
        try:
            sequence("Reopen the chat with cached pins while disconnected", [
                exists(".connection-status", contains="Reconnecting"),
                click(bot_row), exists(".chat-title", contains="Fixture Helper Bot"),
                click(alice), exists(".pinned-bar button", contains="1 of 2"),
                click('[aria-label="Next pinned message"]'),
                exists(".pinned-bar button", contains="2 of 2"),
                {"action": "capture", "label": "offline-pins"},
            ])
        finally:
            offline.unlink()
        # A reload needs the local server, which owns the durable SQLite cache.
        sequence("Reload pinned messages from the local server", [
            click(field), dict(action="key", key="F5"),
            dict(action="assert", selector="iframe[data-reloaded=true]", timeoutMs=15000),
            exists(".pinned-bar button", contains="1 of 2"),
        ])
        set_pins(False)
        sequence("Restore the persisted composer after reload and reconnect", [
            composer_value('Local draft survives'), click(field),
            dict(action="key", key="a", modifiers=["control"]), dict(action="key", key="Backspace"),
        ])
        sequence("Chat header alignment", [
            exists(".conversation > .top", styles={"height":"48px","padding-right":"8px","column-gap":"8px"}),
            exists('.conversation > .top [aria-label="Chat details"]',styles={"width":"32px","height":"32px"}),
        ])
        sequence("Keyboard member mention", [
            click('[aria-label="Fixture Group, Telegram"]'),
            dom("type", field, text="@"),
            exists('#mention-option-0[aria-selected=true]', contains="Fixture Author"),
            {"action": "capture", "label": "mention-picker"},
            dict(action="key", key="Escape"),
            exists('#mention-options', exists=False),
            dict(action="key", key="Backspace"),
            dom("type", field, text="@"),
            exists('#mention-option-0[aria-selected=true]'),
            dict(action="key", key="ArrowDown"),
            exists('#mention-option-1[aria-selected=true]', contains="Another Member"),
            dict(action="key", key="Tab"),
            exists('#mention-options', exists=False),
        ])
        mention_group = next(c for c in api(origin + "/api/workspace")["chats"] if c["name"] == "Fixture Group")
        draft_url = origin + "/api/chats/" + quote(mention_group["id"],safe="") + "/drafts"
        for _ in range(40):
            rows=api(draft_url)
            if rows and rows[0].get("mentions")==[{"peerId":"u:405","offset":0,"length":14}]: break
            time.sleep(.05)
        else: raise AssertionError("Named mention did not reach server draft")
        demo_config["panes"][0]["route"]="/check.html?reopen=1"
        call("demo_put",demo_config)
        sequence("Send restored member mention", [
            click('[aria-label="Fixture Group, Telegram"]'),
            exists("textarea[name=message]", contains="Another Member"),
            click(field),
            dict(action="key",key="End"),
            dom("type", field, text="ping"),
            dict(action="key", key="Enter"),
            exists(".timeline", contains="Another Member ping"),
        ])
        mention_group = next(c for c in api(origin + "/api/workspace")["chats"] if c["name"] == "Fixture Group")
        sent = next(m for m in api(origin + "/api/chats/" + quote(mention_group["id"],safe="") + "/messages")["messages"] if m["text"] == "Another Member ping")
        assert any(f.get("kind") == "mentionName" and f.get("userId") == "u:405" and f.get("offset") == 0 and f.get("length") == 14 for f in sent.get("formats", [])), sent
        sequence("Search from the compact chat list", [
            click('[aria-label="Resize chat list"]'), dict(action="key", key="Home"),
            exists(".avatar-list " + alice + " .room-identity"),
            click(action("search")), exists("[name=term]:focus"),
            exists(".searching .sidebar", styles={"width":"320px"}),
            dom("type", "[name=term]", text="Another Member ping"),
            dict(action="key", key="Enter"), exists(".search-hits", contains="Another Member ping"),
            click(action("close-search")), exists(".avatar-list " + alice + " .room-identity"),
            click('[aria-label="Resize chat list"]'), dict(action="key", key="End"),
        ])
        sequence("Telegram detail panels", [
            click('[aria-label="Fixture Helper Bot, Telegram"]'),
            click(action("panel", "details")), ready,
            click(action("tg-detail-open", "profile")),
            exists(action("tg-detail-edit-contact")),
            click(action("tg-detail-edit-contact")), exists("[name=firstName]"),
            click(action("close-panel")), ready,
            click(action("tg-detail-open", "shared")),
            ready, exists(".shared-media-dialog[open] [data-value=files] .sm-tab-count", text="0"),
            click(action("tg-detail-media-kind", "files")),
            exists('.shared-media-dialog[open] [data-action=tg-detail-media-kind][data-value=files][aria-pressed="true"]'),
            exists('.shared-media-dialog[open] .sm-empty', contains='No files shared'),
            click(action("shared-media-close")), exists(".shared-media-dialog", exists=False), ready,
            click(action("tg-detail-open", "saved")),
            exists(".tg-details", contains="My Notes"),
            click(action("tg-detail-saved-source", "u:101")),
            exists(action("tg-detail-jump")),
            click(action("tg-detail-page", "tags")),
            exists(action("tg-detail-tag", "⭐")),
            click(action("tg-detail-tag", "⭐")),
            exists(".tg-details", contains="Saved from Alice"),
            {"action": "capture", "label": "saved-chat"},
            click(action("close-panel")), ready,
            click(action("tg-detail-open", "appearance")),
            exists(action("tg-detail-appearance-choice", "theme-fixture-ocean")),
            click(action("tg-detail-appearance-choice", "theme-fixture-ocean")),
            exists('.timeline[style*="--tg-chat-accent"]'),
            exists('.timeline[style*="background-image"]', exists=False),
            exists(action("tg-detail-appearance-tab", "wallpaper"), exists=False),
            {"action": "capture", "label": "chat-theme"},
        ])
        if os.environ.get("DERP_TEST_LARGE_INBOX") == "1":
            inspected = work / "rows.json"
            run(
                "derpdesign",
                "inspect",
                "--session",
                session,
                "--pane",
                "app",
                "--frame-path",
                '["iframe"]',
                "--selector",
                "nav[aria-label='Chat list'] .room",
                "--out",
                str(inspected),
            )
            count = json.loads(inspected.read_text())["element"]["matchCount"]
            print(
                f"Mounted {count} chat buttons from {len(api(origin + '/api/workspace')['chats'])} rooms at 1200x800",
                flush=True,
            )
            sequence(
                "Search entire inbox",
                [
                    click('[data-room-index="0"]'),
                    {"action": "key", "key": "End"},
                    exists(f'[data-room-index="{len(api(origin + "/api/workspace")["chats"]) - 1}"]:focus'),
                    {"action": "key", "key": "Home"},
                    exists('[data-room-index="0"]:focus'),
                    dom("type", "[name=search]", text="Virtual chat 1997"),
                    exists('[aria-label="Virtual chat 1997, Telegram"]'),
                    click('[aria-label="Virtual chat 1997, Telegram"]'),
                    exists(".chat-title", contains="Virtual chat 1997"),
                ],
            )
            assert count < 80, "Long inbox rendered too many offscreen rows"
            return
        sequence(
            "Topics and bot callback",
            [
                click('[aria-label="Release Channel, Telegram"]'),
                exists(action("topic", "10")),
                click(action("topic", "10")),
                exists(".chat-title", contains="Development"),
                click(action("topics-close")),
                click('[aria-label="Fixture Helper Bot, Telegram"]'),
                exists('[data-message="1"] [data-action=bot]'),
                click('[data-message="1"] [data-action=bot]'),
                exists(".workspace-notice", contains="Fixture callback complete"),
                click(action("clear-bot")),
                click(action("open-widget", "2")),
                exists("dialog[open].widget-dialog"),
                exists("[data-widget-button=add]"),
                click("[data-widget-button=add]"),
                exists('html[data-widget-text*="Count: 1"]'),
                click("[data-widget-button=query]"),
                exists('html[data-widget-text*="Pong: ping"]'),
                click(action("close-widget")),
                click('[data-message="3"] [data-action=bot]'),
                exists("dialog[open].mini-app-dialog"),
                exists("[data-action=mini-main]", contains="Invoke method"),
                click(action("mini-main")),
                exists("[data-action=mini-main]", contains="Hello from Mini App"),
                click(action("mini-close")),
            ],
        )
        sequence("Native voice, round video and link preview", [
            click('[aria-label="Media notes, Telegram"]'),
            exists('[data-message="4"] .voice-waveform'),
            exists('[data-message="4"] .voice-seek input',styles={'opacity':'0','position':'absolute'}),
            click('[data-message="4"] [aria-label="Play voice message"]'),
            exists('.global-voice-player:not([hidden])'),exists('[data-message="4"] [data-media-unread="false"]'),
            exists('[data-message="4"] input[type=range]:not(:disabled)'),
            click('[data-message="4"] input[type=range]'),click('.global-voice-speed'),
            exists('.global-voice-speed',contains="1.5"),click('.global-voice-close'),
            exists('[data-message="5"] .round-video-progress'),
            click('[data-message="5"] [aria-label="Play video message"]'),
            exists('[data-message="5"] [data-media-unread="false"]'),
            exists('[data-message="6"] .link-preview img[src*="fileId=poster"]'),
            click('[data-message="6"] [aria-label="Play video"]'),
            exists('[data-message="6"] .link-preview-media-frame video[src*="fileId=preview"]'),
        ])
        sequence("Telegram album gallery", [
            click('[aria-label="Contact sheets, Telegram"]'),
            exists('[data-album=mixed][data-album-size="5"]'),
            exists('[data-album=documents].file-album [href*="attachment"]'),
            click('[data-album=mixed] [data-album-item="20"] [data-action=image]'),
            exists('dialog[aria-label="Image viewer"] [role=status]',contains="3 / 5"),
            exists('.live-gallery > .top',styles={"height":"48px","padding-top":"0px","padding-bottom":"0px","padding-left":"8px","padding-right":"8px","column-gap":"8px"}),
            exists('.live-gallery [aria-label="Close image"]',styles={"width":"32px","height":"32px"}),
            exists('.live-gallery img[alt="tower.jpg"]'),click('[aria-label="Previous image"]'),
            exists('.live-gallery video[aria-label="crew.webm"]'),
            click('[aria-label="Next image"]'),exists('.live-gallery img[alt="tower.jpg"]'),
            {"action":"key","key":"ArrowRight"},exists('.live-gallery img[alt="launch.jpg"]'),
            click('[aria-label="Next image"]'),exists('.live-gallery img[alt="crew.jpg"]'),
            exists('[aria-label="Next image"]',exists=False),click('[aria-label="Close image"]'),
            exists('.live-gallery',exists=False),
        ])
        sequence(
            "Sticker and poll",
            [
                click('[aria-label="Fixture Group, Telegram"]'),
                exists(".timeline [data-message]"),
                click(action("emoji")),
                click(action("expression-tab", "stickers")),
                exists(".sticker-section:first-child " + action("expression-send", "sticker-1")),
                click(".sticker-section:first-child " + action("expression-send", "sticker-1")),
                exists(".timeline [data-action=image]"),
                click(action("panel", "details")),
                ready,
                click(action("poll-create")),
                exists("dialog[open] [name=question]"),
                dom("type", "[name=question]", text="Lunch?"),
                dom("type", "[name=answers]", text="Soup"),
                dict(action="key", key="Enter"),
                dom("type", "[name=answers]", text="Salad"),
                click("[name=publicVoters]"),
                click("[data-form=create-poll] [type=submit]"),
                exists(".timeline [data-poll]", contains="Lunch?"),
                click(".timeline [data-poll] label:first-of-type input"),
                click(action("poll-vote")),
                exists(".timeline [data-poll] label:first-of-type small", contains="1"),
            ],
        )
        group = next(c for c in api(origin + "/api/workspace")["chats"] if c["name"] == "Fixture Group")
        group_api = origin + "/api/chats/" + quote(group["id"], safe="")
        own = next(m for m in api(group_api + "/messages")["messages"] if (m.get("poll") or {}).get("question") == "Lunch?")
        mid = own["id"]
        sequence("Poll voters by option and profile", [
            click(action("tg-detail-voters", mid)),
            exists(".tg-details", contains="Alice Fixture"),
            click(action("tg-detail-vote-option", own["poll"]["answers"][0]["option"])),
            exists(".tg-person", contains="Soup"),
            {"action": "capture", "label":"poll-results"},
            click(action("tg-detail-person", "u:101")),
            exists(action("tg-detail-edit-contact")),
            click(action("close-panel")), ready,
        ])
        sequence("Reader and reaction profiles", [
            click(action("message-menu", mid)),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".message-extra summary"), exists(".message-extra[open][data-settled]"),
            click(action("tg-detail-receipts", mid)),
            exists(".tg-details", contains="Fixture Author"),
            {"action": "capture", "label": "readers"},
            click(action("tg-detail-person", "u:404")),
            exists(action("tg-detail-edit-contact")),
            click(action("close-panel")), ready,
            click(action("message-menu", mid)),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click('[aria-label="React 👍"]'),
            exists(".timeline [data-message='" + mid + "'] [data-action=reaction]"),
            click(action("message-menu", mid)),
            exists(".live-message-menu[data-positioned]", styles={"opacity": "1"}),
            click(".message-extra summary"), exists(".message-extra[open][data-settled]"),
            click(action("tg-detail-reactors", mid)),
            exists(".tg-details", contains="You"),
            {"action": "capture", "label": "reactors"},
        ])
        sequence("Native folder editor and single-account folder rail", [
            click(action("panel","settings")),exists(".settings-dialog[open]"),
            click(".settings-dialog "+action("panel","accounts")),
            exists(".accounts-dialog[open]"), click(".accounts-dialog "+action("account-tools")),
            exists('dialog[open] [data-action="account-page"]'),
            exists(action("account-page","devices")),click(action("account-page","devices")),exists('dialog[open][aria-label="Devices"]',contains="Inactive session lifetime"),
            click(action("account-page","profile")),exists(action("folder-native")),click(action("folder-native")),
            exists('[role=dialog][aria-label="Chat Folders"]'),
            click('[aria-label="Create New Folder"]'),
            dom("type",'[aria-label="Folder name"]',text="QA groups"),
            click('[aria-label="Included Chats"]'),click('input[aria-label="Groups"]'),
            click(".folder-footer .primary-button"),click(".folder-footer .primary-button"),
            exists('[data-folder-title="QA groups"]'),
            click('[aria-label="Add Folder by Link"]'),
            dom("type",'.folder-field input',text="https://t.me/addlist/shared"),
            click(".folder-footer .primary-button"),exists(".folder-choice input:checked"),
            click(".folder-footer .primary-button"),exists('[data-folder-title="Shared"]'),
            click('[data-folder-title="Shared"]'),exists('[aria-label="New Chats"]'),click('[aria-label="New Chats"]'),
            exists(".folder-choice input:checked"),click(".folder-footer .primary-button"),
            exists('[data-folder-title="Shared"]'),click('[data-folder-title="Shared"]'),
            click('[aria-label="Invite Links"]'),exists('[aria-label="Create Invite Link"]'),click('[aria-label="Create Invite Link"]'),
            exists(".folder-choice input:checked"),click(".folder-footer .primary-button"),
            exists('[aria-label="Folder invitation link"]'),click('[aria-label="Revoke"]'),
            exists('[aria-label="Folder invitation link"]',exists=False),
            click('[aria-label="Close dialog"]'), exists('.accounts-dialog[open]'),
            click('.accounts-dialog '+action("close-panel")), exists(".settings-dialog[open]"), click('.settings-dialog '+action("close-panel")),
            exists('.inspector',exists=False),
            exists('[aria-label="QA groups"]'),click('[aria-label="QA groups"]'),
            exists('[aria-label="Fixture Group, Telegram"]'),exists('[aria-label="Fixture Helper Bot, Telegram"]',exists=False),
            click(action("folder","")),click('[aria-label="Fixture Group, Telegram"]'),
        ])
        sequence("Native group management", [
            exists('.room[aria-label="Release Channel, Telegram"] .telegram-avatar-image:not([hidden])'),
            click(action("panel","details")),ready,click(action("chat-admin","management")),
            exists('[data-setting="defaultRestrictions"]'),click('[data-setting="defaultRestrictions"]'),
            exists('.management-choice input[type=checkbox],.participant-permission input[type=checkbox]'),
            click('.telegram-management-header [aria-label=Back]'),
            exists('[aria-label="Members"]'),click('[aria-label="Members"]'),exists('[data-participant="u:701"]'),
            click('[data-participant="u:701"]'),exists('[aria-label="Add as administrator"]'),
            click('[aria-label="Add as administrator"]'), exists('.folder-footer .primary-button'),
            click('.folder-footer .primary-button'),exists('[data-participant="u:701"]',contains="admin"),
        ])
        workspace = api(origin + "/api/workspace")
        group = next(c for c in workspace["chats"] if c["name"] == "Fixture Group")
        rows = api(origin + "/api/chats/" + quote(group["id"], safe="") + "/messages")[
            "messages"
        ]
        assert any(m["kind"] == "sticker" and m.get("attachment") for m in rows)
        assert any(
            (m.get("poll") or {}).get("question") == "Lunch?"
            and any(a.get("chosen") for a in m["poll"]["results"]["answers"])
            for m in rows
        )
        print(
            "PASS Telegram production UI: QR, forum, bot callback, QuickJS widget interaction and query, Mini App bridge, sticker, poll, shared media, saved tags, chat theme, contact profile, reader and reaction lists, unread navigation, poll voters (fixture transport).",
            flush=True,
        )


if __name__ == "__main__":
    verify()
