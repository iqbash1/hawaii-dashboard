#!/usr/bin/env node
// ============================================================
// Build County Data for Hawaii's 4 Counties
//
// Fetches county-level metric data from federal APIs
// and outputs js/county-data.js.
//
// Usage:
//   node scripts/build-county-data.js            full rebuild (all metrics, all sources)
//   node scripts/build-county-data.js <slug>     scoped: re-fetch ONE metric's threshold
//                                                 variant(s) and merge into the existing file,
//                                                 leaving every other metric byte-for-byte.
//                                                 (e.g. renter_cost_burden_pct)
//
// Threshold variants: a metric with both a County tab AND a threshold toggle stores its
// alternate series under `thresholdVariants` (see COUNTY_FETCHERS) so the County tab
// toggles in lockstep with Trend/Rank. renter_cost_burden_pct ships 30%+ (base) + 50%+.
//
// Data sources:
//   Census ACS 1-Year: ba_or_higher_pct, broadband_subscription_pct,
//       renter_cost_burden_pct (30%+ and 50%+), uninsured_rate,
//       home_price_to_income, labor_force_participation
//   BEA: real_per_capita_income
//   BLS LAUS: unemployment_rate, labor_force_participation (fallback)
//   Census PEP: net_domestic_migration_rate
// ============================================================

const fs = require('fs');
const path = require('path');

// ---- County FIPS mapping ----
// IMPORTANT: Hawaii County uses okina to distinguish from Hawaii the state
const COUNTY_FIPS = {
    '001': 'Hawai\u02BBi',
    '003': 'Honolulu',
    '007': 'Kauaʻi',
    '009': 'Maui',
};
const COUNTY_ORDER = ['Honolulu', 'Hawai\u02BBi', 'Maui', 'Kauaʻi'];
const COUNTY_FIPS_CODES = ['001', '003', '007', '009'];

// 5-digit FIPS for BEA/other APIs (state FIPS 15 + county FIPS)
const COUNTY_FIPS_5 = {
    '15001': 'Hawai\u02BBi',
    '15003': 'Honolulu',
    '15007': 'Kauaʻi',
    '15009': 'Maui',
    '15901': 'Maui',  // BEA combines Maui + Kalawao
};

// BLS LAUS time windows (max 10-year span per v1 API request).
//
// Derived from the calendar, not pinned. The last window used to end at a fixed
// year (2025), so the moment the calendar passed it the county series would stop
// asking for new years and freeze at that value, with no error and nothing to
// alert on: the request still succeeds, it just never covers the new year. The
// state fetcher already builds its windows this way (BLS_LAUS_START /
// BLS_LAUS_END in build-state-data.js); this mirrors it.
//
// Window count is the request count here (all four counties ride one request per
// window), so this stays at 3 requests through 2029 and ticks to 4 in 2030, well
// inside the 25/day no-key BLS limit.
// Last known-good national PCE price index (2017=100), BEA NIPA T20304 line 1.
// Only used when the live BEA call fails; the live values are authoritative and
// carry BEA's annual revisions (2023 read 120.237 here and 120.511 live).
const PCE_BY_YEAR_FALLBACK = {
    '2008': 89.120, '2009': 89.442, '2010': 90.864, '2011': 93.030,
    '2012': 94.696, '2013': 95.879, '2014': 97.317, '2015': 97.542,
    '2016': 98.273, '2017': 100.000, '2018': 101.938, '2019': 103.375,
    '2020': 104.583, '2021': 108.774, '2022': 115.762, '2023': 120.237,
    '2024': 123.666,
};

/**
 * National PCE price index by year, newest vintage, from BEA NIPA T20304.
 * Falls back to the pinned table if BEA is unreachable so a transient outage
 * doesn't drop a year (which would now skip rather than mis-deflate).
 */
async function fetchPceDeflator() {
    const url = `https://apps.bea.gov/api/data?UserID=${KEYS.BEA}`
        + '&method=GetData&datasetname=NIPA&TableName=T20304&Frequency=A'
        + '&Year=ALL&ResultFormat=JSON';
    try {
        const res = await fetchRetry(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const rows = json?.BEAAPI?.Results?.Data;
        if (!Array.isArray(rows)) throw new Error('no Data array');
        const out = {};
        for (const r of rows) {
            if (r.LineNumber !== '1') continue;         // line 1 = PCE, all items
            const v = parseFloat(String(r.DataValue).replace(/,/g, ''));
            if (/^\d{4}$/.test(r.TimePeriod) && isFinite(v) && v > 0) out[r.TimePeriod] = v;
        }
        // Guard against a shape change quietly yielding a near-empty map, which
        // would skip most years instead of deflating them.
        if (Object.keys(out).length < Object.keys(PCE_BY_YEAR_FALLBACK).length) {
            throw new Error(`only ${Object.keys(out).length} years parsed`);
        }
        const years = Object.keys(out).sort();
        console.log(`  PCE deflator: BEA NIPA T20304, ${years.length} years (${years[0]}-${years[years.length - 1]})`);
        return out;
    } catch (err) {
        console.log(`  WARN PCE deflator fetch failed (${err.message}); using pinned fallback table`);
        return { ...PCE_BY_YEAR_FALLBACK };
    }
}

const BLS_LAUS_START = 2000;

function blsTimeWindows(now = new Date()) {
    const end = now.getUTCFullYear();
    const windows = [];
    for (let s = BLS_LAUS_START; s <= end; s += 10) {
        windows.push({ start: String(s), end: String(Math.min(s + 9, end)) });
    }
    return windows;
}

// Minimum monthly data points required to compute annual average
const MIN_MONTHLY_DATA_POINTS = 10;

// ---- Expected output metrics ----
// Every monthly cron MUST produce all of these slugs in js/county-data.js.
// If any are missing at end of run, main() exits non-zero so the workflow
// opens an issue instead of opening a PR with a silently-truncated file.
// Update this list (and validate-data.js Section 15 EXPECTED_COUNTY_METRICS)
// when adding or removing a county metric.
const EXPECTED_METRICS = [
    'unemployment_rate',
    'ba_or_higher_pct',
    'broadband_subscription_pct',
    'renter_cost_burden_pct',
    'uninsured_rate',
    'home_price_to_income',
    'labor_force_participation',
    'real_per_capita_income',
    'net_domestic_migration_rate',
    'estabs_entry_rate',
    'net_employer_formation',
];

// ---- API Keys ----
const KEYS = {
    BEA: 'C51F8C25-E865-4DCC-B502-13BAFEB7D8AD',
    FRED: 'aa88134401976fc554083c7bb3b50ed4',
};

// ---- Census API key shim ----
// api.census.gov began requiring an API key (~2026-06-07); keyless requests
// now return an HTML "Missing Key" page (the 2026-06-07 county-build break).
// Transparently append the key to any api.census.gov request. Key comes from
// CENSUS_API_KEY (.env locally, repo secret in CI); never hardcoded. With no
// key set, URLs are unchanged (keyless), preserving prior behaviour.
const CENSUS_API_KEY = process.env.CENSUS_API_KEY || '';
if (CENSUS_API_KEY && typeof globalThis.fetch === 'function' && !globalThis.__censusKeyShim) {
    const _origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
        if (typeof input === 'string' && input.includes('api.census.gov') && !/[?&]key=/.test(input)) {
            input += (input.includes('?') ? '&' : '?') + 'key=' + CENSUS_API_KEY;
        }
        return _origFetch(input, init);
    };
    globalThis.__censusKeyShim = true;
}

