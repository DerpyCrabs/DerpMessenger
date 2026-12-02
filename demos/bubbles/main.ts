import "../../client/tailwind.css";
import "../../client/ui/theme.css";
import "../../client/ui/style.css";
import "../../client/ui/message-content.css";
import "../../client/ui/inspector.css";
import "../../client/ui/composer.css";
import "../../client/ui/scrollbars.css";
import "../../client/telegram-media/media.css";
import "../../client/app.css";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { renderComposer, renderTimeline } from "../../client/workspace/conversation";
import type { Chat, Message } from "../../client/types";

const LANDSCAPE_IMG = "/demos/bubbles/sample-landscape.svg";
const LANDSCAPE_IMG_2 = "/demos/bubbles/sample-landscape2.svg";
const PORTRAIT_IMG = "/demos/bubbles/sample-portrait.svg";
const SQUARE_IMG = "/demos/bubbles/sample-square.svg";

const now = new Date("2026-11-30T20:50:00").getTime();
const chat: Chat = {
  id: "tg:1:100",
  accountId: "tg:1",
  source: "Telegram",
  name: "Alexandr Kamyshev",
  type: "Direct",
  readOutboxMaxId: 109,
};

const messages: Message[] = [
  {
    id: "100",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now,
    kind: "text",
    text: "телевеча рефакторит код с нейронками",
  },
  {
    id: "101",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 30_000,
    kind: "text",
    text: "Вот ещё **жирный текст**, `inline code` и длинная ссылка https://x.com/thekitze/status/2127450343646847420 чтобы проверить перенос.",
    formats: [
      { kind: "bold", offset: 8, length: 12 },
      { kind: "code", offset: 22, length: 11 },
      { kind: "link", offset: 51, length: 49, url: "https://x.com/thekitze/status/2127450343646847420" },
    ],
  },
  {
    id: "102",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 60_000,
    kind: "text",
    text: "цифровеча",
  },
  {
    id: "103",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 75_000,
    kind: "text",
    text: "мне не нужны были т.к. в телеге у меня ток личка",
  },
  {
    id: "outbox:req-1",
    requestId: "req-1",
    chatId: chat.id,
    author: "You",
    mine: true,
    timestamp: now + 90_000,
    kind: "text",
    text: "но щас мне ИИ сможет папки сделать и людей объединить (sending)",
    delivery: "sending",
  },
  {
    id: "104",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 420_000,
    kind: "photo",
    attachment: LANDSCAPE_IMG,
    fileName: "layerscope.png",
    text: "оо, щас нормально сверяет дизигн))",
  },
  {
    id: "105",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 450_000,
    kind: "photo",
    attachment: LANDSCAPE_IMG_2,
    fileName: "clean-photo.png",
    text: "",
  },
  {
    id: "106",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 480_000,
    kind: "photo",
    attachment: PORTRAIT_IMG,
    fileName: "portrait.png",
    text: "А вот портретный скрин с подписью и ответом",
    parent: "104",
    replyQuote: "оо, щас нормально сверяет дизигн))",
  },
  {
    id: "107",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 510_000,
    kind: "photo",
    attachment: SQUARE_IMG,
    fileName: "square.png",
    text: "",
  },
  {
    id: "108",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 900_000,
    kind: "photo",
    groupedId: "alb-1",
    attachment: LANDSCAPE_IMG,
    fileName: "a1.png",
    text: "Альбом из трёх фоток с аккуратной подписью",
  },
  {
    id: "108b",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 900_001,
    kind: "photo",
    groupedId: "alb-1",
    attachment: LANDSCAPE_IMG_2,
    fileName: "a2.png",
    text: "",
  },
  {
    id: "108c",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 900_002,
    kind: "photo",
    groupedId: "alb-1",
    attachment: SQUARE_IMG,
    fileName: "a3.png",
    text: "",
  },
  {
    id: "109",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 1_260_000,
    kind: "text",
    parent: "100",
    replyQuote: "телевеча рефакторит код с нейронками",
    text: "Ответ с реакциями и тредом!",
    emojiCounts: { ":ok_hand:": 2, ":white_check_mark:": 1, "🔥": 3 },
    myEmoji: [":ok_hand:"],
    comments: { count: 4 },
  },
  {
    id: "110",
    chatId: chat.id,
    author: "Гома Вячеслав Игоревич",
    senderId: "u:2",
    mine: false,
    timestamp: now + 1_620_000,
    kind: "text",
    text: "### Ревью `sp-front-v2` по UKDEV-30796\n\n1. **Убрать самописные типы API.** В `src/api/services/portfolio/paymentRecalculations.ts:16` вручную описаны DTO, использовать `npm run swagger-schema`.\n\n2. **Убрать второй клиент и `unwrap<T>`.** @nikulinama посмотри [документацию](https://example.com/docs) и ~~старый хелпер~~.\n\n> Если методов ещё нет в спецификации стенда, это зависимость от бэкенда.\n\n```ts\nconst pin = createTimelinePinController(onNearEnd);\npin.sync(timeline, { chatId, anchored, nearEnd });\n```",
  },
  {
    id: "110b",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 1_650_000,
    kind: "text",
    parent: "110",
    replyQuote: "1. Убрать самописные типы API.",
    text: "ревью sp-front-v2 по UKDEV-30796",
    comments: { count: 1 },
  },
  {
    id: "111",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 1_980_000,
    kind: "file",
    attachment: "https://example.com/architecture-spec-v2-final.pdf",
    fileName: "derpmessenger-architecture-spec-v2-final.pdf",
    text: "",
  },
  {
    id: "112",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 2_340_000,
    kind: "poll",
    text: "",
    poll: {
      question: "Какой ритм отступов лучше?",
      answers: [
        { option: "a", text: "Cozy (Telegram Desktop)" },
        { option: "b", text: "Compact (dense work chat)" },
      ],
      results: {
        totalVoters: 5,
        answers: [
          { option: "a", voters: 4, chosen: true },
          { option: "b", voters: 1, chosen: false },
        ],
      },
    },
  },
  {
    id: "113",
    chatId: chat.id,
    author: "Alexandr Kamyshev",
    senderId: "u:2",
    mine: false,
    timestamp: now + 2_700_000,
    kind: "contact",
    text: "",
    contact: { firstName: "Daria", lastName: "Belik", phoneNumber: "+7 999 123-45-67" },
  },
  {
    id: "114",
    chatId: chat.id,
    author: "You",
    senderId: "u:1",
    mine: true,
    timestamp: now + 3_060_000,
    kind: "text",
    text: "Отправленное, но ещё не прочитанное сообщение (1 галочка)",
  },
  {
    id: "outbox:req-fail",
    requestId: "req-fail",
    chatId: chat.id,
    author: "You",
    mine: true,
    timestamp: now + 3_420_000,
    kind: "text",
    text: "Сообщение с ошибкой доставки",
    delivery: "failed",
    error: "Network timeout",
  },
];

