const FIELDS=['CN_Validation_Date','CN_Date_Submitted_or_Received','CCC_Date_Validated'];
export function recentWindowStart(sourceFreshnessAt) {
  const date=Date.parse(sourceFreshnessAt);
  if (!Number.isFinite(date)) throw new Error('BCMS recent acquisition requires a valid source freshness timestamp');
  return new Date(date-35*86400000).toISOString().slice(0,10);
}
export function recentPageParams(cursor,limit,resourceId) {
  const parts=cursor==='0'?['0','0']:String(cursor).split(':');
  const fieldIndex=Number(parts[0]),offset=Number(parts[1]);
  if (parts.length!==2 || !Number.isSafeInteger(fieldIndex) || fieldIndex<0 || fieldIndex>=FIELDS.length || !Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>1000) throw new Error('Invalid BCMS recent cursor or page size');
  const field=FIELDS[fieldIndex];
  return {field,fieldIndex,offset,params:{resource_id:resourceId,limit:String(limit),offset:String(offset),sort:`${field} desc nulls last, _id asc`,include_total:'false'}};
}
export function recentPageResult(records,cursor,limit,sourceFreshnessAt) {
  const {field,fieldIndex,offset}=recentPageParams(cursor,limit,'');
  const cutoff=recentWindowStart(sourceFreshnessAt);
  let prior=Infinity, old=false, sawNull=false, observedNewest=null;
  const rows=[];
  for (const record of records) {
    const stamp=Date.parse(record[field]);
    if (!Number.isFinite(stamp)) {
      if (record[field] != null && String(record[field]).trim() !== '') throw new Error('Invalid nonempty BCMS source event date');
      sawNull=true;old=true;continue
    }
    if (observedNewest===null) observedNewest=new Date(stamp).toISOString();
    if (sawNull || stamp>prior) throw new Error('BCMS source did not honor descending date and nulls-last ordering');
    prior=stamp;
    if (String(record[field]).slice(0,10)<cutoff) {old=true;continue}
    rows.push(record);
  }
  // A wholly null first page could be an unsupported nulls-last sort. Fail
  // closed rather than mark a source with unknown ordering as complete.
  if (offset===0 && records.length===limit && rows.length===0 && records.every(r=>!r[field])) throw new Error('BCMS date ordering returned a full null first page');
  const exhausted=records.length<limit || old;
  const endCursor=exhausted?(fieldIndex===FIELDS.length-1?'0':`${fieldIndex+1}:0`):`${fieldIndex}:${offset+records.length}`;
  return {rows,endCursor,diagnostics:{eventField:field,observedNewest,examinedRows:records.length,windowStart:cutoff}};
}
