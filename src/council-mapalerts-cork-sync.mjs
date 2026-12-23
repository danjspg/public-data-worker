// Cork County Council public MapAlerts -> durable worker staging.
// No Agile API usage and no production database credentials.
import pg from "pg";
import {createHash} from "node:crypto";
import {discoverCorkMapalertsPublications,fetchCorkMapalertsHtml,decodeCouncilHtml,parseCorkMapalertsReceived,parseCorkMapalertsDecisions,parseCorkMapalertsLifecycle,corkMapalertsReceivedFingerprint} from "./council-mapalerts-cork.mjs";
import {selectCorkMapalertsLifecycleDocuments} from "./council-mapalerts-lifecycle-window.mjs";
const {Client}=pg;
const JOB="council_weekly_received",DRY=process.argv.includes("--dry-run");
const DOC_LIMIT=Math.max(1,Math.min(8,Number(process.env.CORK_MAPALERTS_DOCUMENT_LIMIT||6)));
const CUTOFF="2026-08-01";
// Reuse a fetched publication within this run: registration and decision
// evidence must describe the same snapshot, without three requests per week.
const snapshots=new Map();
let previousFetch=0;
async function official(url){
 if(!snapshots.has(url)){
  const delay=Math.max(0,1000-(Date.now()-previousFetch));
  if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
  previousFetch=Date.now();
  snapshots.set(url,await fetchCorkMapalertsHtml(url));
 }
 return snapshots.get(url);
}
const docs=await discoverCorkMapalertsPublications();
previousFetch=Date.now();
console.log(JSON.stringify({source:"cork_county_mapalerts_weekly",discovered:docs.length,latestWeek:docs[0]?.week_ending,earliestWeek:docs.at(-1)?.week_ending,coverage:"mapped applications only"}));
if(DRY){
 const preview=[];
 for(const d of docs.slice(0,DOC_LIMIT)){
  const html=await official(d.url),sha=createHash("sha256").update(html).digest("hex");
  let result,decisions;
  try{
   result=parseCorkMapalertsReceived(html,d.url);
   decisions=parseCorkMapalertsDecisions(html,d.url);
  }catch(error){
   // Read-only structural diagnostic; never log applicant names or proposals.
   const clean=value=>decodeCouncilHtml(value.replace(/<[^>]*>/g," ")).replace(/\s+/g," ").trim();
   const tables=[...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].slice(0,4).map(m=>{
    const heads=[...m[0].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].slice(0,20).map(x=>clean(x[1]).slice(0,90));
    const rows=[...m[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].filter(x=>/<td\b/i.test(x[1]));
    const samples=rows.slice(0,3).map(row=>[...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(x=>{
     const v=clean(x[1]);
     return /^(?:\d{2}\/\d{4,6}|\d{1,2}\/\d{1,2}\/20\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2}|N\/A|Permission(?: for Retention| Consequent)?|Retention|Application Received|Decision Made|Granted(?: \(Conditional\))?|Refused|Invalid Application|Further Information(?: Received)?)$/i.test(v)?v:"[text "+v.length+"]";
    }));
    const byStatus=new Map();
    for(const row of rows){
     const first=[...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)][0]?.[1]||"";
     const status=clean(first.match(/<span\b[^>]*class=["'][^"']*\bma-small\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]||"");
     if(!byStatus.has(status))byStatus.set(status,{row,count:0});
     byStatus.get(status).count++;
    }
    const structure=[...byStatus.values()].slice(0,12).map(({row})=>[...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(cell=>{
     const pieces=[...cell[1].matchAll(/<[^>]+>|[^<]+/g)].slice(0,100).map(part=>{
      const raw=part[0];
      if(raw.startsWith("<")){
       const tag=raw.match(/^<\/?([a-z0-9-]+)/i)?.[1];
       const cls=raw.match(/\bclass=["']([^"']+)["']/i)?.[1];
       const attrs=[...raw.matchAll(/\b(?:title|alt|aria-label|data-[a-z-]+)=["']([^"']*)["']/gi)].map(x=>{const val=clean(x[1]);return x[0].split("=")[0]+":"+(/^(?:Permission(?: for Retention| Consequent)?|Retention|Application Received|Decision Made|Granted(?: \(Conditional\))?|Refused|Invalid Application|Further Information(?: Received)?|Received|Decided|Planning Alert|N\/A)$/i.test(val)?val:"[text "+val.length+"]");});
       return tag?(raw.startsWith("</")?"/":"")+tag+(cls?"."+cls.replace(/[^a-z0-9 _-]/gi,"").slice(0,120):"")+(attrs.length?" "+attrs.join(","):""):"";
      }
      const t=clean(raw);
      if(!t)return "";
      const allowed=t.match(/\b(?:\d{2}\/\d{4,6}|\d{1,2}\/\d{1,2}\/20\d{2}|\d{1,2}\s+[A-Za-z]{3,9}\s+20\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2}|N\/A|Permission(?: for Retention| Consequent)?|Retention|Application Received|Decision Made|Granted(?: \(Conditional\))?|Refused|Invalid Application|Further Information(?: Received)?|Application|Received|Decision|Decided|Status|Development|Location|Planning|Reference|File Number|View)\b/gi);
      return allowed?"["+allowed.join("|")+"]":"[text "+t.length+"]";
     }).filter(Boolean);
     return pieces;
    }));
    return {heads,rowCount:rows.length,samples,statusCounts:[...byStatus].map(([status,v])=>[status,v.count]),structure};
   });
   console.log(JSON.stringify({diagnostic:"Cork detail format",week:d.week_ending,url:d.url,htmlLength:html.length,headings:[...html.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)].slice(0,8).map(x=>clean(x[1]).slice(0,140)),tables,headerContext:[...html.matchAll(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi)].slice(0,1).map(x=>{const region=html.slice(x.index,x.index+2200);return [...region.matchAll(/\b(?:\d{1,2}\/\d{1,2}\/20\d{2}|\d{1,2}\s+[A-Za-z]{3,9}\s+20\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})\b/g)].map(y=>y[0]);}),containsLegacyMarker:html.includes("New and decided planning application updates issued by Cork County Council"),fileNumberLabels:(html.match(/File Number/gi)||[]).length,scriptTypes:[...html.matchAll(/<script\b[^>]*type=["']([^"']+)["']/gi)].map(x=>x[1])}));
   throw error;
  }
  if(result.week!==d.week_ending||decisions.week!==d.week_ending||decisions.total<result.headers||decisions.total>500)
   throw Error("Cork weekly dry-run publication identity/count mismatch");
  preview.push({week:d.week_ending,sha256:sha,headers:result.headers,newApplications:result.applications.length,
   verifiedDecisions:decisions.decisions.length,statusOnlyDecisions:decisions.statusOnly,sourceStatusCounts:result.sourceStatusCounts,unverifiedReceived:result.unverifiedReceived,decisionSamples:decisions.decisions.slice(0,3),
   otherEventsExcluded:result.skipped,samples:result.applications.slice(0,12).map(x=>({reference:x.reference,date:x.registration_date,type:x.application_type}))});
 }
 console.log(JSON.stringify({dryRun:true,discovered:docs.length,preview},null,2));process.exit(0);
}
if(!process.env.WORKER_DATABASE_URL)throw Error("WORKER_DATABASE_URL required");
const db=new Client({connectionString:process.env.WORKER_DATABASE_URL,ssl:{rejectUnauthorized:false}});
await db.connect();
let seeded=0,complete=0,failed=0;
const report=[];
try{
 // MapAlerts weekly pages are revised after publication. A URL-only key
 // permanently suppresses newly added registration rows on those revisions.
 // Inspect the latest bounded set and stage new application-content versions.
 // Never hash the full HTML: decision/footer changes must not cause reimports.
 for(const d of docs.slice(0,DOC_LIMIT)){
  try{
   const html=await official(d.url);
   const parsed=parseCorkMapalertsReceived(html,d.url);
   if(parsed.week!==d.week_ending)throw Error("Official alert publication week mismatch");
   const version=corkMapalertsReceivedFingerprint(parsed.applications);
   const workKey="CORKCOCO:MAPALERTS:"+createHash("sha256").update(d.url).digest("hex").slice(0,20)+":"+version;
   const inserted=await db.query(
    "insert into work_items(job_type,work_key,input,status,available_at,updated_at) values($1,$2,$3::jsonb,'pending',now(),now()) on conflict(job_type,work_key) do nothing returning id",
    [JOB,workKey,JSON.stringify(d)]);
   seeded+=inserted.rowCount;
   report.push({week:d.week_ending,version,revisionStaged:Boolean(inserted.rowCount),
    parsedApplications:parsed.applications.length,latestReceived:parsed.applications.reduce((v,a)=>a.registration_date>v?a.registration_date:v,"")});
  }catch(e){
   if(e.stopSource)throw e;
   failed++;
   report.push({week:d.week_ending,revisionError:String(e.message||e).slice(0,170)});
  }
 }
 const {rows}=await db.query(
  "select id,input,attempts from work_items where job_type=$1 and status='pending' and applied_at is null and available_at<=now() and input->>'authority'='CORKCOCO' and input->>'week_ending'>=$2 order by input->>'week_ending' desc,id desc limit $3",
  [JOB,CUTOFF,DOC_LIMIT]);
 for(const job of rows){
  try{
   const html=await official(job.input.url),sha256=createHash("sha256").update(html).digest("hex");
   const parsed=parseCorkMapalertsReceived(html,job.input.url);
   if(parsed.week!==job.input.week_ending)throw Error("Official alert publication week mismatch");
   const result={ok:true,authority:"CORKCOCO",url:job.input.url,week_ending:job.input.week_ending,
    sha256,applications:parsed.applications,headers:parsed.headers,skipped:parsed.skipped,
    parser_version:1,source:"cork_county_mapalerts_weekly",checked_at:new Date().toISOString()};
   await db.query(
    "update work_items set status='completed',result=$2::jsonb,attempts=attempts+1,completed_at=now(),last_error=null,updated_at=now() where id=$1",
    [job.id,JSON.stringify(result)]);
   complete++;report.push({week:job.input.week_ending,applications:parsed.applications.length,otherEvents:parsed.skipped});
   await new Promise(resolve=>setTimeout(resolve,700));
  }catch(e){
   if(e.stopSource)throw e;
   failed++;const attempts=Number(job.attempts||0)+1;
   await db.query("update work_items set attempts=$2,status=case when $2>=3 then 'failed' else 'pending' end,available_at=now()+interval '8 hours',last_error=$3,updated_at=now() where id=$1",
    [job.id,attempts,String(e.message||e).slice(0,500)]);
   report.push({week:job.input.week_ending,error:String(e.message||e).slice(0,170)});
  }
 }
 // Stage independently published decisions, including for applications received months ago.
 // These are council observations only; production applies them in its guarded
 // overnight workflow. The document hash makes updated weekly pages idempotent.
 let decisionStaged=0,decisionExisting=0,decisionEvents=0,decisionFailures=0;
 for(const d of docs.slice(0,DOC_LIMIT)){
  try{
   const html=await official(d.url),sha256=createHash("sha256").update(html).digest("hex");
   const parsed=parseCorkMapalertsDecisions(html,d.url);
   if(parsed.week!==d.week_ending||parsed.total>500)throw Error("Cork weekly decision identity/count mismatch");
   if(!parsed.decisions.length)continue;
   const result={ok:true,authority:"CORKCOCO",url:d.url,week_ending:d.week_ending,
    sha256,decisions:parsed.decisions,total:parsed.total,
    parser_version:1,source:"cork_county_mapalerts_weekly",checked_at:new Date().toISOString()};
   const workKey="CORKCOCO:MAPALERTS_DECISION:"+createHash("sha256").update(d.url).digest("hex").slice(0,20)+":"+sha256.slice(0,20);
   const inserted=await db.query(
    "insert into work_items(job_type,work_key,input,status,result,available_at,completed_at,updated_at) values('council_weekly_decisions',$1,$2::jsonb,'completed',$3::jsonb,now(),now(),now()) on conflict(job_type,work_key) do nothing returning id",
    [workKey,JSON.stringify(d),JSON.stringify(result)]);
   if(inserted.rowCount){decisionStaged++;decisionEvents+=parsed.decisions.length;}
   else decisionExisting++;
   await new Promise(resolve=>setTimeout(resolve,700));
  }catch(e){
   if(e.stopSource)throw e;
   decisionFailures++;
   report.push({week:d.week_ending,decisionsError:String(e.message||e).slice(0,170)});
  }
 }
 // Stage explicit weekly lifecycle observations from the same already-fetched
 // official publications. This is durable evidence for Agile lifecycle fallback;
 // absence from a weekly alert is never treated as a verified check.
 let lifecycleStaged=0,lifecycleExisting=0,lifecycleObservations=0,lifecycleFailures=0;
 const lifecycleDocs=selectCorkMapalertsLifecycleDocuments(docs);
 report.push({lifecycleWindow:{discovered:docs.length,selected:lifecycleDocs.length,earliestWeek:lifecycleDocs.at(-1)?.week_ending||null,latestWeek:lifecycleDocs[0]?.week_ending||null}});
 for(const d of lifecycleDocs){
  try{
   const html=await official(d.url),sha256=createHash("sha256").update(html).digest("hex");
   const parsed=parseCorkMapalertsLifecycle(html,d.url);
   if(parsed.week!==d.week_ending)throw Error("Cork lifecycle publication week mismatch");
   if(!parsed.observations.length)throw Error("Cork lifecycle document yielded no observations");
   const result={ok:true,authority:"CORKCOCO",url:d.url,week_ending:d.week_ending,
    sha256,observations:parsed.observations,total:parsed.total,skipped:parsed.skipped,
    parser_version:1,source:"cork_county_mapalerts_weekly",checked_at:new Date().toISOString()};
   const workKey="CORKCOCO:MAPALERTS_LIFECYCLE:"+createHash("sha256").update(d.url).digest("hex").slice(0,20)+":"+sha256.slice(0,20);
   const inserted=await db.query(
    "insert into work_items(job_type,work_key,input,status,result,applied_at,available_at,completed_at,updated_at) values('council_mapalerts_lifecycle',$1,$2::jsonb,'completed',$3::jsonb,now(),now(),now(),now()) on conflict(job_type,work_key) do nothing returning id",
    [workKey,JSON.stringify({authority:"CORKCOCO",url:d.url,week_ending:d.week_ending}),JSON.stringify(result)]);
   if(inserted.rowCount){lifecycleStaged++;lifecycleObservations+=parsed.observations.length;}
   else lifecycleExisting++;
  }catch(e){
   if(e.stopSource)throw e;
   lifecycleFailures++;report.push({week:d.week_ending,lifecycleError:String(e.message||e).slice(0,170)});
  }
 }
 if(decisionFailures && !decisionStaged && !decisionExisting)process.exitCode=1;
 console.log(JSON.stringify({seeded,complete,failed,discovered:docs.length,decisionStaged,decisionExisting,decisionEvents,decisionFailures,lifecycleStaged,lifecycleExisting,lifecycleObservations,lifecycleFailures,report},null,2));
 if(failed&&!complete)process.exitCode=1;
}finally{await db.end();}