// Census ACS 1-year: 2013 → currentYear, minus 2020 (suppressed for COVID).
// All 4 Hawaii counties are 65K+ so they get 1-year estimates.
// Auto-rolls each year so the array doesn't need a manual bump in September
// when Census releases the new 1-year vintage. Each fetcher's try/catch
// silently skips unpublished years (in-progress year before September),
// and the EXPECTED_METRICS floor check at end of main() catches the
// API-outage case (every year fails → metric absent → exit 1, don't write).
// Pre-2013 is excluded because Hawaiʻi-county ACS 1-year coverage is too
// thin (Kauaʻi was under the 65K cutoff for several years pre-2013).
const ACS_YEARS = (() => {
    const years = [];
    const currentYear = new Date().getFullYear();
    const SKIP = new Set([2020]);
    for (let y = 2013; y <= currentYear; y++) {
        if (!SKIP.has(y)) years.push(y);
    }
    return years;
})();

/**
 * fetch() that retries a busy server (429/5xx) twice. BEA returned 503 to about
 * one request in four on 2026-12-29 and a single unretried call ended the whole
 * monthly refresh. 404 is returned at once: it means a year is not published.
 */
async function fetchRetry(url) {
    for (let attempt = 1; ; attempt++) {
        const res = await fetch(url);
        if ((res.status !== 429 && res.status < 500) || attempt === 3) return res;
        console.warn(`  HTTP ${res.status}, retrying in ${2 * attempt}s...`);
        await new Promise(r => setTimeout(r, 2000 * attempt));
    }
}

async function fetchJSON(url) {
    const res = await fetchRetry(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Detect HTML responses (API outage / maintenance / gateway error page
    // served with 200 OK) before .json() throws a generic "Unexpected token <".
    // Census api.census.gov did exactly this on 2026-05-23, dropping 9 of 11
    // county metrics silently.
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('text/plain')) {
        const peek = (await res.text()).slice(0, 80).replace(/\s+/g, ' ');
        throw new Error(`Non-JSON response (content-type: ${ct}). Body starts: "${peek}"`);
    }
    return res.json();
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Minimal RFC-4180 CSV row parser (handles quoted fields). Mirrors the helper
// in build-state-data.js; kept inline here because the two scripts have no
// shared utility module.
function parseCsvRow(line) {
    const cells = [];
    let cur = '';
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') {
            inQuote = !inQuote;
        } else if (c === ',' && !inQuote) {
            cells.push(cur);
            cur = '';
        } else {
            cur += c;
        }
    }
    cells.push(cur);
    return cells;
}

/** Parse Census ACS county response into { countyName: value } */
function parseCensusCounty(json, computeFn) {
    const headers = json[0];
    const result = {};
    for (let i = 1; i < json.length; i++) {
        const lookup = {};
        headers.forEach((h, idx) => { lookup[h] = json[i][idx]; });
        const countyFips = lookup['county'];
        const countyName = COUNTY_FIPS[countyFips];
        if (!countyName) continue;
        const val = computeFn(lookup);
        if (val !== null && !isNaN(val)) {
            result[countyName] = val;
        }
    }
    return result;
}

/** Fetch Census ACS 1-year county data for all years */
async function fetchACSCounty(label, vars, computeFn, years, subjectTable) {
    console.log(`Fetching: ${label}...`);
    const byCounty = {};
    COUNTY_ORDER.forEach(c => { byCounty[c] = {}; });

    const endpoint = subjectTable ? 'acs1/subject' : 'acs1';

    for (const year of (years || ACS_YEARS)) {
        try {
            // vars may be a function of the year for tables ACS renumbers (B15003).
            const v = typeof vars === 'function' ? await vars(year) : vars;
            const url = `https://api.census.gov/data/${year}/acs/${endpoint}?get=NAME,${v}&for=county:${COUNTY_FIPS_CODES.join(',')}&in=state:15`;
            const json = await fetchJSON(url);
            const countyVals = parseCensusCounty(json, (row) => computeFn(row, year));
            for (const [county, val] of Object.entries(countyVals)) {
                byCounty[county][year.toString()] = val;
            }
            process.stdout.write(` ${year}`);
        } catch (err) {
            process.stdout.write(` ${year}!`);
        }
        await sleep(300);
    }

    const totalPoints = Object.values(byCounty).reduce((s, d) => s + Object.keys(d).length, 0);
    console.log(` -> ${totalPoints} data points`);
    return totalPoints > 0 ? byCounty : null;
}

