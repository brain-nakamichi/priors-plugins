const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const https = require('node:https');
const tls = require('node:tls');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { safeName, mediaType, MAX_BYTES } = require('../scripts/asset-transfer.js');
const run = promisify(execFile);
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^PRIORS_/iu.test(name)));


test('asset transfer keeps safe filenames and known media types', () => {
  assert.equal(safeName('folder/report.md'), 'report.md');
  assert.equal(mediaType('report.md'), 'text/markdown');
  assert.equal(mediaType('sheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(MAX_BYTES, 4_500_000);
  assert.throws(() => safeName('bad:name.txt'), /invalid_filename/);
});

test('asset transfer publish/fetch roundtrip preserves bytes', async () => {
  const assetId = 'asset-test-1';
  let bytes = Buffer.alloc(0);
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url === '/begin' && req.method === 'POST') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ upload_id: 'upload-test-1' })); return; }
    if (req.url === '/upload-test-1/upload' && req.method === 'PUT') { bytes = Buffer.concat(chunks); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ asset_id: assetId, state: 'available' })); return; }
    if (req.url === `/${assetId}/status` && req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ asset_id: assetId, state: 'available', byte_size: bytes.length, original_filename: 'probe.md', content_hash: require('node:crypto').createHash('sha256').update(bytes).digest('hex') })); return; }
    if (req.url === `/${assetId}/content` && req.method === 'GET') { res.setHeader('content-type', 'text/markdown'); res.end(bytes); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-test-'));
  const source = path.join(dir, 'probe.md'); const target = path.join(dir, 'download.md'); const state = path.join(dir, 'state.json');
  await fs.writeFile(source, Buffer.from('roundtrip\n', 'utf8'));
  const port = server.address().port;
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: `http://127.0.0.1:${port}`, PRIORS_ASSET_TOKEN: 'test-token', PRIORS_ASSET_TRANSFER_STATE: state };
  try {
    const sent=await run(process.execPath, ['scripts/asset-transfer.js', 'publish', source, 'theme-test', 'op-test'], { cwd: path.resolve(__dirname, '..'), env });
    assert.equal(JSON.parse(sent.stdout).detail_url, 'http://127.0.0.1:'+port+'/#/assets/'+assetId);
    const replay=await run(process.execPath, ['scripts/asset-transfer.js', 'resume', 'op-test', 'theme-test'], { cwd: path.resolve(__dirname, '..'), env });
    assert.equal(JSON.parse(replay.stdout).detail_url,JSON.parse(sent.stdout).detail_url);
    await run(process.execPath, ['scripts/asset-transfer.js', 'fetch', assetId, target], { cwd: path.resolve(__dirname, '..'), env });
    assert.deepEqual(await fs.readFile(source), await fs.readFile(target));
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset fetch requires an explicit destination and refuses existing paths before network access', async (t) => {
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; res.statusCode = 500; res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-fetch-path-'));
  const existing = path.join(dir, 'existing.md'); const state = path.join(dir, 'state.json');
  await fs.writeFile(existing, 'keep this file');
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:' + server.address().port, PRIORS_ASSET_TOKEN: 'fetch-token', PRIORS_ASSET_TRANSFER_STATE: state };
  const fetch = (args) => run(process.execPath, ['scripts/asset-transfer.js', 'fetch', 'asset-fetch', ...args], { cwd: path.resolve(__dirname, '..'), env });
  try {
    await assert.rejects(fetch([]), /asset_destination_required/);
    await assert.rejects(fetch([existing]), /asset_destination_exists/);
    assert.equal(await fs.readFile(existing, 'utf8'), 'keep this file');
    assert.equal(requests, 0);

    const sentinel = path.join(dir, 'sentinel.md'); const link = path.join(dir, 'link.md');
    await fs.writeFile(sentinel, 'symlink target stays unchanged');
    try { await fs.symlink(sentinel, link, 'file'); }
    catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) { t.skip('symlink creation is not permitted here'); return; }
      throw error;
    }
    await assert.rejects(fetch([link]), /asset_destination_exists/);
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'symlink target stays unchanged');
    assert.equal(requests, 0);
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset fetch rejects Windows reserved metadata names before downloading content', async () => {
  const reserved = ['CON', 'prn', 'nul.txt', 'Aux.tar.gz', 'COM1.md', 'COM9.old.ext', 'lpt1', 'lpt9.', 'con .txt'];
  let contentRequests = 0;
  let filename = reserved[0];
  const server = http.createServer((req, res) => {
    if (req.url === '/asset-reserved/status') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ state: 'available', byte_size: 1, original_filename: filename }));
      return;
    }
    if (req.url === '/asset-reserved/content') contentRequests++;
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-reserved-'));
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:' + server.address().port, PRIORS_ASSET_TOKEN: 'fetch-token', PRIORS_ASSET_TRANSFER_STATE: path.join(dir, 'state.json') };
  try {
    for (let index = 0; index < reserved.length; index++) {
      filename = reserved[index];
      const target = path.join(dir, 'download-' + index + '.bin');
      await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'fetch', 'asset-reserved', target], { cwd: path.resolve(__dirname, '..'), env }), /invalid_filename/);
      assert.equal(await fs.stat(target).then(() => true, () => false), false);
    }
    assert.equal(contentRequests, 0);
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset fetch exclusively installs output and removes its temp file after a destination race', async () => {
  let target = '';
  const body = Buffer.from('download bytes');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/asset-race/status') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ state: 'available', byte_size: body.length, original_filename: 'remote.md' }));
      return;
    }
    if (req.url === '/asset-race/content') {
      await fs.writeFile(target, 'raced-in file');
      res.end(body);
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-race-'));
  target = path.join(dir, 'download.md');
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:' + server.address().port, PRIORS_ASSET_TOKEN: 'fetch-token', PRIORS_ASSET_TRANSFER_STATE: path.join(dir, 'state.json') };
  try {
    await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'fetch', 'asset-race', target], { cwd: path.resolve(__dirname, '..'), env }), /asset_destination_exists/);
    assert.equal(await fs.readFile(target, 'utf8'), 'raced-in file');
    assert.deepEqual((await fs.readdir(dir)).filter((name) => name.includes('.tmp-')), []);
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset transfer does not mark a failed scan as available', async () => {
  const server = http.createServer(async (req, res) => {
    if (req.url === '/begin' && req.method === 'POST') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ upload_id: 'upload-failed-1' })); return; }
    if (req.url === '/upload-failed-1/upload' && req.method === 'PUT') { for await (const _chunk of req) {} res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ asset_id: 'asset-failed-1', state: 'failed' })); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-failed-'));
  const source = path.join(dir, 'probe.md'); const state = path.join(dir, 'state.json');
  await fs.writeFile(source, Buffer.from('blocked\n', 'utf8'));
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: `http://127.0.0.1:${server.address().port}`, PRIORS_ASSET_TOKEN: 'test-token', PRIORS_ASSET_TRANSFER_STATE: state };
  try {
    await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'publish', source, 'theme-test', 'op-failed'], { cwd: path.resolve(__dirname, '..'), env }), /asset_not_available/);
    const saved = JSON.parse(await fs.readFile(state, 'utf8'));
    assert.equal(saved['op-failed'].stage, 'failed');
    assert.equal(saved['op-failed'].failure_state, 'failed');
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset transfer replay and resume require the original scope and payload', async () => {
  let begins = 0; let uploads = 0; let requests = 0;
  const server = http.createServer(async (req, res) => {
    requests++;
    if(req.method==='GET'&&req.url.endsWith('/status')){res.end(JSON.stringify({state:'available'}));return;}
    if (req.url === '/begin' && req.method === 'POST') {
      begins++; for await (const _chunk of req) {}
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ upload_id: `upload-${begins}` })); return;
    }
    if (req.url.endsWith('/upload') && req.method === 'PUT') {
      uploads++; for await (const _chunk of req) {}
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ asset_id: 'asset-bound', state: 'available' })); return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-binding-'));
  const source = path.join(dir, 'original.md'); const renamed = path.join(dir, 'renamed.md'); const state = path.join(dir, 'state.json');
  await fs.writeFile(source, 'same bytes\n'); await fs.writeFile(renamed, 'same bytes\n');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: endpoint, PRIORS_ASSET_TOKEN: 'binding-token-a', PRIORS_ASSET_TRANSFER_STATE: state };
  const publish = (file, theme, token = 'binding-token-a', target = endpoint) => run(process.execPath,
    ['scripts/asset-transfer.js', 'publish', file, theme, 'op-bound'], { cwd: path.resolve(__dirname, '..'), env: { ...env, PRIORS_ASSET_TOKEN: token, PRIORS_ASSET_ENDPOINT: target } });
  const resume = (theme, token = 'binding-token-a', target = endpoint) => run(process.execPath,
    ['scripts/asset-transfer.js', 'resume', 'op-bound', theme], { cwd: path.resolve(__dirname, '..'), env: { ...env, PRIORS_ASSET_TOKEN: token, PRIORS_ASSET_ENDPOINT: target } });
  try {
    const first = await publish(source, 'theme-a');
    assert.equal(first.stdout.includes('credential_fingerprint'), false);
    assert.equal(first.stdout.includes('endpoint_fingerprint'), false);
    const saved = JSON.parse(await fs.readFile(state, 'utf8'))['op-bound'];
    assert.equal(saved.credential_fingerprint.includes('binding-token-a'), false);
    assert.equal(JSON.stringify(saved).includes('binding-token-a'), false);
    await publish(source, 'theme-a');
    await assert.rejects(publish(source, 'theme-b'), /asset_transfer_scope_mismatch/);
    await assert.rejects(publish(source, 'theme-a', 'binding-token-b'), /asset_transfer_scope_mismatch/);
    await assert.rejects(publish(source, 'theme-a', 'binding-token-a', 'http://127.0.0.1:1'), /asset_transfer_scope_mismatch/);
    await assert.rejects(publish(renamed, 'theme-a'), /asset_transfer_payload_mismatch/);
    await assert.rejects(resume('theme-b'), /asset_transfer_scope_mismatch/);
    await assert.rejects(resume('theme-a', 'binding-token-b'), /asset_transfer_scope_mismatch/);
    await assert.rejects(resume('theme-a', 'binding-token-a', 'http://127.0.0.1:1'), /asset_transfer_scope_mismatch/);
    await resume('theme-a');
    for (const malformed of [endpoint + '#fragment', endpoint + '#', endpoint + '?mode=other', endpoint + '?']) {
      const before = requests;
      await assert.rejects(publish(source, 'theme-a', 'binding-token-a', malformed), /asset_transfer_config_invalid/);
      await assert.rejects(resume('theme-a', 'binding-token-a', malformed), /asset_transfer_config_invalid/);
      assert.equal(requests, before, 'invalid endpoint made a request');
    }
    await fs.writeFile(source, 'edited bytes\n');
    await assert.rejects(resume('theme-a'), /asset_transfer_payload_mismatch/);
    assert.equal(begins, 1); assert.equal(uploads, 1);
  } finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset transfer refuses legacy unbound state rows', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-legacy-'));
  const source = path.join(dir, 'probe.md'); const state = path.join(dir, 'state.json');
  await fs.writeFile(source, 'legacy\n');
  await fs.writeFile(state, JSON.stringify({ old: { operation_id: 'old', stage: 'available', sha256: 'anything', local_path: source } }));
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:1', PRIORS_ASSET_TOKEN: 'legacy-test', PRIORS_ASSET_TRANSFER_STATE: state };
  try { await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'publish', source, 'theme-test', 'old'], { cwd: path.resolve(__dirname, '..'), env }), /asset_transfer_legacy_binding_missing/); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('asset transfer never falls back to a client memory token', async () => {
  const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:1', PRIORS_ASSET_TOKEN: '', PRIORS_TOKEN_CLAUDE_V1: 'client-token', PRIORS_TOKEN_CODEX_V1: 'other-client-token' };
  await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'publish', 'missing.md', 'theme-test', 'op-token'], { cwd: path.resolve(__dirname, '..'), env }), /ENOENT/);
  // The helper checks its explicit Asset token before making a request once a file exists.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-token-')); const source = path.join(dir, 'probe.md');
  await fs.writeFile(source, 'token boundary\n');
  try { await assert.rejects(run(process.execPath, ['scripts/asset-transfer.js', 'publish', source, 'theme-test', 'op-token'], { cwd: path.resolve(__dirname, '..'), env }), /asset_transfer_config_missing/); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
});

