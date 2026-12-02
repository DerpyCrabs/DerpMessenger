import test from "node:test";
import assert from "node:assert/strict";
import { ChatResource } from "../chat-resource.ts";

test("return visits and concurrent opens share one read until invalidation", async () => {
  const cache = new ChatResource();
  const old = Promise.withResolvers();
  let requests = 0;
  const load = () => { requests++; return old.promise; };
  const first = cache.read("rocket:general", load);
  assert.equal(cache.read("rocket:general", load), first);
  assert.equal(requests, 1);
  cache.invalidate("rocket:general");
  const fresh = cache.read("rocket:general", async () => ["new"]);
  old.reject(Error("stale response"));
  await assert.rejects(first);
  assert.equal(cache.read("rocket:general", load), fresh);
  assert.deepEqual(await fresh, ["new"]);
  cache.invalidate();
  await assert.rejects(cache.read("rocket:general", load));
  assert.deepEqual(await cache.read("rocket:general", async () => []), []);
});

test("a provider resync affects only rooms of the exact account", async () => {
  const cache = new ChatResource();
  for (const id of ["tg:a", "tg:b", "tg-other:a"]) {
    await cache.read(id, async () => id);
  }
  cache.invalidateAccount("tg");
  assert.equal(cache.peek("tg:a"), undefined);
  assert.equal(cache.peek("tg:b"), undefined);
  assert.equal(cache.peek("tg-other:a").value, "tg-other:a");
});
