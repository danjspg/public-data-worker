// Pure, shared hyperlocal statistics used by the OpenList app and the public
// data worker. Keep this file byte-identical with
// public-data-worker/src/hyperlocal/market-metrics.mjs.

export const HYPERLOCAL_BASIS_VERSION = "hyperlocal-v3-full-market-vat-range-descriptive-min7-analysis-min10"
export const HYPERLOCAL_MIN_COVERAGE = 0.95
// Descriptive evidence (latest sale, recorded volume, sale rows) remains
// visible at any sample size. Descriptive adjusted medians require at least
// 7 comparable sales for streets/estates, 10 for localities and 24 for towns.
// Trend, change, comparison and ranking statistics retain at least 10
// comparable sales for street/estate/locality cohorts and 24 for towns.
// Descriptive medians below 12 comparable sales remain labelled small sample.
export const HYPERLOCAL_MIN_COMPARABLE = { street: 7, estate: 7, town: 24, locality: 10 }
export const HYPERLOCAL_MIN_ANALYSIS_COMPARABLE = { street: 10, estate: 10, town: 24, locality: 10 }
export const HYPERLOCAL_MIN_SPLIT_COMPARABLE = 8
export const HYPERLOCAL_MIN_SHARE_CLASSIFIED = 24
export const HYPERLOCAL_MIN_SHARE_COVERAGE = 0.8
export const HYPERLOCAL_MIN_REPEAT_PAIRS = 8
export const HYPERLOCAL_MIN_ACTIVITY_COMPARISON = 8
export const HYPERLOCAL_VAT_APARTMENT_CHANGE = "2025-10-08"
export const HYPERLOCAL_SMALL_SAMPLE_BELOW = 12

function isoDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + "T12:00:00Z"))
    ? value
    : null
}

export function monthsBeforeDate(asOf, months) {
  const date = isoDate(asOf)
  if (!date) throw new Error("Invalid asOf date")
  const [year, month, day] = date.split("-").map(Number)
  const target = new Date(Date.UTC(year, month - 1 - months, 1))
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(day, lastDay))
  return target.toISOString().slice(0, 10)
}

export function nextDay(value) {
  const date = isoDate(value)
  if (!date) throw new Error("Invalid date")
  const next = new Date(Date.parse(date + "T12:00:00Z") + 86_400_000)
  return next.toISOString().slice(0, 10)
}

export function inTrailingWindow(date, asOf, months) {
  if (!isoDate(date) || !isoDate(asOf)) return false
  return date > monthsBeforeDate(asOf, months) && date <= asOf
}