const {codexRoot}=require('./sibling-fixtures.js');
const codexTransfer=codexRoot && path.join(codexRoot,'scripts/asset-transfer.js');
const claudeTransfer = path.resolve(__dirname, '../scripts/asset-transfer.js');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

async function listenFixture(t, server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}
async function transferFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-asset-contract-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const env = {...cleanEnv(), PRIORS_ASSET_TOKEN:'fixture-claude', PRIORS_ASSET_TOKEN_CODEX:'fixture-codex',
    PRIORS_ASSET_TRANSFER_STATE:path.join(dir, 'transfers.json')};
  return {dir, env};
}
async function transferError(args, env) {
  try { await run(process.execPath, args, {env}); }
  catch (error) {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.doesNotMatch(error.stderr, /fixture-claude|fixture-codex|127\.0\.0\.1|server-private-body|private-path/u);
    return JSON.parse(error.stderr);
  }
  assert.fail('expected a failed transfer');
}

test('asset clients differ only by their credential name', async () => {
  const claude = await fs.readFile(claudeTransfer, 'utf8');
  const codex = await fs.readFile(codexTransfer, 'utf8');
  assert.notEqual(claude, codex);
  assert.equal(codex.replace("const TOKEN_ENV = 'PRIORS_ASSET_TOKEN_CODEX';", "const TOKEN_ENV = 'PRIORS_ASSET_TOKEN';"),
    claude);
});

