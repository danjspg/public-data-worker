import test from "node:test";
import assert from "node:assert/strict";
import {mapalertsDate,discoverCorkMapalertWeeks,parseCorkMapalertsReceived,parseCorkMapalertsDecisions,parseCorkMapalertsLifecycle,corkMapalertsReceivedFingerprint} from "../src/council-mapalerts-cork.mjs";
const url="https://mapalerts.corkcoco.ie/en/alerts/item?view=form&ref=abcedf0123456789";
test("find official weeks and reject off-domain alerts",()=>{
 const html='<a href="/en/alerts/item?view=form&amp;ref=abcedf0123456789">Weekly Planning Alert, 19/10/2026</a>'+
 '<a href="https://evil.test/alerts/item?ref=x">Weekly Planning Alert, 12/10/2026</a>'+
 '<a href="/en/alerts/item?ref=old">Weekly Planning Alert, 20/07/2026</a>';
 assert.deepEqual(discoverCorkMapalertWeeks(html).map(x=>x.week_ending),["2026-10-19"]);
});
test("MapAlerts original applications only; no decision-made update becomes new case",()=>{
 let html="<html><h2>Weekly Planning Alert, 19/10/2026</h2>"+
 "<p>New and decided planning application updates issued by Cork County Council on 19/10/2026</p>";
 for(const [ref,decision,received] of [["26/2560","Application Received","Oct 03, 2026"],["26/2561","Application Received","Oct 03, 2026"],["26/2562","Application Received","Oct 04, 2026"],["26/2563","Application Received","Oct 05, 2026"],["26/2169","Decision Made","Aug 14, 2026"]]){
 html+='<h3>Permission // Ardagh East, Rosscarbery, Co. Cork, P85 FT62</h3>'+
 '<p>Construction of a proposed dwelling and a separate single-storey ancillary structure with on-site treatment system and associated site works</p>'+
 '<ul><li>Applicant: N/A</li><li>File Number: '+ref+'</li><li>Status: Permission</li>'+
 '<li>Received: '+received+'</li><li>Decision Date: N/A</li><li>Decision: '+decision+'</li>'+
 '<li><a href="https://planning.agileapplications.ie/corkcoco/record">View on Cork County Council Planning System</a></li></ul>';
 }
 const result=parseCorkMapalertsReceived(html,url);
 assert.equal(result.headers,5);assert.equal(result.applications.length,4);
 assert.deepEqual(result.applications.map(x=>x.reference),["26/2560","26/2561","26/2562","26/2563"]);
 assert.equal(result.applications[0].registration_date,"2026-10-03");
 assert.ok(!("applicant_name" in result.applications[0]));
 assert.equal(result.skipped,1);
});
test("council month and dates reject invalid inputs",()=>{
 assert.equal(mapalertsDate("Oct 03, 2026"),"2026-10-03");
 assert.equal(mapalertsDate("3/10/2026"),"2026-10-03");
 assert.equal(mapalertsDate("Feb 30, 2026"),null);
});
test("non-council page and decisions-only source fail closed",()=>{
 assert.throws(()=>parseCorkMapalertsReceived("<html>Wrong source</html>",url));
});

test("Cork MapAlerts decisions preserve exact dates or neutral status without inventing outcomes",()=>{
 let html='<html><h2>Weekly Planning Alert, 19/10/2026</h2>'+
 '<p>New and decided planning application updates issued by Cork County Council on 19/10/2026</p>';
 const cases=[
  ["26/2169","Decision Made","Oct 15, 2026","Aug 14, 2026"],
  ["26/2170","Refused","Oct 16, 2026","Aug 14, 2026"],
  ["26/2171","Granted (Conditional)","Oct 16, 2026","Aug 14, 2026"],
  ["26/2172","Decision Made","N/A","Aug 14, 2026"],
  ["26/2173","Application Received","N/A","Oct 14, 2026"],
 ];
 for(const [ref,decision,date,received] of cases){
  html+='<h3>Permission // Test development site, County Cork</h3>'+
   '<p>Construction of a dwelling</p><p>File Number: '+ref+'</p>'+
   '<p>Received: '+received+'</p><p>Decision Date: '+date+'</p>'+
   '<p>Decision: '+decision+'</p>';
 }
 const parsed=parseCorkMapalertsDecisions(html,url);
 assert.equal(parsed.total,5);
 assert.deepEqual(parsed.decisions.map(x=>x.reference),["26/2169","26/2170","26/2171","26/2172"]);
 assert.deepEqual(parsed.decisions.map(x=>x.decision_text),["Decision Made","Refused","Granted (Conditional)","Decision Made"]);
 assert.equal(parsed.decisions[0].decision_date,"2026-10-15");
 assert.equal(parsed.decisions[3].decision_date,null);
 assert.throws(()=>parseCorkMapalertsDecisions("<html>not the council</html>",url));
});

