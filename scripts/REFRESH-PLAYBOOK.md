# Data refresh playbook

The canonical sequence for refreshing this dashboard's underlying data
(BLS unemployment, Census ACS, FBI CDE, etc.) and keeping every
downstream narrative in lockstep with it.

Designed to prevent the bug class that produced these incidents:

1. **property_crime_rate** `rankHistoryNarrative.summary` claimed `#36`
   while STATE_DATA computed `#40`, a "narrative-sync" pass refreshed
   `potentialDrivers` but missed the adjacent summary field.
2. **unemployment_rate** four QOTD answers cited `2.9% / #7 / +17.5% /
   "vs California at 5.3%"` based on 2024 BLS values; the data had been
   restated to `2.77%` and then 2025 was added, but the QOTD answers
   weren't touched.

3. **labor_productivity** the June 2026 BLS restatement moved Hawaiʻi's
   2022/2023 ranks, and the refresh commit corrected
   `rankHistoryNarrative.summary` but missed the `explore[]` bullet in
   the same object, which kept the pre-restatement `#34 → #48`. Gate 2
   could not see it: rank checks ran on `.summary` only. The summary and
   the bullet disagreed by five ranks for eleven weeks with `validate`
   green. Fixed 2026-08-29 by extending the rank check to `explore[]`.

All three were silent until a human read them by eye. The playbook
closes that loop by making `npm run validate` block any commit that
introduces drift between narrative claims and the underlying data.

**The recurring shape: a refresh corrects the field the gate checks and
leaves its neighbour stale.** After any refresh that changes a rank,
re-read every field of that metric's `rankHistoryNarrative`, not just
the one the audit named.

## After every data refresh

```bash
# 1. Refresh the data (whatever fetcher / recompute step applies)
npm run recompute        # or the per-metric fetcher
                          # or hand-edits to data.js / state-data.js

# 2. Regenerate QOTD answers from the new data
npm run sync-qotd        # writes new js/questions.js + q/{id}/index.html

# 3. Validate everything
npm run validate         # runs all eleven gates; fails fast on drift

# 4. Commit
git add ...
git commit -m "data: ..."
git push

# 5. Once the deploy is live, tell Bing and the other IndexNow engines
npm run indexnow
```

If step 2 reports a **truth flip** (a V6 "gone up / gone down" question's
direction changed because the latest year advanced; a rank claim such as
"only one other state" no longer holds; or a V1/V2/V7 comparison crossed
over, as q061's Hawaiʻi-vs-California roads did in November 2026; that
question now compares Texas, 20+ ranks away per the V7 rule):

- Either revert to the prior data
- Or update the claim wording to match the new direction + flip the
  `correct` field in `js/questions.js`
- Or retire the question

The sync script refuses to write changes when this happens, the bank's
truth values cannot ship a silent flip.

## The eleven gates in `npm run validate`