test('asset clients use their own credential even when both are present', async t => {
  const {dir, env} = await transferFixture(t);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(sha256(req.headers.authorization || ''));
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(req.url === '/begin' ? '{"upload_id":"u"}' : '{"state":"available","asset_id":"a"}');
  });
  env.PRIORS_ASSET_ENDPOINT = 'http://127.0.0.1:' + await listenFixture(t, server);
  const source = path.join(dir, 'sample.txt');
  await fs.writeFile(source, 'synthetic asset');
  await run(process.execPath, [claudeTransfer, 'publish', source, 'theme', 'op-claude'], {env});
  await run(process.execPath, [codexTransfer, 'publish', source, 'theme', 'op-codex'], {env});
  assert.deepEqual(seen, ['fixture-claude','fixture-claude','fixture-codex','fixture-codex'].map(v => sha256('Bearer ' + v)));
  for (const [script, name] of [[claudeTransfer,'PRIORS_ASSET_TOKEN'], [codexTransfer,'PRIORS_ASSET_TOKEN_CODEX']]) {
    const result = await transferError([script,'fetch','a',path.join(dir,'missing.txt')], {...env, [name]:''});
    assert.deepEqual([result.error,result.stage,result.kind], ['asset_transfer_config_missing','config','configuration']);
    assert.ok(result.hint.endsWith(name + '.'));
  }
  assert.equal(seen.length, 4);
});