test("weekly Decision Made with explicit N/A date publishes status only",()=>{
 let html="<html><h2>Weekly Planning Alert, 26/10/2026</h2>"+
 "<p>New and decided planning application updates issued by Cork County Council on 26/10/2026</p>";
 for(const [reference,decision] of [["26/1926","Decision Made"],["26/1927","Application Received"]]){
  html+="<h3>Permission // Some location, Co. Cork</h3>"+
   "<p>Construction of dwelling house and ancillary works.</p>"+
   "<p>File Number: "+reference+"</p><p>Received: Jul 20, 2026</p>"+
   "<p>Decision Date: N/A</p><p>Decision: "+decision+"</p>";
 }
 const result=parseCorkMapalertsDecisions(html,url);
 assert.equal(result.total,2);
 assert.equal(result.decisions.length,1);
 assert.equal(result.statusOnly,1);
 assert.equal(result.decisions[0].reference,"26/1926");
 assert.equal(result.decisions[0].decision_text,"Decision Made");
 assert.equal(result.decisions[0].decision_date,null);
 assert.equal(result.decisions[0].observed_week,"2026-10-26");
});

test("revised Cork weekly registrations are queued once per application-content version",()=>{
 const base=[
  {reference:"26/2890",registration_date:"2026-11-06",application_type:"Permission",location:"Cork County",proposal:"Construction of a dwelling house"},
  {reference:"26/2891",registration_date:"2026-11-06",application_type:"Permission",location:"Cork County",proposal:"Construction of an ancillary farm building"}
 ];
 const first=corkMapalertsReceivedFingerprint(base);
 assert.equal(first,corkMapalertsReceivedFingerprint([...base].reverse()));
 assert.equal(first,corkMapalertsReceivedFingerprint(base.map(row=>({...row,decision_text:"Decision Made"}))));
 assert.notEqual(first,corkMapalertsReceivedFingerprint([...base,{
  reference:"26/2892",registration_date:"2026-11-13",application_type:"Permission",location:"West Cork",proposal:"Construction of a proposed dwelling"
 }]));
 assert.notEqual(first,corkMapalertsReceivedFingerprint(base.map((row,i)=>i===0?{...row,registration_date:"2026-11-13"}:row)));
});

import {CORK_MAPALERTS_INDEX,discoverCorkMapalertsPublications,fetchCorkMapalertsHtml,trustedCorkMapalertsUrl} from "../src/council-mapalerts-cork.mjs";
import {selectCorkMapalertsLifecycleDocuments,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_DEFAULT,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_MAX} from "../src/council-mapalerts-lifecycle-window.mjs";
const fixture=(body)=>"<html><body>"+body+" ".repeat(1500)+"</body></html>";
const pageLink=(ref,date)=>`<a href="/alerts/item?ref=${ref}"><span>Weekly Planning Alert, ${date}</span><span>134 planning applications</span></a>`;
test("dedicated planning index supports revised nested links, dates and counts without road pagination",async()=>{
 const requests=[];
 const docs=await discoverCorkMapalertsPublications(async (url,opts)=>{
  requests.push(url);
  assert.equal(opts.redirect,"manual");
  return new Response(fixture(pageLink("previous","23/11/2026")+pageLink("latest","30/11/2026")+pageLink("latest","30/11/2026")+'<a href="/alerts/item?ref=">Weekly Planning Alert, 30/11/2026</a><a href="https://evil.test/alerts/item?ref=x">Weekly Planning Alert, 30/11/2026</a>'));
 });
 assert.deepEqual(requests,[CORK_MAPALERTS_INDEX]);
 assert.equal(CORK_MAPALERTS_INDEX,"https://mapalerts.corkcoco.ie/planning");
 assert.deepEqual(docs.map(d=>d.week_ending),["2026-11-30","2026-11-23"]);
 assert.equal(docs[0].url,"https://mapalerts.corkcoco.ie/alerts/item?ref=latest");
});
test("empty planning source fails closed",async()=>{
 await assert.rejects(discoverCorkMapalertsPublications(async()=>new Response(fixture("<h1>Latest road alerts</h1>"))),/publication count: 0/);
});
test("a reference cannot represent two conflicting publication weeks",()=>{
 assert.throws(()=>discoverCorkMapalertWeeks(pageLink("same","23/11/2026")+pageLink("same","30/11/2026")),/Conflicting Cork publication dates/);
});
test("only the planning index and referenced official item URLs are accepted",()=>{
 for(const url of ["https://mapalerts.corkcoco.ie/alerts","https://mapalerts.corkcoco.ie/alerts/item","https://evil.test/planning","http://mapalerts.corkcoco.ie/planning","https://mapalerts.corkcoco.ie:444/planning","https://user@mapalerts.corkcoco.ie/planning"])
  assert.throws(()=>trustedCorkMapalertsUrl(url),/Untrusted/);
 assert.equal(trustedCorkMapalertsUrl(CORK_MAPALERTS_INDEX).pathname,"/planning");
});
test("redirects cannot leave the council, index, or change item identity",async()=>{
 for(const target of ["https://evil.test/planning","/alerts","/alerts/item?ref=other"]){
  let calls=0;
  await assert.rejects(fetchCorkMapalertsHtml(CORK_MAPALERTS_INDEX,async()=>{calls++;return new Response(null,{status:302,headers:{location:target}});}),/Untrusted|changed publication identity/);
  assert.equal(calls,1);
 }
 await assert.rejects(fetchCorkMapalertsHtml(url,async()=>new Response(null,{status:302,headers:{location:"/alerts/item?ref=wrong"}})),/changed publication identity/);
});
test("same-reference official legacy item redirects still work",async()=>{
 const calls=[];
 const html=await fetchCorkMapalertsHtml(url,async(u)=>{
  calls.push(u);
  return calls.length===1?new Response(null,{status:302,headers:{location:"/alerts/item?ref=abcedf0123456789"}}):new Response(fixture("weekly publication"));
 });
 assert.match(html,/weekly publication/);
 assert.equal(calls.length,2);
});
test("403 and 429 stop source acquisition without retrying",async()=>{
 for(const status of [401,403,429]){
  let calls=0;
  await assert.rejects(fetchCorkMapalertsHtml(CORK_MAPALERTS_INDEX,async()=>{calls++;return new Response(null,{status});}),e=>e.stopSource===true&&e.message.includes(String(status)));
  assert.equal(calls,1);
 }
});

