// Twice-weekly official council received-list discovery. Stages in Neon only.
// Production publication is a distinct, guarded, create-only reconciliation job.
import pg from "pg";
import {createHash} from "node:crypto";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFile as cb} from "node:child_process";
import {promisify} from "node:util";
import {CUTOFF,parseWexfordReceived,parseSouthDublinReceived,
 fingalReceivedCandidates,parseDublinCityReceived} from "./council-received-parser.mjs";
import {dublinDocxXmlText} from "./council-weekly-dublincity.mjs";
import {fetchOfficialSource,discoverCouncilDocuments,HOST} from "./council-received-discovery.mjs";
const exec=promisify(cb),{Client}=pg;
const JOB="council_weekly_received",DRY=process.argv.includes("--dry-run");
const LIMIT=Math.max(1,Math.min(20,Number(process.env.COUNCIL_RECEIVED_DOCUMENT_LIMIT||12)));
async function source(url,authority,binary=false){return fetchOfficialSource(url,authority,{binary});}
async function parseDocument(doc){
 const b=await source(doc.url,doc.authority,true);
 const sha256=createHash("sha256").update(b).digest("hex");
 if(b.length<500)throw Error("Short source document");
 const expected=doc.type==="pdf"?"%PDF-":doc.type==="docx"?"PK":null;
 if(expected&&b.subarray(0,expected.length).toString()!==expected)throw Error("Wrong file format");
 const dir=await mkdtemp(join(tmpdir(),"council-received-"));
 try{
  const name=join(dir,"source."+doc.type);await writeFile(name,b);
  let text;
  if(doc.type==="pdf")({stdout:text}=await exec("pdftotext",["-raw",name,"-"],{timeout:30000,maxBuffer:24000000}));
  else if(doc.type==="doc")({stdout:text}=await exec("antiword",["-w","0",name],{timeout:30000,maxBuffer:24000000}));
  else {
   const {stdout:xml}=await exec("unzip",["-p",name,"word/document.xml"],{timeout:30000,maxBuffer:24000000});
   text=dublinDocxXmlText(xml);
  }
  const parsed={
   WEXFORD:()=>parseWexfordReceived(text,doc.url),
   SOUTHDUBLIN:()=>parseSouthDublinReceived(text,doc.url),
   FINGAL:()=>fingalReceivedCandidates(text),
   DUBLINCITY:()=>parseDublinCityReceived(text,doc.url,doc.week_ending)
  }[doc.authority]();
  if(parsed.headers<1||parsed.headers>1000)throw Error("Unrecognised or oversized list");
  // Never allow metadata-incomplete Word candidates into automatic publication.
  return {sha256,parsed};
 }finally{await rm(dir,{recursive:true,force:true});}
}
const {docs,failures,warnings}=await discoverCouncilDocuments({source:fetchOfficialSource});
for(const warning of warnings)console.warn(warning);
if(failures.length)console.warn("Official council discovery incomplete; continuing with available councils:",JSON.stringify(failures));
if(!docs.length)throw Error("No official council received documents discovered: "+JSON.stringify(failures));
if(DRY){
 const preview=[];
 for(const council of Object.keys(HOST)){
  const doc=docs.find(x=>x.authority===council);
  if(!doc){preview.push({council,error:failures.find(x=>x.authority===council)?.error||"unavailable"});continue;}
  const {parsed}=await parseDocument(doc);
  preview.push({council,week:doc.week_ending,url:doc.url,headers:parsed.headers,
   complete:parsed.applications.length,skipped:parsed.skipped,
   candidates:parsed.candidate_references?.length||0,
   // No applicant names, addresses or descriptions in CI logging.
   samples:parsed.applications.slice(0,6).map(x=>({ref:x.reference,date:x.registration_date,type:x.application_type}))});
 }
 console.log(JSON.stringify({dryRun:true,discoveredDocuments:docs.length,failures,preview},null,2));
 if(failures.length)process.exitCode=1;
 process.exit(process.exitCode||0);
}
if(!process.env.WORKER_DATABASE_URL)throw Error("WORKER_DATABASE_URL required");
const db=new Client({connectionString:process.env.WORKER_DATABASE_URL,ssl:{rejectUnauthorized:false}});
await db.connect();
let seeded=0,completed=0,failed=0;const report=[];
try{
 for(const doc of docs){
  // A versioned key stages verified full DOCX records even where the
  // candidate-only v1 document has already been acknowledged.
  const family=doc.authority==="DUBLINCITY"?"DUBLINCITY_V2":doc.authority;
  if(doc.authority==="DUBLINCITY" && doc.week_ending<"2026-10-11")continue;
  const key=family+":"+createHash("sha256").update(doc.url).digest("hex").slice(0,24);
  const q=await db.query("insert into work_items(job_type,work_key,input,status,available_at,updated_at) values($1,$2,$3::jsonb,'pending',now(),now()) on conflict(job_type,work_key) do nothing returning id",
   [JOB,key,JSON.stringify(doc)]);
  seeded+=q.rowCount;
 }
 const {rows}=await db.query("select id,input,attempts from work_items where job_type=$1 and status='pending' and applied_at is null and available_at<=now() and input->>'week_ending' >= $2 and input->>'authority' in ('WEXFORD','SOUTHDUBLIN','FINGAL','DUBLINCITY') order by input->>'week_ending' desc,id desc limit $3",[JOB,CUTOFF,LIMIT]);
 for(const item of rows){
  try{
   const {sha256,parsed}=await parseDocument(item.input);
   const result={ok:true,authority:item.input.authority,url:item.input.url,week_ending:item.input.week_ending,
    sha256,applications:parsed.applications,candidate_references:parsed.candidate_references||[],
    headers:parsed.headers,skipped:parsed.skipped,
    parser_version:item.input.authority==="DUBLINCITY"?2:1,checked_at:new Date().toISOString()};
   // Candidate-only documents are acknowledged in the worker: no production
   // application can be safely created from bare, possibly cited references.
   const candidateOnly=parsed.applications.length===0;
   await db.query("update work_items set status='completed',result=$2::jsonb,completed_at=now(),attempts=attempts+1,applied_at=case when $3 then now() else applied_at end,last_error=null,updated_at=now() where id=$1",
    [item.id,JSON.stringify(result),candidateOnly]);
   completed++;report.push({authority:item.input.authority,week:item.input.week_ending,complete:parsed.applications.length,candidates:parsed.candidate_references?.length||0});
   await new Promise(resolve=>setTimeout(resolve,700));
  }catch(error){
   const attempts=Number(item.attempts||0)+1;
   await db.query("update work_items set attempts=$2,status=case when $2>=3 then 'failed' else 'pending' end,available_at=now()+interval '8 hours',last_error=$3,updated_at=now() where id=$1",
    [item.id,attempts,String(error.message||error).slice(0,500)]);
   failed++;report.push({authority:item.input.authority,error:String(error.message||error).slice(0,140)});
  }
 }
 console.log(JSON.stringify({discovered:docs.length,seeded,completed,failed,discoveryFailures:failures,report},null,2));
 if(failures.length||(failed&&!completed))process.exitCode=1;
}finally{await db.end();}