test('asset help and wrong argument shapes display the three usages without connecting', async t => {
  const {dir,env} = await transferFixture(t);
  for (const args of [['--help'], ['fetch','a',path.join(dir,'out'),'--sha256','abcd'], ['publish','only-path']]) {
    const result = await transferError([claudeTransfer,...args], env);
    assert.deepEqual([result.error,result.stage,result.kind], ['usage','arguments','input']);
    assert.deepEqual(result.usage.map(line => line.split(' ')[1]), ['publish','fetch','resume']);
  }
});

test('asset receipt verifies server and caller SHA-256 before creating files, including with an old server', async t => {
  const {dir,env} = await transferFixture(t);
  const original = Buffer.from('abc');
  let body = original;
  let hashField = {content_hash:sha256(original)};
  const server = http.createServer((req,res) => {
    if (req.url.endsWith('/status')) res.end(JSON.stringify({state:'available', byte_size:body.length, ...hashField}));
    else res.end(body);
  });
  env.PRIORS_ASSET_ENDPOINT = 'http://127.0.0.1:' + await listenFixture(t, server);
  for (const [label, serverHash, payload, expected, usable] of [
    ['both',true,original,sha256(original).toUpperCase(),true],
    ['new-server',true,original,null,true],
    ['old-server',false,original,null,true],
    ['old-with-pin',false,original,sha256(original),true],
    ['corrupt-server',true,Buffer.from('abd'),null,false],
    ['corrupt-old',false,Buffer.from('abd'),sha256(original),false],
    ['wrong-pin',true,original,sha256('wrong'),false],
  ]) {
    hashField = serverHash ? {content_hash:sha256(original)} : {};
    body = payload;
    const target = path.join(dir,label + '.txt');
    const args = [claudeTransfer,'fetch','a',target,...(expected ? ['--sha256',expected] : [])];
    if (usable) {
      const value = JSON.parse((await run(process.execPath,args,{env})).stdout);
      assert.equal(value.sha256, sha256(payload));
      assert.deepEqual(await fs.readFile(target), payload);
    } else {
      const failure = await transferError(args,env);
      assert.deepEqual([failure.error,failure.stage,failure.kind], ['asset_hash_mismatch','verify','integrity']);
      await assert.rejects(fs.lstat(target), {code:'ENOENT'});
    }
  }
});

test('asset failures identify network, HTTP and saving stages without leaking private data', async t => {
  const {dir,env} = await transferFixture(t);
  const target = path.join(dir,'out.txt');
  // Return invalid HTTP after seeing the request so both Node versions surface a parser failure.
  const net = require('node:net');
  const dead = net.createServer(socket => socket.once('data',()=>socket.end('fixture invalid HTTP\r\n\r\n')));
  env.PRIORS_ASSET_ENDPOINT = 'http://127.0.0.1:' + await listenFixture(t,dead) + '/private-path';
  const network = await transferError([claudeTransfer,'fetch','a',target],env);
  assert.deepEqual([network.error,network.stage,network.kind], ['asset_transfer_failed','status','network']);
  const disconnected=net.createServer(socket=>socket.destroy());
  env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,disconnected)+'/private-path';
  for(const script of [claudeTransfer,codexTransfer]){
    const failure=await transferError([script,'fetch','a',target],env);
    assert.ok(['asset_transfer_failed','asset_transfer_unfinished'].includes(failure.error));
    assert.equal(failure.kind,'network');
  }
  let rejectContent = true;
  const server = http.createServer((req,res) => {
    if (req.url.endsWith('/status')) {
      res.end(JSON.stringify({state:'available',byte_size:3}));
    } else if (rejectContent) {
      res.writeHead(403);
      res.end('server-private-body');
    } else {
      res.end('abc');
    }
  });
  env.PRIORS_ASSET_ENDPOINT = 'http://127.0.0.1:' + await listenFixture(t,server) + '/private-path';
  const httpError = await transferError([claudeTransfer,'fetch','a',target],env);
  assert.deepEqual([httpError.error,httpError.stage,httpError.kind], ['asset_http_403','content','http']);
  rejectContent = false;
  // Simulate a permission error at the write boundary, independent of host ACLs.
  const preload = path.join(dir,'deny.cjs');
  await fs.writeFile(preload, "require('node:fs').promises.mkdir = async () => { throw Object.assign(new Error('private-path'), {code:'EACCES'}); };");
  const fileError = await transferError(['--require',preload,claudeTransfer,'fetch','a',target],env);
  assert.deepEqual([fileError.error,fileError.stage,fileError.kind,fileError.node_code],
    ['asset_destination_write_failed','save','file_write','EACCES']);
  await assert.rejects(fs.lstat(target),{code:'ENOENT'});
});

