export type RecordingKind="voice"|"round-video";
export class Recording {
  private recorder?: MediaRecorder;
  private pending=0;
  private stream?: MediaStream;
  get active(){return this.recorder?.state==="recording";}
  async start(kind:RecordingKind,finish:(file:File)=>void,fail:(error:unknown)=>void) {
    this.cancel();
    const version=this.pending;
    const stream=await navigator.mediaDevices.getUserMedia({
      audio:true,video:kind==="round-video"?{width:{ideal:480},height:{ideal:480},aspectRatio:{ideal:1},facingMode:"user"}:false,
    });
    if(version!==this.pending){stream.getTracks().forEach(t=>t.stop());return;}
    this.stream=stream;
    try {
      const types=kind==="voice"?["audio/ogg;codecs=opus","audio/webm;codecs=opus","audio/mp4"]:["video/mp4","video/webm;codecs=vp8,opus","video/webm"];
      const mimeType=types.find(type=>MediaRecorder.isTypeSupported(type));
      const recorder=new MediaRecorder(stream,mimeType?{mimeType}:undefined);
      this.recorder=recorder;
      const chunks:Blob[]=[];
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      recorder.onerror=()=>{this.cancel();fail(new Error("Recording failed"));};
      recorder.onstop=()=>{
        stream.getTracks().forEach(t=>t.stop());
        if(version!==this.pending)return;
        this.stream=undefined;this.recorder=undefined;
        if(!chunks.length){fail(new Error("No media was recorded"));return;}
        const type=recorder.mimeType.split(";")[0] || chunks[0].type;
        const extension=type.split("/")[1] || "webm";
        finish(new File(chunks,[kind,Date.now()].join("-")+"."+extension,{type}));
      };
      recorder.start(1000);
    }catch(error){this.cancel();throw error;}
  }
  stop(){if(this.active)this.recorder!.stop();}
  cancel(){
    this.pending++;
    if(this.active)this.recorder!.stop();
    this.stream?.getTracks().forEach(t=>t.stop());
    this.stream=undefined;this.recorder=undefined;
  }
}
