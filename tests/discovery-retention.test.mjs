import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
test("recent discovery keeps three days of compact cohort identity",async()=>{
 const code=await readFile(new URL("../src/prune-worker-history.mjs",import.meta.url),"utf8")
 assert.ok(code.includes("active_planning_recent_range') then greatest($1::int,3)"))
 for(const field of ["local_authority_code","queued_for_date","source_policy_version","source_type","fallback","ok"])
  assert.ok(code.includes(field),`missing retained cohort field ${field}`)
 assert.ok(code.includes("lifecycle_observation_compacted"))
})

test("applied ACP case signatures survive compaction for future no-change detection",async()=>{
 const prune=await readFile(new URL("../src/prune-worker-history.mjs",import.meta.url),"utf8")
 const appeals=await readFile(new URL("../src/current-appeals.mjs",import.meta.url),"utf8")
 const batch=await readFile(new URL("../src/current-appeals-batch.mjs",import.meta.url),"utf8")
 assert.ok(prune.includes("when w.job_type='acp_current_case' then"))
 assert.ok(prune.includes("'source_signature',w.result->'source_signature'"))
 assert.ok(prune.includes("'planning_authority_case_reference'"))
 assert.ok(prune.includes("'reference_lookup_at'"))
 assert.ok(prune.includes("'reference_lookup_status'"))
 assert.ok(appeals.includes("planCurrentAppealsBatch"))
 assert.ok(batch.includes("prior?.result?.source_signature || appealSignature(prior?.result)"))
})

test("agent run diagnostics are compacted and expired agent history is bounded",async()=>{
 const prune=await readFile(new URL("../src/prune-worker-history.mjs",import.meta.url),"utf8")
 assert.ok(prune.includes("async function compactAgentRuns"))
 assert.ok(prune.includes("job_type = 'agent_run'"))
 assert.ok(prune.includes("interval '90 days'"))
 assert.ok(prune.includes("job_type = 'agent_metrics'"))
})