test('asset TLS rejects an untrusted CA and adds the OS CA source to Node defaults', async t => {
  const {dir,env} = await transferFixture(t);
  const key = path.join(dir,'key.pem');
  const certificate = path.join(dir,'certificate.pem');
  const openssl = process.env.PRIORS_TEST_OPENSSL || 'openssl';
  try {
    await run(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
      '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',certificate]);
  } catch (error) {
    if (error.code === 'ENOENT') { t.skip('OpenSSL unavailable for the synthetic loopback certificate'); return; }
    throw error;
  }
  delete env.NODE_OPTIONS;
  delete env.NODE_USE_SYSTEM_CA;
  delete env.NODE_EXTRA_CA_CERTS;
  const server = https.createServer({key:await fs.readFile(key),cert:await fs.readFile(certificate)},(req,res) => {
    if (req.url.endsWith('/status')) res.end(JSON.stringify({state:'available',byte_size:3,content_hash:sha256('abc')}));
    else res.end('abc');
  });
  env.PRIORS_ASSET_ENDPOINT = 'https://127.0.0.1:' + await listenFixture(t,server);
  const target = path.join(dir,'trusted.txt');
  const error = await transferError([claudeTransfer,'fetch','a',target],env);
  assert.deepEqual([error.error,error.stage,error.kind],['asset_transfer_failed','status','certificate']);
  assert.match(error.hint,/OS CA trust/);
  await assert.rejects(fs.lstat(target),{code:'ENOENT'});
  if (typeof tls.setDefaultCACertificates !== 'function') return;

  // Replace only the test process's OS CA source. Real TLS still verifies the peer.
  const preload = path.join(dir,'ca-source.cjs');
  await fs.writeFile(preload, [
    "const tls = require('node:tls');",
    "const get = tls.getCACertificates;",
    "const set = tls.setDefaultCACertificates;",
    "tls.getCACertificates = type => type === 'system' ? [require('node:fs').readFileSync(process.env.FIXTURE_CA, 'utf8')] : get(type);",
    "tls.setDefaultCACertificates = certs => { if (get('default').some(ca => !certs.includes(ca))) throw new Error('default CA lost'); set(certs); };",
  ].join('\n'));
  await run(process.execPath,['--require',preload,claudeTransfer,'fetch','a',target],{env:{...env,FIXTURE_CA:certificate}});
  assert.equal(await fs.readFile(target,'utf8'),'abc');
});

test('both transfer helpers classify bounded HTTP failures without exposing raw responses', {skip:!codexRoot && 'Codex sibling unavailable'}, async () => {
  let status=410;
  let body={unexpected:'synthetic private description'};
  const server=http.createServer((req,res)=>{
    req.resume();
    res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'priors-asset-classification-'));
  const source=path.join(dir,'synthetic.txt');
  await fs.writeFile(source,'fixture');
  const env={...cleanEnv(),PRIORS_ASSET_ENDPOINT:'http://127.0.0.1:'+server.address().port,
    PRIORS_ASSET_TOKEN:'fixture',PRIORS_ASSET_TOKEN_CODEX:'fixture',PRIORS_ASSET_TRANSFER_STATE:path.join(dir,'state.json')};
  const cases=[
    {status:410,error:'upload_expired',hint:true},
    {status:422,error:'upload_timeout',kind:'timeout',hint:true,body:{error:'upload_timeout'}},
    {status:413,error:'asset_monthly_limit',body:{error:'asset_quota_exceeded',detail:{resource:'asset_upload_starts_month'}}},
    {status:413,error:'asset_byte_limit',body:{error:'asset_quota_exceeded',detail:{resource:'asset_tenant_bytes'}}},
    {status:422,error:'scanner_definitions_stale',body:{error:'scanner_definitions_stale'}},
    {status:400,error:'asset_text_encoding_invalid',kind:'input',body:{error:'asset_text_encoding_invalid'}},
    {status:503,error:'asset_upload_metadata_unavailable',kind:'unavailable',body:{error:'asset_upload_metadata_unavailable'}},
    {status:503,error:'asset_http_503',kind:'indeterminate'},
  ];
  try {
    for(const script of [claudeTransfer,codexTransfer]){
      for(const item of cases){
        ({status}=item);
        body={...item.body,unexpected:'synthetic private description'};
        await assert.rejects(run(process.execPath,[path.resolve(__dirname,script),'publish',source,'synthetic'],{env}),error=>{
          assert.equal(JSON.parse(error.stderr).error,item.error);
          if(item.kind) assert.equal(JSON.parse(error.stderr).kind,item.kind);
          if(item.hint) {
            const diagnostic=JSON.parse(error.stderr);
            assert.match(diagnostic.operation_id,/^[0-9a-f-]{36}$/);
            assert.match(diagnostic.hint,/publish with the same operation_id/);
          }
          assert.doesNotMatch(error.stderr,/synthetic private description/);
          return true;
        });
      }
    }
  } finally { await new Promise(resolve=>server.close(resolve)); await fs.rm(dir,{recursive:true,force:true}); }
});