const tableRow=(ref,status,type="Permission",received="Nov 14, 2026",decision="",location="Test development site, County Cork",proposal="Construction of a dwelling and ancillary site works.")=>
 '<tr><td><div class="ma-cell-icon"><div><a href="https://example.invalid/record">'+ref+'<span class="uk-hidden-visually">View planning application</span></a><div class="ma-planning-status"><span class="ma-tag">'+type+'</span><span class="ma-small">'+status+'</span></div></div></div></td>'+
 '<td><span><span class="ma-muted ma-small ma-block">Received</span>'+received+'</span>'+decision+'</td>'+
 '<td><strong class="ma-planning-loc">'+location+'</strong> '+proposal+'</td></tr>';
const tableDoc=(rows,declared=rows.length,week="30/11/2026")=>'<h1>Weekly Planning Alert</h1><p>'+week+'</p><h2>Applications this week ('+declared+')</h2><table><thead><tr><th>Application</th><th>Date</th><th>Location and development</th></tr></thead><tbody>'+rows.join("")+'</tbody></table>';
const receivedRows=[
 tableRow("26/2954","Application Received"),tableRow("26/2955","Application Received","Retention"),tableRow("26/2956","Application Received","Permission for Retention")
];
test("redesigned Cork table separates received, decisions, further information and invalid applications",()=>{
 const html=tableDoc([...receivedRows,tableRow("26/2512","Decision Made"),tableRow("25/6845","New Further Information Received"),tableRow("26/2624","Invalid Application","")]);
 const result=parseCorkMapalertsReceived(html,url);
 assert.equal(result.week,"2026-11-30");
 assert.equal(result.headers,6);
 assert.deepEqual(result.applications.map(x=>x.reference),["26/2954","26/2955","26/2956"]);
 assert.deepEqual(result.applications.map(x=>x.application_type),["Permission","Retention","Permission for Retention"]);
 assert.equal(result.applications[0].registration_date,"2026-11-14");
 assert.equal(result.applications[0].proposal,"Construction of a dwelling and ancillary site works.");
 const decisions=parseCorkMapalertsDecisions(html,url);
 assert.deepEqual(decisions.decisions.map(x=>[x.reference,x.decision_text,x.decision_date]),[["26/2512","Decision Made",null]]);
 assert.equal(decisions.statusOnly,1);
});
test("redesigned table never turns proposal text or unlabeled dates into a decision",()=>{
 const html=tableDoc([...receivedRows,tableRow("26/2512","Decision Made","Permission","Nov 14, 2026","","Test development site, County Cork","Permission granted by previous application"),tableRow("26/2513","Granted","Permission"),tableRow("26/2514","Refused","Permission","Nov 14, 2026","<span>Decided 20/11/2026</span>")]);
 const decisions=parseCorkMapalertsDecisions(html,url);
 assert.deepEqual(decisions.decisions.map(x=>[x.reference,x.decision_text,x.decision_date]),[["26/2512","Decision Made",null],["26/2514","Refused","2026-11-20"]]);
});
test("redesigned table rejects an incorrect declared count, ambiguous date or missing column",()=>{
 const rows=[...receivedRows,tableRow("26/2512","Decision Made"),tableRow("26/2624","Invalid Application","")];
 assert.throws(()=>parseCorkMapalertsReceived(tableDoc(rows,6),url),/count mismatch/);
 assert.throws(()=>parseCorkMapalertsReceived(tableDoc(rows,5,"30/11/2026 and 23/11/2026"),url),/publication date ambiguous/);
 assert.throws(()=>parseCorkMapalertsReceived(tableDoc(rows).replace("Location and development","Other"),url),/ambiguous columns/);
});
test("redesigned table skips unknown application types and never accepts later received dates",()=>{
 const rows=[...receivedRows,tableRow("26/2957","Application Received",""),tableRow("26/2512","Decision Made"),tableRow("26/2958","Application Received","Permission","Dec 01, 2026")];
 assert.throws(()=>parseCorkMapalertsReceived(tableDoc(rows),url),/valid received date/);
 const result=parseCorkMapalertsReceived(tableDoc(rows.slice(0,-1)),url);
 assert.equal(result.applications.length,3);
});

