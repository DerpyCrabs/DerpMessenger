"""Rebuild the web→Rune source and archive inventory. No desktop or server needed."""
from collections import Counter, defaultdict
from pathlib import Path
import csv
import json
import re
import struct

LINUX = Path(__file__).resolve().parents[1]
ROOT = LINUX.parent
WEB = ROOT / "client"
ARCHIVE = LINUX / "target/parity"
OUT = LINUX / "target/coverage"


def location(path, text, offset):
    return f"{path.relative_to(ROOT)}:{1 + text.count(chr(10), 0, offset)}"


def link(ref):
    path, line = ref.rsplit(":", 1)
    return f"[{ref}](../../../{path}#L{line})"


def write_table(name, rows, fields):
    with (OUT / name).open("w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fields)
        writer.writeheader()
        writer.writerows(rows)


def inventory():
    """Only explicit DOM markers and known dispatchers. Unresolved expressions stay separate."""
    events = defaultdict(lambda: defaultdict(set))
    dialogs, dynamic, css = [], [], defaultdict(list)
    for path in sorted(WEB.rglob("*")):
        name = path.relative_to(WEB).as_posix()
        if path.suffix not in (".tsx", ".css", ".ts") or ".test." in name or "tests" in path.parts:
            continue
        text = path.read_text()
        if path.suffix == ".css":
            for m in re.finditer(r"@(media|container)\s+([^{}]*?(?:width|height)[^{}]*?)\{", text):
                css[m[1], " ".join(m[2].split())].append(location(path, text, m.start()))
            continue
        for m in re.finditer(r'\bdata-(action|form)\s*=\s*(?:"([^"]+)"|\{((?:[^{}]|\{[^{}]*\})*)\})', text):
            loc = location(path, text, m.start())
            if m[2]:
                events[("form:" if m[1] == "form" else "") + m[2]]["dom"].add(loc)
            else:
                dynamic.append({"source": loc, "attribute": m[1], "expression": m[3]})
        for m in re.finditer(r'<dialog\b|\brole="dialog"', text):
            start = m.start() if m[0] == "<dialog" else text.rfind("<", 0, m.start())
            tag = text[start:text.find(">", m.end())]
            label = re.search(r'aria-label(?:ledby)?=(?:"([^"]+)"|\{([^{}]*)\})', tag)
            dialogs.append((name, location(path, text, m.start()), (label[1] or label[2]).strip() if label else ""))
        if name == "workspace.tsx":
            start = text.index("async function doAction(")
            end = text.index("\n  }\n", start)
            for m in re.finditer(r'(?:case |\baction === )"([\w-]+)"', text[start:end]):
                events[m[1]]["dispatch"].add(location(path, text, start + m.start()))
            for m in re.finditer(r'"(tg-detail-(?:receipts|reactors|tags|voters))"', text[start:end]):
                events[m[1]]["dispatch"].add(location(path, text, start + m.start()))
            prefix = None
            for m in re.finditer(r'action\.startsWith\("([\w-]+)"\)|sub === "([\w-]+)"', text[start:end]):
                if m[1]:
                    prefix = m[1]
                elif prefix and prefix.endswith("-notif-"):
                    events[prefix + m[2]]["dispatch"].add(location(path, text, start + m.start()))
        elif name in ("folders.ts", "shared-media-modal.tsx", "mini-app.tsx", "telegram-details.tsx"):
            detail = name == "telegram-details.tsx"
            var = "name" if detail else "action"
            for m in re.finditer(r'\b' + var + r' === "([\w-]+)"', text):
                events[("tg-detail-" if detail else "") + m[1]]["dispatch"].add(location(path, text, m.start()))
    return events, dialogs, dynamic, css


# Feature-level routing to a real native function or source marker. The link is
# a starting point for inspection, not proof that each action is implemented.
ROUTES = [
    ("mini-.*", ""),
    ("(?:open|close)-widget", "messages.widget_button"),
    ("(?:open-)?shared-media.*", "shared.event"),
    ("tg-detail-appearance-choice", "appearance.event"),
    ("tg-detail-(?:tags?.*|saved-source)", "saved_chats.event"),
    ("tg-detail-pin", "pins.press"),
    ("tg-detail-.*|form:tg-detail", "voters.press"),
    ("tg-notification.*", "notifications.event"),
    ("global-notif-.*|open-global-notifications", "global_alerts.panel"),
    ("fmodal-notif-.*|folder-notif.*|open-folder-notifications", "folder_alerts.panel"),
    ("chat-notif-.*|open-chat-notifications|notif-modal-.*", "advanced_alerts.panel"),
    ("folder-native", "telegram_folders.panel"),
    ("folder-.+", "folders.panel"),
    ("folder", "folder_filter.press"),
    ("telegram-qr|login-provider|form:(rocket|telegram)-login", "login.form"),
    ("account-filter", "folder_filter.includes_account"),
    ("account-.*|form:account-tools", "account_tools.panel"),
    ("reconnect-account|disconnect", "accounts.event"),
    ("chat-admin|form:chat-admin|admin-.*|join-.*|copy-invite", "manage.panel"),
    ("topics?-?.*|form:topic-.*", "topics.panel"),
    ("rocket-open-dm", "rocket_dm.start"),
    ("rocket-videoconf-join", "conference_join.start"),
    ("rocket-pick.*", "rocket_picker.event"),
    ("rocket-.*", "rocket_actions.event"),
    ("insert-command|choose-command|bot-commands", "commands.event"),
    ("bot.*|clear-bot|rich-bot", "bots.press"),
    ("expression-(?:pack|more|jump|search-mode|send)", "assets.press"),
    ("expression-.*|emoji|insert-emoji", "expressions.toggle"),
    ("search.*|form:search|close-search|details-search", "finder.press"),
    ("resize-split|toggle-(tg|rc)|archive-(tg|rc)", "list_split.draw"),
    ("unread-filter|archive-list|list|clear-inbox-search", "main.sidebar"),
    ("room", "main.select_room"),
    ("read|unread|copy-chat-link", "room_menu.event"),
    ("create-room|form:create-room", "room_create.event"),
    ("panel|close-panel|action-dismiss|clear-error", "main.view"),
    ("setting", "settings.draw"),
    ("chat-setting", "room_settings.start"),
    ("retry-collection", "room_marks.event"),
    ("threads-.*|retry-threads|thread.*|copy-thread-link", "threads.press"),
    ("older|latest|retry-newer|retry-history", "main.load_room"),
    ("show-pin", "pins.press"),
    ("pin|star|delete-confirm|confirm|cancel-confirm|edit|cancel-edit", "mutations.dialog"),
    ("toggle-deleted-content|copy-code|copy-message.*|message-menu|reply|cancel-reply|jump-quote", "replies.tools"),
    ("jump-forwarded", "forward_source.start"),
    ("forward|form:forward", "forward.dialog"),
    ("reaction|(?:close|open)-reactions|form:choose-reaction", "reactions.dialog"),
    ("poll-create", "create_poll.panel"),
    ("poll-vote", "polls.press"),
    ("image|image-url|close-image|step-image", "gallery.handle"),
    ("edit-image", "attachments_edit.draw"),
    ("(?:replace|select)-edit-media", "edit_media.press"),
    ("attach|attachment|set-attach-mode|clear-files|unstage|cancel-upload", "attachments.press"),
    ("start-recording|stop-recording|cancel-recording|voice-to-text|cancel-dictation", "voice.event"),
    ("retry-queued|cancel-queued", "outbox.local_action"),
    ("form:message", "main.submit"),
    ("mention-member", "mentions.event"),
]

# For repeated modal components in a file, use a distinguishing stable marker.
DIALOGS = {
    "account-tools.tsx": ("Управление аккаунтом", "account_tools.panel", "accounts-tools"),
    "bot-dialog.tsx": ("Подтверждение бота", "bot_consent.panel", "live-consent"),
    "chat-admin.tsx": ("Управление чатом", "manage.panel", "accounts-manage"),
    "expressions.tsx": ("Эмодзи и медиа", "expressions.toggle", "emoji-small-hearts emoji-stickers emoji-gifs"),
    "image-editor/ImageEditor.tsx": ("Редактор фото", "attachments_edit.draw", "crop"),
    "messages.tsx": ("Карточка пользователя Rocket.Chat", "rocket_card.draw", "user-card"),
    "mini-app.tsx": ("Mini App", "", ""),
    "rocket-interactions.tsx": ("Форма Rocket.Chat", "rocket_actions.panel", "live-form current-planner-form"),
    "shared-media-modal.tsx": ("Просмотр медиа", "shared.panel", "shared-preview shared-zoom shared-next"),
    "telegram-management/AdminLogDialog.tsx": ("Журнал администратора", "admin_log.panel", "accounts-manage-log"),
    "telegram-management/ChatManagementDialog.tsx": ("Управление Telegram", "manage.panel", "accounts-manage"),
    "telegram-management/Folders.tsx": ("Папки Telegram", "telegram_folders.panel", "accounts-tg-folder-create accounts-tg-folders"),
    "telegram-management/ParticipantsDialog.tsx": ("Участники Telegram", "participants.panel", "accounts-manage-admin-members"),
    "telegram-media/albums.tsx": ("Галерея", "gallery.draw", "gallery current-gallery"),
    "topics.tsx": ("Управление темой", "topics.panel", "forum-manage"),
    "ui/folder-dialog.tsx": ("Папки приложения", "folders.panel", "folder-manager folder-edit"),
    "workspace/components.tsx": ("Подтверждение действия", "mutations.dialog", "deletion delete-error"),
    "workspace/inspector.tsx": ("Настройки", "settings.draw", "settings folder-settings"),
    "Choose reaction": ("Реакции", "reactions.dialog", "reactions"),
    "Create room": ("Новая комната", "room_create.panel", "create-room create-filled create-private"),
    "Notification settings": ("Общие уведомления", "global_alerts.panel", "global"),
    "Folder notification settings": ("Уведомления папки", "folder_alerts.panel", "folder-notifications"),
    "Chat notification settings": ("Уведомления чата", "advanced_alerts.panel", "details-advanced"),
    "Accounts": ("Аккаунты", "accounts.panel", "accounts-three accounts-empty"),
    "Bot widget": ("HTML-виджет бота", "messages.widget_button", ""),
    "Enable advanced group settings?": ("Подтверждение перехода к супергруппе", "manage.panel", "supergroup"),
}

# A prefix only identifies the scene, not its individual controls or outcomes.
# For exact states use a narrowly scoped prefix, never all screenshots of a related page.
SCENES = [
    ("Экран", "Telegram и Rocket.Chat", "workspace/sidebar.tsx", "const useStacked", "main.sidebar", "current-header live-sidebar"),
    ("Экран", "Изменение ширины панелей", "ui/pane-sizing.tsx", "resizeHandle", "panes.event", "live-pane"),
    ("Экран", "Вход в Telegram", "auth.tsx", 'data-form="telegram-login"', "login.form", "accounts-phone accounts-code accounts-qr accounts-password"),
    ("Экран", "Вход в Rocket.Chat", "auth.tsx", 'data-form="rocket-login"', "login.form", "accounts-onboarding-rocket accounts-rocket-error"),
    ("Экран", "Сведения о чате", "workspace/inspector.tsx", 'panel === "details"', "details.panel", "details-wide details-mobile details-small"),
    ("Экран", "Поиск с фильтрами", "workspace/sidebar.tsx", 'data-action="search-filters"', "finder.draw", "search-filters"),
    ("Экран", "Архив", "workspace/sidebar.tsx", 'data-action="archive-list"', "main.sidebar", "arc"),
    ("Экран", "Форум", "topics.tsx", "class Topics", "topics.panel", "forum"),
    ("Экран", "Ветка", "workspace/inspector.tsx", 'data-action="threads-filter"', "threads.panel", "thread threads live-thread"),
    ("Экран", "Панель закреплённых над историей", "workspace.tsx", "function pinnedBar", "pins.bar", "pinned-bar pin-bar"),
    ("Экран", "Список закреплённых в сведениях", "workspace/inspector.tsx", "pinned", "room_marks.panel", "details-pinned"),
    ("Ввод", "Курсор над полем и после выхода", "workspace/conversation.tsx", "<textarea", "composer.f.multiline_input(", "input-cursor"),
    ("Ввод", "Колесо в истории, серия шагов и Shift", "workspace.tsx", 'class="timeline"', "main.f.scroll_begin(s.timeline", "wheel-burst wheel-shift"),
    ("Ввод", "Колесо над вкладками общих медиа", "workspace.tsx", "const bindSharedMediaTabWheel", "shared_bar.HorizontalWheel.DominantVertical", "media-rail-right"),
    ("Ввод", "Колесо над наборами стикеров", "workspace.tsx", 'closest<HTMLElement>(".sticker-rail")', "assets.HorizontalWheel.VerticalOnly", "stickers-rail-right"),
    ("Ввод", "Прокрутка настроек в пределах содержимого", "workspace/inspector.tsx", "pref-dialog settings-dialog", "settings.f.scroll_begin(self.scroll", "settings-wheel"),
    ("Ввод", "Вставка файлов", "workspace.tsx", '"paste"', "main.Event.PasteFiles", "paste-files paste-image"),
    ("Ввод", "Открытие и копирование URL", "workspace.tsx", '"contextmenu"', "links.link_address", "links-menu links-gio-menu link-entities-menu"),
    ("Ввод", "Правый клик по тексту сообщения", "workspace.tsx", "menuAnchor = new DOMRect(event.clientX", "replies.context_at", "links-message links-gio-message"),
    ("Ввод", "Ctrl+V в чате, редакторе и ветке", "workspace.tsx", '"paste"', "main.paste_files", "paste-ru paste-us"),
    ("Ввод", "Перестановка вложений", "workspace.tsx", '"dragstart"', "attachments.reorder", "album-order"),
    ("Ввод", "Упоминания", "mention-picker.tsx", "mention", "mentions.draw", "mentions-menu"),
    ("Ввод", "Запись и предпросмотр голоса", "workspace/conversation.tsx", "recordingStarted", "voice.event", "voice-preview voice-record"),
    ("Ввод", "Эмодзи", "expressions.tsx", "insert-emoji", "expressions.toggle", "emoji-small-hearts emoji-thread-insert"),
    ("Ввод", "Стикеры", "expressions.tsx", "sticker-rail", "assets.covers", "emoji-stickers"),
    ("Ввод", "GIF", "expressions.tsx", "gifs", "assets.rows", "emoji-gifs"),
    ("Ввод", "Создание опроса", "workspace.tsx", 'case "poll-create"', "create_poll.panel", "create-poll"),
    ("Сообщение", "Простой текст", "messages.tsx", "messageBody(", "messages.body", "current-weekend current-notes"),
    ("Сообщение", "Сгруппированные сообщения", "messages.tsx", "groupedNext", "messages.grouped", "grouped text-variants"),
    ("Сообщение", "Форматированный текст", "messages.tsx", "m.formats", "inline.draw", "current-format format"),
    ("Сообщение", "Код", "messages.tsx", 'kind === "pre"', "messages.has_code", "live-CODE_WIDTH"),
    ("Сообщение", "Спойлер", "rich.tsx", "spoiler", "inline.toggle", "spoiler current-spoilers"),
    ("Сообщение", "Ответ и переход к сообщению", "messages.tsx", "m.replyQuote", "messages.reply_card", "live-quote thread-quote"),
    ("Сообщение", "Пересылка с источником", "messages.tsx", "forwardedFrom", "messages.forwardedFrom", "forward-source text-variants"),
    ("Сообщение", "Сервисное событие", "messages.tsx", "m.service", "messages.system=if", "service text-variants"),
    ("Сообщение", "Подписи к медиа", "messages.tsx", "mediaBeforeCaption", "messages.timeline", "live-CAPTIONS"),
    ("Сообщение", "Фотография", "messages.tsx", "isVisualPhoto", "files.image_message", "photos current-photos"),
    ("Сообщение", "Альбом", "messages.tsx", "album.every", "messages.group_width", "album current-albums"),
    ("Сообщение", "Файл", "messages.tsx", "fileCard(", "files.attachment", "files current-documents"),
    ("Сообщение", "Стикер TGS", "messages.tsx", "<TgsPlayer", "tgs.picture", "live-tgs"),
    ("Сообщение", "Стикер WebM", "messages.tsx", 'kind === "sticker"', "clips.picture", "sticker-webm video-variants"),
    ("Сообщение", "Анимация", "messages.tsx", 'kind === "animation"', "clips.picture", "current-clips clip"),
    ("Сообщение", "Видео", "messages.tsx", "isVisualVideo", "controls.video", "video current-video"),
    ("Сообщение", "Круглое видео", "telegram-media/index.tsx", 'm.kind === "round-video"', "round_video.ring", "round video-variants"),
    ("Сообщение", "Голосовое", "telegram-media/index.tsx", 'm.kind === "voice"', "audio.draw", "voice-sent voice-thread-sent"),
    ("Сообщение", "Аудио", "messages.tsx", '["audio", "voice"]', "audio.draw", "audio current-audio"),
    ("Сообщение", "Ссылка с предпросмотром", "messages.tsx", "linkPreview", "link_card.draw", "link-preview text-variants"),
    ("Сообщение", "История Telegram", "messages.tsx", "isStoryVideo", "story.header", "live-story live-stories"),
    ("Сообщение", "Опрос", "messages.tsx", "m.poll", "polls.draw", "polls current-polls"),
    ("Сообщение", "Контакт", "messages.tsx", "m.contact", "messages.contact_card", "contacts current-contacts"),
    ("Сообщение", "Удаление и сохранённый оригинал", "messages.tsx", "deletedExpanded", "messages.View saved", "rc-deleted"),
    ("Сообщение", "Бот с клавиатурой", "messages.tsx", "m.botKeyboard", "bot_keys.inline", "bot-layout"),
    ("Сообщение", "Rich message", "messages.tsx", "m.richMessage", "rich_document.draw", "rich current-rich"),
    ("Сообщение", "Rocket.Chat Blocks", "messages.tsx", "blocks", "rocket_kit.draw", "block current-blocks"),
    ("Сообщение", "Видеовстреча Rocket.Chat", "messages.tsx", "videoconf", "conference.draw", "live-call"),
    ("Состояние", "Панель медиа при загрузке", "expressions.tsx", "feed && this.busy", "assets.feed && busy", "expression-loading"),
    ("Состояние", "Пустая выдача GIF", "expressions.tsx", 'this.busy ? "Loading…"', "assets.No GIFs found", "gifs-empty"),
    ("Состояние", "Ошибка поиска медиа", "expressions.tsx", "this.report(e)", "assets.self.error = Some(Failure.Transport)", "expression-error"),
    ("Состояние", "Прогресс индекса стикеров", "expressions.tsx", "index.indexed < index.total", "assets.Local index unavailable", "stickers-index"),
    ("Состояние", "Повторная отправка", "workspace.tsx", 'case "retry-queued"', "outbox.local_action", "live-retry"),
    ("Состояние", "Загрузка истории выше экрана", "workspace.tsx", 'case "older"', "history_pages.prepend_page", "live-prepend"),
    ("Состояние", "Открытие того же чата", "workspace.tsx", "function choose(id:", "main.if s.selected != Some(r.node) || s.failed", "same-room"),
    ("Состояние", "Возврат в чат с сохранённой историей", "history.ts", "const cached = this.cache.peek(id)", "main.load_room", "cached-chat"),
    ("Состояние", "Возврат к выбранному ответу", "workspace/composer-state.ts", "reply(id:", "replies.select_composer", "reply-draft"),
    ("Состояние", "Незавершённая правка при смене чата", "workspace/composer-state.ts", "get(chat:", "mutations.suspend_edit", "edit-draft"),
    ("Состояние", "Возврат в редактор ветки", "workspace.tsx", "composerState(scope).editing", "threads.select_composer", "thread-edit-switch"),
    ("Состояние", "Завершение правки в другом чате", "workspace.tsx", "history.applyDelivered(cid, normalized)", "replies.poll_edits", "edit-success"),
    ("Состояние", "Отказ сервера после перехода в другой чат", "workspace.tsx", "editState.edit(id, replacement", "mutations.resume_edit", "edit-failure"),
    ("Состояние", "Повтор правки при быстром возврате", "workspace.tsx", "composerState(scope) === editState", "main.retry_focus", "edit-early"),
    ("Состояние", "Скрытие временной ошибки", "workspace.tsx", "function report(reason", "drafts.tick", "edit-early-expired"),
    ("Состояние", "Возврат из папки в архивы", "workspace.tsx", 'case "folder":', "folder_filter.press", "folder-return-all"),
    ("Состояние", "Восстановление чата и фильтров", "workspace/browser-host.ts", "readSavedViewState(): SavedViewState {", "folder_filter.restore_view", "folder-return-restored"),
    ("Состояние", "Архив выбранного аккаунта", "workspace/sidebar.tsx", "const scoped = p.chats.filter", "folder_filter.includes_account", "folder-return-scoped"),
    ("Состояние", "Кэш закреплённых", "workspace.tsx", "pinCache.peek", "pins.select", "cached-pins"),
]


def native_ref(key):
    if not key:
        return ""
    module, _, token = key.partition(".")
    path = LINUX / (module + ".derp")
    if not path.is_file() or not token:
        return ""
    text = path.read_text()
    match = re.search(r"\bfn\s+" + re.escape(token) + r"\b", text)
    pos = match.start() if match else text.find(token)
    return location(path, text, pos) if pos >= 0 else ""


def png_size(file):
    with file.open("rb") as stream:
        header = stream.read(24)
        if header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
            raise ValueError(f"Invalid PNG {file}")
        return struct.unpack(">II", header[16:])


def archive():
    shots = {}
    for file in sorted(ARCHIVE.glob("compare-*.png")):
        w, h = png_size(file)
        if w % 2 == 0:
            shots[file.stem[8:]] = dict(width=w // 2, height=h, files=[file.name])
    for file in sorted(ARCHIVE.glob("web-*.png")):
        name = file.stem[4:]
        other = ARCHIVE / ("native-" + file.name[4:])
        if name not in shots and other.is_file() and png_size(file) == png_size(other):
            w, h = png_size(file)
            shots[name] = dict(width=w, height=h, files=[file.name, other.name])
    return shots, sorted(f.name for f in ARCHIVE.glob("compare-*.mp4"))


def main():
    OUT.mkdir(exist_ok=True, parents=True)
    events, dialogs, dynamic, css = inventory()
    shots, videos = archive()
    actions, scenes = [], []
    for key, sources in sorted(events.items()):
        route = next((f for r, f in ROUTES if re.fullmatch(r, key)), "")
        actions.append(dict(key=key, dom=" ".join(sorted(sources["dom"])),
                            dispatch=" ".join(sorted(sources["dispatch"])), area=route,
                            native=native_ref(route)))
    write_table("actions.csv", actions, ["key", "dom", "dispatch", "area", "native"])
    write_table("expressions.csv", dynamic, ["source", "attribute", "expression"])

    def add(group, title, source, route, prefixes):
        candidates = [s for s in shots if any(s.removeprefix("check-") == k or s.removeprefix("check-").startswith(k + "-") for k in prefixes.split())]
        scenes.append(dict(group=group, title=title, web=source, native=native_ref(route), pairs=candidates))

    for name, source, label in dialogs:
        if label.startswith("isChoose"):
            spec = ("Выбор чата или пересылка", "forward.dialog", "forward")
        elif label.startswith('"Shared media'):
            spec = ("Общие медиа", "shared.panel", "shared-files shared-albums shared-empty shared-links")
        else:
            spec = DIALOGS.get(label, DIALOGS.get(name, (label or name, "", "")))
        group = "Исключено" if name == "mini-app.tsx" or label == "Bot widget" else "Диалог"
        add(group, spec[0], source, *spec[1:])
    for group, title, name, needle, route, prefixes in SCENES:
        path = WEB / name
        text = path.read_text() if path.exists() else ""
        pos = text.find(needle)
        add(group, title, location(path, text, pos) if pos >= 0 else "", route, prefixes)

    rules = [dict(kind=kind, condition=query, sources=refs) for (kind, query), refs in sorted(css.items())]
    data = dict(scenes=scenes, css=rules, screenshots=shots, videos=videos)
    (OUT / "inventory.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    eligible = [r for r in scenes if r["group"] != "Исключено"]
    missing = [r for r in eligible if not r["pairs"]]
    report = [
        "# Сопоставление веб-клиента и Rune", "",
        f"Найдено {len(dialogs)} мест создания диалогов. Сценариев в рамках порта — {len(eligible)}, "
        f"для {len(missing)} по имени не найдена пара. Пар в архиве — {len(shots)}, сравнительных роликов — {len(videos)}.",
        "",
        f"[Действия и формы](actions.csv) · {len(actions)} уникальных ключей из JSX и обработчиков. "
        f"[Динамические атрибуты](expressions.csv) · {len(dynamic)} мест. "
        "[Полный список сцен, файлов и CSS](inventory.json).",
        "",
        "Столбец Rune указывает на код соответствующей области. "
        "Пустая ячейка DOM возможна у кнопок, созданных через функции. "
        "Динамические выражения и прямые обработчики требуют отдельного разбора. "
        "Пары отобраны по именам сценариев из разных ревизий. "
        "Для отдельных web/native PNG дополнительно требуется совпадение размеров. "
        "Один кадр не подтверждает поведение или актуальность сборки.",
        "",
        "## Проверки взаимодействия", "",
        "В --wheel и --wheel-scaled проверяются смещение сообщений после одного и трёх шагов, "
        "обратная прокрутка, возврат из другого диалога и Shift. В --rails проверяется, что колесо "
        "сдвигает полосу вкладок или наборов, оставляя содержимое под ней на месте.", "",
        "В --thread-position проверяются возврат к той же реплике при переходе с 936 на 345 пикселей, "
        "фокус при открытии и закрытии ветки, а также ввод в отдельный черновик ответа. "
        "В --chat-matrix снимаются 18 переписок при двух размерах окна. Для сравнения нужны архивные "
        "web-current PNG из той же выборки. Визуальная разница сама по себе не доказывает совпадение поведения.",
        "",
        "В [--folder-return](../bench/VIEW-41.md) проверяется возврат в архивы, перезапуск, "
        "фильтр аккаунта из URL, изменение ширины и [расположение пустой выдачи поиска](../chat-web46/REPORT.md). "
        "У account-filter есть обработчик без отдельной кнопки в панели.",
        "",
        "В wayland_input.py сценарий --cached-pins проверяет повторный клик и возврат в чат "
        "при задержке сервера, --drawers проверяет неподвижность истории, --settings-scroll "
        "проверяет курсор и предел прокрутки, --paste проверяет вставку файлов. "
        "В --links и --links-gio проверяются открытие адреса, копирование URL и текста сообщения. "
        "В [--link-entities](../bench/LINKS-40.md) проверяются ссылки Telegram без схемы в тексте и в поле url. "
        "В [--thread-links](../bench/THREAD-42.md) сравниваются явные и автоматические ссылки в ответах Rocket.Chat. "
        "В [--paste-mixed, --paste-thread-image и --paste-path](../bench/PASTE-43.md) сервер проверяется после отправки фото с подписью и файла с путём в буфере. "
        "Сценарии --paste-ru и --paste-us сверяют вставленный текст и отправку с данными сервера. "
        "Отдельные снимки состояния не заменяют эти проверки.",
        "",
        "Чаты и ветки проверяются через --reply-draft, --edit-draft, --thread-edit-switch, "
        "--edit-switch-success, --edit-switch-failure и --edit-switch-early. "
        "Проверки сравнивают данные сервера после отправки. При быстром возврате также проверяется "
        "исчезновение временной ошибки через шесть секунд. Наличие теста не засчитывается как пара снимков.",
        "", "## Сцены", "", "| Группа | Сценарий | Веб | Rune | Пары по имени, до трёх ссылок |",
        "|---|---|---|---|---|",
    ]
    for row in scenes:
        links = []
        for candidate in row["pairs"][:3]:
            files = shots[candidate]["files"]
            links.append(" / ".join(f"[{file[:-4]}](../parity/{file})" for file in files))
        refs = [link(row[key]) if row[key] else "—" for key in ("web", "native")]
        report.append(" | ".join(["| " + row["group"], row["title"], *refs, ", ".join(links) or "—"]) + " |")
    widths = Counter(s["width"] for s in shots.values())
    report += ["", "## Пороговые размеры CSS", "",
               "Числа ниже показывают наличие файлов нужной ширины в пикселях. "
               "Из размеров снимка нельзя восстановить CSS viewport, размер контейнера, масштаб или тип указателя. "
               "Ссылки для chat-pane подписаны шириной контейнера в CSS px в DerpBird при DPR 1,76. "
               "В парах pane23 края обрезаны по меньшему кадру, максимум на один физический пиксель без масштабирования.",
               "", "| Условие | Пример | Ширина кадра → число пар |", "|---|---|---|"]
    for rule in rules:
        query = rule["condition"]
        boundaries = set()
        if rule["kind"] == "media":
            for edge, px in re.findall(r"(min|max)-width:\s*(\d+)px", query):
                low = int(px) - (edge == "min")
                boundaries.update([low, low + 1])
            for lo, hi in re.findall(r"(\d+)px\s*<=\s*width\s*<=\s*(\d+)px", query):
                boundaries.update([int(lo)-1, int(lo), int(hi), int(hi)+1])
        sizes = ", ".join(f"{n} → {widths[n]}" for n in sorted(boundaries))
        if rule["kind"] == "container" and "chat-pane" in query:
            # At DPR 1.76 the measured CSS widths are fractional. Record
            # container measurements separately from raster dimensions.
            measured = {"460px": [(715, 459.91), (717, 461.61)],
                        "580px": [(579, 579.53), (581, 581.81)]}
            sizes = ", ".join(
                f"[{actual} {theme}](../parity/compare-pane23-{theme}-{viewport}.png)"
                for limit, edges in measured.items() if limit in query
                for viewport, actual in edges for theme in ("light", "dark")
                if f"pane23-{theme}-{viewport}" in shots
            )
        report.append(f"| @{rule['kind']} {query} | {link(rule['sources'][0])} | {sizes or '—'} |")
    report += ["", "## Видео переходов", ""] + [f"- [{file}](../parity/{file})" for file in videos]
    (OUT / "REPORT.md").write_text("\n".join(report) + "\n")
    print(report[2])
    print("Без привязки к исходникам", [r["title"] for r in eligible if not (r["web"] and r["native"])])
    print("Ключи без привязки Rune", [r["key"] for r in actions if not r["native"]])


if __name__ == "__main__":
    main()
