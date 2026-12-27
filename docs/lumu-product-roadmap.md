# Lumu product roadmap

## Goal

Help shoppers find the right product at a trustworthy, comparable price, then make it easy to monitor or revisit that decision. Build on existing functionality and close verified gaps instead of duplicating features.

## Delivery order

### 1. Make search easier to steer

- Done: make autocomplete keyboard and screen-reader accessible; cancel obsolete suggestion requests.
- Done: visually distinguish strong model matches from similar alternatives when the result set includes match scores.
- Done: show a changed, normalized query as an editable chip; loading it into the search box does not silently submit a new search.
- Next: improve SKU/model-code, typo correction, synonyms, and product-URL search; preserve the current query and filters when users adjust criteria or return from a result.
- Keep no-results recovery and ambiguity prompts clear, localized, and easy to act on.

**Exit checks:** exact-model queries keep the requested model and variant together; alternative labels never imply an exact match; keyboard operation works on desktop and mobile; changing a query cannot show stale suggestions or results.

### 2. Make each offer easier to trust and compare

- Verify the total-price breakdown and clearly mark unknown shipping, tax, or fees.
- Put price freshness, source, confidence, and market/currency where shoppers can compare offers.
- Keep historic prices market-specific; flag suspicious discounts and stale or weak evidence without presenting them as verified deals.
- Separate bundles from single items and clarify seller, condition, warranty, and return information where the source provides it.
- Keep merchant links and report-incorrect-price flows easy to find.

**Exit checks:** price comparisons only compare the same market and currency; unknown costs stay unknown; each freshness or confidence claim has source evidence; bundles and variants are visibly distinct.

### 3. Turn useful searches into repeat value

- Improve budget-aware alternatives and recovery from weak/no-result searches.
- Make saved products, lists, and repeat searches easy to find and maintain.
- Close the feedback loop for incorrect prices and missing stores/products.
- Explain the ongoing value of an account at the moment it helps: saved items, alerts, and search continuity.

**Exit checks:** shoppers can recover from zero results, revisit a saved decision, and report a bad offer without losing their search.

### 4. Grow coverage and acquisition

- Validate US-market results and MX–US comparisons without mixing currencies or inventory markets.
- Evaluate a browser extension only after the core search flow shows repeat use.
- Validate GA4 events, configure Microsoft Clarity, and verify Google Search Console ownership/indexing.

**Exit checks:** US and MX journeys pass independently; analytics respects consent; search and affiliate events are measurable without exposing personal query data unnecessarily.

### 5. Release readiness

- Resolve validated security findings and apply the new Supabase isolation migration before launch.
- Run desktop/mobile accessibility, functional, performance, and production-like smoke checks.
- Verify the protected Vercel preview, then promote to production only after preview acceptance.
- Stripe pricing and checkout remain deferred for separate review.

**Exit checks:** security findings are triaged, critical user flows pass, analytics and domain configuration are verified, and rollback is available.

## Success measures

- Search success: exact-model relevance, reformulation rate, and zero-result recovery.
- Offer trust: price-report rate, freshness/source coverage, and same-market comparison coverage.
- Useful outcomes: merchant click-through, saved-search/list reuse, and alert engagement.
- Release quality: mobile task completion, accessibility failures, and production error rate.

## Current checkpoint

Search UX improvements are in progress. Autocomplete accessibility and stale-request cancellation are implemented. Strong model matches and alternatives are separated when match-score evidence is available. A changed normalized query is exposed as an editable chip, and the entire local UI suite now passes 36/36 across desktop, mobile, and tablet. The security review found and fixed unsafe rendering of provider data, query-string admin credentials, uncurated writes to shared RAG memory, and missing explicit isolation on internal Supabase tables. The backend/security suite passes 67/67, including the migration permission regression test.

The security scan was source-only and ran without independent reviewers; its coverage is therefore partial. The new migration has not been applied to a live Supabase project, and production grants/policies still need verification. Microsoft Clarity, GA4 property/event data, Google Search Console ownership/indexing, and protected Vercel preview behavior still need account-backed checks. Broader query types, performance review, real US checkout and result validation, and production release checks remain open. Do not publish to production until the migration is applied and preview checks pass. Stripe pricing and checkout remain deferred for separate review.
