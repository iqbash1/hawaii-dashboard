#!/usr/bin/env node
/**
 * Audit all external links in data.js
 *
 * Extracts every href URL from potentialDrivers, policyLevers,
 * rankHistoryNarrative, and sourceUrl fields, then checks each
 * for liveness. Reports broken links with metric slug and field.
 *
 * Run: node scripts/audit-links.js
 * NPM: npm run audit-links
 *
 * Exit codes:
 *   0 = all links OK (or only expected 403s)
 *   1 = broken links found
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// Accept self-signed certs (many government sites use them)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const BASE = path.join(__dirname, '..');
const DATA_PATH = path.join(BASE, 'js', 'data.js');

// Domains that block automated requests but work in browsers. For these,
// the audit treats 403/406/429/405 and connect-timeout (status 0) as
// expected-not-broken. Verify each entry returns content in a real browser
// before adding; the allowlist is the gentlest possible relief valve for
// false positives, not a way to hide real outages.
const EXPECTED_BLOCK = [
    // Federal stats / data agencies
    'www.bls.gov',
    'data.census.gov',
    'www.census.gov',
    'nces.ed.gov',
    'bhw.hrsa.gov',
    'www.huduser.gov',
    'www.fcc.gov',
    'fred.stlouisfed.org',
    // CDC/NCHS suicide stats (suicide_rate sourceUrl + potentialDrivers): 403 to
    // the Node auditor, full content in a browser with current 2024 data
    // (confirmed live 2026-07-20).
    'www.cdc.gov',
    // Hawaiʻi State Energy Office (residential_price_cpkwh + renewables_share_gen
    // cites, 4 URLs): behind a Cloudflare challenge that 403s every automated
    // client. Confirmed 2026-08-09: curl 403 with a browser User-Agent too, and
    // headless Chromium gets the "Just a moment..." interstitial rather than the
    // page. The content is live: three of the four have Wayback 200s from 2025-26,
    // and /hawaii-clean-energy-initiative/ is indexed by Google with its real
    // title (its last Wayback 200 is 2022, i.e. before the challenge went up).
    'energy.hawaii.gov',
    // EIA (5 cites across 4 metrics): 403 to curl with a browser User-Agent since
    // 2026-12, full pages in a real browser, all five confirmed 2026-12-23 (the
    // /states/ profiles render client-side, so give them a few seconds).
    'www.eia.gov',
    // Colorado OEDIT (real_per_capita_income benchmark source): 403 to curl even
    // with a browser User-Agent, full "Colorado's Industries" page in a real
    // browser (confirmed 2026-12-01, issue #107).
    'oedit.colorado.gov',
    // Academic / publisher portals
    'papers.ssrn.com',
    'www.journals.uchicago.edu',
    'journals.sagepub.com',
    'www.sciencedirect.com',
    'direct.mit.edu',
    'www.elibrary.imf.org',
    // Wayback snapshots (3 citations: acgr, rainy_day_fund_pct, unsheltered_homeless_rate).
    // archive.org rate-limits by IP, so a CI run that requests several snapshots in
    // quick succession gets 503 on all of them at once: the 2026-08-28 run reported
    // every Wayback citation in the file as broken while all three returned 200 from
    // a laptop. Per-URL backoff does not help because the limiter is global, not
    // per-URL. Safe to allowlist because Wayback answers a genuinely missing snapshot
    // with 404, not 503 (verified 2026-08-28), so real rot still surfaces.
    'web.archive.org',
    // Columbia/Teachers College CCRC (ba_or_higher_pct "Tracking Transfer" cite):
    // intermittent connect-timeout (status 0) to Node, returns 200 in ~1.4s in a
    // browser and via curl on retry. Confirmed live 2026-06-08.
    'ccrc.tc.columbia.edu',
    // Think tanks / research orgs
    'laborcenter.berkeley.edu',
    'www.mckinsey.com',
    'excelined.org',
    'www.kff.org',
    'kff.org',
    'www.epi.org',
    'www.kansascityfed.org',
    'www.cbpp.org',
    'cnee.colostate.edu',
    'educationrecoveryscorecard.org',
    'www.campbellcollaboration.org',
    // Industry research / CRE data
    'www.cbre.com',
    // AP News (voter_participation_rate candidate-filing cite): 403 from CI
    // datacenter IPs since 2026-09-13, the standard news-wire bot posture.
    // Confirmed live 2026-09-14 and 2026-10-05: 200 to curl with both a browser
    // and the default User-Agent, and the article renders in the browser pane
    // ("Fewer candidates filed for election in Hawaii this year than in the past
    // 10 years", Chad Blair / Civil Beat via AP, 2024-06-05).
    'apnews.com',
    // Med-QUEST 1115 waiver monitoring report (uninsured_rate cite). Listed here
    // for the global statuses; its 404-specific entry is in
    // EXPECTED_BLOCK_HOST_STATUSES below, with the evidence.
    'medquest.hawaii.gov',
    // UTOPIA Fiber (broadband_subscription_pct benchmark): live but slow, 39s on a
    // cold hit and ~9s warm against the auditor's 15s timeout, so it intermittently
    // reports status 0. Confirmed 2026-08-28: 200 to curl on three tries and the full
    // history page renders in the browser.
    'www.utopiafiber.com',
    // ITU broadband-impact report PDF (labor_productivity policy lever): a 2.4 MB
    // PDF served slowly, 7.7-9.2s to curl locally, so over the 15s timeout from CI
    // and reported as status 0. Confirmed live 2026-11-02 (200, application/pdf,
    // twice).
    'www.itu.int',
    // Foreign government PDFs
    'www.infrastructure.gov.au',
    // Benchmark/caution source hosts that 403/timeout to automated clients but
    // render fine in a browser. Confirmed live 2026-06-07 during a full link
    // audit, after the extractor above was widened to check bare source.url
    // fields (these had been silently skipped before, so never surfaced).
    'www.urban.org',
    'www.healthaffairs.org',
    'www.doe.virginia.gov',
    'www.wpri.com',
    'www.hks.harvard.edu',
    // sourceUrl host that times out to Node but is live in a browser (confirmed
    // 2026-06-07); was a standing false positive before this allowlist entry.
    'www.nasbo.org',
    // Rainy-day-fund, NAEP, and food-insecurity source hosts that 403/timeout to
    // automated clients but render fine in a browser (confirmed live 2026-06-22).
    'www.pew.org',
    'www.gfoa.org',
    'prichardcommittee.org',
    'www.ers.usda.gov',
    // Academic / state-ed / federal source hosts confirmed live in a browser (200)
    // but 403/422/connect-timeout to the Node auditor even after 3 retries (2026-06-22).
    'uhero.hawaii.edu',
    'www.hawaii.edu',
    'ahec.hawaii.edu',
    'malegislature.gov',
    // California legislature bill text (renter_cost_burden_pct caution source,
    // AB-1482 Tenant Protection Act). 403s every automated client including curl
    // with a browser User-Agent; confirmed live 2026-10-12 in the browser pane,
    // rendering the chaptered bill text. Same posture as malegislature.gov above.
    'leginfo.legislature.ca.gov',
    'consortium.uchicago.edu',
    'mdek12.org',
    'aspe.hhs.gov',
];

// Statuses to treat as "expected block" rather than broken, when the
// domain is in EXPECTED_BLOCK above. 403/406/429 are classic anti-bot
// responses; 405 (Method Not Allowed) appears for some JS-rendered
// portals; 422 (Unprocessable Entity) is used by a few sites (e.g.
// educationrecoveryscorecard) to reject non-browser requests; 0 is
// the audit-link library's signal for connect timeout / socket reset /
// TLS handshake refusal, which most anti-bot edges do (rather than
// returning a status code) to avoid leaking signal. 503 is web.archive.org
// load-shedding (see its EXPECTED_BLOCK entry).
const EXPECTED_BLOCK_STATUSES = new Set([403, 406, 429, 405, 422, 503, 0]);

// Per-host extra statuses, accepted ONLY for the named host and only in
// addition to the global list above. This exists so a host that answers
// automated clients with a status the global list deliberately excludes can be
// handled without weakening that status everywhere.
//
// 404 is the one status that reliably means dead, so it is not in the global
// list and must never be added there: that would blind the auditor across all
// ~45 allowlisted hosts at once. medquest.hawaii.gov nonetheless answers
// datacenter IPs with 404 rather than 403, which is a known way edges avoid
// leaking that they blocked a client. Evidence (2026-08-23 through 2026-10-04):
// it 404s from GitHub Actions on roughly one scheduled run in three while
// serving a 678KB PDF with 200 to every local client on every attempt, default
// and browser User-Agent alike. The 2026-09-09 retry (2s/6s backoff) was aimed
// at this and is not enough: on 2026-10-04 it 404'd through all three attempts,
// so the block outlasts the retry window rather than being a momentary blip.
const EXPECTED_BLOCK_HOST_STATUSES = {
    'medquest.hawaii.gov': [404],
};

/** True when `status` from `domain` is a known block rather than real rot. */
function isExpectedBlock(domain, status) {
    if (EXPECTED_BLOCK_STATUSES.has(status) && EXPECTED_BLOCK.includes(domain)) return true;
    return (EXPECTED_BLOCK_HOST_STATUSES[domain] || []).includes(status);
}