test('simultaneous Claude and Codex transfers preserve both records in one state file', {timeout:10_000}, async t=>{
  const {dir,env}=await transferFixture(t);
  const source=path.join(dir,'fixture.txt');
  await fs.writeFile(source,'synthetic bytes');
  const before=[];
  const server=http.createServer(async(req,res)=>{
    for await (const unused of req) { /* drain */ }
    res.setHeader('content-type','application/json');
    if(req.url==='/begin') {
      const upload_id=req.headers.authorization==='Bearer fixture-claude'?'upload-claude':'upload-codex';
      before.push(()=>res.end(JSON.stringify({upload_id,state:'staging'})));
      // Both processes must have loaded the original file before either can write.
      if(before.length===2) before.forEach(reply=>reply());
    } else {
      res.end(JSON.stringify({asset_id:req.url.split('/')[1],state:'available'}));
    }
  });
  env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
  const operations=[[claudeTransfer,'op-claude'],[codexTransfer,'op-codex']];
  await Promise.all(operations.map(([script,key])=>run(process.execPath,[script,'publish',source,'fixture',key],{env,timeout:5000})));
  const records=JSON.parse(await fs.readFile(env.PRIORS_ASSET_TRANSFER_STATE,'utf8'));
  assert.deepEqual(Object.keys(records).sort(),['op-claude','op-codex']);
  for(const [script,key] of operations){
    assert.equal(records[key].stage,'available');
    const receipt=JSON.parse((await run(process.execPath,[script,'resume',key,'fixture'],{env,timeout:5000})).stdout);
    assert.equal(receipt.asset_id,records[key].asset_id);
    assert.equal(receipt.replayed,true);
  }
  assert.equal(before.length,2);
  await assert.rejects(fs.stat(env.PRIORS_ASSET_TRANSFER_STATE+'.lock'),{code:'ENOENT'});
});


test('both transfer CLIs refuse bad name or mismatched content without reaching the server', {skip:!codexRoot && 'Codex sibling unavailable'}, async()=>{
 let calls=0;
 const server=http.createServer((_,res)=>{calls++;res.writeHead(500).end();});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'priors-asset-name-mismatch-'));
 try{
  const env={...cleanEnv(),PRIORS_ASSET_ENDPOINT:'http://127.0.0.1:'+server.address().port,
    PRIORS_ASSET_TOKEN:'fixture',PRIORS_ASSET_TRANSFER_STATE:path.join(dir,'state.json')};
  for(const [name,reason] of [['report.js','asset_extension_unsupported'],['image.png','asset_type_mismatch'],
      ['report\u2068.txt','asset_name_invalid'],['report.xlsx','asset_type_mismatch']]){
   const source=path.join(dir,name);
   await fs.writeFile(source,'synthetic plain text');
   for(const cli of [claudeTransfer,codexTransfer]){
    const args=[path.resolve(__dirname,cli),'publish',source,'theme-fixture','type-fixture'];
    await assert.rejects(run(process.execPath,args,{env}),new RegExp(reason));
   }
  }
  assert.equal(calls,0);
 }finally{
  await new Promise(resolve=>server.close(resolve));
  await fs.rm(dir,{recursive:true,force:true});
 }
});


test('unsettled CLI upload preserves the receipt and synchronously removes its source copy',async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'synthetic.txt');
 await fs.writeFile(source,'synthetic');
 const preload=path.join(dir,'stall.cjs');
 await fs.writeFile(preload,"globalThis.fetch=async (_url,init)=>{if(init.method==='PUT')return new Promise(()=>{});return new Response(JSON.stringify({upload_id:'fixture-upload',state:'staging'}));};");
 for(const script of [claudeTransfer,codexTransfer]){
  const tmp=await fs.mkdtemp(path.join(dir,'temp-'));
  const statePath=path.join(tmp,'state.json');
  const result=await transferError(['--require',preload,script,'publish',source,'synthetic','fixture-operation'],{
   ...env,TMP:tmp,TEMP:tmp,TMPDIR:tmp,PRIORS_ASSET_ENDPOINT:'http://127.0.0.1:1',PRIORS_ASSET_TRANSFER_STATE:statePath,
  });
  assert.equal(result.error,'asset_transfer_unfinished');
  assert.equal(result.stage,'upload');
  assert.equal(result.operation_id,'fixture-operation');
  assert.match(result.hint,/resume <operation_id> <theme_id>/);
  assert.deepEqual(await fs.readdir(tmp),['state.json']);
  assert.equal(JSON.parse(await fs.readFile(statePath,'utf8'))['fixture-operation'].stage,'begun');
 }
});

test('both CLIs forward an XLSX with trailing bytes to server validation',async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'synthetic.xlsx');
 await fs.writeFile(source,Buffer.concat([Buffer.from('PK'),Buffer.alloc(70000)]));
 const requests=[];
 const server=http.createServer((req,res)=>{
  requests.push(req.method);
  req.resume();
  if(req.method==='POST')res.end(JSON.stringify({upload_id:'fixture-upload',state:'staging'}));
  else res.end(JSON.stringify({asset_id:'fixture-asset',state:'available'}));
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
  const result=await run(process.execPath,[script,'publish',source,'synthetic','fixture-'+index],{env});
  assert.equal(JSON.parse(result.stdout).asset_id,'fixture-asset');
 }
 assert.deepEqual(requests,['POST','PUT','POST','PUT']);
});

