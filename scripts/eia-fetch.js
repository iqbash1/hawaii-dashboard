/**
 * EIA API requests go through curl. Since 2026-12-28 api.eia.gov's edge
 * returns 403 to every Node client (fetch, https and http2, whatever the
 * headers) while curl with the same key and URL gets 200.
 * The URL is passed on stdin so the API key never shows in the process list.
 */
const { execFile } = require('child_process');

function fetchEIAJson(url) {
    return new Promise((resolve, reject) => {
        const child = execFile('curl',
            ['--silent', '--show-error', '--fail', '--globoff', '--max-time', '60',
                '--retry', '3', '--config', '-'],
            { maxBuffer: 64 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err) return reject(new Error(`EIA request failed: ${stderr.trim() || err.code}`));
                try { resolve(JSON.parse(stdout)); } catch { reject(new Error('EIA returned non-JSON')); }
            });
        child.stdin.end(`url = "${url}"\n`);
    });
}

module.exports = { fetchEIAJson };