const params = new URLSearchParams(location.search);
const theme = params.get("theme") || "dark";
const density = params.get("density") || "comfortable";
const mode = params.get("mode") || "all";

const fakeImage = new File([new Uint8Array([1, 2, 3])], "screenshot-2026-11-30.png", { type: "image/png" });
const fakePdf = new File([new Uint8Array([1, 2, 3])], "quarterly-design-review-notes-final.pdf", { type: "application/pdf" });

const Demo = Html.component({
  name: "BubbleShowcase",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Struct({}),
}).make({
  init: () => ({}),
  update: () => undefined,
  view: (h) => {
    const composers = [
      {
        label: "Reply bar",
        params: {
          draftKey: "c1",
          text: "",
          panel: "",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "100",
          replyPreview: "Почему есть красные значки и синие?",
          editing: "",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [] as File[],
          recordMenu: false,
          recordingActive: false,
          mentionsView: false,
          busy: false,
          canRecord: true,
        },
      },
      {
        label: "Edit + staged files",
        params: {
          draftKey: "c2",
          text: "Посмотри эти два файла",
          panel: "",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "",
          replyPreview: "",
          editing: "",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [fakeImage, fakePdf],
          recordMenu: false,
          recordingActive: false,
          mentionsView: false,
          busy: false,
          canRecord: true,
        },
      },
      {
        label: "Editing + Upload progress",
        params: {
          draftKey: "c3",
          text: "Исправленный текст сообщения",
          panel: "",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "",
          replyPreview: "",
          editing: "102",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [] as File[],
          uploadPercent: 64,
          recordMenu: false,
          recordingActive: false,
          mentionsView: false,
          busy: true,
          canRecord: true,
        },
      },
    ];
    return h.div
      .class("workspace live-app preferences-theme")
      .attr("data-theme", theme)
      .attr("data-density", density)
      .attr("style", "height:auto;min-height:100vh;overflow:visible;display:block;background:var(--canvas-chat);")
      .children(
        mode !== "composers" &&
          h.div
            .class("conversation")
            .attr("style", "height:auto;overflow:visible;")
            .children(
              h.div
                .class("timeline")
                .attr("style", "height:auto;overflow:visible;flex:none;")
                .children(
                  ...renderTimeline(h, {
                    rows: messages,
                    scope: "chat",
                    chat,
                    allChats: [chat],
                    activeMenuId: "",
                  }),
                ),
            ),
        h.div
          .class("conversation")
          .attr("style", "height:auto;overflow:visible;padding:12px 24px 32px;gap:14px;display:flex;flex-direction:column;")
          .children(
            ...composers.map((item) =>
              h.div.key(item.label).attr("style", "width:min(736px,100%);margin:0 auto;").children(
                h.div
                  .attr("style", "font-size:11px;color:var(--pref-muted);margin:0 0 6px 4px;text-transform:uppercase;letter-spacing:0.06em;")
                  .children(item.label),
                renderComposer(h, item.params),
              ),
            ),
          ),
      );
  },
});

Effect.runFork(
  Effect.scoped(
    Effect.gen(function* () {
      yield* BrowserHost.mountEffect(Demo, {}, document.getElementById("app")!);
      yield* Effect.never;
    }),
  ),
);