// ===========================================================
// Census ACS Fetchers
// ===========================================================

// ACS renumbers B15003 between vintages: 2025 merged two early-grade lines,
// moving the four degree lines from _022E-_025E to _020E-_023E. The old codes
// then fail (_024E/_025E gone) or, worse, still resolve but mean professional
// and doctorate. Resolve the degree lines by label from each year's own list.
const B15003_DEGREES = ["Bachelor's degree", "Master's degree", 'Professional school degree', 'Doctorate degree'];
const b15003Cache = {};
async function b15003DegreeVars(year) {
    if (!b15003Cache[year]) {
        const meta = await fetchJSON(`https://api.census.gov/data/${year}/acs/acs1/groups/B15003.json`);
        const v = meta.variables || {};
        const vars = B15003_DEGREES.map((name) => Object.keys(v).find((k) => k.endsWith('E') && v[k].label.split('!!').pop() === name));
        if (vars.some((x) => !x)) throw new Error(`B15003 ${year}: degree lines not found by label`);
        b15003Cache[year] = vars;
    }
    return b15003Cache[year];
}

async function fetchBaOrHigher() {
    const vars = async (year) => `${(await b15003DegreeVars(year)).join(',')},B15003_001E`;
    return fetchACSCounty("Bachelor's degree+ (B15003)", vars, (row, year) => {
        const total = parseFloat(row['B15003_001E']);
        const sum = b15003Cache[year].reduce((acc, k) => acc + parseFloat(row[k]), 0);
        return total > 0 ? parseFloat((sum / total).toFixed(4)) : null;
    });
}

async function fetchBroadband() {
    // Skip pre-2016: Census changed the B28002 variable definition in 2016,
    // so 2013-2015 values measure a different (narrower) broadband concept.
    const bbYears = ACS_YEARS.filter(y => y >= 2016);
    return fetchACSCounty("Broadband subscription (B28002)", 'B28002_001E,B28002_004E', (row) => {
        const total = parseFloat(row['B28002_001E']);
        const bb = parseFloat(row['B28002_004E']);
        if (isNaN(total) || isNaN(bb) || total <= 0) return null;
        const pct = bb / total;
        return (pct > 0 && pct <= 1) ? parseFloat(pct.toFixed(4)) : null;
    }, bbYears);
}

async function fetchRenterCostBurden() {
    const vars = 'B25070_001E,B25070_007E,B25070_008E,B25070_009E,B25070_010E,B25070_011E';
    return fetchACSCounty("Renter cost burden 30%+ (B25070)", vars, (row) => {
        const total = parseFloat(row['B25070_001E']);
        const notComp = parseFloat(row['B25070_011E']);
        const over30 = parseFloat(row['B25070_007E']) + parseFloat(row['B25070_008E']) +
                       parseFloat(row['B25070_009E']) + parseFloat(row['B25070_010E']);
        const denom = total - notComp;
        if (isNaN(denom) || denom <= 0) return null;
        const pct = over30 / denom;
        return (pct > 0 && pct <= 1) ? parseFloat(pct.toFixed(4)) : null;
    });
}

// Severe (50%+) renter cost burden — the threshold-toggle variant. Same B25070
// source as the 30%+ base, but only the 50%+ bucket (B25070_010E). Stored as a
// thresholdVariant so the County tab toggles in lockstep with Trend/Rank, whose
// state series already carries the 50%+ overlay. Without it, the County tab plots
// a 50%+ state reference line against 30%+ county lines (impossible-looking gap).
async function fetchRenterSevere() {
    const vars = 'B25070_001E,B25070_010E,B25070_011E';
    return fetchACSCounty("Renter cost burden 50%+ severe (B25070)", vars, (row) => {
        const total = parseFloat(row['B25070_001E']);
        const notComp = parseFloat(row['B25070_011E']);
        const over50 = parseFloat(row['B25070_010E']);
        const denom = total - notComp;
        if (isNaN(denom) || denom <= 0) return null;
        const pct = over50 / denom;
        return (pct > 0 && pct <= 1) ? parseFloat(pct.toFixed(4)) : null;
    });
}

async function fetchUninsured() {
    // Note: S2701_C05_001E changed meaning between 2014 and 2015.
    // 2013-2014: returns INSURED percentage (e.g., 94.6)
    // 2015+: returns UNINSURED percentage (e.g., 3.6)
    // Handle both by checking if value > 50 (insured) vs < 50 (uninsured)
    return fetchACSCounty("Uninsured rate (S2701)", 'S2701_C05_001E', (row) => {
        const pct = parseFloat(row['S2701_C05_001E']);
        if (isNaN(pct) || pct < 0) return null;
        // If value > 50, it's the insured rate - invert it
        const uninsured = pct > 50 ? (100 - pct) : pct;
        return parseFloat((uninsured / 100).toFixed(4));
    }, ACS_YEARS, true);
}


async function fetchHomePriceToIncome() {
    return fetchACSCounty("Home price-to-income (B25077/B19013)", 'B25077_001E,B19013_001E', (row) => {
        const homeVal = parseFloat(row['B25077_001E']);
        const income = parseFloat(row['B19013_001E']);
        if (isNaN(homeVal) || isNaN(income) || income <= 0 || homeVal <= 0) return null;
        // Store as raw multiplier (e.g., 8.9)
        return parseFloat((homeVal / income).toFixed(1));
    });
}

