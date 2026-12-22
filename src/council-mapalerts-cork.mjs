import {createHash} from "node:crypto";
// Cork County Council's public MapAlerts weekly lists; independent of Agile API.
// Strict new-application parser: grant/refusal/Decision Made is never a new record.
export const CORK_MAPALERTS_INDEX="https://mapalerts.corkcoco.ie/planning";
export const CORK_MAPALERTS_CUTOFF="2026-08-01";
const MONTHS={jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
const ENTITIES={amp:"&",quot:'"',apos:"'",nbsp:" ",lt:"<",gt:">",ndash:"–",mdash:"—",rsquo:"’",ldquo:"“",rdquo:"”",euro:"€"};
export function decodeCouncilHtml(value) {
 return String(value||"").replace(/&#(x[0-9a-f]+|\d+);|&([a-z]+);/gi,(s,n,w)=>{
  if(n){const v=n.toLowerCase().startsWith("x")?parseInt(n.slice(1),16):parseInt(n,10);return v>=32&&v<=0x10ffff?String.fromCodePoint(v):" ";}
  return ENTITIES[w.toLowerCase()]??s;
 });
}
const clean=value=>decodeCouncilHtml(String(value||"").replace(/<[^>]*>/g," "))
 .replace(/\s+/g," ").trim();
export function mapalertsDate(value){
 const s=String(value||"").trim();
 let m=s.match(/^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/);
 if(!m)m=s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(20\d{2})$/);
 let day,month,year;
 if(!m)return null;
 if(/^\d/.test(m[1])){day=Number(m[1]);month=Number(m[2]);year=Number(m[3]);}
 else {day=Number(m[2]);month=MONTHS[m[1].slice(0,3).toLowerCase()];year=Number(m[3]);}
 if(!month)return null;
 const date=new Date(Date.UTC(year,month-1,day));
 return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day?
  date.toISOString().slice(0,10):null;
}
export function discoverCorkMapalertWeeks(html,base=CORK_MAPALERTS_INDEX){
 const urls=new Map();
 for(const match of String(html||"").matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)){
  const href=match[1].match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
  if(!href)continue;
  const text=clean(match[2]);
  const m=text.match(/Weekly Planning Alert,\s*(\d{1,2}\/\d{1,2}\/20\d{2})/i);
  if(!m)continue;
  const week_ending=mapalertsDate(m[1]);
  if(!week_ending||week_ending<CORK_MAPALERTS_CUTOFF)continue;
  let url;
  try{url=new URL(decodeCouncilHtml(href),base);}catch{continue;}
  if(url.protocol!=="https:"||url.hostname!=="mapalerts.corkcoco.ie"||
     !/^\/(?:en\/|ga\/)?alerts\/item$/i.test(url.pathname)||!url.searchParams.get("ref")||url.username||url.password||url.port)continue;
  const ref=url.searchParams.get("ref");
  if(urls.has(ref)&&urls.get(ref).week_ending!==week_ending)throw Error("Conflicting Cork publication dates for one reference");
  urls.set(ref,{url:url.href,week_ending,authority:"CORKCOCO",type:"html"});
 }
 return [...urls.values()].sort((a,b)=>b.week_ending.localeCompare(a.week_ending));
}
function asLines(html){
 // Preserve h3/field boundaries and separately use title as a reliable row start.
 return decodeCouncilHtml(String(html||"")
   .replace(/<script\b[\s\S]*?<\/script>/gi," ")
   .replace(/<style\b[\s\S]*?<\/style>/gi," ")
   .replace(/<br\b[^>]*\/?>/gi,"\n")
   .replace(/<\/(?:p|h[1-6]|li|article|section|div|tr|ul|ol)>/gi,"\n")
   .replace(/<(?:h[1-6]|p|li|article|section|tr)\b[^>]*>/gi,"\n")
   .replace(/<[^>]+>/g," "))
   .replace(/\r/g,"").split("\n").map(x=>x.replace(/\s+/g," ").trim()).filter(Boolean);
}
// Hash only verified application facts. Council pages often change their
// HTML or decision sections after initial publication; those changes must not
// repeatedly enqueue identical received lists.
export function corkMapalertsReceivedFingerprint(applications){
 const rows=applications.map(({reference,registration_date,application_type,location,proposal})=>
  [reference,registration_date,application_type,location,proposal])
  .sort((x,y)=>x[0].localeCompare(y[0]));
 return createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0,20);
}

