import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile,mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {createApplication} from "../application.mjs";
import {serverConfig} from "../config.mjs";
import {socketApi} from "../mcp.mjs";

test("one workspace and MCP process address real Rocket.Chat and a Telegram test account independently",{
  skip:process.env.DERP_MIXED_TEST!=="1",timeout:180000
},async()=>{
  await using cleanup=new AsyncDisposableStack();
  const directory=await mkdtemp(join(tmpdir(),"derp-mixed-"));
  cleanup.defer(()=>rm(directory,{recursive:true,force:true}));
  const config=serverConfig({DERP_SANDBOX:"1",ROCKET_URL:"http://127.0.0.1:4287",DERP_DATA_DIR:directory});
  const {openFixture}=await import("../../telegram/dist-server/ui-fixture.mjs");
  const {telegramDirectory,telegramProvider}=await import("../telegram/provider.ts");
  const app=await createApplication(config,{openTelegram:async account=>
    telegramProvider(await openFixture(telegramDirectory(account,directory)),account.id)});
  cleanup.defer(()=>app.close());
  const api=socketApi(config.socketPath);
  const file=await readFile(new URL("../../local-chat/.env",import.meta.url),"utf8");
  const password=file.match(/^DEMO_PASS=(.+)$/m)?.[1].trim();assert.ok(password);
  const rc=await api("POST","/api/accounts/rocket/login",{username:"demo",password});
  cleanup.defer(()=>api("DELETE","/api/accounts/"+rc.id));
  const store=app.workspace.store;
  const {RocketClient}=await import("../rocket/index.ts");
  const upstream=new RocketClient(config.rocketUrl,store.account(rc.id).session);
  const room=await upstream.createRoom("p","mixed-"+randomUUID().slice(0,10));
  cleanup.defer(async()=>{
    const response=await fetch(config.rocketUrl+"/api/v1/groups.delete",{method:"POST",
      headers:{"Content-Type":"application/json","X-Auth-Token":upstream.session.authToken,"X-User-Id":upstream.session.userId},
      body:JSON.stringify({roomId:room._id})});
    assert.ok(response.ok,"Delete temporary group");
  });
  const flow=await api("POST","/api/accounts/telegram/auth",{phone:"+15550123456"});
  const auth="/api/accounts/telegram/auth/"+flow.flowId;
  await api("POST",auth,{code:"22222"});const {account:tg}=await api("POST",auth,{password:"correct"});
  const client=new Client({name:"mixed-test",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../mcp.mjs",import.meta.url))],env:{DERP_DATA_DIR:directory}}));
  cleanup.defer(()=>client.close());
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:args});
    assert.ok(!result.isError,JSON.stringify(result.content));return JSON.parse(result.content[0].text);
  };
  const chats=await call("list_chats");
  const rocket=chats.find(c=>c.accountId===rc.id && c.name===room.name);
  const bot=chats.find(c=>c.accountId===tg.id && c.name==="Fixture Helper Bot");
  assert.ok(rocket&&bot);
  const folder=await call("create_folder",{name:"Both accounts",include:{chats:[bot.id,rocket.id],types:[]},exclude:{chats:[],types:[]}});
  assert.deepEqual(new Set((await call("list_chats",{folderId:folder.id})).map(c=>c.id)),new Set([bot.id,rocket.id]));
  await call("manage_telegram_folder",{accountId:tg.id, change:{action:"save",
    folder:{id:73,title:"MCP groups",categories:["groups"]}}});
  assert.ok((await call("list_telegram_folders",{accountId:tg.id})).some(f=>f.id===73 && f.title==="MCP groups"));
  await call("manage_telegram_folder",{accountId:tg.id,change:{action:"delete",id:73}});
  assert.ok(!(await call("list_telegram_folders",{accountId:tg.id})).some(f=>f.id===73));
  const forum = chats.find(c => c.accountId === tg.id && c.type === "Forum");
  assert.ok(forum);
  await call("create_topic",{chatId:forum.id,title:"MCP topic"});
  const topics = await call("list_topics",{chatId:forum.id,query:"MCP topic"});
  const topic = topics.topics.find(t => t.title === "MCP topic");
  assert.ok(topic);
  const posted = await call("send_message", {
    chatId: forum.id, text: "Reply from MCP", threadId: String(topic.id), requestId: randomUUID(),
  });
  const topicPage = await call("read_topic",{chatId:forum.id,topicId:topic.id});
  assert.equal(topicPage.topic.title,"MCP topic");
  assert.ok(topicPage.messages.some(m => m.id === posted.id && m.text === "Reply from MCP"));
  const requestId=randomUUID();
  for(const chat of [bot,rocket]){
    const sent=await call("send_message",{chatId:chat.id,text:chat.source+" only",requestId});
    assert.equal(sent.chatId,chat.id);
    const conflict = await client.callTool({name:"send_message",arguments:{
      chatId: chat.id, text: "conflicting retry", requestId,
    }});
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /different message/);
    const page=await call("read_messages",{chatId:chat.id});
    assert.ok(!page.messages.some(m=>m.text==="conflicting retry"));
    assert.ok(page.messages.some(m=>m.text===chat.source+" only"));
    assert.ok(page.messages.every(m=>m.chatId===chat.id));
  }
  assert.ok(!(await upstream.history(room._id)).messages.some(m=>m.msg==="Telegram only"));
});