async function fetchLaborForceParticipation() {
    // ACS subject table S2301: Employment Status
    // C01 = Total population 16+ (count), C02 = Labor force participation rate (%)
    // C03 = Employment/population ratio, C04 = Unemployment rate
    return fetchACSCounty("Labor force participation (S2301)", 'S2301_C02_001E', (row) => {
        const pct = parseFloat(row['S2301_C02_001E']);
        // data.js stores as whole number (59.9 = 59.9%), ACS returns same format
        return (!isNaN(pct) && pct > 0) ? parseFloat(pct.toFixed(1)) : null;
    }, ACS_YEARS, true);
}

// ===========================================================
// BLS LAUS Fetcher (Unemployment Rate)
// ===========================================================

async function fetchUnemploymentRate() {
    console.log('Fetching: Unemployment rate (BLS LAUS)...');
    const byCounty = {};
    COUNTY_ORDER.forEach(c => { byCounty[c] = {}; });

    // County LAUS series: LAUCN15{countyFips}0000000003
    const seriesMap = {};
    for (const [fips, name] of Object.entries(COUNTY_FIPS)) {
        const seriesId = `LAUCN15${fips}0000000003`;
        seriesMap[seriesId] = name;
    }
    const seriesIds = Object.keys(seriesMap);

    for (const tw of blsTimeWindows()) {
        const body = JSON.stringify({
            seriesid: seriesIds,
            startyear: tw.start,
            endyear: tw.end,
        });

        let json;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const res = await fetch('https://api.bls.gov/publicAPI/v1/timeseries/data/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                });
                if (!res.ok) { await sleep(2000); continue; }
                json = await res.json();
                if (json.status === 'REQUEST_SUCCEEDED') break;
            } catch (err) { process.stdout.write(` retry(${err.code || 'err'})`); }
            await sleep(3000);
            json = null;
        }

        if (!json || json.status !== 'REQUEST_SUCCEEDED') {
            console.log(`  BLS window ${tw.start}-${tw.end} failed`);
            continue;
        }

        for (const series of json.Results.series) {
            const countyName = seriesMap[series.seriesID];
            if (!countyName) continue;

            // County LAUS does NOT have M13 annual averages, compute from monthly
            const byYear = {};
            for (const d of series.data) {
                if (d.period === 'M13') {
                    // If M13 exists, use it directly
                    if (!byYear[d.year]) byYear[d.year] = { m13: null, monthly: [] };
                    byYear[d.year].m13 = parseFloat(d.value);
                    continue;
                }
                const month = parseInt(d.period.replace('M', ''));
                if (month >= 1 && month <= 12) {
                    if (!byYear[d.year]) byYear[d.year] = { m13: null, monthly: [] };
                    byYear[d.year].monthly.push(parseFloat(d.value));
                }
            }

            for (const [year, vals] of Object.entries(byYear)) {
                let rate;
                if (vals.m13 !== null) {
                    rate = vals.m13;
                } else if (vals.monthly.length >= MIN_MONTHLY_DATA_POINTS) {
                    rate = vals.monthly.reduce((a, b) => a + b, 0) / vals.monthly.length;
                } else {
                    continue;
                }
                // Store as decimal (e.g., 0.041 = 4.1%)
                byCounty[countyName][year] = parseFloat((rate / 100).toFixed(4));
            }
        }
        process.stdout.write(` ${tw.start}-${tw.end}`);
        await sleep(1000);
    }

    const totalPoints = Object.values(byCounty).reduce((s, d) => s + Object.keys(d).length, 0);
    console.log(` -> ${totalPoints} data points`);
    return totalPoints > 0 ? byCounty : null;
}

// ===========================================================
// BEA Fetcher (Per Capita Income)
// ===========================================================

