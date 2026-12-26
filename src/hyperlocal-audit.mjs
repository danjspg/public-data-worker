// Read-only production coverage audit for the hyperlocal Sold Prices workstreams.
// Emits aggregate counts only. Never logs addresses, Eircodes, sale IDs or credentials.
const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "")
const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "")
if (!url || !key) throw new Error("Missing Supabase service-role configuration")

const headers = { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" }

async function count(table, query = "") {
  const response = await fetch(`${url}/rest/v1/${table}?select=*${query ? `&${query}` : ""}&limit=1`, {
    headers: { ...headers, Prefer: "count=exact", Range: "0-0" },
  })
  if (!response.ok) return { error: response.status, message: (await response.text()).slice(0, 180) }
  const range = response.headers.get("content-range") || ""
  const total = range.includes("/") ? Number(range.split("/")[1]) : NaN
  return { count: Number.isFinite(total) ? total : null }
}

async function rows(table, select, query = "", limit = 5) {
  const response = await fetch(`${url}/rest/v1/${table}?select=${encodeURIComponent(select)}${query ? `&${query}` : ""}&limit=${limit}`, { headers })
  if (!response.ok) return { error: response.status, message: (await response.text()).slice(0, 180) }
  return { rows: await response.json() }
}

const report = {}
report.ppr_sales = await count("ppr_sales")
report.ppr_sales_latest = await count("ppr_sales", "is_property_latest=eq.true")
report.ppr_sales_with_coordinates = await count("ppr_sales", "lat=not.is.null&lng=not.is.null")
report.ppr_sales_with_eircode = await count("ppr_sales", "eircode=not.is.null")
report.ppr_sales_with_full_market_flag = await count("ppr_sales", "not_full_market_price=not.is.null")
report.ppr_sales_with_build_type = await count("ppr_sales", "is_new_dwelling=not.is.null")
report.ppr_sale_locations = await count("ppr_sale_locations")
report.ppr_street_markets = await count("ppr_street_markets")
report.ppr_street_markets_eligible = await count("ppr_street_markets", "eligibility_status=eq.eligible")
report.ppr_street_markets_sitemap = await count("ppr_street_markets", "eligibility_status=eq.eligible&sitemap_member_since=not.is.null")
report.ppr_street_markets_with_coords = await count("ppr_street_markets", "map_coordinate_count=gt.0&map_lat=not.is.null&map_lng=not.is.null")
report.ppr_independent_centres = await count("ppr_independent_street_centres_v1")
report.ppr_street_memberships = await count("ppr_street_sale_memberships")
report.ppr_nested_estates = await count("ppr_nested_estate_snapshots")
report.ppr_estate_comparison_snapshots = await count("ppr_estate_comparison_snapshots")
report.ppr_market_history_snapshots = await count("ppr_market_history_snapshots")
report.ppr_area_insights = await count("ppr_area_insights")
report.ppr_area_stats = await count("ppr_area_stats")
report.rppi_index_values = await count("rppi_index_values")
report.planning_applications = await count("planning_applications")
report.planning_public = await count("planning_applications_public")
report.planning_nearby_sales_rpc = await count("ppr_source_status")
for (const [name, result] of Object.entries(report)) {
  console.log(`${name}: ${JSON.stringify(result)}`)
}

// Bounded market-kind breakdown without exposing addresses.
const [kindRes, contextRes, parentRes] = await Promise.all([
  rows("ppr_street_markets", "street_kind", "eligibility_status=eq.eligible&sitemap_member_since=not.is.null", 1000),
  rows("ppr_street_markets", "context_kind", "eligibility_status=eq.eligible&sitemap_member_since=not.is.null", 1000),
  rows("ppr_street_markets", "parent_place_kind", "eligibility_status=eq.eligible&sitemap_member_since=not.is.null", 1000),
])
for (const [label, res] of [["street_kinds", kindRes], ["context_kinds", contextRes], ["parent_kinds", parentRes]]) {
  if (res.rows) {
    const counts = {}
    for (const row of res.rows) for (const value of Object.values(row)) counts[value] = (counts[value] || 0) + 1
    console.log(`${label} (first ${res.rows.length} rows): ${JSON.stringify(counts)}`)
  } else console.log(`${label}: ${JSON.stringify(res)}`)
}

// Verify the existing sale-context RPC works with service role on one recent sale.
const sample = await rows("ppr_sales", "id,county,date_of_sale,is_new_dwelling,not_full_market_price,vat_exclusive", "is_property_latest=eq.true&order=date_of_sale.desc", 1)
if (sample.rows?.[0]) {
  const rpc = await fetch(`${url}/rest/v1/rpc/openlist_ppr_sale_context`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ p_sale_id: sample.rows[0].id }),
  })
  if (rpc.ok) {
    const data = await rpc.json()
    console.log(`sale_context_sample: ok keys=${Object.keys(data || {}).join(",")} nearby=${Array.isArray(data?.nearby) ? data.nearby.length : 0} historyMode=${data?.historyMode} hasHistorical=${Boolean(data?.historical)} hasLatest=${Boolean(data?.latest)}`)
  } else console.log(`sale_context_sample: error ${rpc.status}`)
}

// RPPI series coverage.
const rppi = await rows("rppi_index_values", "period,series_code,series_label", "order=period.desc", 1000)
if (rppi.rows) {
  const series = new Map()
  for (const row of rppi.rows) if (!series.has(row.series_code)) series.set(row.series_code, { label: row.series_label, latest: row.period })
  console.log(`rppi_series_sample: count=${series.size} latest=${[...series.values()].reduce((max, item) => (item.latest > max ? item.latest : max), "")}`)
} else console.log(`rppi_series_sample: ${JSON.stringify(rppi)}`)