// The December 2026 council redesign presents a three-column weekly table.
// Do not infer lifecycle events from descriptions or use the publication date
// as a decision date. A "Decision Made" row without a date is neutral evidence.
function corkTableSpan(html,cls){
 for(const m of html.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)){
  const classes=m[1].match(/\bclass\s*=\s*["']([^"']*)["']/i)?.[1]?.split(/\s+/)||[];
  if(classes.includes(cls))return clean(m[2]);
 }
 return "";
}
function corkTableFields(html){
 const h1=[...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].find(m=>clean(m[1])==="Weekly Planning Alert");
 if(!h1)return null; // legacy format still supported
 const headline=[...html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].find(m=>/^Applications this week \(\d+\)$/i.test(clean(m[1])));
 if(!headline||headline.index<h1.index)throw Error("Cork weekly table missing declared application count");
 const dates=[...new Set((html.slice(h1.index,Math.min(headline.index,h1.index+2200)).match(/\b\d{1,2}\/\d{1,2}\/20\d{2}\b/g)||[]).map(mapalertsDate).filter(Boolean))];
 if(dates.length!==1)throw Error("Cork weekly table publication date ambiguous");
 const week=dates[0];
 const expected=Number(clean(headline[1]).match(/\((\d+)\)/)[1]);
 if(expected<5||expected>500)throw Error("Cork weekly table unexpected row count "+expected);
 const candidates=[...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].filter(m=>{
  const heads=[...m[0].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(x=>clean(x[1]).toLowerCase());
  return heads.join("|")==="application|date|location and development";
 });
 if(candidates.length!==1)throw Error("Cork weekly table missing or ambiguous columns");
 const rows=[...candidates[0][0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].filter(x=>/<td\b/i.test(x[1]));
 if(rows.length!==expected)throw Error("Cork weekly table count mismatch: declared="+expected+", rows="+rows.length);
 const fields=[],issues=[];
 for(const row of rows){
  const cells=[...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(x=>x[1]);
  if(cells.length!==3)throw Error("Cork weekly table unexpected column count");
  const [application,date,development]=cells;
  const firstLink=application.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1]||"";
  const reference=clean(firstLink).match(/^(\d{2}\/\d{4,6})(?:\s|$)/)?.[1];
  const statusBlock=application.match(/<div\b[^>]*class=["'][^"']*\bma-planning-status\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1]||"";
  const status=corkTableSpan(statusBlock,"ma-small");
  const application_type=corkTableSpan(statusBlock,"ma-tag");
  const datesText=clean(date);
  const datePattern="([A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+20\\d{2}|\\d{1,2}/\\d{1,2}/20\\d{2})";
  // Extract the date from the explicitly labelled Received span. The
  // redesigned source may put whitespace or punctuation between label and date.
  const receivedLabel=/<span\b[^>]*>\s*Received(?:\s+Date)?\s*<\/span>/i.exec(date);
  const receivedTail=receivedLabel?clean(date.slice(receivedLabel.index+receivedLabel[0].length)):"";
  const receivedRaw=receivedTail.match(new RegExp("^\\s*(?:[:·–—|]|&[a-z]+;|&#(?:x[0-9a-f]+|\\d+);|\\s)*"+datePattern,"i"))?.[1]||
    datesText.match(new RegExp("\\bReceived(?:\\s+Date)?\\s*:?\\s*"+datePattern,"i"))?.[1];
  const registration_date=mapalertsDate(receivedRaw);
  const rawDecisionDate=datesText.match(new RegExp("\\b(?:Decision Date|Decided)\\s*:?\\s*(N/A|"+datePattern.slice(1,-1)+")","i"))?.[1];
  const hasDecisionLabel=/\b(?:Decision Date|Decided)\b/i.test(datesText);
  const decision_date=mapalertsDate(rawDecisionDate);
  const invalidDecisionDate=hasDecisionLabel&&(!rawDecisionDate||(rawDecisionDate!=="N/A"&&!decision_date));
  const loc=development.match(/<strong\b[^>]*class=["'][^"']*\bma-planning-loc\b[^"']*["'][^>]*>([\s\S]*?)<\/strong>/i);
  const location=loc?clean(loc[1]):"";
  const proposal=loc?clean(development.slice(loc.index+loc[0].length)):"";
  if(registration_date&&registration_date>week)throw Error("Cork weekly table missing valid received date: after publication");
  // Isolate malformed or incomplete individual rows, but report coverage.
  // A neutral decision can exist without a received date, as in the legacy parser.
  const issue=!reference?"missing_reference":!status?"missing_status":
    invalidDecisionDate?"invalid_decision_date":
    status==="Application Received"&&!registration_date?"missing_received_date":null;
  if(issue)issues.push({issue,status:status||"(missing)",reference:reference||null});
  fields.push({reference,status,application_type,registration_date,rawDecisionDate,decision_date,location,proposal,issue,dateDiagnostic:!registration_date?datesText.slice(0,100):undefined});
 }
 if(issues.filter(x=>x.issue==="missing_reference"||x.issue==="missing_status").length>Math.max(2,Math.floor(rows.length*0.1)))
  throw Error("Cork weekly table excessive structural row failures: "+JSON.stringify(issues.slice(0,8)));
 return {week,fields,issues};
}
function corkTableReceived(table,url,cutoff){
 const seen=new Map();
 let skipped=0;
 for(const row of table.fields){
  const {reference,status,registration_date,location,proposal}=row;
  const type=["Permission","Permission for Retention","Permission Consequent","Retention"].find(t=>t.toLowerCase()===row.application_type.toLowerCase());
  if(row.issue||status!=="Application Received"||!registration_date||registration_date<cutoff||row.decision_date||
     (row.rawDecisionDate&&row.rawDecisionDate!=="N/A")||
     !type||
     location.length<7||location.length>1000||proposal.length<24||proposal.length>3000||
     /\b(?:Applicant\s*:|view on cork county council planning system|cookie preferences)\b/i.test(proposal)){
   skipped++;continue;
  }
  const record={reference,web_reference:reference,registration_date,application_type:type,location,proposal,source_url:url};
  const previous=seen.get(reference);
  if(previous&&JSON.stringify(previous)!==JSON.stringify(record))throw Error("Conflicting Cork table registrations "+reference);
  seen.set(reference,record);
 }
 if(seen.size<3){
  const candidates=table.fields.filter(r=>r.status==="Application Received");
  const diagnostics=candidates.slice(0,4).map(r=>({reference:r.reference,issue:r.issue,type:r.application_type,received:r.registration_date,dateDiagnostic:r.dateDiagnostic,decisionDate:r.rawDecisionDate,locationLength:r.location.length,proposalLength:r.proposal.length,hasExcludedText:/\b(?:Applicant\s*:|view on cork county council planning system|cookie preferences)\b/i.test(r.proposal)}));
  throw Error("Cork weekly table insufficient verified received records: "+seen.size+" of "+table.fields.length+"; candidates="+candidates.length+"; diagnostic="+JSON.stringify(diagnostics));
 }
 const sourceStatusCounts=Object.create(null);
 for(const row of table.fields)sourceStatusCounts[row.status]=(sourceStatusCounts[row.status]||0)+1;
 return {applications:[...seen.values()],headers:table.fields.length,skipped,week:table.week,sourceStatusCounts,
  unverifiedReceived:(sourceStatusCounts["Application Received"]||0)-seen.size,sourceRowIssues:table.issues};
}
function corkTableDecisions(table,url,cutoff){
 if(table.week<cutoff)throw Error("Cork decision week outside recovery window");
 const seen=new Map();
 let skipped=0;
 for(const row of table.fields){
  const {reference,status,registration_date,decision_date,rawDecisionDate}=row;
  const neutral=status==="Decision Made";
  const explicit=/^(?:Granted(?: \(Conditional\))?|Refused)$/.test(status);
  if(row.issue||!(neutral||explicit)||(!decision_date&&(!neutral||(rawDecisionDate&&rawDecisionDate!=="N/A")))||
     (decision_date&&(decision_date>table.week||(registration_date&&decision_date<registration_date)))){
   skipped++;continue;
  }
  const record={reference,registration_date,decision_date:decision_date||null,decision_text:status,source_url:url,observed_week:table.week};
  const previous=seen.get(reference);
  if(previous&&JSON.stringify(previous)!==JSON.stringify(record))throw Error("Contradictory Cork County table decisions "+reference);
  seen.set(reference,record);
 }
 return {decisions:[...seen.values()],total:table.fields.length,week:table.week,skipped,statusOnly:[...seen.values()].filter(r=>r.decision_date===null).length};
}

const MAPALERTS_LIFECYCLE_STATUS = new Map([
  ["application received", { normalized_status: "registered", status_label: "Application Received" }],
  ["decision made", { normalized_status: "decision_made", status_label: "Decision Made" }],
  ["granted", { normalized_status: "decision_made", status_label: "Decision Made", decision_text: "Granted" }],
  ["granted (conditional)", { normalized_status: "decision_made", status_label: "Decision Made", decision_text: "Granted (Conditional)" }],
  ["refused", { normalized_status: "decision_made", status_label: "Decision Made", decision_text: "Refused" }],
  ["invalid application", { normalized_status: "invalid", status_label: "Invalid Application" }],
  ["new further information received", { normalized_status: "further_information_received", status_label: "Further Information Received" }],
  ["further information received", { normalized_status: "further_information_received", status_label: "Further Information Received" }],
  ["further information", { normalized_status: "further_information_requested", status_label: "Further Information Requested" }],
  ["further information requested", { normalized_status: "further_information_requested", status_label: "Further Information Requested" }],
  ["withdrawn", { normalized_status: "withdrawn", status_label: "Withdrawn" }],
]);

function lifecycleObservation(row, week, url) {
  const mapping = MAPALERTS_LIFECYCLE_STATUS.get(String(row.status || "").trim().toLowerCase());
  if (!mapping || !/^\d{2}\/\d{4,6}$/.test(String(row.reference || ""))) return null;
  if (row.issue) return null;
  const decision_date = mapping.normalized_status === "decision_made" &&
    /^\d{4}-\d\d-\d\d$/.test(String(row.decision_date || "")) ? row.decision_date : null;
  const registration_date = /^\d{4}-\d\d-\d\d$/.test(String(row.registration_date || "")) ? row.registration_date : null;
  if (decision_date && registration_date && decision_date < registration_date) return null;
  return {
    reference: row.reference,
    normalized_status: mapping.normalized_status,
    status_label: mapping.status_label,
    ...(mapping.decision_text ? { decision_text: mapping.decision_text } : {}),
    ...(decision_date ? { decision_date } : {}),
    ...(registration_date ? { registration_date } : {}),
    observed_week: week,
    source_url: url,
  };
}

/**
 * Official MapAlerts weekly lifecycle rows. Every row is an explicit council
 * status from that week's publication; absence from a publication is never
 * treated as a successful check. Never infer a missing date, grant or refusal.
 */
export function parseCorkMapalertsLifecycle(html, url, cutoff = CORK_MAPALERTS_CUTOFF) {
  const table = corkTableFields(html);
  if (table) {
    if (!table.week || table.week < cutoff) throw Error("Cork alert week outside recovery window");
    const observations = [], seen = new Map();
    let skipped = 0;
    for (const row of table.fields) {
      const observation = lifecycleObservation(row, table.week, url);
      if (!observation) { skipped++; continue; }
      const prior = seen.get(observation.reference);
      if (prior && (prior.normalized_status !== observation.normalized_status ||
          prior.decision_date !== observation.decision_date ||
          prior.decision_text !== observation.decision_text)) {
        throw Error("Conflicting Cork lifecycle observations " + observation.reference);
      }
      if (!prior) { seen.set(observation.reference, observation); observations.push(observation); }
    }
    return { observations, total: table.fields.length, skipped, week: table.week, parser_version: 1 };
  }
  const lines = asLines(html);
  const header = lines.findIndex((line) => /^Weekly Planning Alert,\s*\d{1,2}\/\d{1,2}\/20\d{2}$/i.test(line));
  if (header < 0 || !lines.some((line) => /New and decided planning application updates issued by Cork County Council/i.test(line)))
    throw Error("Not a Cork County weekly planning alert");
  const week = mapalertsDate(lines[header].split(",").slice(1).join(",").trim());
  if (!week || week < cutoff) throw Error("Cork alert week outside recovery window");
  const headingRx = /^(Permission(?:\s+for\s+Retention|\s+Consequent)?|Retention)\s*\/\/\s*(.+)$/i;
  const headings = [];
  for (let i = header + 1; i < lines.length; i++) if (headingRx.test(lines[i])) headings.push(i);
  const observations = [], seen = new Map();
  let skipped = 0;
  for (let i = 0; i < headings.length; i++) {
    const section = lines.slice(headings[i] + 1, headings[i + 1] ?? lines.length).join("\n");
    const reference = section.match(/\bFile\s+Number\s*:\s*(\d{2}\/\d{4,6})\b/i)?.[1];
    const rawStatus = section.match(/\bDecision\s*:\s*(Application Received|Decision Made|Invalid Application|New Further Information Received|Further Information(?: Received)?|Granted(?:\s*\(Conditional\))?|Refused|Withdrawn)(?=\s|$)/i)?.[1];
    if (!reference || !rawStatus) { skipped++; continue; }
    const rawDate = section.match(/\bDecision Date\s*:\s*(N\/A|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2}|\d{1,2}\/\d{1,2}\/20\d{2})\b/i)?.[1];
    const decision_date = mapalertsDate(rawDate);
    const registration_date = mapalertsDate(section.match(/\bReceived\s*:\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})\b/i)?.[1]);
    const mapping = MAPALERTS_LIFECYCLE_STATUS.get(rawStatus.trim().toLowerCase());
    if (!mapping) { skipped++; continue; }
    if (mapping.normalized_status === "decision_made" && rawDate && rawDate.toUpperCase() !== "N/A" && !decision_date) { skipped++; continue; }
    if (decision_date && (decision_date > week || (registration_date && decision_date < registration_date))) { skipped++; continue; }
    const observation = lifecycleObservation({
      reference, status: rawStatus, decision_date,
      registration_date, issue: null,
    }, week, url);
    if (!observation) { skipped++; continue; }
    const prior = seen.get(observation.reference);
    if (prior && (prior.normalized_status !== observation.normalized_status ||
        prior.decision_date !== observation.decision_date ||
        prior.decision_text !== observation.decision_text)) {
      throw Error("Conflicting Cork lifecycle observations " + observation.reference);
    }
    if (!prior) { seen.set(observation.reference, observation); observations.push(observation); }
  }
  return { observations, total: headings.length, skipped, week, parser_version: 1 };
}

export function parseCorkMapalertsReceived(html,url,cutoff=CORK_MAPALERTS_CUTOFF){
 const table=corkTableFields(html);
 if(table)return corkTableReceived(table,url,cutoff);
 const lines=asLines(html);
 const header=lines.findIndex(l=>/^Weekly Planning Alert,\s*\d{1,2}\/\d{1,2}\/20\d{2}$/i.test(l));
 if(header<0||!lines.some(l=>/New and decided planning application updates issued by Cork County Council/i.test(l)))
  throw Error("Not a Cork County weekly planning alert");
 const applicationRows=[];
 let skipped=0,found=0;
 // Council markup may put every field in the same HTML block, or split
 // labels and values across nested elements. Segment by official title.
 const headings=[];
 const headingRx=/^(Permission(?:\s+for\s+Retention|\s+Consequent)?|Retention)\s*\/\/\s*(.+)$/i;
 for(let i=header+1;i<lines.length;i++)if(headingRx.test(lines[i]))headings.push(i);
 for(let j=0;j<headings.length;j++){
  const start=headings[j],match=lines[start].match(headingRx);
  const section=lines.slice(start+1,headings[j+1]??lines.length).join("\n");
  const number=section.match(/\bFile\s+Number\s*:\s*(\d{2}\/\d{4,6})\b/i);
  if(!number){skipped++;continue;}
  found++;
  const received=section.match(/\bReceived\s*:\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})/i)?.[1];
  const status=section.match(/\bStatus\s*:\s*(Permission(?:\s+for\s+Retention|\s+Consequent)?|Retention)\b/i)?.[1];
  const decision=section.match(/\bDecision\s*:\s*(Application Received|Decision Made|Invalid Application|Further Information(?: Received)?|Refused|Granted)\b/i)?.[1];
  const decisionDate=section.match(/\bDecision Date\s*:\s*(N\/A|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})/i)?.[1];
  const registration_date=mapalertsDate(received);
  const location=match[2].trim();
  const proposal=section.split(/\bApplicant\s*:/i)[0].trim();
  const application_type=match[1],reference=number[1];
  // No other lifecycle event can be mistaken for an application registration.
  if(!registration_date||registration_date<cutoff||
     !/^Application Received$/i.test(decision||"")||
     (decisionDate&&!/^(?:N\/A|-|None)$/i.test(decisionDate))||
     !status||status.toLowerCase()!==application_type.toLowerCase()||
     location.length<7||proposal.length<22||proposal.length>3000||
     location.length>1000||/\b(?:view on cork county council planning system|cookie preferences)\b/i.test(proposal)){
    skipped++;continue;
  }
  applicationRows.push({reference,web_reference:reference,registration_date,
   application_type,location,proposal,source_url:url});
 }
 if(found<5||applicationRows.length<3)throw Error("Cork weekly alert insufficient parsed received records: anchors="+found+", valid="+applicationRows.length+", skipped="+skipped+", fileLabels="+lines.filter(x=>/File Number/i.test(x)).length+", headings="+headings.length);
 const seen=new Map();
 for(const row of applicationRows){
  const old=seen.get(row.reference);
  if(old&&(old.registration_date!==row.registration_date||
     old.proposal!==row.proposal))throw Error("Conflicting Cork alert entries "+row.reference);
  seen.set(row.reference,row);
 }
 return {applications:[...seen.values()],headers:found,skipped,week:mapalertsDate(lines[header].split(",").slice(1).join(",").trim())};
}


