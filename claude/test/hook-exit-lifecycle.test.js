
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { requestJson } = require('../hooks/update-https.js');

const claude = path.resolve(__dirname, '../hooks');
const mirror = path.resolve(__dirname, '../../codex-hooks/hooks');
const codex = fs.existsSync(mirror) ? mirror : path.resolve(__dirname, '../../codex-plugins/priors-hooks/hooks');
const hooks = ['session-start.js', 'user-prompt-submit.js', 'conversation-end.js', 'post-tool-save.js', 'compact.js'];
const deadline = 2000;

function fixtureEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-hook-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|TEMP|TMP)$/i.test(key))),
  HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, PLUGIN_DATA: path.join(dir, 'plugin-data'),
  PRIORS_PLUGIN_UPDATE_STATE_FILE: path.join(dir, 'updates.json'),
  PRIORS_PLUGIN_UPDATE_URL: 'http://127.0.0.1:1/disabled',
  PRIORS_CORE_PLUGIN_UPDATE_URL: 'http://127.0.0.1:1/disabled', PRIORS_AUTO_RECALL: '0' };
}

function runHook(file, env) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file], { env, cwd: env.HOME, windowsHide: true });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end('{}');
    const timer = setTimeout(() => child.kill(), deadline);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr, elapsed: performance.now() - started });
    });
  });
}

function checkExit(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.ok(result.elapsed < deadline, 'hook elapsed ms: ' + Math.round(result.elapsed));
}

for (const [client, dir] of [['Claude', claude], ['Codex', codex]]) {
  test(client + ' registered hooks all exit cleanly three times', async t => {
    const env = fixtureEnv(t);
    for (const name of hooks) {
      for (let count = 0; count < 3; count++) checkExit(await runHook(path.join(dir, name), env));
    }
  });
}

test('both SessionStart hooks close unfinished TLS requests on deadline', async t => {
  const env = fixtureEnv(t);
  const sockets = new Set();
  let opened = 0;
  const server = net.createServer(socket => {
    opened++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.resume(); // Receive ClientHello but deliberately never answer it.
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = 'https://127.0.0.1:' + server.address().port;
  const core = path.join(env.CODEX_HOME, 'plugins/cache/priors/priors/1.0.0/.codex-plugin');
  fs.mkdirSync(core, { recursive: true });
  fs.writeFileSync(path.join(core, 'plugin.json'), JSON.stringify({ name: 'priors', version: '1.0.0' }));
  const network = { ...env, PRIORS_PLUGIN_UPDATE_URL: url + '/hooks',
    PRIORS_CORE_PLUGIN_UPDATE_URL: url + '/core', PRIORS_PLUGIN_UPDATE_ALLOWED_HOSTS: '127.0.0.1',
    PRIORS_MCP_URL: url + '/mcp', PRIORS_MCP_ALLOWED_HOSTS: '127.0.0.1',
    PRIORS_TOKEN_CODEX_V1: 'synthetic-token', PRIORS_PLUGIN_UPDATE_TIMEOUT_MS: '150' };
  for (const [dir, expected] of [[claude, 1], [codex, 3]]) {
    for (let count = 0; count < 3; count++) {
      const start = opened;
      checkExit(await runHook(path.join(dir, 'session-start.js'), network));
      assert.equal(opened - start, expected);
    }
  }
  // Peer close events from all cancelled requests are visible to the fixture.
  for (let step = 0; sockets.size && step < 20; step++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sockets.size, 0);
});

test('bounded HTTPS reads JSON, rejects redirects and oversized streams, and never pools sockets', async t => {
  let variant = 'ok';
  let destroyed = 0;
  let calls = 0;
  t.mock.method(https, 'request', (_url, options, accept) => {
    calls++;
    assert.equal(options.agent, false);
    assert.equal(options.headers.connection, 'close');
    const req = new EventEmitter();
    const res = new PassThrough();
    req.destroy = () => { destroyed++; res.destroy(); };
    req.end = () => {
      res.statusCode = variant === 'redirect' ? 302 : 200;
      accept(res);
      if (variant === 'ok') res.end('{"version":"1.0.0"}');
      if (variant === 'too-big') res.write(Buffer.alloc(64 * 1024 + 1));
    };
    return req;
  });
  const url = new URL('https://example.invalid/update');
  assert.deepEqual(await requestJson(url), { version: '1.0.0' });
  variant = 'redirect';
  assert.equal(await requestJson(url), null);
  variant = 'too-big';
  assert.equal(await requestJson(url), null);
  assert.equal(destroyed, 2);
  assert.equal(calls, 3);
});
