import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

export const backupUrl = "https://gpt-resets.com/api/v1/status";
const geminiUrl = "https://antigravity-resets.com/api/v1/status";
const authors = {codex:["thsottiaux"],antigravity:["_mohansolo","antigravity"]};
const epoch = s => Date.parse(s)/1000;
function original(url,p) {
  const m = typeof url==="string" && /^https:\/\/x\.com\/(\w+)\/status\/(\d{15,22})$/.exec(url);
  return m && authors[p].includes(m[1]) ? m[2] : null;
}

const pacific = new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"numeric",hourCycle:"h23"});
function offset(t) {
  return (new Date(t*1000).getUTCHours()-Number(pacific.format(t*1000))+24)%24;
}
export function deadline(text, posted) {
  const days = text.toLowerCase().match(/\b(today|tomorrow)\b/g);
  const times = [...text.matchAll(/\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\s*(PST|PDT|PT)\b/gi)];
  if (days?.length!==1 || times.length!==1 || !Number.isFinite(posted) ||
      /\b(maybe|might|possibly|rumor)\b|\?/i.test(text)) return null;
  const [,h,m,half,z]=times[0];
  if (+h<1 || +h>12) return null;
  const zone=z.toUpperCase(), fixed={PST:8,PDT:7}[zone];
  const date=Math.floor((posted-(fixed??offset(posted))*3600)/86400)+Number(days[0]==="tomorrow");
  const local=date*86400+(h%12+(/pm/i.test(half)?12:0))*3600+Number(m||0)*60;
  const candidates=(fixed?[fixed]:[7,8]).map(x=>local+x*3600).filter(t=>fixed || t-offset(t)*3600===local);
  return candidates.length===1 && candidates[0]>posted ? candidates[0] : null;
}

// null is an empty poll. Only explicit terminal evidence invalidates the cache.
export const CLEAR = Symbol("terminal reset status");
const terminal = s => ["cancelled","canceled","withdrawn","expired","completed"].includes(s?.status);
const active = (item,provider,now) => item && original(item.source_url,provider) &&
  (item.latest_by??item.posted+172800)>now;

// Keep this deliberately narrow when recovering a future event from history.
export const mentionsFollowUp = text => /\b(another|again|third|one more|next (?:one|reset|refill))\b/i.test(text);

function announcement(provider,text,url,supplied) {
  const id=original(url,provider);
  if (!id || typeof text!=="string") throw Error("invalid announcement");
  if (/\b(cancelled|canceled|banked|redeem|withdrawn)\b/i.test(text)) return CLEAR;
  const posted=Number((BigInt(id)>>22n)+1288834974657n)/1000;
  const parsed=deadline(text,posted);
  const latest_by=Number.isFinite(supplied) && parsed!==supplied ? null : parsed;
  return {source_level:"backup",source_url:url,posted,latest_by,text:text.slice(0,500),
    confidence:latest_by?"最晚時間":"待確認"};
}

export function fromBackup(data) {
  const s=data?.scheduled_reset;
  if (s===null) {
    // Sometimes the source moves the entire post into latest_reset when only
    // its first refill landed. Never promote that text to a firm schedule.
    const last=data.latest_reset;
    if (!last?.source?.url || !mentionsFollowUp(last.text) ||
        terminal(last) || last.reset_type==="banked") return null;
    const item=announcement("codex",last.text,last.source.url);
    return item.latest_by ? {...item,confidence:"待確認",pending:true} : null;
  }
  if (!s) throw Error("missing scheduled_reset");
  if (terminal(s) || s.status==="confirmed" || s.reset_type==="banked") return CLEAR;
  return announcement("codex",s.text,s.tweet_url,epoch(s.scheduled_for));
}
export function fromGemini(data) {
  const s=data?.upcomingReset;
  if (s===null) return null;
  if (terminal(s)) return CLEAR;
  return announcement("antigravity",s?.quoteText??s?.rawText,s?.url??s?.sourceUrl,epoch(s?.scheduled_for));
}
async function json(url) {
  const res=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:"error",credentials:"omit"});
  if (!res.ok) throw Error("HTTP "+res.status);
  return res.json();
}
export async function backup(){ return fromBackup((await json(backupUrl)).data); }

function refreshed(provider,previous,result,now) {
  const poll={next:now+1200,checked:now};
  if (result===CLEAR) return {...poll,item:null,closedAt:now};
  if (result && !result.pending) return {...poll,item:result};
  // Empty polls must not renew the expiry or last positive observation.
  if (active(previous?.item,provider,now)) {
    return {...poll,checked:previous.checked,item:{...previous.item,pending:true,confidence:"待確認"}};
  }
  const closedAt=previous?.item?.posted ?? previous?.closedAt;
  const fallback=active(result,provider,now) && result.posted>(closedAt??0);
  return fallback ? {...poll,item:result,checked:null} : {...poll,item:null,closedAt};
}

export class ResetSources {
  constructor(path,read={codex:backup,antigravity:async()=>fromGemini(await json(geminiUrl))}) {
    this.path=path;
    this.read=read;
    this.cache={};
    try { if(path) this.cache=JSON.parse(readFileSync(path,"utf8")).feeds??{}; } catch {}
  }
  async refresh(providers,now) {
    if(this.busy) return;
    const due=Object.keys(authors).filter(p=>providers.has(p) && !(this.cache[p]?.next>now));
    if(!due.length) return;
    this.busy=true;
    try {
      await Promise.all(due.map(async p=>{
        try { this.cache[p]=refreshed(p,this.cache[p],await this.read[p](),now); }
        catch {
          const failures=Math.min(5,(this.cache[p]?.failures||0)+1);
          this.cache[p]={...this.cache[p],next:now+Math.min(21600,1200*2**failures),failures};
        }
      }));
      if(this.path) writeFileAtomicSync(this.path,JSON.stringify({feeds:this.cache}));
    } finally {this.busy=false;}
  }
  view(now) {
    const out={};
    for(const p of Object.keys(authors)){
      const s=this.cache[p],item=s?.item;
      const current=active(item,p,now)?item:null;
      out[p]={status:!s?"查詢中":s.failures||s.next<now?"讀不到":current?.pending?"待確認":"ok",
        checked:s?.checked,item:current};
    }
    return out;
  }
}