| # | Gate | What it catches |
|---|------|-----------------|
| 1 | `validate-data.js` | Data structure: shape, coverage, parity, freshness, source allowlist. |
| 2 | `audit-narrative-numbers.js --gate --gate-new` | Quantitative claims in any narrative field that disagree with the computed value. Patterns: rank, latest-year HI value, vs-median, vs-state, V4/V5 ranked value, V6 from-to, plus the `--gate-new` shapes (county value, county superlative, rank window, 50-state quantifier) which became blocking on 2026-08-09. A rank-window claim may name its own exception (`"…since 2004 except 2020"`) and still pass. Rank claims are checked in `rankHistoryNarrative.explore[]` as well as `.summary`, restricted there to sentences naming Hawaiʻi and no other state. Benchmark and caution texts (2026-11-02) are checked for their entry's own `state`: rank windows, since-YYYY bands, from-to values, thresholds, percent changes, tier vs median, superlatives and quarter claims, skipping any sentence that mentions Hawaiʻi or another state. Ranks must match exactly; the only give is a genuine tie block (any rank in it is valid) and a parser-inferred band edge such as "near last". |
| 3 | `sync-qotd-answers.js --check` | QOTD answer drift. Re-renders each canonical-shape answer and exits 1 if any would change. |
| 4 | `audit-internal.py --gate` | 10-phase site audit (data self-consistency, stub pages, OTC posts, QOTD claims, JSON-LD, sitemap, editorial style). P0+P1 findings fail; P2 informational. |
| 5 | `update-metric-counts.js --check` | Hardcoded "N metrics" counts in HTML/tests/docs must match `Object.keys(DASHBOARD_DATA).length`; "X of N county" must match `Object.keys(COUNTY_DATA).length`. |
| 6 | `generate-fyc-pages.js --check` | The 7 Change Summary HTMLs must byte-match the single-source generator. Hand-edits fail until `npm run generate-fyc` runs. |
| 7 | `sync-otc-meta.js --check` | Each Off the Charts post's `<meta name="description">` must match the post's og:description, twitter:description, and JSON-LD description fields. |
| 8 | `audit-otc-numbers.js --gate` | Each number an Off the Charts post **body** states (declared in `off-the-charts/facts.json`) still matches live data, as a standalone number (no substring passes). Tie-aware; persistence-table counts via `yearsMeeting`/`statesMeeting`. Catches the drift gate 2 can't see, since it scans data.js/questions.js, not post prose. After a refresh moves a tracked number, update the post + run `npm run sync-otc-meta`. |
| 9 | `generate-qotd-redirects.js --check` | Each `q/{id}/index.html` must byte-match what the generator would write from `js/questions.js`; every question must have a share card; and each card must have been drawn from the current claim, via the SHA-256 recorded in `assets/og/q/claims.json`. Catches a hand-edited **claim**: gate 3 only owns the answers, so it reports "no changes needed" while the page and the card keep serving superseded wording. Fix pages with `node scripts/generate-qotd-redirects.js`, cards with `python3 scripts/generate-og-pages.py` (no `--slug`, which skips QOTD). |
| 10 | `generate-llms-txt.py --check` | The two generated sections of `llms.txt` (every metric's latest Hawaiʻi value, year, 50-state rank and links; every Off the Charts post with its dek) must match what the generator writes. Values come from the same functions that build the `/c/` pages, so llms.txt can't disagree with them. `refresh-data.yml` regenerates it; after a manual refresh or a new post run `npm run llms`. |
| 11 | `generate-data-json.py --check` | The `json/` metric summaries (`catalog.json` + one file per metric: latest Hawaiʻi value, rank, median, series, 50-state ranking, county values) must match what the generator writes, and each catalog entry's value, year and rank must match the committed `/c/` page title, and every row of the page's states table must match the JSON ranking. `refresh-data.yml` regenerates it; after a manual refresh run `npm run data-json`. |

All eleven always run, so every problem surfaces in a single report.

## When NOT to run sync-qotd

Custom-phrased answers (about 18 of 55 questions), the ones with
descriptive wording like _"3.5% of Hawaiʻi residents lacked health
insurance"_, are detected via a canonical regex per variant and **left
alone** by sync. Their drift risk is covered by the audit gate instead.

If you want to add a question whose answer should NOT auto-regenerate
(eg. a bespoke comparator that explains both states' values), simply
phrase it outside the canonical template; the script will skip it and
the audit will gate it.

## Diagnostic commands

```bash
npm run audit-narratives           # full report (no exit code), human-readable
npm run audit-narratives -- --verbose   # include OK + skipped breakdown
npm run sync-qotd:check            # dry-run, exit 1 on drift
npm run sync-qotd -- --verbose     # write mode, log custom + skipped
```

## What the gates do NOT cover

- External citations in `potentialDrivers` ("UHERO found $41.83 per
  hour to afford rent"). External numbers don't drift with our data;
  they drift on their own timeline. Periodic editorial review.
- Scale-denominator claims in `whyItMatters` ("about 660,000 people in
  the labor force"). These reference `metric.scale.denominatorRounded`.
  Worth wiring into the audit script if a denominator drift incident
  ever lands.
- Qualitative comparators ("near the median", "roughly matching").
  Inherent to prose; not automatable.

If a new drift class emerges, extend `audit-narrative-numbers.js` with
the pattern + a verifier function, then re-run `npm run validate` to
confirm coverage.
