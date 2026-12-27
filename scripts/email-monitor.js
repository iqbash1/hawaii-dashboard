// scripts/email-monitor.js
// Read-only view of the email subscription system for the weekly health
// check (scripts/health-check.js) and the weekly GA4 email
// (scripts/ga4-hawaii-report.js). Talks to Resend through the same
// helper the senders use; needs RESEND_API_KEY and RESEND_SEGMENT_ID.
//
// The pure functions (readerStats, dailyEmailStatus, postEmailStatus,
// dispatchStatus) take
// plain data so tests/email-monitor.test.js can exercise every verdict.
'use strict';

const path = require('path');
const { SITE, resend } = require('./email-template');

const DOMAIN = 'hawaiidashboard.org';
// Posts published before the senders existed never got an email; do not
// flag them.
const EMAIL_SINCE = '2026-09-09';
const DAY = 86400000;

// ---- Resend reads ----------------------------------------------------------

async function listSegmentContacts(segmentId = process.env.RESEND_SEGMENT_ID) {
    const all = [];
    let after = '';
    for (let page = 0; page < 50; page++) {
        const data = await resend('GET', `/segments/${segmentId}/contacts?limit=100${after ? `&after=${after}` : ''}`);
        all.push(...(data.data || []));
        if (!data.has_more || !all.length) break;
        after = all[all.length - 1].id;
    }
    return all;
}

async function listBroadcasts() {
    return (await resend('GET', '/broadcasts?limit=100')).data || [];
}

async function domainStatus() {
    const d = ((await resend('GET', '/domains')).data || []).find(x => x.name === DOMAIN);
    return d ? d.status : 'missing';
}

// ---- pure verdicts ---------------------------------------------------------

/** Reader counts from a contact list: active vs unsubscribed, and signups by recency. */
function readerStats(contacts, now = Date.now()) {
    const active = contacts.filter(c => !c.unsubscribed);
    const since = days => contacts.filter(c => c.created_at && now - Date.parse(c.created_at) <= days * DAY).length;
    return { total: contacts.length, active: active.length, unsubscribed: contacts.length - active.length, newLast7: since(7), newLast28: since(28) };
}

/** Did today's question go out? `todayHst` is a YYYY-MM-DD in Hawaiʻi time. */
function dailyEmailStatus(broadcasts, todayHst, now = Date.now()) {
    const yesterday = new Date(Date.parse(todayHst) - DAY).toISOString().slice(0, 10);
    const byName = name => broadcasts.find(b => b.name === name);
    const today = byName(`qotd-${todayHst}`);
    if (today) {
        if (today.status === 'sent') return { status: 'green', detail: `today's question sent (${todayHst})` };
        // Broadcasts are created from 01:00 HST for a 06:00 HST send, so until then
        // "scheduled" is the healthy state (half an hour's grace for Resend).
        if (today.status === 'scheduled' && now < Date.parse(`${todayHst}T06:30:00-10:00`)) return { status: 'green', detail: `today's question is scheduled for 06:00 HST (${todayHst})` };
        return { status: 'yellow', detail: `today's question is "${today.status}", not sent yet (${todayHst})` };
    }
    if (byName(`qotd-${yesterday}`)) return { status: 'yellow', detail: `no broadcast for today (${todayHst}) yet; yesterday's went out` };
    return { status: 'red', detail: `no daily broadcast for ${todayHst} or ${yesterday}: the 01:00 HST workflow is not running` };
}

/**
 * Has every post published since the senders went live had its email?
 * A post gets its broadcast the day it lands (scheduled for the next day),
 * so anything older than two days without one is a miss.
 */
function postEmailStatus(posts, broadcasts, now = Date.now()) {
    const due = posts.filter(p => p.date >= EMAIL_SINCE && now - Date.parse(p.date) > 2 * DAY);
    const missing = due.filter(p => !broadcasts.some(b => b.name === `otc-${p.slug}`));
    if (missing.length) return { status: 'yellow', detail: `no email for post ${missing.map(p => p.slug).join(', ')}` };
    const latest = posts.filter(p => p.date >= EMAIL_SINCE).map(p => broadcasts.find(b => b.name === `otc-${p.slug}`)).find(Boolean);
    return { status: 'green', detail: latest ? `last post email ${latest.name} ${latest.status}` : 'no post published since the senders went live' };
}

/**
 * Is the Cloudflare cron still starting the daily workflow, and how long has
 * its GitHub token got? `runs` are workflow_dispatch runs of
 * qotd-daily-email.yml ({ displayTitle, createdAt }); the cron's runs are
 * titled "... (cron, token expires YYYY-MM-DD|never)" (worker-cron.mjs).
 * Hand-started runs carry no such title, so they cannot mask a dead cron:
 * the first token expired on 2026-12-03 and GitHub's late backup schedule
 * kept emails trickling out, so nothing flagged it for four days.
 */
