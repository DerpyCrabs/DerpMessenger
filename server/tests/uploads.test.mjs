import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {withUpload} from "../uploads.mjs";
test("multipart keeps file order, UTF-8 filenames, contents and caption on disk until provider returns",async t=>{
  const server=createServer(async(req,res)=>{
    try {
      const result=await withUpload(req,async(files,options)=>({names:files.map(f=>f.name),text:await Promise.all(files.map(f=>f.text())),options}),8192);
      res.end(JSON.stringify(result));
    }catch(e){res.writeHead(e.status??400);res.end();}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  const url="http://127.0.0.1:"+server.address().port;
  const data=new FormData();data.append("file",new Blob(["one"]),"первый.txt");data.append("text","caption");data.append("file",new Blob(["two"]),"2.txt");
  const response=await fetch(url,{method:"POST",body:data});
  assert.deepEqual(await response.json(),{names:["первый.txt","2.txt"],text:["one","two"],options:{text:"caption"}});
  const duplicate = new FormData();
  duplicate.append("file", new Blob(["a"]), "a.txt");
  duplicate.append("text", "a");
  duplicate.append("text", "b");
  assert.equal((await fetch(url,{method:"POST",body:duplicate})).status,400);
  const excessFiles = new FormData();
  for(let i=0;i<11;i++) excessFiles.append("file",new Blob(["a"]),i+".txt");
  assert.equal((await fetch(url,{method:"POST",body:excessFiles})).status,413);
  const truncated = "--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a\"\r\n\r\ncontent";
  const headers = {"content-type":"multipart/form-data; boundary=boundary"};
  assert.equal((await fetch(url,{method:"POST",headers,body:truncated})).status,400);
  async function* oversized() { yield truncated; yield "a".repeat(8192); }
  assert.equal((await fetch(url,{method:"POST",headers,body:oversized(),duplex:"half"})).status,413);
  data.set("mediaKind","bad");assert.equal((await fetch(url,{method:"POST",body:data})).status,400);
  data.set("file",new Blob(["x".repeat(10000)]),"large");assert.equal((await fetch(url,{method:"POST",body:data})).status,413);
});

test("multipart infers video/quicktime for .mov when browser sends empty or octet-stream type", async (t) => {
  const server = createServer(async (req, res) => {
    try {
      const result = await withUpload(
        req,
        async (files) => files.map((f) => ({ name: f.name, type: f.type })),
        8192,
      );
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(e.status ?? 400);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const form = new FormData();
  form.append(
    "file",
    new Blob(["mov-bytes"], { type: "application/octet-stream" }),
    "1D49BF41-C573-4206-A2B3-19B098819566.mov",
  );
  const response = await fetch(url, { method: "POST", body: form });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [
    { name: "1D49BF41-C573-4206-A2B3-19B098819566.mov", type: "video/quicktime" },
  ]);
});
