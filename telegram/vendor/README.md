# Telegram widget sandbox

Pinned upstream: [TelegramMessenger/widget-sandbox v0.6.0](https://github.com/TelegramMessenger/widget-sandbox/tree/d6f39f3bc9a126aa418a1ac74825d84d6144183e),
commit `d6f39f3bc9a126aa418a1ac74825d84d6144183e`.

DerpMessenger packages the private upstream workspace with
[widget-sandbox-rolldown.patch](./widget-sandbox-rolldown.patch). The patch uses
Rolldown from the project's Vite+ alias (`vite/rolldown`) to build the sandbox,
renderer and validator. It preserves the CSS selector shim and lazy HTML entity
tables. Keep parser versions pinned because the transforms match their source code.
The QuickJS WASM archive is unchanged.

From the DerpMessenger root, run `npm ci` and then
`node telegram/scripts/vendor-widget-sandbox.mjs`. The script checks out the pinned
commit, applies the patch, transpiles TypeScript with Oxc and packs both archives.
When changing the patch, bump the local package suffix and update the archive path
in the root package.json before running `npm install`. Verify with
`node --test client/tests/widget-sandbox.test.mjs` and `npm run build`.

The accompanying upstream third-party notices are retained; the QuickJS package includes its
license texts. The application license does not replace upstream notices.

SHA-256:

- `telegram-widget-sandbox-0.6.0-rolldown.1.tgz`: `63ebd3b4e4e336933d2ebadc96e7e43cbbdd5979dcb824dbd749995ed81db168`
- `telegram-widget-sandbox-quickjs-0.32.0-fork.tgz`: `07139ed24038e6f02ddb5eb02fa053390da279e5797959c8f96a74c4c10c2353`

DerpMessenger opens the widget in a dialog using the shadow DOM renderer.
The isolated page supplies SharedArrayBuffer to the QuickJS worker. The fixture
in `client/tests/production/telegram.py` exercises the counter and bot query.

Reference checkouts refreshed for the layer 233 implementation:

- Telegram Desktop `7381fb1df75d863eb3463fdddef57a2ac51f1d56`
- Telegram Web A `6002824b6532f3d913997ce496d9ab5f9b86bc22`
