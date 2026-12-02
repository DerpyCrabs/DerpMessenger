import test from "node:test";
import { rocketSearchText, filterRocket } from "../search.mjs";
import assert from "node:assert/strict";
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { RocketClient, RocketError, type RocketEvent } from "./index.ts";

// The integration suite never uses the configured production origin.
const base = "http://127.0.0.1:4287";
async function provision(client: RocketClient, path: string, body: object) {
  const res = await fetch(base + "/api/v1/" + path, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-User-Id": client.session.userId,
      "X-Auth-Token": client.session.authToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await res.json();
  assert.ok(res.ok && result.success, path + " failed: " + (result.errorType || res.status));
  return result;
}
test(
  "local Rocket.Chat: two accounts, room history, thread, reactions, live updates and logout",
  { skip: process.env.ROCKET_INTEGRATION !== "1", timeout: 180_000 },
  async (t) => {
    const env = await readFile(new URL("../../local-chat/.env", import.meta.url), "utf8");
    const password = env.match(/^DEMO_PASS=(.+)$/m)?.[1]?.trim();
    assert.ok(password);
    const author = await RocketClient.login(base, "demo", password);
    t.after(async () => {
      await author.logout();
      await assert.rejects(author.rooms(), (e) => e instanceof RocketError && e.status === 401);
    });
    const reader = await RocketClient.login(base, "vera", password);
    t.after(async () => {
      await reader.logout();
    });

    const name = "adapter-test-" + randomBytes(5).toString("hex");
    const group = (await provision(author, "groups.create", { name, members: ["vera"] })).group;
    const rid = group._id;
    // Disconnect only this test's DDP transport. Other local clients continue normally.
    const connections = new Set<Socket>();
    const proxy = createServer((front) => {
      connections.add(front);
      const upstream = connect(4287, "127.0.0.1");
      front.pipe(upstream).pipe(front);
      upstream.on("error", () => front.destroy());
      front.on("error", () => upstream.destroy());
      front.on("close", () => {
        connections.delete(front);
        upstream.destroy();
      });
      upstream.on("close", () => front.destroy());
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    const streaming = new RocketClient("http://127.0.0.1:" + address.port, reader.session);
    const ac = new AbortController();
    const events: RocketEvent[] = [];
    let running: Promise<void> | undefined;
    let failure: unknown;
    const expectEvent = async (predicate: (e: RocketEvent) => boolean) => {
      const end = Date.now() + 6000;
      while (Date.now() < end) {
        if (failure) throw failure;
        if (events.some(predicate)) return;
        await wait(30);
      }
      assert.fail(
        "Missing realtime event; received event kinds: " + events.map((e) => e.type).join(","),
      );
    };
    try {
      assert.ok(
        (await reader.rooms()).some((r) => r.id === rid && r.name === name && r.type === "p"),
      );
      running = streaming
        .updates([rid], (e) => events.push(e), { signal: ac.signal })
        .catch((e) => {
          failure = e;
        });
      await expectEvent((e) => e.type === "ready");
      const activity=new EventTarget();
      const ready=Promise.withResolvers<void>();
      const sender=author.updates([rid],e=>{if(e.type==="ready")ready.resolve();},{signal:ac.signal,activity}).catch(error=>ready.reject(error));
      try {
        await ready.promise;
        activity.dispatchEvent(new CustomEvent("typing",{detail:{id:rid,name:"demo",active:true}}));
        await expectEvent(e=>e.type==="activity" && e.roomId===rid && e.name==="demo" && e.activities.includes("user-typing"));
        activity.dispatchEvent(new CustomEvent("typing",{detail:{id:rid,name:"demo",active:false}}));
        await expectEvent(e=>e.type==="activity" && e.roomId===rid && e.name==="demo" && e.activities.length===0);
      } finally {t.after(()=>sender);}
      const root = await author.send(rid, "Adapter history marker", {
        id: randomBytes(10).toString("hex"),
      });
      await expectEvent((e) => e.type === "message" && e.message._id === root._id);
      const reply = await reader.send(rid, "Thread marker", { threadId: root._id });
      assert.equal(reply.tmid, root._id);
      assert.ok((await author.thread(root._id)).messages.some((m) => m._id === reply._id));
      assert.ok(
        (await reader.history(rid, { aroundId: root._id })).messages.some(
          (m) => m._id === root._id,
        ),
      );
      const after = await author.send(rid, "Cursor marker");
      const page = await reader.history(rid, { count: 1 });
      assert.equal(page.messages[0]._id, after._id);
      assert.ok(page.cursor.previous);
      const older = await reader.history(rid, { cursor: page.cursor.previous });
      assert.ok(older.messages.some((m) => m._id === root._id));
      await reader.react(root._id, ":thumbsup:", true);
      await expectEvent(
        (e) =>
          e.type === "message" &&
          e.message._id === root._id &&
          !!Object.values(e.message.reactions ?? {}).find((r) => r.usernames.includes("vera")),
      );
      await reader.react(root._id, ":thumbsup:", false);
      const edited = await author.edit(rid, root._id, "Edited adapter marker");
      assert.equal(edited.msg, "Edited adapter marker");
      assert.ok(
        (await reader.search(rid, "Edited adapter marker")).some((m) => m._id === root._id),
      );
      const time = Math.floor(new Date(edited.ts).getTime()/1000);
      const bounds = {minDate:time,maxDate:time};
      const dated = await reader.search(rid, rocketSearchText("Edited adapter marker", bounds));
      assert.ok(filterRocket(dated.map(m=>({id:m._id,timestamp:new Date(m.ts).getTime()})),bounds)
        .some((m: { id: string })=>m.id===root._id));
      assert.equal((await author.message(reply._id)).tmid, root._id);
      await reader.star(root._id, true);
      await reader.star(root._id, false);
      await reader.read(rid);
      await author.remove(rid, after._id);
      await expectEvent((e) => e.type === "delete" && e.messageId === after._id);
      const since = root.ts;
      for (const connection of connections) connection.destroy();
      const missed = await author.send(rid, "Sent during disconnect");
      await expectEvent((e) => e.type === "resync");
      const recovery = await reader.sync(rid, since);
      assert.ok(recovery.updated.some((m) => m._id === missed._id));
      const resumed = await author.send(rid, "Sent after reconnect");
      await expectEvent((e) => e.type === "message" && e.message._id === resumed._id);
    } finally {
      ac.abort();
      await running;
      for (const connection of connections) connection.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await provision(author, "groups.delete", { roomId: rid });
    }
  },
);

test(
  "local files, marks, pins, custom emoji and room membership",
  { skip: process.env.ROCKET_INTEGRATION !== "1", timeout: 180_000 },
  async (t) => {
    const env = await readFile(new URL("../../local-chat/.env", import.meta.url), "utf8");
    const password = env.match(/^DEMO_PASS=(.+)$/m)?.[1]?.trim();
    const adminPassword = env.match(/^ADMIN_PASS=(.+)$/m)?.[1]?.trim();
    assert.ok(password && adminPassword);
    // Pinning is a granted workspace permission; exercise it with the local owner account.
    const owner = await RocketClient.login(base, "sandbox-admin", adminPassword);
    t.after(() => owner.logout());
    const peer = await RocketClient.login(base, "vera", password);
    t.after(() => peer.logout());
    const name = "adapter-media-" + randomBytes(5).toString("hex");
    const group = await owner.createRoom("p", name);
    let channel: Awaited<ReturnType<RocketClient["createRoom"]>> | undefined;
    try {
      channel = await owner.createRoom("c", name + "-public");
      await peer.join(channel._id);
      assert.ok(
        (await owner.members("c", channel._id)).members.some((m) => m._id === peer.session.userId),
      );
      await peer.leave("c", channel._id);
      await owner.invite("p", group._id, peer.session.userId);
      assert.ok(
        (await peer.members("p", group._id)).members.some((m) => m._id === owner.session.userId),
      );
      const text = "Attachment sample for authenticated delivery.";
      const file = await owner.stageUpload(
        group._id,
        new Blob([text], { type: "text/plain" }),
        "sample notes.txt",
      );
      const message = await owner.confirmUpload(group._id, file.id, {
        text: "Confirmed text attachment",
        description: "Integration test",
      });
      assert.equal(message.file?._id, file.id);
      const download = await peer.download(group._id, message._id, file.id);
      assert.equal(await download.text(), text);
      assert.match(download.headers.get("Content-Disposition") ?? "", /sample%20notes.txt/);
      assert.equal(download.headers.has("Set-Cookie"), false);
      await assert.rejects(
        peer.download(channel._id, message._id, file.id),
        (err) => err instanceof RocketError && err.status === 404,
      );
      await assert.rejects(
        peer.download(group._id, message._id, "different"),
        (err) => err instanceof RocketError && err.status === 404,
      );
      await owner.pin(message._id, true);
      assert.ok((await peer.pinned(group._id)).messages.some((m) => m._id === message._id));
      await owner.pin(message._id, false);
      await peer.star(message._id, true);
      assert.ok((await peer.starred(group._id)).messages.some((m) => m._id === message._id));
      await peer.star(message._id, false);
      await peer.read(group._id);
      await peer.setMuted(group._id,true);
      assert.equal((await peer.rooms()).find(room=>room.id===group._id)?.subscription.disableNotifications,true);
      await peer.setMuted(group._id,false);
      assert.notEqual((await peer.rooms()).find(room=>room.id===group._id)?.subscription.disableNotifications,true);
      await peer.unread(group._id, message._id);
      await peer.read(group._id);
      assert.ok(Array.isArray((await peer.emojis({ count: 1 })).emojis));
      await owner.kick("p", group._id, peer.session.userId);
      assert.ok(
        !(await owner.members("p", group._id)).members.some((m) => m._id === peer.session.userId),
      );
      await assert.rejects(
        peer.download(group._id, message._id, file.id),
        (err) => err instanceof RocketError,
      );
    } finally {
      if (channel) await provision(owner, "channels.delete", { roomId: channel._id });
      await provision(owner, "groups.delete", { roomId: group._id });
    }
  },
);