/**
 * Official Cork County weekly events. The council often says "Decision Made"
 * while publishing "Decision Date: N/A"; we may publish only the neutral status.
 * Never synthesize a decision date or grant/refusal from the weekly alert date.
 */
export function parseCorkMapalertsDecisions(html,url,cutoff=CORK_MAPALERTS_CUTOFF){
 const table=corkTableFields(html);
 if(table)return corkTableDecisions(table,url,cutoff);
 const lines=asLines(html);
 const header=lines.findIndex(l=>/^Weekly Planning Alert,\s*\d{1,2}\/\d{1,2}\/20\d{2}$/i.test(l));
 if(header<0||!lines.some(l=>/New and decided planning application updates issued by Cork County Council/i.test(l)))
  throw Error("Not a Cork County weekly planning alert");
 const week=mapalertsDate(lines[header].split(",").slice(1).join(",").trim());
 if(!week||week<cutoff)throw Error("Cork decision week outside recovery window");
 const headingRx=/^(Permission(?:\s+for\s+Retention|\s+Consequent)?|Retention)\s*\/\/\s*(.+)$/i;
 const headings=[];
 for(let i=header+1;i<lines.length;i++)if(headingRx.test(lines[i]))headings.push(i);
 const byRef=new Map();
 let skipped=0;
 for(let i=0;i<headings.length;i++){
  const section=lines.slice(headings[i]+1,headings[i+1]??lines.length).join("\n");
  const reference=section.match(/\bFile\s+Number\s*:\s*(\d{2}\/\d{4,6})\b/i)?.[1];
  const decisionValue=section.match(/\bDecision\s*:\s*(Decision Made|Granted(?:\s*\(Conditional\))?|Refused)(?=\s|$)/i)?.[1];
  const rawDate=section.match(/\bDecision Date\s*:\s*(N\/A|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2}|\d{1,2}\/\d{1,2}\/20\d{2})\b/i)?.[1];
  const decision_date=mapalertsDate(rawDate);
  const registration_date=mapalertsDate(section.match(/\bReceived\s*:\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})\b/i)?.[1]);
  const statusOnly=decisionValue==="Decision Made" && rawDate==="N/A";
  if(!reference||!decisionValue||!rawDate||(!decision_date&&!statusOnly)||
    (decision_date&&decision_date>week)||
    (registration_date&&decision_date&&decision_date<registration_date)){
   skipped++;continue;
  }
  const decision_text=/^refused$/i.test(decisionValue)?"Refused":
   /^granted(?:\s*\(conditional\))?$/i.test(decisionValue)?
    (/conditional/i.test(decisionValue)?"Granted (Conditional)":"Granted"):"Decision Made";
  const record={reference,decision_date:decision_date||null,decision_text,
   registration_date:registration_date||null,source_url:url,observed_week:week};
  const previous=byRef.get(reference);
  if(previous&&(previous.decision_date!==record.decision_date||previous.decision_text!==record.decision_text))
   throw Error("Contradictory Cork County decisions "+reference);
  byRef.set(reference,record);
 }
 return {decisions:[...byRef.values()],total:headings.length,week,skipped,
   statusOnly:[...byRef.values()].filter(row=>row.decision_date===null).length};
}

