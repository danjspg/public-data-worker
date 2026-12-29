import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  HYPERLOCAL_BASIS_VERSION,
  buildHyperlocalProfilePayload,
  buildRepeatSalePairTokens,
  summarizePeriod,
  summarizeRepeatSalePairTokens,
} from "../src/hyperlocal/market-metrics.mjs"

const sale = (overrides = {}) => ({
  id: "00000000-0000-4000-8000-000000000001",
  date_of_sale: "2026-05-01",
  price_eur: 300000,
  not_full_market_price: false,
  vat_exclusive: false,
  is_new_dwelling: false,
  property_key: "property-1",
  ...overrides,
})

test("shared hyperlocal metrics module matches the app source file byte-for-byte", () => {
  const content = readFileSync(new URL("../src/hyperlocal/market-metrics.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.equal(
    createHash("sha256").update(content).digest("hex"),
    "f3b06624fa8194c02aa5ae1eaa1c07d2989a623af6c7185839df8b2701b6f228",
    "shared hyperlocal metrics module drifted from OpenList lib/ppr-hyperlocal-metrics.mjs",
  )
  const appPath = process.env.OPENLIST_HYPERLOCAL_METRICS_PATH
  if (!appPath) return
  assert.equal(content, readFileSync(appPath, "utf8"))
})

test("hyperlocal profiles exclude non-market records and apply conservative thresholds", () => {
  const cleanSales = Array.from({ length: 10 }, (_, index) => sale({ id: `s-${index}`, date_of_sale: "2026-03-01", price_eur: 300000 + index * 2000 }))
  const sales = [
    ...cleanSales,
    sale({ id: "nonmarket", date_of_sale: "2026-03-02", price_eur: 1, not_full_market_price: true }),
    sale({ id: "missing", date_of_sale: "2026-03-03", price_eur: 9000000, not_full_market_price: null }),
  ]
  const payload = buildHyperlocalProfilePayload(sales, { asOf: "2026-06-30", scopeType: "street" })
  assert.equal(payload.basisVersion, HYPERLOCAL_BASIS_VERSION)
  assert.equal(payload.period12.publishable, false, "coverage below 95% must suppress the median")
  assert.equal(payload.period12.medianLow, null)
  assert.equal(summarizePeriod(cleanSales, { asOf: "2026-06-30", months: 12, scopeType: "street" }).publishable, true)
  assert.equal(summarizePeriod(cleanSales.slice(0, 9), { asOf: "2026-06-30", months: 12, scopeType: "street" }).publishable, false)
})

test("repeat sale pair tokens deduplicate separate properties and need eight pairs", () => {
  const pairs = Array.from({ length: 8 }, (_, index) => [
    sale({ id: `early-${index}`, property_key: `prop-${index}`, date_of_sale: "2022-01-01", price_eur: 200000 }),
    sale({ id: `late-${index}`, property_key: `prop-${index}`, date_of_sale: "2025-01-01", price_eur: 250000 }),
  ]).flat()
  const tokens = buildRepeatSalePairTokens(pairs, { asOf: "2026-06-30" })
  assert.equal(tokens.length, 8)
  const summary = summarizeRepeatSalePairTokens(tokens, { asOf: "2026-06-30" })
  assert.equal(summary.publishable, true)
  assert.ok(summary.medianChangePct > 24 && summary.medianChangePct < 26)
  assert.equal(summarizeRepeatSalePairTokens(tokens.slice(0, 3), { asOf: "2026-06-30" }).publishable, false)
})

test("scope config contains audited national town scopes and no duplicate keys per county", () => {
  const scopes = JSON.parse(readFileSync(new URL("../src/hyperlocal/market-scopes.json", import.meta.url), "utf8"))
  assert.ok(scopes.length >= 450)
  for (const county of new Set(scopes.map(scope => scope.county))) {
    const seen = new Map()
    for (const scope of scopes.filter(item => item.county === county)) {
      for (const key of [...scope.directSlugs, ...scope.keys]) {
        const prior = seen.get(key)
        assert.ok(!prior || prior === scope.canonical, `ambiguous key ${county}:${key}`)
        seen.set(key, scope.canonical)
      }
    }
  }
})

test("profile pipeline workflow is public, bounded and schedule/manual only", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hyperlocal-profiles-refresh.yml", import.meta.url), "utf8")
  assert.match(workflow, /NEXT_PUBLIC_SUPABASE_URL: \$\{\{ secrets\.NEXT_PUBLIC_SUPABASE_URL \}\}/)
  assert.match(workflow, /SUPABASE_SERVICE_ROLE_KEY: \$\{\{ secrets\.SUPABASE_SERVICE_ROLE_KEY \}\}/)
  assert.match(workflow, /schedule:/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /HYPERLOCAL_MODE:/)
  assert.doesNotMatch(workflow, /WORKER_DATABASE_URL|SUPABASE_DB_URL|OPENAI|CLOUDFLARE/)
})
