import { widgetHeaders } from "../../../server/isolation.mjs";
// The pane loads the production entry in an iframe. Only harness assets live on this host.
import { createServer, request } from "node:http";
import { readFile, access, unlink } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { stripTypeScriptTypes } from "node:module";

const [port, target, harnessPath, offlineFlag, widgetCheck] = process.argv.slice(2);
const harness = stripTypeScriptTypes(await readFile(harnessPath, "utf8"));
const source = new URL(target);
const fileFixture = await readFile(new URL("./file-picker.js", import.meta.url), "utf8");
const widgetProbe = await readFile(new URL("./widget-probe.js", import.meta.url), "utf8");
const page =
  '<!doctype html><meta name="viewport" content="width=device-width"><style>*{margin:0}iframe{display:block;width:100vw;height:100dvh;border:0}</style><iframe title="DerpMessenger" src="/"></iframe><script type="module">import {runScenario} from "/test-harness.js";import {installFileFixture} from "/test-file-picker.js";runScenario(async()=>{const frame=document.querySelector("iframe");if(frame.contentDocument?.readyState!=="complete")await new Promise(ok=>frame.addEventListener("load",ok,{once:true}));installFileFixture(frame);WIDGET_CHECK});</script>'.replace(
    "WIDGET_CHECK",
    widgetCheck === "widget" ? '(await import("/test-widget-probe.js")).observeWidget(frame);' : "",
  );
const offline = () =>
  access(offlineFlag).then(
    () => true,
    () => false,
  );
const streams = new Set();
const timer = setInterval(async () => {
  if (await offline()) for (const stream of streams) stream.end();
}, 100);
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  for (const [key, value] of Object.entries(widgetHeaders)) res.setHeader(key, value);
  if (
    pathname === "/check.html" ||
    pathname === "/test-harness.js" ||
    pathname === "/test-file-picker.js" ||
    pathname === "/test-widget-probe.js"
  ) {
    res.writeHead(200, {
      "Content-Type": pathname === "/check.html" ? "text/html" : "text/javascript",
    });
    res.end(
      pathname === "/check.html"
        ? page
        : pathname === "/test-widget-probe.js"
          ? widgetProbe
          : pathname === "/test-file-picker.js"
            ? fileFixture
            : harness,
    );
    return;
  }
  if (req.method === "POST" && pathname.endsWith("/outbox") &&
      await unlink(offlineFlag + ".reject-send").then(() => true, () => false)) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Test delivery failure" }));
    return;
  }
  const hold = req.method === "POST" && pathname.endsWith("/attachments") ? ".hold-upload"
    : req.method === "POST" && pathname.endsWith("/read") ? ".hold-read"
    : req.method === "DELETE" && pathname.startsWith("/api/accounts/") ? ".hold-disconnect" : "";
  while (hold && await access(offlineFlag + hold).then(() => true, () => false)) {
    if (res.destroyed) return;
    await wait(50);
  }
  while (pathname.startsWith("/api/") && await offline()) {
    if (res.destroyed) return;
    await wait(100);
  }
  const headers = { ...req.headers, host: source.host };
  if (headers.origin === "http://127.0.0.1:" + port) headers.origin = source.origin;
  const upstream = request(target + req.url, { method: req.method, headers }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    if (pathname === "/api/events") streams.add(res);
    response.pipe(res);
    res.on("close", () => {
      streams.delete(res);
      response.destroy();
    });
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});
server.listen(Number(port), "127.0.0.1");
process.on("SIGTERM", () => {
  clearInterval(timer);
  server.closeAllConnections();
  server.close();
});