async function fetchPerCapitaIncome() {
    console.log('Fetching: Per capita income (BEA CAINC1 + state RPP + PCE deflator, constant 2017 dollars)...');
    const byCounty = {};
    COUNTY_ORDER.forEach(c => { byCounty[c] = {}; });

    try {
        // Fetch county-level nominal per capita personal income
        const countyFips = Object.keys(COUNTY_FIPS_5).filter(f => f !== '15009').join(',');
        const incomeUrl = `https://apps.bea.gov/api/data?UserID=${KEYS.BEA}&method=GetData&datasetname=Regional&TableName=CAINC1&LineCode=3&GeoFips=${countyFips}&Year=ALL&ResultFormat=JSON`;
        const jsonIncome = await fetchJSON(incomeUrl);

        if (!jsonIncome.BEAAPI?.Results?.Data) throw new Error('No BEA county income data');

        // Fetch state-level RPP for Hawaii (regional price adjustment)
        const rppUrl = `https://apps.bea.gov/api/data?UserID=${KEYS.BEA}&method=GetData&datasetname=Regional&TableName=SARPP&LineCode=1&GeoFips=15000&Year=ALL&ResultFormat=JSON`;
        const jsonRPP = await fetchJSON(rppUrl);

        const rppByYear = {};
        if (jsonRPP.BEAAPI?.Results?.Data) {
            for (const row of jsonRPP.BEAAPI.Results.Data) {
                if (row.DataValue === '(NA)') continue;
                rppByYear[row.TimePeriod] = parseFloat(row.DataValue.replace(/,/g, ''));
            }
        }

        // National PCE price index (base 2017=100), BEA NIPA Table 2.3.4 line 1.
        // Fetched rather than hardcoded: the table used to stop at 2024, and a
        // year with no entry did not skip, it fell through to the RPP-only branch
        // below and wrote an undeflated figure into a constant-2017-dollar series
        // (~24% high at the 2024 deflator). A wrong number, silently, in the same
        // column as right ones. PCE_BY_YEAR_FALLBACK keeps the last known-good
        // table for the case where BEA is unreachable.
        const pceByYear = await fetchPceDeflator();
        const skippedYears = new Set();

        for (const row of jsonIncome.BEAAPI.Results.Data) {
            if (row.DataValue === '(NA)') continue;
            const year = row.TimePeriod;
            const fips5 = row.GeoFips;
            const countyName = COUNTY_FIPS_5[fips5];
            if (!countyName) continue;

            const nominal = parseFloat(row.DataValue.replace(/,/g, ''));
            if (isNaN(nominal)) continue;

            // Adjust by state RPP + national PCE deflator → constant 2017 dollars
            const rpp = rppByYear[year];
            const pce = pceByYear[year];
            if (rpp && rpp > 0 && pce && pce > 0) {
                // IRPD = (RPP / 100) * (PCE / 100)
                byCounty[countyName][year] = Math.round(nominal / ((rpp / 100) * (pce / 100)));
            } else {
                // No usable RPP+PCE pair: skip the year rather than write a
                // differently-deflated number into the same series. The old
                // RPP-only and raw-nominal fallbacks looked like resilience but
                // silently mixed units, which is worse than a gap the coverage
                // checks can see.
                skippedYears.add(year);
            }
        }

        const totalPoints = Object.values(byCounty).reduce((s, d) => s + Object.keys(d).length, 0);
        if (skippedYears.size) {
            console.log(`  WARN skipped ${skippedYears.size} year(s) with no RPP+PCE pair: `
                + `${[...skippedYears].sort().join(', ')} (would have been mis-deflated)`);
        }
        console.log(`  -> ${totalPoints} data points`);
        return totalPoints > 0 ? byCounty : null;
    } catch (err) {
        console.log(`  FAIL: ${err.message}`);
        return null;
    }
}

// ===========================================================
// Census PEP Fetcher (Net Domestic Migration Rate)
// ===========================================================

// Two source endpoints because Census deprecated the PEP components API after
// vintage 2019. For 2011-2019 we use the 2019 vintage components API
// (PERIOD_CODE 2..10 → calendar 2011..2019). For 2021+ we read the
// CO-EST bulk CSV (RDOMESTICMIG{year} columns). 2020 is not published
// (decennial base year gap). Mirrors the state-level fetcher in
// build-state-data.js; both now resolve the vintage themselves, so they stay in
// sync without a manual bump. Pinning the URL froze the series silently, since
// the previous vintage keeps serving with a 200. Census also revises prior years
// between vintages, so advancing restates 2021+ as well as adding a year.
const PEP_COEST_FLOOR_VINTAGE = 2024;   // last hand-verified vintage
const PEP_COEST_MAX_PROBES = 4;
const pepCoestUrl = v => 'https://www2.census.gov/programs-surveys/popest/datasets'
    + `/2020-${v}/counties/totals/co-est${v}-alldata.csv`;

function pepVintages(now = new Date()) {
    const top = now.getUTCFullYear();
    const vs = [];
    for (let v = top; v >= PEP_COEST_FLOOR_VINTAGE && vs.length < PEP_COEST_MAX_PROBES; v--) vs.push(v);
    if (!vs.includes(PEP_COEST_FLOOR_VINTAGE)) vs.push(PEP_COEST_FLOOR_VINTAGE);
    return vs;
}