function roundMoney(value) {
  return Math.round(value * 100) / 100
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function comparablePriceBounds(sale) {
  // Never infer full-market or VAT treatment from a missing flag.
  if (!sale || sale.not_full_market_price !== false || typeof sale.vat_exclusive !== "boolean") return null
  const price = Number(sale.price_eur)
  if (!Number.isFinite(price) || price <= 0) return null
  const date = isoDate(sale.date_of_sale)
  if (!date) return null
  if (!sale.vat_exclusive) return { low: price, high: price, uncertainVat: false }
  if (date >= HYPERLOCAL_VAT_APARTMENT_CHANGE) {
    return { low: roundMoney(price * 1.09), high: roundMoney(price * 1.135), uncertainVat: true }
  }
  const adjusted = roundMoney(price * 1.135)
  return { low: adjusted, high: adjusted, uncertainVat: false }
}

function minimumComparable(scopeType) {
  return HYPERLOCAL_MIN_COMPARABLE[scopeType] ?? HYPERLOCAL_MIN_COMPARABLE.street
}

export function minimumAnalysisComparable(scopeType) {
  return HYPERLOCAL_MIN_ANALYSIS_COMPARABLE[scopeType] ?? HYPERLOCAL_MIN_ANALYSIS_COMPARABLE.street
}

export function meetsHyperlocalAnalysisThreshold(period, scopeType) {
  if (!period || typeof period !== "object") return false
  const minimum = minimumAnalysisComparable(scopeType)
  const comparableCount = Number(period.comparableCount) || 0
  const coverage = Number(period.coverage)
  const normalizedCoverage = Number.isFinite(coverage) ? Math.min(1, Math.max(0, coverage)) : 0
  const hasMedian = period.medianLow !== null && period.medianLow !== undefined &&
    period.medianHigh !== null && period.medianHigh !== undefined &&
    Number.isFinite(Number(period.medianLow)) && Number.isFinite(Number(period.medianHigh))
  return Boolean(period.publishable) &&
    hasMedian &&
    comparableCount >= minimum &&
    normalizedCoverage >= HYPERLOCAL_MIN_COVERAGE
}

export function summarizeComparableSales(sales, options = {}) {
  const minComparable = Number.isInteger(options.minComparable)
    ? options.minComparable
    : HYPERLOCAL_MIN_COMPARABLE[options.scopeType] ?? HYPERLOCAL_MIN_COMPARABLE.street
  const minCoverage = Number(options.minCoverage ?? HYPERLOCAL_MIN_COVERAGE)
  const bounded = []
  for (const sale of sales || []) {
    const price = Number(sale.price_eur)
    if (!Number.isFinite(price) || price <= 0) continue
    const bounds = comparablePriceBounds(sale)
    if (bounds) bounded.push(bounds)
  }
  const total = Array.isArray(sales) ? sales.length : 0
  const knownFlags = (sales || []).filter((sale) => typeof sale.not_full_market_price === "boolean").length
  const nonMarket = (sales || []).filter((sale) => sale.not_full_market_price === true).length
  const missingFlags = total - knownFlags
  const unusable = knownFlags - nonMarket - bounded.length
  const coverage = total > 0 ? Math.min(1, Math.max(0, (knownFlags - unusable) / total)) : 0
  const publishable = coverage >= minCoverage && bounded.length >= minComparable && bounded.length > 0
  return {
    registeredCount: total,
    knownFlagCount: knownFlags,
    nonMarketCount: nonMarket,
    missingFlagCount: missingFlags,
    unusableCount: unusable,
    comparableCount: bounded.length,
    uncertainVatCount: bounded.filter((bounds) => bounds.uncertainVat).length,
    coverage,
    publishable,
    smallSample: publishable && bounded.length < (minComparable >= 24 ? minComparable : HYPERLOCAL_SMALL_SAMPLE_BELOW),
    medianLow: publishable ? roundMoney(median(bounded.map((bounds) => bounds.low))) : null,
    medianHigh: publishable ? roundMoney(median(bounded.map((bounds) => bounds.high))) : null,
    rangeLow: publishable ? roundMoney(Math.min(...bounded.map((bounds) => bounds.low))) : null,
    rangeHigh: publishable ? roundMoney(Math.max(...bounded.map((bounds) => bounds.high))) : null,
    minComparable,
  }
}

function registeredMedian(sales) {
  const prices = (sales || []).map((sale) => Number(sale.price_eur)).filter((price) => Number.isFinite(price) && price > 0)
  return prices.length >= 5 ? roundMoney(median(prices)) : null
}

function summariseSplit(sales, scopeType) {
  const summary = summarizeComparableSales(sales, {
    minComparable: HYPERLOCAL_MIN_SPLIT_COMPARABLE,
    minCoverage: HYPERLOCAL_MIN_COVERAGE,
  })
  return {
    registeredCount: summary.registeredCount,
    comparableCount: summary.comparableCount,
    coverage: summary.coverage,
    publishable: summary.publishable,
    medianLow: summary.medianLow,
    medianHigh: summary.medianHigh,
  }
}

export function summarizePeriod(sales, options) {
  const asOf = isoDate(options?.asOf)
  if (!asOf) throw new Error("summarizePeriod requires asOf")
  const months = Number(options?.months)
  if (months !== 12 && months !== 36) throw new Error("Unsupported comparison period")
  const scopeType = options?.scopeType || "street"
  const windowSales = (sales || []).filter((sale) => inTrailingWindow(sale.date_of_sale, asOf, months))
  const summary = summarizeComparableSales(windowSales, { scopeType })
  const newBuild = summariseSplit(windowSales.filter((sale) => sale.is_new_dwelling === true), scopeType)
  const secondHand = summariseSplit(windowSales.filter((sale) => sale.is_new_dwelling === false), scopeType)
  const classified = newBuild.registeredCount + secondHand.registeredCount
  const shareCoverage = summary.registeredCount > 0 ? classified / summary.registeredCount : 0
  const newBuildShare = classified >= HYPERLOCAL_MIN_SHARE_CLASSIFIED && shareCoverage >= HYPERLOCAL_MIN_SHARE_COVERAGE
    ? newBuild.registeredCount / classified
    : null
  const previousWindow = (sales || []).filter((sale) =>
    isoDate(sale.date_of_sale) &&
    sale.date_of_sale > monthsBeforeDate(asOf, months * 2) &&
    sale.date_of_sale <= monthsBeforeDate(asOf, months))
  const previousCount = previousWindow.length
  const changePct = summary.registeredCount >= HYPERLOCAL_MIN_ACTIVITY_COMPARISON &&
    previousCount >= HYPERLOCAL_MIN_ACTIVITY_COMPARISON && previousCount > 0
    ? ((summary.registeredCount / previousCount) - 1) * 100
    : null
  return {
    months,
    from: nextDay(monthsBeforeDate(asOf, months)),
    through: asOf,
    ...summary,
    previousCount,
    changePct,
    newBuild,
    secondHand,
    newBuildShare,
    shareCoverage,
  }
}

export function buildAnnualRows(sales, options) {
  const asOf = isoDate(options?.asOf)
  if (!asOf) throw new Error("buildAnnualRows requires asOf")
  const scopeType = options?.scopeType || "street"
  const throughYear = Number(asOf.slice(0, 4))
  // Annual adjusted rows feed trend/comparison views and therefore use the
  // stricter analysis threshold, not the lower descriptive-median threshold.
  const minComparable = minimumAnalysisComparable(scopeType)
  const byYear = new Map()
  for (const sale of sales || []) {
    const date = isoDate(sale.date_of_sale)
    if (!date || date > asOf || date < "2010-01-01") continue
    const year = date.slice(0, 4)
    const group = byYear.get(year) || []
    group.push(sale)
    byYear.set(year, group)
  }
  return [...byYear.entries()]
    .filter(([, yearSales]) => yearSales.length > 0)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .filter(([year]) => Number(year) <= throughYear)
    .map(([year, yearSales]) => {
      const bounded = yearSales.map(comparablePriceBounds).filter(Boolean)
      const knownFlags = yearSales.filter((sale) => typeof sale.not_full_market_price === "boolean").length
      const nonMarket = yearSales.filter((sale) => sale.not_full_market_price === true).length
      const usable = bounded.length
      const coverage = yearSales.length > 0 ? (usable + nonMarket) / yearSales.length : 0
      const publishAdjusted = usable >= minComparable && coverage >= HYPERLOCAL_MIN_COVERAGE && usable > 0
      return {
        period: year,
        sales: yearSales.length,
        registered: registeredMedian(yearSales),
        comparable: usable,
        coverage: Math.min(1, Math.max(0, coverage)),
        low: publishAdjusted ? roundMoney(median(bounded.map((bounds) => bounds.low))) : null,
        high: publishAdjusted ? roundMoney(median(bounded.map((bounds) => bounds.high))) : null,
      }
    })
    .filter((row) => Number.isFinite(row.sales) && row.sales >= 1)
}

export function buildRepeatSalePairTokens(sales, options = {}) {
  const asOf = isoDate(options.asOf)
  if (!asOf) throw new Error("buildRepeatSalePairTokens requires asOf")
  const since = monthsBeforeDate(asOf, 120)
  const byProperty = new Map()
  for (const sale of sales || []) {
    if (!sale.property_key || !isoDate(sale.date_of_sale)) continue
    const group = byProperty.get(sale.property_key) || []
    group.push(sale)
    byProperty.set(sale.property_key, group)
  }
  const tokens = []
  for (const group of byProperty.values()) {
    if (group.length < 2) continue
    group.sort((a, b) => a.date_of_sale.localeCompare(b.date_of_sale) || String(a.id || "").localeCompare(String(b.id || "")))
    for (let index = 1; index < group.length; index += 1) {
      const earlier = group[index - 1]
      const later = group[index]
      if (later.date_of_sale <= since || later.date_of_sale > asOf) continue
      const start = comparablePriceBounds(earlier)
      const end = comparablePriceBounds(later)
      if (!start || !end) continue
      const days = (Date.parse(later.date_of_sale + "T12:00:00Z") - Date.parse(earlier.date_of_sale + "T12:00:00Z")) / 86_400_000
      // Require a full year between sales: shorter flips and refurbishments
      // annualise too aggressively and are rarely comparable transactions.
      if (!Number.isFinite(days) || days < 365) continue
      const startMid = (start.low + start.high) / 2
      const endMid = (end.low + end.high) / 2
      if (!(startMid > 0) || !(endMid > 0)) continue
      const changePct = (endMid / startMid - 1) * 100
      const annualisedPct = (Math.pow(endMid / startMid, 365.25 / days) - 1) * 100
      if (!Number.isFinite(changePct) || !Number.isFinite(annualisedPct)) continue
      tokens.push([earlier.date_of_sale, later.date_of_sale, Math.round(annualisedPct * 1000) / 1000, Math.round(changePct * 1000) / 1000, String(later.property_key)])
    }
  }
  return tokens
}

export function summarizeRepeatSalePairTokens(tokens, options = {}) {
  const asOf = isoDate(options.asOf)
  if (!asOf) throw new Error("summarizeRepeatSalePairTokens requires asOf")
  const since = monthsBeforeDate(asOf, 120)
  const seen = new Set()
  const pairs = []
  for (const token of tokens || []) {
    if (!Array.isArray(token) || token.length < 4) continue
    const [earlier, later, annualisedPct, changePct, propertyKey] = token
    if (!isoDate(earlier) || !isoDate(later) || later <= since || later > asOf || earlier >= later) continue
    if (!Number.isFinite(Number(annualisedPct)) || !Number.isFinite(Number(changePct))) continue
    const key = `${earlier}|${later}|${typeof propertyKey === "string" ? propertyKey : ""}`
    if (seen.has(key)) continue
    seen.add(key)
    pairs.push({ annualisedPct: Number(annualisedPct), changePct: Number(changePct) })
  }
  const publishable = pairs.length >= HYPERLOCAL_MIN_REPEAT_PAIRS
  return {
    pairs: pairs.length,
    publishable,
    medianChangePct: publishable ? median(pairs.map((pair) => pair.changePct)) : null,
    medianAnnualisedPct: publishable ? median(pairs.map((pair) => pair.annualisedPct)) : null,
    yearsConsidered: 10,
  }
}

export function summarizeRepeatSales(sales, options = {}) {
  return summarizeRepeatSalePairTokens(buildRepeatSalePairTokens(sales, options), options)
}

export function buildHyperlocalProfilePayload(sales, options) {
  const asOf = isoDate(options?.asOf)
  if (!asOf) throw new Error("buildHyperlocalProfilePayload requires asOf")
  const scopeType = options.scopeType
  return {
    version: 1,
    basisVersion: HYPERLOCAL_BASIS_VERSION,
    asOf,
    scopeType,
    period12: summarizePeriod(sales, { asOf, months: 12, scopeType }),
    period36: summarizePeriod(sales, { asOf, months: 36, scopeType }),
    annual: buildAnnualRows(sales, { asOf, scopeType }),
    repeatSale: summarizeRepeatSales(sales, { asOf }),
  }
}
