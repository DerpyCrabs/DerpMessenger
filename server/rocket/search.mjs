import { ApiError } from "../store.mjs";

// The 8.9 web client discovers the provider before offering its global search switch.
export async function globalSearch(client,text,roomId,limit) {
  if(client.session.oauth)throw new ApiError(422,"Global search needs a Rocket.Chat realtime session");
  const endpoint=new URL(client.baseUrl+"/websocket");
  endpoint.protocol=endpoint.protocol==="https:"?"wss:":"ws:";
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket(endpoint);
    const send=(method,id,params)=>socket.send(JSON.stringify({msg:"method",method,id,params}));
    let settled=false;
    function finish(error,result){
      if(settled)return;
      settled=true;clearTimeout(timer);socket.close();
      if(error)reject(error);else resolve(result);
    }
    const timer=setTimeout(()=>finish(new ApiError(504,"Rocket.Chat search timed out")),15000);
    socket.onopen=()=>socket.send(JSON.stringify({msg:"connect",version:"1",support:["1"]}));
    socket.onerror=socket.onclose=()=>finish(new ApiError(503,"Rocket.Chat search connection closed"));
    socket.onmessage=event=>{
      try {
        const frame=JSON.parse(String(event.data),(_key,v)=>v && typeof v==="object" && Object.keys(v).length===1 && typeof v.$date==="number"?new Date(v.$date).toISOString():v);
        if(frame.msg==="ping")socket.send(JSON.stringify({msg:"pong",id:frame.id}));
        if(frame.msg==="connected")send("login","auth",[{resume:client.session.authToken}]);
        if(frame.msg!=="result")return;
        if(frame.error)return finish(new ApiError(frame.id==="auth"?401:403,"Rocket.Chat refused search"));
        if(frame.id==="auth"){
          if(frame.result?.id!==client.session.userId)return finish(new ApiError(401,"Rocket.Chat session expired"));
          send("rocketchatSearch.getProvider","provider",[]);
        }
        if(frame.id==="provider"){
          if(!frame.result?.settings?.GlobalSearchEnabled)return finish(new ApiError(422,"Global search is disabled in this Rocket.Chat workspace"));
          send("rocketchatSearch.search","search",[text,{uid:client.session.userId,rid:roomId},{limit,searchAll:true}]);
        }
        if(frame.id==="search")finish(null,frame.result?.message?.docs??[]);
      }catch {finish(new ApiError(502,"Invalid Rocket.Chat search response"));}
    };
  });
}