async function fetchNetDomesticMigration() {
    console.log('Fetching: Net domestic migration rate (Census PEP)...');
    const byCounty = {};
    COUNTY_ORDER.forEach(c => { byCounty[c] = {}; });

    // 1) 2019 vintage components API for 2011-2019
    // PERIOD_CODE 2=2011, 3=2012, ..., 10=2019 (fiscal year periods)
    // Population from charagegroups uses DATE_CODE: year = 2008 + dateCode
    try {
        // Get all migration data in one call
        const fipsList = COUNTY_FIPS_CODES.join(',');
        const migJson = await fetchJSON(`https://api.census.gov/data/2019/pep/components?get=NAME,DOMESTICMIG,PERIOD_CODE&for=county:${fipsList}&in=state:15`);

        // Build migration lookup: fips -> period -> value
        const migByFipsPeriod = {};
        for (let i = 1; i < migJson.length; i++) {
            const fips = migJson[i][4]; // county column
            const period = migJson[i][2];
            const mig = parseInt(migJson[i][1]);
            if (!migByFipsPeriod[fips]) migByFipsPeriod[fips] = {};
            migByFipsPeriod[fips][period] = mig;
        }

        // PERIOD_CODE -> year: 2 -> 2011, 3 -> 2012, ..., 10 -> 2019
        const codeToYear = { '2': '2011', '3': '2012', '4': '2013', '5': '2014', '6': '2015', '7': '2016', '8': '2017', '9': '2018', '10': '2019' };

        for (const [periodCode, year] of Object.entries(codeToYear)) {
            const dateCode = parseInt(year) - 2008;
            try {
                const popJson = await fetchJSON(`https://api.census.gov/data/2019/pep/charagegroups?get=NAME,POP&DATE_CODE=${dateCode}&for=county:${fipsList}&in=state:15`);
                for (let i = 1; i < popJson.length; i++) {
                    const fips = popJson[i][popJson[i].length - 1];
                    const pop = parseInt(popJson[i][1]);
                    const countyName = COUNTY_FIPS[fips];
                    const mig = migByFipsPeriod[fips]?.[periodCode];
                    if (countyName && !isNaN(mig) && pop > 0) {
                        byCounty[countyName][year] = parseFloat((mig / pop * 10000).toFixed(1));
                    }
                }
                process.stdout.write(` ${year}`);
            } catch { process.stdout.write(` ${year}!`); }
            await sleep(200);
        }
    } catch (err) {
        console.log(`  WARN 2019 vintage fetch failed: ${err.message}`);
    }

    // 2) Newest CO-EST vintage for 2021+ (no 2020 rate per Census methodology)
    // Rate columns RDOMESTICMIG{year} are per 1,000 mid-year residents; we
    // multiply by 10 to match the dashboard's per-10,000 unit.
    let coestVintage = null;
    try {
        let lines = null;
        let head = null;
        for (const v of pepVintages()) {
            try {
                const r = await fetch(pepCoestUrl(v), {
                    headers: { 'User-Agent': 'Mozilla/5.0 hawaii-dashboard data refresh' },
                    // An unpublished vintage hangs instead of returning 404, so bound
                    // it; the timeout aborts into the catch and tries the next one.
                    signal: AbortSignal.timeout(30000),
                });
                if (!r.ok) continue;
                const text = await r.text();
                const ls = text.split(/\r?\n/).filter(l => l.trim().length > 0);
                const h = parseCsvRow(ls[0]);
                // Confirms both that the file parsed and that it really is vintage v.
                if (h.indexOf(`RDOMESTICMIG${v}`) < 0) continue;
                lines = ls; head = h; coestVintage = v; break;
            } catch { continue; }   // connection-level failure: try the next vintage
        }
        if (!lines) throw new Error(`no CO-EST vintage resolved (tried ${pepVintages().join(', ')})`);
        const sumlevIdx = head.indexOf('SUMLEV');
        const stateIdx = head.indexOf('STATE');
        const countyIdx = head.indexOf('COUNTY');
        // Read whatever RDOMESTICMIG years the file carries rather than a fixed
        // list, so a new vintage's extra year is not dropped on the floor.
        const rateIdxByYear = {};
        head.forEach((h2, i) => {
            const m = /^RDOMESTICMIG(\d{4})$/.exec(h2);
            if (m) rateIdxByYear[m[1]] = i;
        });
        if (sumlevIdx < 0 || stateIdx < 0 || countyIdx < 0 || Object.keys(rateIdxByYear).length === 0) {
            throw new Error('headers missing in CO-EST CSV');
        }
        let pts = 0;
        for (const line of lines.slice(1)) {
            const cells = parseCsvRow(line);
            if (cells[sumlevIdx] !== '050') continue; // 050 = county row; skip state aggregate
            if (cells[stateIdx] !== '15') continue;   // Hawaii only
            const countyName = COUNTY_FIPS[cells[countyIdx]];
            if (!countyName) continue;                // skip Kalawao (005)
            for (const [yr, ri] of Object.entries(rateIdxByYear)) {
                const rate = parseFloat(cells[ri]);
                if (!isFinite(rate)) continue;
                byCounty[countyName][yr] = parseFloat((rate * 10).toFixed(1));
                pts++;
            }
        }
        const got = Object.keys(rateIdxByYear).sort();
        console.log(`  CO-EST vintage ${coestVintage} (${got[0]}-${got[got.length - 1]}): ${pts} county-year cells`);
    } catch (err) {
        console.log(`  WARN CO-EST vintage fetch failed: ${err.message}`);
    }

    const totalPoints = Object.values(byCounty).reduce((s, d) => s + Object.keys(d).length, 0);
    console.log(`  -> ${totalPoints} data points`);
    return totalPoints > 0 ? byCounty : null;
}

// ===========================================================
// Census BDS Fetcher (Business Dynamics)
// ===========================================================

async function fetchBusinessDynamics() {
    console.log('Fetching: Business dynamics (Census BDS)...');
    const entryByCounty = {};
    const netByCounty = {};
    COUNTY_ORDER.forEach(c => { entryByCounty[c] = {}; netByCounty[c] = {}; });

    try {
        // BDS API uses uppercase variable names: YEAR, ESTABS_ENTRY_RATE, ESTABS_ENTRY, ESTABS_EXIT, EMP
        // Also uses COUNTY (not county) in results
        const url = `https://api.census.gov/data/timeseries/bds?get=YEAR,ESTABS_ENTRY_RATE,ESTABS_ENTRY,ESTABS_EXIT,EMP&for=county:${COUNTY_FIPS_CODES.join(',')}&in=state:15`;
        const json = await fetchJSON(url);
        const headers = json[0];

        for (let i = 1; i < json.length; i++) {
            const lookup = {};
            headers.forEach((h, idx) => { lookup[h] = json[i][idx]; });
            // BDS returns 'county' (lowercase) in geo columns
            const countyFips = lookup['county'] || lookup['COUNTY'];
            const countyName = COUNTY_FIPS[countyFips];
            if (!countyName) continue;

            const year = lookup['YEAR'];
            const entryRate = parseFloat(lookup['ESTABS_ENTRY_RATE']);
            const entry = parseFloat(lookup['ESTABS_ENTRY']);
            const exit = parseFloat(lookup['ESTABS_EXIT']);

            if (!isNaN(entryRate)) {
                // BDS entry rate is already a percentage (e.g., 8.789 = 8.789%)
                // data.js stores as whole number (9.2 = 9.2%), match that format
                entryByCounty[countyName][year] = parseFloat(entryRate.toFixed(1));
            }
            if (!isNaN(entry) && !isNaN(exit)) {
                // Net formation: compute (entry - exit) / total estabs * 100
                // Derive estabs from entry rate: estabs = entry / (entry_rate/100)
                if (!isNaN(entryRate) && entryRate > 0) {
                    const estabs = entry / (entryRate / 100);
                    const netRate = (entry - exit) / estabs * 100;
                    netByCounty[countyName][year] = parseFloat(netRate.toFixed(1));
                }
            }
        }

        const entryPoints = Object.values(entryByCounty).reduce((s, d) => s + Object.keys(d).length, 0);
        const netPoints = Object.values(netByCounty).reduce((s, d) => s + Object.keys(d).length, 0);
        console.log(`  -> entry: ${entryPoints}, net: ${netPoints} data points`);
        return {
            entry: entryPoints > 0 ? entryByCounty : null,
            net: netPoints > 0 ? netByCounty : null,
        };
    } catch (err) {
        console.log(`  FAIL: ${err.message}`);
        return { entry: null, net: null };
    }
}