test('both CLIs publish valid CSV and plain text starting with PK',async t=>{
 const {dir,env}=await transferFixture(t);
 let uploads=0;
 const server=http.createServer((req,res)=>{
  req.resume();
  if(req.method==='POST')res.end(JSON.stringify({upload_id:'fixture-upload',state:'staging'}));
  else {uploads++;res.end(JSON.stringify({asset_id:'fixture-asset',state:'available'}));}
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [name,content] of [['fixture.csv','PK,name\n1,a'],['fixture.txt','PKI 構成']]){
  const source=path.join(dir,name);
  await fs.writeFile(source,content);
  for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
   const result=await run(process.execPath,[script,'publish',source,'synthetic','fixture-'+name+'-'+index],{env});
   assert.equal(JSON.parse(result.stdout).asset_id,'fixture-asset');
  }
 }
 assert.equal(uploads,4);
});

test('both CLIs report the generated publish key before a receipt exists',async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'synthetic.txt'),preload=path.join(dir,'stall-before-receipt.cjs');
 await fs.writeFile(source,'synthetic');
 await fs.writeFile(preload,'globalThis.fetch=async()=>new Promise(()=>{});');
 for(const script of [claudeTransfer,codexTransfer]){
  const statePath=path.join(dir,'no-receipt.json');
  const result=await transferError(['--require',preload,script,'publish',source,'synthetic'],{
   ...env,PRIORS_ASSET_ENDPOINT:'http://127.0.0.1:1',PRIORS_ASSET_TRANSFER_STATE:statePath,
  });
  assert.equal(result.error,'asset_transfer_unfinished');
  assert.match(result.operation_id,/^[0-9a-f-]{36}$/);
  assert.match(result.hint,/publish .*same operation_id/);
  assert.doesNotMatch(result.hint,/resume/);
  await assert.rejects(fs.access(statePath),{code:'ENOENT'});
 }
});

