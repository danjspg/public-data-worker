// Read-only aggregate structure audit for hyperlocal profile design.
const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "")
const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "")
if (!url || !key) throw new Error("Missing Supabase service-role configuration")
const headers = { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" }

async function count(table, query = "") {
  const response = await fetch(`${url}/rest/v1/${table}?select=*${query ? `&${query}` : ""}&limit=1`, {
    headers: { ...headers, Prefer: "count=exact", Range: "0-0" },
  })
  if (!response.ok) return { error: response.status }
  const range = response.headers.get("content-range") || ""
  return { count: Number(range.split("/")[1]) }
}
async function first(table, select, query = "") {
  const response = await fetch(`${url}/rest/v1/${table}?select=${encodeURIComponent(select)}${query ? `&${query}` : ""}&limit=1`, { headers })
  if (!response.ok) return { error: response.status, body: (await response.text()).slice(0, 200) }
  return { rows: await response.json() }
}

console.log("repeat_sales", JSON.stringify(await count("ppr_sales", "property_sale_count=gt.1")))
console.log("repeat_latest", JSON.stringify(await count("ppr_sales", "is_property_latest=eq.true&property_sale_count=gt.1")))
console.log("ingested_last_14d", JSON.stringify(await count("ppr_sales", `ingested_at=gte.${new Date(Date.now() - 14 * 86400000).toISOString()}`)))
const insight = await first("ppr_area_insights", "county,area_slug,range_key,market_price_stats,total_sales_count,rolling_registered_median,activity,completed_month_sales", "range_key=eq.last-year&county=eq.Cork&area_slug=eq.carrigaline")
if (insight.rows?.[0]) {
  const r = insight.rows[0]
  const stats = r.market_price_stats || {}
  console.log("area_insight_shape", JSON.stringify({ keys: Object.keys(r), statsKeys: Object.keys(stats), currentKeys: Object.keys(stats.current || {}), newBuildKeys: Object.keys(stats.current?.newBuild || {}), hasPrevious: Boolean(stats.previous) }))
  console.log("area_insight_sample", JSON.stringify({ county: r.county, area_slug: r.area_slug, range_key: r.range_key, total: r.total_sales_count, median_current: stats.current?.medianLow, comparable: stats.current?.comparableCount, changeLow: stats.changeLow, newBuild: stats.current?.newBuild?.comparableCount, hasActivity: Boolean(r.activity), hasCompleted: Boolean(r.completed_month_sales) }))
} else console.log("area_insight", JSON.stringify(insight))
const history = await first("ppr_market_history_snapshots", "county,area_slug,as_of,history_count,annual_rows", "county=eq.Cork&area_slug=eq.carrigaline")
if (history.rows?.[0]) console.log("history_shape", JSON.stringify({ count: history.rows[0].history_count, periods: history.rows[0].annual_rows?.map(r => r.period), keys: Object.keys(history.rows[0].annual_rows?.[0] || {}) }))
else console.log("history", JSON.stringify(history))
const embedded = await first("ppr_street_sale_memberships", "street_market_id,sale_id,sale:ppr_sales(id,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count)", "limit=1")
console.log("embedded_membership", JSON.stringify(embedded.rows?.[0] ? { keys: Object.keys(embedded.rows[0]), saleKeys: Object.keys(embedded.rows[0].sale || {}) } : embedded))
const market = await first("ppr_street_markets", "id,county,parent_place_slug,parent_place_label,parent_place_kind,root_place_slug,root_place_label,street_name,street_slug,canonical_path,street_kind,context_kind,eligibility_status,sales_count,recent_12m_sales_count,first_sale_date,last_sale_date,median_price_eur,min_price_eur,max_price_eur,map_lat,map_lng,map_coordinate_count,sitemap_member_since,last_content_change_at", "eligibility_status=eq.eligible&sitemap_member_since=not.is.null&order=sales_count.desc")
console.log("market_sample", JSON.stringify(market.rows?.[0] ? Object.keys(market.rows[0]) : market))
const centre = await first("ppr_independent_street_centres_v1", "canonical_path,county,latitude,longitude,source_ids", "limit=1")
console.log("centre_sample", JSON.stringify(centre.rows?.[0] ? Object.keys(centre.rows[0]) : centre))
const rpcMeta = await fetch(`${url}/rest/v1/ppr_source_status?select=latest_sale_date,source_checked_at&limit=1`, { headers })
console.log("source_status", rpcMeta.ok ? JSON.stringify(await rpcMeta.json()) : rpcMeta.status)