// ===========================================================
// Main
// ===========================================================

function buildMetric(countyData, minYear) {
    if (!countyData) return null;

    const filteredData = {};
    for (const county of COUNTY_ORDER) {
        filteredData[county] = {};
        if (!countyData[county]) continue;
        for (const [year, val] of Object.entries(countyData[county])) {
            const y = parseInt(year);
            if (minYear && y < minYear) continue;
            if (val === null || val === undefined) continue;
            filteredData[county][year] = val;
        }
    }

    // Check we have meaningful data (at least 1 county with 3+ years)
    const maxPts = Math.max(...COUNTY_ORDER.map(c => Object.keys(filteredData[c]).length));
    if (maxPts < 3) return null;

    return {
        counties: COUNTY_ORDER,
        data: filteredData,
    };
}

// Metrics that carry a threshold toggle AND a County tab. renter_cost_burden_pct is
// currently the only one, so its 50%+ (severe) series must ship beside the 30%+ base.
const COUNTY_FETCHERS = {
    renter_cost_burden_pct: { base: fetchRenterCostBurden, variants: { '50': fetchRenterSevere } },
};

// Load the existing js/county-data.js back into an object (same shape the browser sees).
function loadExistingCountyData() {
    const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'county-data.js'), 'utf8');
    return new Function(src + '; return COUNTY_DATA;')();
}

// Restrict a built metric (base + any threshold variants) to a set of years, so a
// scoped rebuild can never silently introduce a year the rest of the file lacks.
function capMetricYears(metric, keepYears) {
    const cap = (dataObj) => {
        for (const county of Object.keys(dataObj)) {
            for (const y of Object.keys(dataObj[county])) {
                if (!keepYears.has(y)) delete dataObj[county][y];
            }
        }
    };
    cap(metric.data);
    if (metric.thresholdVariants) for (const v of Object.values(metric.thresholdVariants)) cap(v.data);
}

// Serialize one { "County": {year: val} } block at a given indent (one county per line),
// matching the historical hand-tuned formatting of js/county-data.js.
function serializeDataBlock(counties, dataObj, indent) {
    let out = `${indent}"data": {\n`;
    for (let c = 0; c < counties.length; c++) {
        out += `${indent}  "${counties[c]}": ${JSON.stringify(dataObj[counties[c]])}`;
        out += c < counties.length - 1 ? ',\n' : '\n';
    }
    out += `${indent}}`;
    return out;
}

// Write the whole COUNTY_DATA object. Flat metrics render exactly as before; a metric
// with `thresholdVariants` gets an extra block after its base data.
function writeCountyData(results) {
    const slugs = Object.keys(results);
    let output = 'const COUNTY_DATA = {\n';
    for (let s = 0; s < slugs.length; s++) {
        const metric = results[slugs[s]];
        output += `  "${slugs[s]}": {\n`;
        output += `    "counties": ${JSON.stringify(metric.counties)},\n`;
        output += serializeDataBlock(metric.counties, metric.data, '    ');
        if (metric.thresholdVariants) {
            output += ',\n    "thresholdVariants": {\n';
            const keys = Object.keys(metric.thresholdVariants);
            for (let k = 0; k < keys.length; k++) {
                output += `      "${keys[k]}": {\n`;
                output += serializeDataBlock(metric.counties, metric.thresholdVariants[keys[k]].data, '        ');
                output += '\n      }' + (k < keys.length - 1 ? ',\n' : '\n');
            }
            output += '    }';
        }
        output += '\n  }' + (s < slugs.length - 1 ? ',\n' : '\n');
    }
    output += '};\n';
    // Target path held in a variable (not inlined in the writeFileSync call) to match the
    // existing idiom and keep validate's writer-allowlist filename scan from false-matching
    // this script as a writer of the sibling data files it only mentions in comments.
    const outPath = path.join(__dirname, '..', 'js', 'county-data.js');
    fs.writeFileSync(outPath, output);
}

// Fetch + attach each registered threshold variant onto the built base metric.
async function attachThresholdVariants(results, want) {
    for (const [slug, spec] of Object.entries(COUNTY_FETCHERS)) {
        if ((want && !want(slug)) || !results[slug] || !spec.variants) continue;
        const tv = {};
        for (const [key, fn] of Object.entries(spec.variants)) {
            const vm = buildMetric(await fn());
            if (vm) tv[key] = { data: vm.data };
        }
        if (Object.keys(tv).length) results[slug].thresholdVariants = tv;
    }
}

