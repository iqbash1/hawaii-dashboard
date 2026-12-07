// ============================================================
// Unit tests for worker-cron.mjs: the Cloudflare Cron Trigger that
// starts the daily question email workflow via workflow_dispatch.
// Run with: node --test cron.test.js  (Node 20+)
// ============================================================

const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

let lib, calls, status, expiry;
before(async () => { lib = await import('../worker-cron.mjs'); });
beforeEach(() => {
    calls = [];
    status = 204;
    expiry = '2027-12-01 08:00:00 UTC';
    globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        if (status !== 204) return new Response('{"message":"Bad credentials"}', { status });
        if (init.method === 'POST') return new Response(null, { status: 204 });
        return new Response('{}', { status: 200, headers: expiry ? { 'github-authentication-token-expiration': expiry } : {} });
    };
});

describe('dispatchQotdWorkflow', () => {
    it('dispatches the daily question workflow on main with the token expiry', async () => {
        await lib.dispatchQotdWorkflow({ GITHUB_DISPATCH_TOKEN: 'tok' });
        assert.equal(calls.length, 2);
        assert.match(calls[0].url, /\/actions\/workflows\/qotd-daily-email\.yml$/);
        assert.match(calls[1].url, /\/repos\/iqbash1\/hawaii-dashboard\/actions\/workflows\/qotd-daily-email\.yml\/dispatches$/);
        assert.equal(calls[1].init.method, 'POST');
        assert.equal(calls[1].init.headers.Authorization, 'Bearer tok');
        assert.deepEqual(JSON.parse(calls[1].init.body), { ref: 'main', inputs: { cron_token_expires: '2027-12-01' } });
    });

    it('reports "never" for a token without an expiry', async () => {
        expiry = null;
        await lib.dispatchQotdWorkflow({ GITHUB_DISPATCH_TOKEN: 'tok' });
        assert.deepEqual(JSON.parse(calls[1].init.body).inputs, { cron_token_expires: 'never' });
    });

    it('throws on a non-204 answer so the cron event shows as failed', async () => {
        status = 401;
        await assert.rejects(lib.dispatchQotdWorkflow({ GITHUB_DISPATCH_TOKEN: 'bad' }), /HTTP 401/);
    });

    it('throws without calling GitHub when the token is missing', async () => {
        await assert.rejects(lib.dispatchQotdWorkflow({}), /GITHUB_DISPATCH_TOKEN/);
        assert.equal(calls.length, 0);
    });
});
