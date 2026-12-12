import { ApiRequestError } from "./api";

export function uploadForm(
  url: string,
  form: FormData,
  signal: AbortSignal,
  progress: (percent: number) => void,
  method: "POST" | "PATCH" = "POST",
) {
  return new Promise<unknown>((resolve,reject)=>{
    const request=new XMLHttpRequest();
    const abort=()=>request.abort();
    const finish=(error?:Error,payload?:unknown)=>{
      signal.removeEventListener("abort",abort);
      if(error)reject(error);else resolve(payload);
    };
    request.upload.onprogress=e=>{if(e.lengthComputable)progress(Math.floor(100*e.loaded/e.total));};
    request.onerror=()=>finish(new Error("Upload connection lost"));
    request.onabort=()=>finish(new DOMException("Upload cancelled","AbortError"));
    request.onload=()=>{
      if(request.status>=200 && request.status<300){
        let payload:unknown=undefined;
        try {if(request.responseText)payload=JSON.parse(request.responseText);}catch{}
        finish(undefined,payload);
        return;
      }
      let reason="Upload failed ("+request.status+")";
      try {reason=JSON.parse(request.responseText).error || reason;}catch{}
      finish(new ApiRequestError(request.status,reason));
    };
    if(signal.aborted){finish(new DOMException("Upload cancelled","AbortError"));return;}
    signal.addEventListener("abort",abort,{once:true});
    request.open(method, url);request.send(form);
  });
}
