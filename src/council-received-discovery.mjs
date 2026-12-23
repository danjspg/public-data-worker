// Independent official council received-list discovery.
// A failure on one council source is reported but must not discard documents
// that were already verified from the other official councils.
import {CUTOFF,receivedDate} from "./council-received-parser.mjs";
import {dublinDocLinks,DUBLIN_CITY_INDEX} from "./council-weekly-dublincity.mjs";
import {FINGAL_INDEX} from "./council-weekly-fingal.mjs";
import {fingalReceivedWeeklyLinks} from "./council-received-fingal-links.mjs";

export const WEXFORD="https://www.wexfordcoco.ie/planning/planning-applications/planning-lists/planning-lists-for-2026";
export const SOUTH="https://planning.southdublin.ie/Home/WeeklyLists";
export const HOST={WEXFORD:"www.wexfordcoco.ie",SOUTHDUBLIN:"planning.southdublin.ie",FINGAL:"www.fingal.ie",DUBLINCITY:"www.dublincity.ie"};
const RETRYABLE_STATUS=new Set([408,425,500,502,503,504]);
const sleep=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));

export function officialUrl(url,authority){
 const u=new URL(url);
 if(u.protocol!=="https:"||u.hostname!==HOST[authority])throw Error("Nonofficial council source rejected");
 return u.href;
}

// Bounded retries only for transient transport/server failures. HTTP 403/429
// are explicit upstream access restrictions and are never bypassed or retried.
export async function fetchOfficialSource(url,authority,{binary=false,fetchImpl=fetch,sleepImpl=sleep,maxAttempts=3}={}){
 const target=officialUrl(url,authority);
 let lastError;
 for(let attempt=1;attempt<=maxAttempts;attempt++){
  try{
   const r=await fetchImpl(target,{signal:AbortSignal.timeout(35000),
    headers:{"User-Agent":"OpenList public council weekly planning source verification"}});
   if(!r.ok){
    const error=Error(authority+" HTTP "+r.status);
    error.status=r.status;
    throw error;
   }
   const b=Buffer.from(await r.arrayBuffer());
   if(b.length>18000000)throw Error("Oversized council document");
   return binary?b:b.toString("utf8");
  }catch(error){
   if(error?.status&&!RETRYABLE_STATUS.has(error.status))throw error;
   if(error?.message==="Oversized council document")throw error;
   lastError=error;
  }
  if(attempt<maxAttempts)await sleepImpl(attempt*500);
 }
 throw lastError;
}

export function wexfordLinks(html){
 const start=html.search(/Valid Planning Applications Received/i),other=html.search(/Invalid Planning Applications Received/i);
 if(start<0||other<start)throw Error("Wexford valid-list archive section missing");
 const segment=html.slice(start,other);
 const links=[...segment.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)]
  .map(m=>new URL(m[1].replace(/&amp;/g,"&"),WEXFORD).href)
  .filter(u=>new URL(u).hostname===HOST.WEXFORD&&/\.pdf$/i.test(new URL(u).pathname));
 // Filter by published weekly ending date from official filename.
 const docs=links.map(url=>{
  const m=decodeURIComponent(url).match(/week\s+ending\s+(\d{2})\.(\d{2})\.(\d{2,4})/i);
  if(!m)return null;
  const year=m[3].length===2?"20"+m[3]:m[3];
  return {url,week_ending:receivedDate(m[1]+"/"+m[2]+"/"+year),authority:"WEXFORD",type:"pdf"};
 }).filter(x=>x?.week_ending>=CUTOFF);
 if(!docs.length)throw Error("No current Wexford valid received documents");
 return docs;
}

export function southLinks(html,base){
 const found=[];
 for(const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)){
  if(!/1\s+Applications Received/i.test(m[2].replace(/<[^>]+>/g,"")))continue;
  const u=new URL(m[1].replace(/&amp;/g,"&"),base);
  if(u.hostname!==HOST.SOUTHDUBLIN||!/^\/Home\/ViewWeeklyListDocument\/\d+$/.test(u.pathname))continue;
  const before=html.slice(Math.max(0,m.index-500),m.index);
  const dates=[...before.matchAll(/(\d{2}\/\d{2}\/20\d{2})/g)];
  const week_ending=receivedDate(dates.at(-1)?.[1]);
  if(!week_ending)throw Error("Cannot associate South Dublin PDF with a council publication date");
  if(week_ending>=CUTOFF)found.push({url:u.href,week_ending,authority:"SOUTHDUBLIN",type:"pdf"});
 }
 return found;
}

export function dublinLinks(html){
 return dublinDocLinks(html).map(x=>({
  url:x.url,week_ending:new Date(Date.UTC(2026,0,4+(x.week-1)*7)).toISOString().slice(0,10),
  authority:"DUBLINCITY",area:x.area,type:"docx"
 })).filter(x=>x.week_ending>=CUTOFF);
}

export async function discoverCouncilDocuments({source=fetchOfficialSource}={}){
 const docs=[],failures=[],warnings=[];
 async function record(authority,load){
  try{
   const result=await load();
   if(!result.documents.length)throw Error("No received documents found for "+authority);
   docs.push(...result.documents);
   if(result.warnings?.length)warnings.push(...result.warnings);
  }catch(error){
   failures.push({authority,error:String(error?.message||error).slice(0,300)});
  }
 }
 await record("WEXFORD",async()=>({documents:wexfordLinks(await source(WEXFORD,"WEXFORD"))}));
 await record("SOUTHDUBLIN",async()=>{
  const documents=[];
  for(let page=1;page<=3;page++){
   const url=SOUTH+(page===1?"":"?p="+page);
   const found=southLinks(await source(url,"SOUTHDUBLIN"),url);
   documents.push(...found);
   if(!found.length)break;
  }
  return {documents};
 });
 await record("FINGAL",async()=>{
  const fingal=fingalReceivedWeeklyLinks(await source(FINGAL_INDEX,"FINGAL"));
  return {documents:fingal.documents,warnings:fingal.skipped.length
   ?["Fingal received-list coverage gaps; skipped ambiguous/missing weeks without guessing: "+JSON.stringify(fingal.skipped)]:[]};
 });
 await record("DUBLINCITY",async()=>({documents:dublinLinks(await source(DUBLIN_CITY_INDEX,"DUBLINCITY"))}));
 const all=[...new Map(docs.map(x=>[x.authority+":"+x.url,x])).values()]
  .sort((a,b)=>b.week_ending.localeCompare(a.week_ending));
 return {docs:all,failures,warnings};
}