// Re-fetch one metric's threshold variant(s) and merge into the existing file. The
// existing base series is PRESERVED untouched; only the new variant block is added,
// capped to the base's years. Keeps the change surgical (one metric, additive).
async function runScoped(slug) {
    const spec = COUNTY_FETCHERS[slug];
    if (!spec || !spec.variants) { console.error(`No threshold-variant fetcher registered for ${slug}.`); process.exit(1); }
    const existing = loadExistingCountyData();
    const entry = existing[slug];
    if (!entry) { console.error(`${slug} not found in existing js/county-data.js.`); process.exit(1); }
    const keepYears = new Set(Object.keys(Object.values(entry.data)[0]));

    const wrap = { [slug]: { counties: entry.counties, data: entry.data } };
    await attachThresholdVariants(wrap, null);
    if (!wrap[slug].thresholdVariants) { console.error(`Variant fetch produced no data; file left unchanged.`); process.exit(1); }
    capMetricYears(wrap[slug], keepYears);

    writeCountyData({ ...existing, [slug]: wrap[slug] });
    console.log(`Scoped: added thresholdVariants to ${slug} in js/county-data.js (base preserved, years ${[...keepYears].sort().join(', ')}).`);
}

async function main() {
    // Scoped single-metric rebuild: `node build-county-data.js <slug>` re-fetches just
    // that metric (and its threshold variants) and MERGES it into the existing file,
    // leaving every other metric byte-for-byte unchanged. Used to fix/add one metric
    // without a full multi-source refetch (and without pulling in a newly-released year).
    const SCOPE = process.argv[2] || null;
    if (SCOPE) return runScoped(SCOPE);

    console.log('Building county-level data for Hawaii...\n');

    const results = {};

    // 1. BLS: Unemployment rate
    const unemployment = await fetchUnemploymentRate();
    if (unemployment) results['unemployment_rate'] = buildMetric(unemployment);

    // 2. Census ACS metrics (sequential to avoid rate limits)
    const acsMetrics = [
        ['ba_or_higher_pct', fetchBaOrHigher],
        ['broadband_subscription_pct', fetchBroadband],
        ['renter_cost_burden_pct', fetchRenterCostBurden],
        ['uninsured_rate', fetchUninsured],
        ['home_price_to_income', fetchHomePriceToIncome],
        ['labor_force_participation', fetchLaborForceParticipation],
    ];

    for (const [slug, fn] of acsMetrics) {
        try {
            const data = await fn();
            if (data) {
                const metric = buildMetric(data);
                if (metric) results[slug] = metric;
            }
        } catch (err) {
            console.log(`  ERROR ${slug}: ${err.message}`);
        }
    }

    // 3. BEA: Per capita income (trim to 2008+, matching data.js range)
    const income = await fetchPerCapitaIncome();
    if (income) {
        const metric = buildMetric(income, 2008);
        if (metric) results['real_per_capita_income'] = metric;
    }

    // 4. Census PEP: Net domestic migration
    const migration = await fetchNetDomesticMigration();
    if (migration) {
        const metric = buildMetric(migration, 2010);
        if (metric) results['net_domestic_migration_rate'] = metric;
    }

    // 5. Census BDS: Business dynamics (trim to 2000+)
    const bds = await fetchBusinessDynamics();
    if (bds.entry) {
        const metric = buildMetric(bds.entry, 2000);
        if (metric) results['estabs_entry_rate'] = metric;
    }
    if (bds.net) {
        const metric = buildMetric(bds.net, 2000);
        if (metric) results['net_employer_formation'] = metric;
    }

    // Threshold variants (e.g. renter cost burden 50%+) so the full rebuild ships them
    // too — otherwise the next scheduled refresh would wipe the County tab's toggle data.
    await attachThresholdVariants(results, null);

    // Floor check: every metric in EXPECTED_METRICS must be present.
    // If any are missing, a fetcher silently dropped its metric (most commonly
    // because the source returned HTML / a 5xx page that the try/catch
    // swallowed). Exit non-zero WITHOUT writing so the existing county-data.js
    // stays intact; the GitHub Actions workflow will open an issue instead of
    // a PR with a truncated file.
    const missingExpected = EXPECTED_METRICS.filter(m => !results[m]);
    if (missingExpected.length > 0) {
        console.error(`\nERROR: ${missingExpected.length} of ${EXPECTED_METRICS.length} expected metrics missing from results:`);
        for (const m of missingExpected) console.error(`  - ${m}`);
        console.error(`\nProduced: ${Object.keys(results).join(', ') || '(none)'}`);
        console.error(`\nNot writing js/county-data.js. The on-disk file is unchanged.`);
        console.error(`Likely cause: one or more federal APIs returned HTML/5xx during fetch.`);
        console.error(`Re-run after confirming Census ACS, PEP, BDS, BEA, and BLS LAUS endpoints respond with JSON.`);
        process.exit(1);
    }

    // Write output
    writeCountyData(results);

    // Summary
    const slugs = Object.keys(results);
    console.log(`\nDone! ${slugs.length} metrics written to js/county-data.js`);
    for (const slug of slugs) {
        const metric = results[slug];
        const allYears = new Set();
        for (const county of metric.counties) {
            Object.keys(metric.data[county]).forEach(y => allYears.add(y));
        }
        const years = [...allYears].sort();
        console.log(`  ${slug}: ${years[0]}-${years[years.length - 1]} (${years.length} years)`);
    }

    // Note metrics that couldn't be fetched
    const targetMetrics = [
        'unemployment_rate', 'labor_force_participation', 'ba_or_higher_pct',
        'broadband_subscription_pct', 'renter_cost_burden_pct', 'uninsured_rate',
        'home_price_to_income', 'real_per_capita_income',
        'net_domestic_migration_rate', 'estabs_entry_rate', 'net_employer_formation',
        'violent_crime_rate', 'property_crime_rate', 'pcp_per_100k', 'suicide_rate',
        'unsheltered_homeless_rate', 'voter_participation_rate',
    ];
    const missing = targetMetrics.filter(m => !results[m]);
    if (missing.length > 0) {
        console.log(`\nMetrics needing manual data: ${missing.join(', ')}`);
    }
}

main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