function dispatchStatus(runs, now = Date.now()) {
    const cron = runs
        .map(r => ({ at: Date.parse(r.createdAt), m: /\(cron, token expires (\d{4}-\d{2}-\d{2}|never)\)/.exec(r.displayTitle || '') }))
        .filter(r => r.m && r.at)
        .sort((a, b) => b.at - a.at);
    if (!cron.length || now - cron[0].at > 26 * 3600000) {
        const since = cron.length ? ` since ${new Date(cron[0].at).toISOString().slice(0, 10)}` : '';
        return { status: 'red', detail: `Cloudflare cron has not started the daily email${since}: check the Worker's GITHUB_DISPATCH_TOKEN` };
    }
    const expires = cron[0].m[1];
    if (expires === 'never') return { status: 'green', detail: 'cron on time (token never expires)' };
    const daysLeft = Math.floor((Date.parse(expires) - now) / DAY);
    if (daysLeft < 0) return { status: 'red', detail: `cron token expired ${expires}` };
    if (daysLeft <= 14) return { status: 'yellow', detail: `cron token expires ${expires} (${daysLeft} days): renew GITHUB_DISPATCH_TOKEN` };
    return { status: 'green', detail: `cron on time (token expires ${expires})` };
}

/** workflow_dispatch runs of the daily workflow, via gh; null when gh is unavailable. */
function listDispatchRuns() {
    const r = require('child_process').spawnSync('gh', ['run', 'list', '--workflow', 'qotd-daily-email.yml', '--event', 'workflow_dispatch',
        '--limit', '20', '--json', 'displayTitle,createdAt'], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
}

/**
 * GET /api/subscribe, which the Worker answers 405 (it is POST-only). Returns
 * the status code, or null when the route could not be reached at all.
 *
 * The distinction matters: this previously collapsed a network failure to 0 and
 * then reported "signup route answered nothing instead of 405" as RED, which
 * claims the signup route is down when the only thing that failed was our own
 * ability to reach it. Unreachable is "not checked", not "broken".
 */
async function probeSignupRoute(attempts = 3) {
    for (let i = 0; i < attempts; i++) {
        if (i) await new Promise(r => setTimeout(r, 1000 * i));
        try {
            return (await fetch(`${SITE}/api/subscribe`)).status;
        } catch { /* network-level failure; retry */ }
    }
    return null;
}

// ---- composed check for the health digest ----------------------------------

async function subscriptionHealth() {
    if (!process.env.RESEND_API_KEY || !process.env.RESEND_SEGMENT_ID) return { status: 'yellow', detail: 'RESEND_API_KEY / RESEND_SEGMENT_ID not set; nothing checked' };
    const todayHst = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Honolulu' });
    const [domain, contacts, broadcasts] = await Promise.all([domainStatus(), listSegmentContacts(), listBroadcasts()]);
    const posts = require(path.join(process.cwd(), 'js/otc-posts.js')).OTC_POSTS || [];
    const readers = readerStats(contacts);
    const daily = dailyEmailStatus(broadcasts, todayHst);
    const post = postEmailStatus(posts, broadcasts);
    const signup = await probeSignupRoute();
    const runs = listDispatchRuns();

    const parts = [];
    const worst = [];
    if (domain !== 'verified') { parts.push(`domain ${domain}`); worst.push('red'); } else parts.push('domain verified');
    parts.push(`${readers.active} active reader${readers.active === 1 ? '' : 's'} (${readers.newLast7} new this week, ${readers.unsubscribed} unsubscribed)`);
    parts.push(daily.detail); worst.push(daily.status);
    if (runs === null) { parts.push('cron dispatch not checked (gh unavailable)'); worst.push('yellow'); }
    else { const d = dispatchStatus(runs); parts.push(d.detail); worst.push(d.status); }
    parts.push(post.detail); worst.push(post.status);
    if (signup === null) { parts.push('signup route unreachable from here, not checked'); worst.push('yellow'); }
    else if (signup !== 405) { parts.push(`signup route answered ${signup} instead of 405`); worst.push('red'); }
    else parts.push('signup route up');
    const status = worst.includes('red') ? 'red' : worst.includes('yellow') ? 'yellow' : 'green';
    return { status, detail: parts.join(' · '), readers };
}

module.exports = { EMAIL_SINCE, listSegmentContacts, listBroadcasts, domainStatus, readerStats, dailyEmailStatus, postEmailStatus, dispatchStatus, subscriptionHealth };

if (require.main === module) {
    subscriptionHealth().then(r => { console.log(r); }).catch(err => { console.error(err.message || err); process.exit(1); });
}

