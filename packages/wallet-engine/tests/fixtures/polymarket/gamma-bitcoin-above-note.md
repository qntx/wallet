Recorded 2026-12-30T01:51:26Z by one read-only, unauthenticated GET each against the public
Gamma API; no credentials, cookies or wallet data. Pretty-printed with `vp fmt`; SHA-256 hashes
below are for the raw captured bodies.

- `gamma-event-bitcoin-above.json`
  URL: https://gamma-api.polymarket.com/events/slug/bitcoin-above-on-december-29-2026-8pm-et
  SHA-256: b2a4267ff4010b84f77063b9d45327e51cdb43c8db81fc7a116e65fadf8fce8c
- `gamma-market-bitcoin-above-50000.json`
  URL: https://gamma-api.polymarket.com/markets/slug/bitcoin-above-50000-on-december-29-2026-8pm-et
  SHA-256: 23d1bc427c1f387c9c32e7b02e84999870365d396e4ea571a249dcb82865197c

The event is resolved (all 20 children closed) and multi-market. The market has a nonblank
description and resolutionSource, and the same condition id and ordered outcomes/clobTokenIds
appear in both documents. Missing field: `category` is null on the event, the market and the
embedded membership in both documents — the live Gamma API no longer populates `category` on
multi-market events or their markets (checked active, closed, archived and series pages plus the
top-volume markets at capture time; the field survives only on single-market events from
2021–2022). This is the closest available pair; because category is absent, tests using this
fixture expect `terms` to be omitted rather than edited-in.
