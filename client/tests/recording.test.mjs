import test from "node:test";
import assert from "node:assert/strict";
import { Recording } from "../recording.ts";

function device(t,getUserMedia) {
  const previous=Object.getOwnPropertyDescriptor(navigator,"mediaDevices");
  Object.defineProperty(navigator,"mediaDevices",{configurable:true,value:{getUserMedia}});
  t.after(()=>{if(previous)Object.defineProperty(navigator,"mediaDevices",previous);else delete navigator.mediaDevices;});
  const old=globalThis.MediaRecorder;
  globalThis.MediaRecorder=class {
    static isTypeSupported(t){return t.startsWith("audio/ogg")||t==="video/mp4";}
    constructor(stream,opts){this.mimeType=opts.mimeType;this.state="inactive";}
    start(){this.state="recording";}
    stop(){this.state="inactive";this.ondataavailable({data:new Blob(["media"])});queueMicrotask(()=>this.onstop());}
  };
  t.after(()=>{if(old)globalThis.MediaRecorder=old;else delete globalThis.MediaRecorder;});
}
test("voice capture stages a real File only after explicit stop and releases tracks",async t=>{
  let stopped=0;
  device(t,async options=>{assert.deepEqual(options,{audio:true,video:false});return{getTracks:()=>[{stop:()=>stopped++}]};});
  const capture=new Recording(),done=Promise.withResolvers();
  await capture.start("voice",done.resolve,done.reject);assert.equal(capture.active,true);
  capture.stop();const file=await done.promise;
  assert.equal(file.type,"audio/ogg");assert.equal(await file.text(),"media");assert.equal(stopped,1);
});
test("switching chat during a camera permission prompt discards the late stream",async t=>{
  let stopped=0;const permission=Promise.withResolvers();
  device(t,options=>{assert.equal(options.video.aspectRatio.ideal,1);return permission.promise;});
  const capture=new Recording();
  const start=capture.start("round-video",()=>assert.fail(),()=>assert.fail());
  capture.cancel();permission.resolve({getTracks:()=>[{stop:()=>stopped++}]});
  await start;assert.equal(stopped,1);assert.equal(capture.active,false);
});
