export function uploadForm(url:string,form:FormData,signal:AbortSignal,progress:(percent:number)=>void) {
  return new Promise<void>((resolve,reject)=>{
    const request=new XMLHttpRequest();
    const abort=()=>request.abort();
    const finish=(error?:Error)=>{
      signal.removeEventListener("abort",abort);
      if(error)reject(error);else resolve();
    };
    request.upload.onprogress=e=>{if(e.lengthComputable)progress(Math.floor(100*e.loaded/e.total));};
    request.onerror=()=>finish(new Error("Upload connection lost"));
    request.onabort=()=>finish(new DOMException("Upload cancelled","AbortError"));
    request.onload=()=>{
      if(request.status>=200 && request.status<300){finish();return;}
      let reason="Upload failed ("+request.status+")";
      try {reason=JSON.parse(request.responseText).error || reason;}catch{}
      finish(new Error(reason));
    };
    if(signal.aborted){finish(new DOMException("Upload cancelled","AbortError"));return;}
    signal.addEventListener("abort",abort,{once:true});
    request.open("POST",url);request.send(form);
  });
}
