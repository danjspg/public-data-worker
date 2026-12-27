# OpenList Product & Growth Intelligence - first evidence-backed report (27 December 2026)

**Status:** First report delivered by the Product and Growth Intelligence agent role. Read-only analysis; no product feature has been implemented or approved by this report.

**Evidence boundary:** Figures are taken from committed OpenList release/evidence records dated 22-27 December 2026. Live Search Console and Cloudflare Analytics Engine credentials are not configured in this public repository, so live traffic is explicitly unavailable rather than assumed. Aggregate B2C/product metrics only; no customer data.

**Strategic stance:** OpenList shipped a large, coherent expansion in a very short window (Planning detail/Site Intelligence, zoning explorer, hyperlocal Sold Prices, Local Lens, comparisons, alert coverage tiers, product discoverability/navigation). The next best move is not another wave of features. It is to measure what changed, strengthen the two proven demand pillars, complete the already-built content capability only with owner approval, and make coverage expectations truthful. Simplification and consolidation outrank feature proliferation this week.

---

## 1. Measure and consolidate the December surface expansion before adding more features

1. **Problem or opportunity:** Six significant surfaces shipped within roughly two days (Planning detail/Site Intelligence, zoning explorer, hyperlocal Sold Prices/Local Lens/comparisons, alert coverage transparency, product discoverability cross-links). Adoption evidence does not yet exist for the new entry points, so adding more surfaces risks spreading traffic, maintenance and cost across unproven journeys.
2. **Supporting evidence:** 26 December releases added Local Lens, 352 curated comparison pages, zoning explorer (86,686 GZT + 295,841 RZLT features), 114,245 enriched 2024+ Site Intelligence rows, and homepage/footer/cross-product links. Product discoverability added new analytics events (`local_lens_entry`, `zoning_entry`, `comparison_entry`, `research_cross_link`, `alert_cta_click`) with 23/23 live checks passed, but post-launch adoption measurement is not yet in the evidence snapshot (`docs/releases/2026-12-26-product-discoverability.md`; `docs/handoff/CURRENT.md`).
3. **Proposed solution:** Run a bounded 14-day read-only adoption/engagement review using the existing Analytics Engine events and Search Console, reported in the weekly product review. Decide for each new surface whether to promote further, keep as is, simplify, merge, or remove entry points. Do not build new Pro packaging or new feature areas until this baseline exists.
4. **Expected customer value:** Fewer competing calls to action; stronger paths to the tools users actually use; less clutter on Planning and Sold Prices.
5. **Potential traffic or revenue impact:** Indirect but high leverage: protects crawl/render budget and focuses Pro/alert conversion attention on measured journeys. No traffic or revenue number is claimed without live data.
6. **Implementation complexity:** Low for measurement; low-medium for consolidation once evidence exists.
7. **Ongoing operating cost:** Negligible incremental cost if existing Analytics Engine events and GSC/pipeline reports are reused; no new collectors or paid services.
8. **Dependencies and risks:** Needs read-only access to existing analytics/GSC reports; attribution is event-based (no distinct visitor identity on the Cloudflare dataset); avoid changing canonical/indexable structures before the 14-day baseline.
9. **Recommended priority:** P1.
10. **Confidence:** 0.70 (high confidence that consolidation discipline is warranted; adoption outcomes are a hypothesis to validate).

---

## 2. Capture confirmed street and estate Sold Prices demand on existing pages

