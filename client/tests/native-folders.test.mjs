import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeFolders } from "../native-folders.ts";

test("the account rail includes Telegram pinned peers while editing preserves native metadata", async t => {
  const native={id:3,title:"Work",categories:["groups"],exclusions:["excludeMuted"],included:["g:2"],excluded:[],pinned:["u:7"],color:2,emoticon:"💼",shared:false};
  let submitted;
  t.mock.method(globalThis,"fetch",async (_url,options)=>{
    if(options?.method==="POST"){submitted=JSON.parse(options.body);return Response.json({ok:true});}
    return Response.json([native]);
  });
  const folders=new NativeFolders();
  await folders.load("account-a");
  assert.deepEqual(folders.list[0].include,{types:["Groups"],chats:["account-a:g:2"]});
  assert.deepEqual(folders.rail()[0].include.chats,["account-a:g:2","account-a:u:7"]);
  await folders.change({...folders.list[0],name:"Team"});
  assert.deepEqual(submitted.folder,{...native,title:"Team"});
});

test("cached load reuses per-account folders with zero extra HTTP requests until invalidated or forced", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const rowsByAccount = {
    "account-a": [{ id: 1, title: "Work", categories: ["groups"], exclusions: [], included: [], excluded: [], pinned: [] }],
    "account-b": [{ id: 2, title: "Personal", categories: ["contacts"], exclusions: [], included: [], excluded: [], pinned: [] }],
  };
  const folders = new NativeFolders(async (path) => {
    calls++;
    const account = decodeURIComponent(path.split("/")[1]);
    return rowsByAccount[account];
  });

  await folders.load("account-a");
  assert.equal(calls, 1);
  assert.equal(folders.list[0].name, "Work");

  // Re-loading the same account uses cache with 0 extra requests.
  await folders.load("account-a");
  assert.equal(calls, 1);

  // Switching to another account and back uses cached data for account-a.
  await folders.load("account-b");
  assert.equal(calls, 2);
  assert.equal(folders.list[0].name, "Personal");
  await folders.load("account-a");
  assert.equal(calls, 2);
  assert.equal(folders.account, "account-a");
  assert.equal(folders.list[0].name, "Work");

  // Explicit force refetches even when cache is fresh.
  rowsByAccount["account-a"] = [{ id: 1, title: "Work Updated", categories: ["groups"], exclusions: [], included: [], excluded: [], pinned: [] }];
  await folders.load("account-a", { force: true });
  assert.equal(calls, 3);
  assert.equal(folders.list[0].name, "Work Updated");

  // invalidate(account) clears only that account's cache.
  folders.invalidate("account-a");
  await folders.load("account-b");
  assert.equal(calls, 3);
  await folders.load("account-a");
  assert.equal(calls, 4);

  // invalidate() clears all cached accounts.
  folders.invalidate();
  await folders.load("account-b");
  assert.equal(calls, 5);

  // TTL expiry (5 minutes) refetches automatically.
  t.mock.timers.tick(5 * 60_000 + 1);
  await folders.load("account-b");
  assert.equal(calls, 6);
});

test("concurrent loads for the same account share one in-flight request", async () => {
  const deferred = Promise.withResolvers();
  let calls = 0;
  const folders = new NativeFolders(async () => {
    calls++;
    return deferred.promise;
  });

  const first = folders.load("account-a");
  const second = folders.load("account-a");
  assert.equal(calls, 1);

  deferred.resolve([
    { id: 4, title: "Shared", categories: ["bots"], exclusions: [], included: ["u:9"], excluded: [], pinned: [] },
  ]);
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(folders.account, "account-a");
  assert.equal(folders.list.length, 1);
  assert.equal(folders.list[0].name, "Shared");
});
