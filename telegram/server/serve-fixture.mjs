import { widgetHeaders } from '../../server/isolation.mjs';
// Loopback-only UI test process. All MTProto calls use upstream's deterministic transport.
import './build-ui-fixture.mjs';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preview } from 'vite-plus';
import { testServerConfig } from '../../server/tests/config.mjs';
import { createStore } from '../../server/store.mjs';
import { createWorkspace } from '../../server/workspace.mjs';
import { apiHandler } from '../../server/http.mjs';
import { telegramAccounts } from '../../server/telegram-accounts.mjs';
import { telegramDirectory, telegramProvider } from '../../server/telegram/provider.ts';
const port = Number(process.argv[2] ?? 44936);
const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'derp-ui-fixture-'));
process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
const output = fileURLToPath(new URL('../dist-server/ui-fixture.mjs', import.meta.url));
const { openFixture } = await import(pathToFileURL(output).href);
const store = createStore(directory);
const accounts = telegramAccounts(
  store,
  directory,
  () => ws.publish('workspace'),
  async (account) =>
    telegramProvider(await openFixture(telegramDirectory(account, directory), origin), account.id),
);
const telegram = { ...accounts, configured: true };
const options = { ...testServerConfig(directory, { port, rocketUrl: 'http://127.0.0.1:4287' }), telegram };
const { origin } = options;
const ws = createWorkspace(store, options);
const api = apiHandler(ws, options);
const design = process.env.DERP_DESIGN_DEMO === '1';
let designIndex, designBootstrap, designHarness, rocketAccount;
if (design) {
  const env = await readFile(new URL('../../local-chat/.env', import.meta.url), 'utf8');
  const password = env
    .match(/^DEMO_PASS=(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, '');
  if (!password) throw Error('Seed the local Rocket.Chat workspace using local-chat/README.md.');
  const { flowId } = await accounts.auth(undefined, { phone: '+15550123456' });
  const { state } = await accounts.auth(flowId, { code: '12345' });
  if (state !== 'authorized') throw Error('Telegram fixture did not authorize');
  // Parallel local suites share the seeded demo account. Honor upstream reset times
  // while obtaining the first genuine room snapshot, before accepting UI requests.
  const fetchBeforeWarmup = globalThis.fetch;
  try {
    await import('../../server/tests/sandbox-rate-limit.mjs');
    rocketAccount = await ws.login({ username: 'demo', password });
    await ws.rooms(rocketAccount);
  } finally {
    globalThis.fetch = fetchBeforeWarmup;
  }
  store.saveFolder({
    name: 'Teams',
    include: { types: ['Groups', 'Channels'], chats: [] },
    exclude: { types: ['Archived'], chats: [] },
  });
  designIndex = (await readFile(join(process.env.DERP_DIST_DIR, 'index.html'), 'utf8')).replace(
    '</body>',
    '<script type="module" src="/__design/start.js"></script></body>',
  );
  designBootstrap = await readFile(
    new URL('../../demos/derpdesign/start-workspace.mjs', import.meta.url),
    'utf8',
  );
  const harnessRoot = process.env.DERPDESIGN_ROOT || join(homedir(), 'Projects/DerpDesign');
  designHarness = stripTypeScriptTypes(
    await readFile(join(harnessRoot, 'packages/harness/src/index.ts'), 'utf8'),
  );
}
const server = await preview({
  root,
  configFile: false,
  build: { outDir: process.env.DERP_DIST_DIR || 'dist' },
  preview: { headers: widgetHeaders, host: '127.0.0.1', port, strictPort: true, open: false },
  plugins: [
    {
      name: 'fixture-http-api',
      configurePreviewServer(s) {
        s.middlewares.use((req, res, next) => {
          const pathname = new URL(req.url, 'http://localhost').pathname;
          for (const [name, value] of Object.entries(widgetHeaders)) res.setHeader(name, value);
          if (design && (pathname === '/studio' || pathname.startsWith('/__design/'))) {
            const body = {
              '/studio': designIndex,
              '/__design/start.js': designBootstrap,
              '/__design/harness.js': designHarness,
            }[pathname];
            if (!body) return next();
            res.setHeader(
              'Content-Type',
              pathname === '/studio' ? 'text/html; charset=utf-8' : 'text/javascript',
            );
            res.end(body);
            return;
          }
          if (design && pathname === '/release-notes.html') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            readFile(
              new URL('../../demos/derpdesign/public/release-notes.html', import.meta.url),
            ).then((body) => res.end(body), next);
            return;
          }
          if (!design && req.method === 'GET' && pathname === '/test-activity-count') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(window.__televechaFixture.stats.setTyping));
            return;
          }
          if (
            !design &&
            req.method === 'POST' &&
            req.headers.origin === origin &&
            pathname.startsWith('/test-activity/')
          ) {
            const kind = pathname.slice('/test-activity/'.length);
            if (!['typing', 'uploading', 'recording', 'choosing-sticker', 'ended'].includes(kind))
              return next();
            const sender = { peerId: 'u:101', senderId: 'u:101', senderName: 'Alice Fixture' };
            window.__televechaFixture.emit(
              kind === 'ended'
                ? { type: 'activity-ended', peerId: sender.peerId, senderId: sender.senderId }
                : { type: 'activity', activity: { ...sender, kind } },
            );
            res.writeHead(204).end();
            return;
          }
          if (req.url === '/test-mini-app.html') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
            res.end(`<!doctype html><button id="invoke">Invoke method</button><output id="result"></output>
<script>
const post=(eventType,eventData)=>parent.postMessage(JSON.stringify({eventType,eventData}),'*');
const main=(text)=>post('web_app_setup_main_button',{is_visible:true,text});
const invoke=()=>post('web_app_invoke_custom_method',{req_id:'fixture',method:'fixture.echo',params:{message:'Hello from Mini App'}});
document.querySelector('#invoke').onclick=invoke;
addEventListener('message',event=>{
  if(event.source!==parent)return;
  const value=JSON.parse(event.data);
  if(value.eventType==='main_button_pressed')invoke();
  if(value.eventType==='custom_method_invoked'){
    const result=value.eventData.result?.message||value.eventData.error;
    document.querySelector('#result').textContent=result;
    main(result);
  }
});
main('Invoke method');
</script>`);
            return;
          }
          api(req, res, next).catch(next);
        });
      },
    },
  ],
});
console.info('Synthetic Telegram UI fixture ' + origin);
const stop = async () => {
  if (rocketAccount) await ws.logout(rocketAccount.id).catch(() => {});
  await accounts.close();
  await ws.close();
  store.close();
  await server.close();
};
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