1. **Problem or opportunity:** Street/estate search intent is the clearest measured Sold Prices demand signal and maps directly to existing pages, yet only a small share of hyperlocal profiles are currently publishable at 12 months and curated comparisons are limited to 352. Users searching an estate/street need a trustworthy local page and a clear comparison path, not mass-generated thin pages.
2. **Supporting evidence:** GSC baseline for 26 November-23 December 2026: street/estate intent 160 clicks / 8,149 impressions across 28 days; local-prices 17 clicks / 3,711 impressions; 101 qualifying query opportunities (28d), 5,000 returned query-page pairs. Scale already built: 24,492 hyperlocal profiles (14,734 street, 9,098 estate), 7,948 reliable centres, 59,863 precomputed neighbours, 1,435 publishable at 12 months and 5,982 at 36 months (`docs/evidence/hyperlocal-sold-prices/gsc-baseline-2026-12-26.json`; `docs/releases/2026-12-26-hyperlocal-sold-prices-intelligence.md`).
3. **Proposed solution:** Improve internal links and discovery from existing town/street/estate and sale pages into Nearby sold prices and prefilled comparisons for the highest-evidence street/estate queries; review why only a small share of street/estate profiles meet 12-month publication thresholds; keep canonical town/suburb pages for local-price queries and preserve the existing no-mass-generation guardrails.
4. **Expected customer value:** Faster answers to "what sold near this street/estate" and better confidence in local price context without thin or misleading pages.
5. **Potential traffic or revenue impact:** Directional upside on the existing organic demand already visible (160 street/estate clicks / 8,149 impressions over 28 days). No growth forecast is claimed.
6. **Implementation complexity:** Medium (data thresholds, internal linking, page-quality checks, regression/SEO validation).
7. **Ongoing operating cost:** Low if computed from existing precomputed hyperlocal read models and compact profiles; avoid per-request full-corpus aggregation or new paid APIs.
8. **Dependencies and risks:** Data-accuracy and small-sample labelling risks; avoid indexing thin pages; stable sitemap membership and lastmod truthfulness; no new geocoding/valuation providers.
9. **Recommended priority:** P1.
10. **Confidence:** 0.85 (directly observed intent and existing capability; conversion uplift hypothesis still requires measurement).

---

## 3. Complete planning content enrichment allowance verification and a bounded rollout decision

1. **Problem or opportunity:** A validated enrichment pipeline and 496 high-quality published pilot records exist, but scheduled generation is intentionally disabled pending owner verification of the OpenAI included allowance and an Admin usage credential. Leaving this half-done gives up a ready improvement to title/description clarity and search snippets across a large 2026 corpus.
2. **Supporting evidence:** Pilot revalidation: 496 published (99.2%), 4 safe source-review fallbacks (0.8%), 280,640 tokens for 500 applications (~561 tokens/application); remaining 2026 corpus ~37,500 applications; daily content cap 1.5M tokens; scheduled generation fails closed without `OPENAI_USAGE_ADMIN_KEY` and owner attestation (`docs/planning-content-enrichment.md`).
3. **Proposed solution:** Owner verifies actual dashboard allowance and provides the short-expiry usage credential. If verified, enable the already-bounded 2,000/day priority queue (new/recent 2026 first) under the existing hash-gated publication and quality fallbacks; otherwise keep generation disabled and treat the 496 published records as the safe deliverable. Do not expand to earlier years.
4. **Expected customer value:** Clearer, structured planning titles/descriptions on council records that are currently terse or truncated, with original descriptions preserved and stale generated text hidden on source change.
5. **Potential traffic or revenue impact:** Likely better search snippet relevance and on-page comprehension across affected planning pages; no traffic claim without measurement.
6. **Implementation complexity:** Low if only enabling the existing guarded workflow; medium if additional QA/reporting is requested.
7. **Ongoing operating cost:** Provider-token cost is non-trivial but bounded by the existing 1.5M/day content stop and 2.0M organisation stop; actual cost cannot be stated until allowance/pricing is verified. Requires owner spend/allowance approval.
8. **Dependencies and risks:** Owner allowance verification and `OPENAI_USAGE_ADMIN_KEY`; provider data-processing/privacy review (original descriptions may contain personal information); generated-content accuracy controls and hash gate must remain untouched; legal review remains open.
9. **Recommended priority:** P1 (owner decision).
10. **Confidence:** 0.80 (pilot quality and bounded controls are measured; business value depends on allowance and traffic validation).

---

## 4. Make planning alert coverage tiers and timing expectations consistent at decision points

