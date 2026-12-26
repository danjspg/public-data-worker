# Hyperlocal Sold Prices profiles

Status: implemented on `feat/hyperlocal-sold-prices` (26 December 2026) for
independent review before merge. This pipeline writes compact, non-personal
read models used by OpenList's Nearby sold prices, Local Lens and street/estate
comparison tools. It does not replace the existing PPR ingestion, planning,
alert or change-event pipelines.

## Published Supabase read models

The additive schema and bounded service-role RPCs are documented in OpenList
migration `20261226103636_ppr_hyperlocal_intelligence` (plus
`20261226104745_ppr_hyperlocal_sample_container`). All five tables have RLS
enabled and no `anon`/`authenticated` grants or policies.

| Table | Purpose | Refresh |
|---|---|---|
| `ppr_hyperlocal_profiles` | One compact JSONB profile per eligible street/estate market and audited town/locality scope (12/36-month cohorts, annual history, repeat-sale growth, build mix, private basis flags). No addresses, Eircodes, sale IDs or coordinates. | Weekly incremental; monthly full |
| `ppr_hyperlocal_neighbors` | Up to 8 nearest reliable market centres within 4 km, precomputed to avoid runtime spatial work. | Affected scopes weekly; full monthly |
| `ppr_hyperlocal_profile_samples` | Private compact 72-month sample tokens and repeat-pair tokens for incremental town/locality recomputation. No raw rows. | Affected town scopes weekly; full monthly |
| `ppr_hyperlocal_comparison_snapshots` | Curated town comparison slugs containing 2–3 publishable market references for one consistent period. | Affected town roots weekly; full monthly |
| `ppr_hyperlocal_sync_state` | Publication cursor (`latest_sale_date`) and aggregate run statistics. | Successful runs only |

Shared pure statistical functions live in `src/hyperlocal/market-metrics.mjs`,
which is byte-identical to OpenList `lib/ppr-hyperlocal-metrics.mjs` (SHA-256
pinned by both test suites). Thresholds and exclusion rules are documented in
that module and in OpenList's release draft.

## Workflows

- `.github/workflows/hyperlocal-profiles-refresh.yml`: manual `workflow_dispatch`
  with `incremental`, `full` (optionally bounded by `counties`) or read-only
  `audit`; weekly incremental at Thursday 06:22 UTC after Wednesday PPR
  publication; monthly full rebuild on the 1st at 04:15 UTC. The first
  incremental run after a missing/stale state, a large delta, missing
  classification or an older amendment falls back to a full rebuild.
- `.github/workflows/hyperlocal-profiles-validation.yml`: manual and monthly
  (1st at 05:00 UTC) read-only validation of profile invariants, threshold
  leakage, neighbour/comparison references, sync-state freshness and
  representative urban/suburban/rural/apartment/new-build cohorts.

Both workflows use standard free GitHub-hosted `ubuntu-latest` runners and the
existing repository secrets `NEXT_PUBLIC_SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` only in the job step that needs them. Logs contain
aggregate counts and market labels only, never credentials, addresses,
Eircodes or sale IDs. No artifacts, paid runners, external APIs or Neon schema
changes are used.

## Full and incremental mechanics

- **Full build:** pages eligible sitemap street/estate markets, then membership
  rows by `sale_id` keyset; computes street/estate profiles in memory. Audited
  town/locality scopes (`market-scopes.json`, 489 scopes) and reconciled
  nested estates use a per-county scan of `ppr_sales` ordered by the
  `(county, date_of_sale)` index with a date-remainder `id` keyset so large
  dates cannot be skipped. Profiles/samples are written per county to bound
  memory, then rows not regenerated in the run are pruned. Reliable market
  centres (≥3 sale coordinates or independently reviewed geography) feed
  neighbour rows. Curated comparisons are built for towns with at least two
  substantive markets.
- **Incremental build:** reads `ppr_hyperlocal_sync_state`, fetches sales in
  `ppr_sales` with a two-day overlap since the last successful publication,
  recomputes affected street/estate profiles and updates affected town scopes
  from stored sample/repeat tokens. If any changed sale is older than the
  72-month town sample window or classification is incomplete, it waits or
  falls back to a full rebuild rather than publishing partial statistics.
- **Safety:** no log fields contain raw addresses, sale IDs or identifiers.
  Writes use `ON CONFLICT` merge-duplicates updates, and sync state advances
  only after all writes finish.

## Offline tests

`npm test` includes
`tests/hyperlocal-sold-prices-profiles.test.mjs`, covering shared module byte
identity, VAT restoration, exclusion of non-market/missing-flag sales,
threshold suppression, repeat-sale conservative pairing, invalid payload
rejection and neighbour filtering.