function loadData() {
    const src = fs.readFileSync(DATA_PATH, 'utf8');
    const fn = new Function(src + '; return DASHBOARD_DATA;');
    return fn();
}

function extractUrls(data) {
    const results = [];
    for (const [slug, metric] of Object.entries(data)) {
        const fields = {
            sourceUrl: metric.sourceUrl || '',
            potentialDrivers: metric.potentialDrivers || '',
            policyLevers: metric.policyLevers || '',
            countyNarrative: metric.countyNarrative || '',
        };
        // rankHistoryNarrative has nested URLs
        const rhn = metric.rankHistoryNarrative || {};
        if (rhn.benchmarks) {
            rhn.benchmarks.forEach((b, i) => {
                if (b.source?.url) fields[`benchmark_${i}_source`] = b.source.url;
                if (b.text) fields[`benchmark_${i}_text`] = b.text;
            });
        }
        if (rhn.caution?.source?.url) fields.caution_source = rhn.caution.source.url;
        if (rhn.caution?.text) fields.caution_text = rhn.caution.text;
        if (rhn.explore) rhn.explore.forEach((e, i) => { fields[`explore_${i}`] = e; });

        for (const [field, content] of Object.entries(fields)) {
            // Extract URLs from href attributes and plain URLs
            const hrefMatches = content.match(/href="([^"]+)"/g) || [];
            hrefMatches.forEach(m => {
                const url = m.slice(6, -1);
                if (url.startsWith('http')) results.push({ slug, field, url });
            });
            // Bare-URL fields carry the URL directly, not wrapped in an href:
            // sourceUrl, plus benchmark[].source.url and caution.source.url.
            // Capture any field whose content is itself a URL. (Narrative
            // fields start with prose, so they fall through to hrefMatches.)
            if (content.startsWith('http')) {
                results.push({ slug, field, url: content });
            }
        }
    }
    // Deduplicate by URL, keeping first occurrence
    const seen = new Set();
    return results.filter(r => {
        if (seen.has(r.url)) return false;
        seen.add(r.url);
        return true;
    });
}

