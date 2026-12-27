# Runbook - Cloudflare rate limiting including Error 1015

## Source of truth

- Zone burst rule reference: `OpenList public route burst` (expensive public data APIs, 60 requests/10s per `cf.colo.id + ip.src`, block 10s) as recorded in private OpenList `cloudflare/production-rate-limit.json`.
- Worker bindings use distinct prefixes for page/detail/API/background counters in existing binding namespaces.
- Existing OpenList collector `scripts/report-cloudflare-rate-limits.mjs` remains authoritative for full-window rate-limit reporting.
- In this public repository, Cloudflare metrics require optional `CLOUDFLARE_OPS_READ_TOKEN`. Without it, rate-limiting metrics are **unavailable**, never zero.

## Detection

- Public probe receiving HTTP 429/403/503 with Cloudflare Error 1015 body is classified `rate_limited_1015` (not a generic outage).
- One occurrence is transient/amber; sustained (2 consecutive checks) opens an incident. Severity P1 for required customer journeys; P2 for secondary surfaces.
- Do not generate volume traffic to test rate limiting. Use recorded evidence/rays and existing collector; bounded single probes only.

## Investigation

1. Check whether the monitor itself is challenged (`cf-mitigated: challenge` / challenge HTML) - that is `edge_challenge` and reported as probe unavailable, not customer outage.
2. If a real 1015 is confirmed, identify affected route families and suspected legitimate user share using existing read-only collector with scoped token.
3. Do not weaken rate limits or bot protection without owner approval and drift check; implement fix-forward through the authorised Cloudflare release process.
4. Verify after change with read-only collector and controlled smoke from trusted network; never run production load tests.
