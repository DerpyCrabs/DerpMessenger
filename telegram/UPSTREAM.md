# TeleVecha

The Telegram transport, sync logic, diagnostic format and regression cases derive from TeleVecha commit `e94decc495e922c787ecdefc49d68ab2d5266267`. The upstream MIT license is in `LICENSE`. DerpMessenger serves the application from its root package.

From the project root, `vp run test:telegram` exercises the imported unit tests and the built DerpMessenger UI with a fixture Telegram account. The historical Playwright scenarios in `telegram/e2e` document the original client behavior for parity work. Their selectors belong to the upstream client. The browser suite for the current app lives in `client/tests/production`.

The Node server adapter in `server/` uses the same MTProto transport, messaging engine and sync cursor types with a per-account SQLite store. Run `vp run test:server` to compile the Node ESM entry point, typecheck it and exercise the integration locally. Production startup requires `vp run build:server` and the exported app credentials `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Auth keys and access hashes are kept under the server data directory. Accounts are keyed by opaque server-generated UUIDs.

DerpMessenger extends the transport's existing upload options with an injectable photo preparer and native voice/round-video document attributes. The server uses ffmpeg and ffprobe for media preparation. Two transport tests check the outgoing MTProto document attributes. The gallery fixture also persists its confirmed sticker and file messages so they can be loaded from chat history after sending.

To exercise the built application with synthetic Telegram accounts, build the root project and run `node telegram/server/serve-fixture.mjs 44936` from its root. The test server uses loopback and a temporary account directory. Its phone flow accepts `+15550123456`, code `22222`, and password `correct`. Set `DERP_TEST_QR=1` to use the upstream QR-success scenario.
