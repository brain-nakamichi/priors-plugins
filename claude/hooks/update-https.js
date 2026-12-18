'use strict';

const https = require('node:https');
const MAX_BYTES = 64 * 1024;
const DEADLINE_MS = 1500;

// No pooled socket outlives the check. Destroy the request on every early exit
// and let Node flush stdout and finish TLS teardown naturally.
function requestJson(url, { method = 'GET', headers = {}, body, timeout } = {}) {
  if (url.protocol !== 'https:' || url.username || url.password) return Promise.resolve(null);
  const requested = Number(timeout);
  const ms = Number.isFinite(requested) && requested > 0 ? Math.min(requested, DEADLINE_MS) : DEADLINE_MS;
  return new Promise(resolve => {
    let req;
    let settled = false;
    const timer = setTimeout(() => finish(null, true), ms);
    function finish(result, destroy = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (destroy) req?.destroy();
      resolve(result);
    }
    try {
      req = https.request(url, { method, agent: false, headers: { ...headers, connection: 'close' } }, res => {
        res.on('error', () => finish(null, true));
        res.on('close', () => finish(null, true));
        if (res.statusCode < 200 || res.statusCode >= 300) { finish(null, true); return; }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_BYTES) { finish(null, true); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          try { finish(JSON.parse(Buffer.concat(chunks, size).toString('utf8'))); }
          catch { finish(null); }
        });
      });
      req.on('error', () => finish(null, true));
      req.end(body);
    } catch { finish(null, true); }
  });
}

module.exports = { requestJson };