/** Shared read-only acquisition for the pilot and scheduled job. Only the
 * dedicated public index and genuine council item links are admitted. */
export function trustedCorkMapalertsUrl(value){
 const u=new URL(value);
 const index=u.pathname==="/planning";
 const item=/^\/(?:en\/|ga\/)?alerts\/item$/i.test(u.pathname)&&Boolean(u.searchParams.get("ref"));
 if(u.protocol!=="https:"||u.hostname!=="mapalerts.corkcoco.ie"||u.port||u.username||u.password||!(index||item))
  throw Error("Untrusted Cork County MapAlerts URL");
 return u;
}
export async function fetchCorkMapalertsHtml(value,fetcher=fetch){
 let u=trustedCorkMapalertsUrl(value);
 for(let redirects=0;redirects<=2;redirects++){
  const r=await fetcher(u.href,{redirect:"manual",headers:{"User-Agent":"OpenList weekly planning registers research"},signal:AbortSignal.timeout(30000)});
  if([301,302,303,307,308].includes(r.status)){
   const location=r.headers.get("location");
   if(!location||redirects===2)throw Error("Unexpected MapAlerts redirect");
   const next=trustedCorkMapalertsUrl(new URL(location,u));
   if(u.pathname==="/planning"?next.pathname!=="/planning":next.searchParams.get("ref")!==u.searchParams.get("ref"))
    throw Error("MapAlerts redirect changed publication identity");
   u=next;continue;
  }
  if(!r.ok){
   const error=Error("MapAlerts HTTP "+r.status);
   if([401,403,429].includes(r.status))error.stopSource=true;
   throw error;
  }
  const html=await r.text();
  if(html.length<1200||html.length>9_000_000)throw Error("Unusual council document length");
  return html;
 }
 throw Error("Unexpected MapAlerts redirect");
}
export async function discoverCorkMapalertsPublications(fetcher=fetch){
 const html=await fetchCorkMapalertsHtml(CORK_MAPALERTS_INDEX,fetcher);
 const docs=discoverCorkMapalertWeeks(html,CORK_MAPALERTS_INDEX);
 if(!docs.length||docs.length>40)throw Error("Unexpected MapAlerts weekly publication count: "+docs.length+" at "+CORK_MAPALERTS_INDEX);
 return docs;
}
