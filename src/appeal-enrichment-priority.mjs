// Pure selection and robots rules for the existing ACP current-source worker.
const day = 86400000
export const tidy = v => String(v ?? '').replace(/\s+/g,' ').trim()
export function eventTime(value) {
  if (value === null || value === undefined || value === '') return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric > 0 ? numeric : 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}
export function usableReference(value) {
  const text=tidy(value)
  return /^[A-Za-z0-9][A-Za-z0-9 /._-]{1,69}$/.test(text) && /\d/.test(text) && !/not (?:found|available|applicable)|unknown|^n\/a$/i.test(text) ? text : null
}
export function caseUrl(caseNumber) {
  const id = tidy(caseNumber).match(/^(?:[A-Z0-9]+\.)?(\d{5,})$/i)?.[1]
  return id ? 'https://www.pleanala.ie/en-ie/case/' + id : null
}
export function selectAppealEnrichmentCandidates(cases, previous, limit, now=Date.now()) {
  return cases.filter(row => {
    const id=tidy(row.ABPCASEID), prior=previous.get(id)
    if (!/^Appeals/i.test(tidy(row.CATEGORY)) || !caseUrl(id) || tidy(prior?.reference)) return false
    const attempted=eventTime(prior?.attemptedAt)
    return !attempted || now-attempted >= (prior?.status==='not_found' ? 3*day : day)
  }).sort((a,b)=>{
    // The ArcGIS UPDATED_ON date is often identical across the entire layer.
    // Actual receipt/decision date must come first, for both open and decided cases.
    const recent = row=>Math.max(eventTime(row.LODGEDON),eventTime(row.DECIDED_ON))
    return recent(b)-recent(a) || eventTime(b.UPDATED_ON)-eventTime(a.UPDATED_ON) || tidy(b.ABPCASEID).localeCompare(tidy(a.ABPCASEID),undefined,{numeric:true})
  }).slice(0,Math.max(0,limit))
}

// RFC-style longest matching Allow/Disallow rule. Err on the side of not
// fetching if the policy cannot be retrieved; no retry via a different host.
export function parseRobots(text,userAgent) {
  const groups=[]; let group=null
  for(const line of String(text).split(/\r?\n/)) {
    const stripped=line.replace(/#.*$/,'').trim()
    const i=stripped.indexOf(':'); if(i<0)continue
    const key=stripped.slice(0,i).trim().toLowerCase(), value=stripped.slice(i+1).trim()
    if(key==='user-agent') {
      if(!group || group.seenRule){group={agents:[],rules:[],delay:0,seenRule:false};groups.push(group)}
      if(value)group.agents.push(value.toLowerCase())
    } else if(group?.agents.length) {
      if(key==='allow'||key==='disallow'){group.seenRule=true;if(value)group.rules.push({allow:key==='allow',pattern:value})}
      else if(key==='crawl-delay'){group.seenRule=true;const seconds=Number(value);if(Number.isFinite(seconds)&&seconds>0)group.delay=Math.max(group.delay,seconds*1000)}
    }
  }
  const ua=userAgent.toLowerCase()
  const score=g=>Math.max(-1,...g.agents.map(a=>a==='*'?0:ua.includes(a)?a.length:-1))
  const best=Math.max(-1,...groups.map(score)), selected=groups.filter(g=>score(g)===best&&best>=0)
  const rules=selected.flatMap(g=>g.rules)
  const delay=Math.max(0,...selected.map(g=>g.delay))
  return {delay,allowed(url){
    const parsed=new URL(url);if(parsed.origin!=='https://www.pleanala.ie'||!/^\/en-ie\/case\/\d+$/.test(parsed.pathname))return false
    const path=parsed.pathname+parsed.search
    let winner=null
    for(const rule of rules){
      const exact=rule.pattern.endsWith('$'), base=exact?rule.pattern.slice(0,-1):rule.pattern
      const escaped=base.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')
      if(new RegExp('^'+escaped+(exact?'$':'')).test(path)){
        const size=base.replace(/\*/g,'').length
        if(!winner||size>winner.size||(size===winner.size&&rule.allow))winner={size,allow:rule.allow}
      }
    }
    return winner?.allow ?? true
  }}
}