test('upload replay reports deletion before requiring an upload id in both CLIs', {skip:!codexRoot && 'Codex sibling unavailable'}, async () => {
  let state = 'scheduled';
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/begin');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ asset_id: 'synthetic', state }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'priors-deletion-replay-'));
  try {
    const source = path.join(dir, 'source.txt');
    await fs.writeFile(source, 'synthetic');
    for (const [script, token] of [
      ['../scripts/asset-transfer.js', 'PRIORS_ASSET_TOKEN'],
      [codexTransfer, 'PRIORS_ASSET_TOKEN_CODEX'],
    ]) {
      for (state of ['scheduled', 'storage_pending', 'deleted']) {
        const env = { ...cleanEnv(), PRIORS_ASSET_ENDPOINT: 'http://127.0.0.1:' + server.address().port,
          [token]: 'synthetic', PRIORS_ASSET_TRANSFER_STATE: path.join(dir, 'operation.json') };
        await assert.rejects(run(process.execPath,
          [path.resolve(__dirname, script), 'publish', source, 'TEST', 'synthetic-' + state], {env}),
          error => error.code === 1 && /asset_deleted/.test(error.stderr));
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('both transfer CLIs identify the saved operation in upload timeout diagnostics',async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'timeout.txt');
 await fs.writeFile(source,'synthetic timeout fixture');
 const server=http.createServer((req,res)=>{
  req.resume();
  if(req.method==='POST')res.end(JSON.stringify({upload_id:'fixture-upload',state:'staging'}));
  else {res.statusCode=422;res.end(JSON.stringify({error:'upload_timeout'}));}
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
  const key='timeout-'+index;
  const result=await transferError([script,'publish',source,'synthetic',key],env);
  assert.equal(result.error,'upload_timeout');
  assert.equal(result.operation_id,key);
  assert.match(result.hint,/resume/);
 }
});

test('both CLIs retry an interrupted state write and contested atomic rename', {skip:!codexRoot && 'Codex sibling unavailable'}, async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'retry.txt'),preload=path.join(dir,'contended.cjs');
 await fs.writeFile(source,'synthetic contention fixture');
 await fs.writeFile(preload,`const f=require('node:fs/promises');let writes=0,renames=0;
  const open=f.open,rename=f.rename;
  f.open=async (name,...args)=>{
   const handle=await open(name,...args);
   if(String(name).startsWith(process.env.PRIORS_ASSET_TRANSFER_STATE+'.tmp-')){
    const write=handle.write.bind(handle);
    handle.write=async (bytes,offset,length,position)=>{
     if(++writes===1){
      await write(bytes,offset,Math.min(8,length),position);
      throw Object.assign(Error('write contention'),{code:'EPERM'});
     }
     return write(bytes,offset,length,position);
    };
   }
   return handle;
  };
  f.rename=async (from,to)=>{
   if(to===process.env.PRIORS_ASSET_TRANSFER_STATE && ++renames<=2)
    throw Object.assign(Error('rename contention'),{code:renames===1?'EPERM':'EBUSY'});
   return rename(from,to);
  };
 `);
 const server=http.createServer((req,res)=>{
  req.resume();
  res.end(JSON.stringify(req.method==='POST'?{upload_id:'fixture-upload',state:'staging'}:{asset_id:'fixture-asset',state:'available'}));
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
  const key='retry-'+index;
  const result=await run(process.execPath,['--require',preload,script,'publish',source,'synthetic',key],{env});
  assert.equal(JSON.parse(result.stdout).asset_id,'fixture-asset');
  const state=JSON.parse(await fs.readFile(env.PRIORS_ASSET_TRANSFER_STATE,'utf8'));
  assert.equal(state[key].stage,'available');
 }
 assert.ok(!(await fs.readdir(dir)).some(name=>name.endsWith('.lock')||name.includes('.tmp-')));
});

test('both CLIs clean reserved state and lock files after exhausted writes and cleanup retries', {skip:!codexRoot && 'Codex sibling unavailable'}, async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'cleanup.txt'),preload=path.join(dir,'exhausted.cjs');
 await fs.writeFile(source,'synthetic fixture');
 await fs.writeFile(preload,`const f=require('node:fs/promises');
  const open=f.open,unlink=f.unlink;
  const isStateTemp=name=>String(name).startsWith(process.env.PRIORS_ASSET_TRANSFER_STATE+'.tmp-');
  f.open=async (name,...args)=>{
   const handle=await open(name,...args);
   if(isStateTemp(name)) {
    const write=handle.write.bind(handle);
    handle.write=async (bytes,offset,length,position)=>{
     await write(bytes,offset,Math.min(8,length),position);
     throw Object.assign(Error('persistent write contention'),{code:'EPERM'});
    };
   }
   return handle;
  };
  f.unlink=async name=>{
   if(isStateTemp(name))throw Object.assign(Error('persistent async cleanup failure'),{code:'EPERM'});
   return unlink(name);
  };
 `);
 const server=http.createServer((req,res)=>{
  req.resume();
  res.end(JSON.stringify(req.method==='POST'?{upload_id:'fixture-upload',state:'staging'}:{asset_id:'fixture-asset',state:'available'}));
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
  await assert.rejects(run(process.execPath,['--require',preload,script,'publish',source,'synthetic','cleanup-'+index],{env}),
    error=>JSON.parse(error.stderr).stage==='transfer_state');
  assert.ok(!(await fs.readdir(dir)).some(name=>name.endsWith('.lock')||name.includes('.tmp-')));
  await assert.rejects(fs.stat(env.PRIORS_ASSET_TRANSFER_STATE),{code:'ENOENT'});
 }
});

test('each CLI cleans its own lock on unlink failure and cleans unlinked state temps after success', {skip:!codexRoot && 'Codex sibling unavailable'}, async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'successful-cleanup.txt'),preload=path.join(dir,'cleanup.cjs');
 await fs.writeFile(source,'synthetic fixture');
 await fs.writeFile(preload,`const f=require('node:fs/promises');
  const unlink=f.unlink,rename=f.rename;
  const state=process.env.PRIORS_ASSET_TRANSFER_STATE;
  f.rename=async(from,to)=>{
   await rename(from,to);
   if(to===state)await f.writeFile(from,'synthetic leftover');
  };
  f.unlink=async name=>{
   if(String(name).startsWith(state+'.tmp-')||(name===state+'.lock'&&process.env.FIXTURE_FAIL_LOCK==='1'))
    throw Object.assign(Error('async cleanup denied'),{code:'EPERM'});
   if(name===state+'.lock'&&process.env.FIXTURE_MISSING_LOCK==='1')await unlink(name);
   return unlink(name);
  };
 `);
 const server=http.createServer((req,res)=>{
  req.resume();
  res.end(JSON.stringify(req.method==='POST'?{upload_id:'fixture-upload',state:'staging'}:{asset_id:'fixture-asset',state:'available'}));
 });
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const [index,script] of [claudeTransfer,codexTransfer].entries()){
  const publish=(key,extra={})=>run(process.execPath,['--require',preload,script,'publish',source,'synthetic',key],{env:{...env,...extra}});
  await assert.rejects(publish('lock-'+index,{FIXTURE_FAIL_LOCK:'1'}));
  assert.ok(!(await fs.readdir(dir)).some(name=>name.endsWith('.lock')||name.includes('.tmp-')));
  assert.equal(JSON.parse((await publish('finished-'+index,{FIXTURE_MISSING_LOCK:'1'})).stdout).asset_id,'fixture-asset');
  assert.ok(!(await fs.readdir(dir)).some(name=>name.endsWith('.lock')||name.includes('.tmp-')));
 }
});

test('both clients leave a pre-existing foreign lock after waiting times out',{skip:!codexRoot && 'Codex sibling unavailable'},async t=>{
 const {dir,env}=await transferFixture(t);
 const source=path.join(dir,'foreign-lock.txt');
 const lock=env.PRIORS_ASSET_TRANSFER_STATE+'.lock';
 await fs.writeFile(source,'synthetic fixture');
 await fs.writeFile(lock,'other process');
 const server=http.createServer((req,res)=>{req.resume();res.end(JSON.stringify({upload_id:'fixture-upload',state:'staging'}));});
 env.PRIORS_ASSET_ENDPOINT='http://127.0.0.1:'+await listenFixture(t,server);
 for(const script of [claudeTransfer,codexTransfer]){
  await assert.rejects(run(process.execPath,[script,'publish',source,'synthetic','foreign-lock'],{env}),
   error=>JSON.parse(error.stderr).error==='asset_transfer_state_busy');
  assert.equal(await fs.readFile(lock,'utf8'),'other process');
 }
});
