# Property Boundaries archive evidence — 27 December 2026

Isolated offline builds on throwaway GitHub-hosted runners; no production writes and no cadastral geometry in Supabase or Neon.

- **Cork pilot:** 330,090 / 330,090 features (freehold 314,663; leasehold 15,427); 0 excluded, 0 repaired, 0 quarantined; archive 151,254,098 bytes; workflow 5m15s. See `pilot-manifest.json`, `pilot-reconciliation.json`.
- **National:** 3,217,764 / 3,217,764 features (freehold 3,086,691; leasehold 131,073); 0 excluded, 0 repaired, 0 quarantined; archive **1,348,144,028 bytes** (1.255 GiB), SHA-256 `ad64b2f2fbe0dc2fdf586e4421b68022c24fd2d83eebb0e02f9b1f9170b9f5a8`; workflow 19m44s. See `manifest.json`, `reconciliation.json`.
- **Myrtleville 25/4466:** containing freehold SP_ID `6129859`; intersecting freehold SP_IDs `2201608, 2201690, 2286817, 5937519, 6129840, 6129844, 6129859`; no leasehold intersections; baseline matched the 1 July 2026 publication.
- **Refresh check (`refresh-check.json`):** source fingerprint `eecf94270d1ee4414d8a0eba0c9f3b5f1b0d17119b21d9230d4664ec7e9a229c` matched the built manifest (`changed:false`, `source-unchanged`); source age 179 days; Myrtleville baseline true. January 2027 publication was not yet available; weekly refresh check will detect it and rebuild automatically.
- **Tests:** worker suite 318/318 pass; syntax check 181 files OK; OpenList offline suite 1,721 tests / 1,719 pass / 2 skipped / 0 fail; OpenList typecheck and production build pass with zero Supabase reads.
- **Preview verification and screenshots:** recorded in OpenList `docs/evidence/property-boundaries-2026-12-27/` (same date) covering desktop WebKit across all four provinces, iPhone Safari profile, overlay/toggle checks, existing `/zoning` off-by-default control and R2-equivalent read measurements.