function checkUrl(url, retries = 3) {
    return new Promise((resolve) => {
        const protocol = url.startsWith('https') ? https : http;
        const options = {
            method: 'GET',
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            },
        };

        function attempt(remaining) {
            const urlObj = new URL(url);
            const req = protocol.request(urlObj, options, (res) => {
                // Follow redirects
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                    const redirectUrl = new URL(res.headers.location, url).href;
                    resolve({ status: res.statusCode, redirect: redirectUrl, ok: true });
                    return;
                }
                // Consume response body to free socket
                res.resume();
                // Retry transient server errors (5xx). web.archive.org sheds load
                // with a 503 under heavy traffic even when the snapshot is live, so
                // a single hit should not be reported as rot (confirmed 2026-07-20).
                // Back off progressively (2s then 6s) rather than retrying twice
                // inside four seconds: load-shedding lasts longer than that, and
                // fast retries were still reporting live snapshots as rot
                // (web.archive.org 503 on the acgr citation, 2026-08-28).
                //
                // 404 is retried too, even though it normally means dead. Some edges
                // answer an automated client with 404 instead of 403 to avoid leaking
                // that they blocked it, and the answer is not stable: the Med-QUEST
                // 1115 report 404'd from CI on 2 of 6 runs while serving a 678KB PDF
                // with 200 to every local client on every attempt (2026-08-23 and
                // 2026-09-06 failed, 2026-08-28 and 2026-08-30 passed). Retrying is
                // the honest fix rather than allowlisting the domain, which would
                // have meant adding 404 to EXPECTED_BLOCK_STATUSES and masking real
                // rot across every allowlisted host. A genuinely dead URL 404s on the
                // retries too, so the signal survives; it just costs two extra
                // requests and 8s per dead link.
                if ((res.statusCode >= 500 || res.statusCode === 404) && remaining > 1) {
                    setTimeout(() => attempt(remaining - 1), 2000 * Math.pow(3, retries - remaining));
                    return;
                }
                resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 400 });
            });
            req.on('error', (err) => {
                if (remaining > 1) {
                    setTimeout(() => attempt(remaining - 1), 2000);
                } else {
                    resolve({ status: 0, error: err.message, ok: false });
                }
            });
            req.on('timeout', () => {
                req.destroy();
                if (remaining > 1) {
                    setTimeout(() => attempt(remaining - 1), 2000);
                } else {
                    resolve({ status: 0, error: 'timeout', ok: false });
                }
            });
            req.end();
        }
        attempt(retries);
    });
}