1. **Problem or opportunity:** OpenList now communicates three alert coverage tiers across 31 authorities, but six authorities remain Limited and national-only monitoring can lag weeks. If that caveat is buried or inconsistent at subscription/confirmation moments, users may over-trust an alert and lose confidence when a local decision appears elsewhere first.
2. **Supporting evidence:** 25 Enhanced authorities and 6 Limited authorities (Cork County, Dublin City, Fingal, South Dublin, DLR, Wexford); product copy states coverage/timing vary by council and national-only monitoring can lag weeks (`docs/releases/2026-12-26-planning-alert-coverage-tiers.md`). The product discoverability release updated alert copy and coverage links, but consistency across all alert/email/subscription surfaces is not proven in this snapshot.
3. **Proposed solution:** Audit every alert entry point (hub, coverage page, signup, confirmation email, alert email footer) for consistent tier/timing wording and a clear official-register verification link; measure `alert_cta_click` and subscription funnel from existing events. Prioritise clarity over adding new alert types.
4. **Expected customer value:** Users know what they will and will not be alerted about, reducing missed-deadline surprise and support burden; more trust in alert signup.
5. **Potential traffic or revenue impact:** Retention/trust benefit for alerts (a likely Pro surface); no revenue number claimed until funnel evidence exists.
6. **Implementation complexity:** Low (copy/UI/link consistency and existing analytics).
7. **Ongoing operating cost:** Negligible; no additional polling or monitoring load.
8. **Dependencies and risks:** Coverage tiers must remain truthful and must not imply legal advice or guaranteed notification; do not silently rewrite/reactivate existing subscriptions; any material alert-policy change needs owner approval.
9. **Recommended priority:** P2.
10. **Confidence:** 0.75 (coverage limitation is documented; funnel benefit is a hypothesis requiring measurement).

---

## 5. Optimise the national zoning overview payload before expanding zoning discovery

1. **Problem or opportunity:** The zoning explorer is live with large national datasets and cross-product links, but the national overview payload/query cost was explicitly deferred as a P2 follow-up. Expanding promotion before profiling the overview risks slower mobile/map interactions and unnecessary Worker/database/cache cost.
2. **Supporting evidence:** Published zoning baseline: 86,686 GZT features (229 overview rows), 295,841 RZLT features (31 overview rows), 3,367 summaries, zero invalid sampled geometries; explicit follow-up "National zoning overview payload optimisation" in `docs/handoff/product-discoverability-followups-2026-12-26.md`; zoning released 26 December (`docs/handoff/CURRENT.md`).
3. **Proposed solution:** Profile `/zoning` overview query/payload/cache behaviour read-only and measure cost/latency on desktop and mobile; optimise precomputation/delivery while preserving map correctness, attribution, caching and published datasets. Only after measuring should zoning links be expanded further.
4. **Expected customer value:** Faster, more reliable zoning map on mobile and slower connections; clearer local planning context when linked from Planning/Local Lens.
5. **Potential traffic or revenue impact:** Performance/retention and crawl-efficiency benefit; reduced infrastructure cost is the primary measurable impact rather than new traffic.
6. **Implementation complexity:** Medium (geospatial precompute/delivery and regression validation).
7. **Ongoing operating cost:** Expected reduction in overview delivery/cache load; must be measured before/after.
8. **Dependencies and risks:** Must not alter legal/attribution wording, zone attribution, map interactions or published data; requires read-only profiling first and separate release; no schema/backfill bundled.
9. **Recommended priority:** P2.
10. **Confidence:** 0.70 (scale and deferred follow-up are documented; optimisation size requires profiling).

---

## Assumptions requiring validation

- Live Search Console and Cloudflare Analytics Engine traffic/engagement data should replace the dated static evidence snapshot once read-only credentials are made available to the weekly agent.
- The street/estate demand signal is aggregate query-page data; it does not prove conversion or that more indexable pages are warranted. Measure before expanding.
- Planning content enrichment business value depends on the owner's actual OpenAI allowance and spend position.
- Alert funnel/retention impact of consistent coverage wording requires event data after any copy change.
- Zoning overview payload optimisation should be validated on production-like mobile timings and cost metrics before claiming savings.

## Prioritised backlog

1. `prod-2026-12-27-01` Measure and consolidate December surface expansion (P1, confidence 0.70).
2. `prod-2026-12-27-02` Capture street/estate Sold Prices demand on existing pages (P1, confidence 0.85).
3. `prod-2026-12-27-03` Planning content enrichment allowance decision (P1, owner decision, confidence 0.80).
4. `prod-2026-12-27-04` Alert coverage/timing consistency audit (P2, confidence 0.75).
5. `prod-2026-12-27-05` Zoning overview payload optimisation (P2, confidence 0.70).

See `agents/product/backlog.json` for the machine-readable backlog and `agents/product/evidence/latest.json` for the evidence snapshot.