test("redesigned Cork table accepts the live Received Date label",()=>{
 const rows=[...receivedRows,tableRow("26/2512","Decision Made"),tableRow("26/2624","Invalid Application","")].map(row=>row.replace(">Received</span>",">Received Date</span>"));
 const html=tableDoc(rows);
 const result=parseCorkMapalertsReceived(html,url);
 assert.equal(result.applications.length,3);
 assert.equal(result.applications[0].registration_date,"2026-11-14");
 assert.equal(parseCorkMapalertsDecisions(html,url).decisions[0].registration_date,"2026-11-14");
});

test("Cork MapAlerts lifecycle rows preserve explicit invalid, further-information and neutral decision statuses",()=>{
 const rows=[
  tableRow("26/2817","Invalid Application","Permission","Oct 30, 2026"),
  tableRow("26/2512","Decision Made","Permission","Nov 14, 2026"),
  tableRow("26/2625","New Further Information Received","Permission","Nov 14, 2026"),
  tableRow("26/2626","Refused","Permission","Nov 14, 2026","<span>Decision Date: Nov 20, 2026</span>"),
  tableRow("26/3001","Application Received","Permission","Nov 14, 2026"),
 ];
 const parsed=parseCorkMapalertsLifecycle(tableDoc(rows),"https://mapalerts.corkcoco.ie/alerts/item?ref=live");
 assert.equal(parsed.week,"2026-11-30");
 assert.equal(parsed.observations.length,5);
 assert.deepEqual(parsed.observations.map(o=>o.normalized_status),["invalid","decision_made","further_information_received","decision_made","registered"]);
 const invalid=parsed.observations[0];
 assert.equal(invalid.status_label,"Invalid Application");
 assert.equal(invalid.decision_date,undefined);
 assert.equal(invalid.registration_date,"2026-10-30");
 const neutral=parsed.observations[1];
 assert.equal(neutral.status_label,"Decision Made");
 assert.equal(neutral.decision_date,undefined);
 assert.equal(parsed.observations[3].decision_text,"Refused");
 assert.equal(parsed.observations[3].decision_date,"2026-11-20");
 assert.equal(parsed.observations[2].decision_date,undefined);
});

test("Cork MapAlerts lifecycle window covers all publications in the official cutoff while remaining bounded",()=>{
 const docs=Array.from({length:50},(_,i)=>({week_ending:`2026-${i}`}));
 assert.equal(selectCorkMapalertsLifecycleDocuments(docs).length,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_DEFAULT);
 assert.equal(selectCorkMapalertsLifecycleDocuments(docs.slice(0,15)).length,15);
 assert.equal(selectCorkMapalertsLifecycleDocuments(docs,"40").length,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_MAX);
 assert.equal(selectCorkMapalertsLifecycleDocuments(docs,"999").length,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_MAX);
 assert.equal(selectCorkMapalertsLifecycleDocuments(docs,"not-a-number").length,CORK_MAPALERTS_LIFECYCLE_DOCUMENT_DEFAULT);
 assert.deepEqual(selectCorkMapalertsLifecycleDocuments(null),[]);
});
