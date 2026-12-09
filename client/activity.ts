import {api,chatPath} from "./api.ts";
type Activity={chatId:string;threadId?:string;senderId?:string;name:string;activities:string[]};
const labels = new Map([
  ["user-uploading", "uploading"],
  ["user-recording", "recording"],
  ["user-recording-audio", "recording audio"],
  ["user-recording-video", "recording video"],
  ["user-choosing-sticker", "choosing a sticker"],
  ["user-typing", "typing"],
]);
export class TypingActivity {
  private current?:{chatId:string;threadId?:string;last:number};
  private idle?:ReturnType<typeof setTimeout>;
  private people=new Map<string,{label:string;name:string;chatId:string;threadId?:string;timer:ReturnType<typeof setTimeout>}>();
  private draw:(chatId?:string)=>void;
  constructor(draw:(chatId?:string)=>void){this.draw=draw;}
  private send(active:boolean) {
    if(!this.current)return;
    const {chatId,threadId}=this.current;
    void api(chatPath(chatId,"/typing"),"POST",{active,threadId}).catch(()=>{});
  }
  input(chatId:string,threadId?:string) {
    const now=Date.now();
    if(this.current?.chatId!==chatId || this.current?.threadId!==threadId)this.stop();
    this.current??={chatId,threadId,last:0};
    if(now-this.current.last>=5000){this.current.last=now;this.send(true);}
    clearTimeout(this.idle);this.idle=setTimeout(()=>this.stop(),3000);
  }
  stop(){clearTimeout(this.idle);this.send(false);this.current=undefined;}
  receive(activity:Activity) {
    const {chatId,threadId,name,activities}=activity;
    const key=JSON.stringify([chatId,threadId,activity.senderId ?? name]);
    const before=this.people.get(key);
    clearTimeout(before?.timer);
    const label = [...labels].find(([kind]) => activities.includes(kind))?.[1];
    if(!label)this.people.delete(key);
    else {
      const timer=setTimeout(()=>{this.people.delete(key);this.draw(chatId);},15000);
      this.people.set(key,{name,chatId,threadId,timer,label});
    }
    if(before?.label !== label || (label && before?.name !== name))this.draw(chatId);
  }
  status(chatId: string, threadId?: string, direct = false) {
    const groups = new Map<string, string[]>();
    for (const entry of this.people.values()) {
      if (entry.chatId !== chatId || entry.threadId !== threadId) continue;
      if (direct) return entry.label + "…";
      const names = groups.get(entry.label) ?? [];
      names.push(entry.name);
      groups.set(entry.label, names);
    }
    return [...groups].map(([label, names]) =>
      names.join(", ") + (names.length === 1 ? " is " : " are ") + label + "…"
    ).join(" · ");
  }
  close(){this.stop();for(const p of this.people.values())clearTimeout(p.timer);this.people.clear();}
}
