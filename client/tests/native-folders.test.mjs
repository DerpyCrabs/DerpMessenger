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