async function main() {
    const data = loadData();
    const links = extractUrls(data);
    console.log(`Found ${links.length} unique URLs across ${Object.keys(data).length} metrics\n`);

    let broken = 0;
    let expected403 = 0;
    let ok = 0;
    const failures = [];

    // Process in batches of 5 to avoid overwhelming servers
    for (let i = 0; i < links.length; i += 5) {
        const batch = links.slice(i, i + 5);
        const results = await Promise.all(batch.map(async (link) => {
            const result = await checkUrl(link.url);
            return { ...link, ...result };
        }));

        for (const r of results) {
            const domain = new URL(r.url).hostname;
            if (r.ok || (r.status >= 200 && r.status < 400)) {
                ok++;
            } else if (isExpectedBlock(domain, r.status)) {
                expected403++;
                process.stdout.write('.');
            } else {
                broken++;
                failures.push(r);
                process.stdout.write('X');
            }
            if (r.ok) process.stdout.write('.');
        }
    }

    console.log('\n');
    console.log(`Results: ${ok} OK, ${expected403} expected 403, ${broken} broken`);

    if (failures.length > 0) {
        console.log('\n--- BROKEN LINKS ---');
        for (const f of failures) {
            console.log(`  [${f.slug}] ${f.field}`);
            console.log(`    URL: ${f.url}`);
            console.log(`    Status: ${f.status}${f.error ? ' (' + f.error + ')' : ''}`);
        }
        process.exit(1);
    } else {
        console.log('\nAll links OK.');
        process.exit(0);
    }
}

main().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(2);
});
