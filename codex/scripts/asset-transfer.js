#!/usr/bin/env node
'use strict';

// Small, explicit Asset transfer helper. It never uses a Supabase key.
// Endpoint and bearer token must be supplied by the caller's environment.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const tls = require('node:tls');
const TOKEN_ENV = 'PRIORS_ASSET_TOKEN_CODEX';
const MAX_BYTES = 4_500_000;
const stateFile = () => process.env.PRIORS_ASSET_TRANSFER_STATE || path.join(process.cwd(), '.priors', 'asset-transfers.json');
const endpoint = () => String(process.env.PRIORS_ASSET_ENDPOINT || '').replace(/\/+$/u, '');
// Asset transfers must use an explicitly scoped Asset token. Never fall back to
// another client's general memory token: doing so can attribute a write to the
// wrong actor and bypass the ownership boundary.
const token = () => process.env[TOKEN_ENV] || '';
class TransferError extends Error {
  constructor(code, stage, kind, nodeCode) {
    super(code);
    Object.assign(this, {code, stage, kind, nodeCode});
  }
}
const fail = (...args) => { throw new TransferError(...args); };
const codesByKind = {
  certificate: new Set([
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
    'CERT_SIGNATURE_FAILURE', 'CERT_REVOKED', 'INVALID_CA', 'INVALID_PURPOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  ]),
  timeout: new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']),
  network: new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
    'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET']),
  file: new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EROFS', 'ENOSPC', 'EBUSY', 'EEXIST']),
};
async function at(stage, kind, fn, fallbackError) {
  try { return await fn(); }
  catch (error) {
    if (error instanceof TransferError) {
      error.stage ??= stage;
      error.kind ??= kind;
      throw error;
    }
    const codes = [error?.cause?.code, error?.code];
    for (const [category, known] of Object.entries(codesByKind)) {
      const code = codes.find(value => known.has(value));
      if (code) {
        fail(fallbackError ?? (error.code === code ? code : 'asset_transfer_failed'),
          stage, category === 'file' ? kind : category, code);
      }
    }
    fail(fallbackError ?? 'asset_transfer_failed', stage, error?.name === 'TimeoutError' ? 'timeout' : kind);
  }
}
let systemTrustReady = false;
function useSystemTrust() {
  if (systemTrustReady) return;
  if (typeof tls.getCACertificates === 'function' && typeof tls.setDefaultCACertificates === 'function') {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  }
  systemTrustReady = true;
}
function requestContext() {
  const rawEndpoint = String(process.env.PRIORS_ASSET_ENDPOINT || '');
  const url = endpoint(); const bearer = token();
  if (!url || !bearer) fail('asset_transfer_config_missing', 'config', 'configuration');
  // URL fragments never reach the server and query strings can select a
  // different endpoint. Reject both delimiters, including empty values.
  if (/[?#]/u.test(rawEndpoint)) fail('asset_transfer_config_invalid', 'config', 'configuration');
  let parsed;
  try { parsed = new URL(url); } catch { fail('asset_transfer_config_invalid', 'config', 'configuration'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) fail('asset_transfer_config_invalid', 'config', 'configuration');
  parsed.hash = '';
  const normalized = parsed.protocol + '//' + parsed.host + parsed.pathname.replace(/\/+$/u, '') + parsed.search;
  // Store one-way discriminators only. Never persist a URL that could contain
  // sensitive query parameters or the bearer itself.
  return {
    endpoint_fingerprint: crypto.createHash('sha256').update(normalized, 'utf8').digest('hex'),
    credential_fingerprint: crypto.createHash('sha256').update(bearer, 'utf8').digest('hex'),
  };
}
function validateBinding(row, expected) {
  if (!row || typeof row.endpoint_fingerprint !== 'string' || typeof row.theme_id !== 'string'
    || typeof row.credential_fingerprint !== 'string' || typeof row.filename !== 'string'
    || !Number.isSafeInteger(row.byte_size) || typeof row.sha256 !== 'string') fail('asset_transfer_legacy_binding_missing');
  if (row.endpoint_fingerprint !== expected.endpoint_fingerprint || row.theme_id !== expected.theme_id
    || row.credential_fingerprint !== expected.credential_fingerprint) fail('asset_transfer_scope_mismatch');
  if (row.filename !== expected.filename || row.byte_size !== expected.byte_size || row.sha256 !== expected.sha256) fail('asset_transfer_payload_mismatch');
}
function publicReceipt(row, replayed) {
  const { operation_id, stage, upload_id, local_path, filename, byte_size, sha256, asset_id, failure_state, updated_at } = row;
  const detail_url = stage === 'available' && typeof asset_id === 'string'
    ? new URL('/#/assets/' + encodeURIComponent(asset_id), endpoint()).href : undefined;
  return { operation_id, stage, upload_id, local_path, filename, byte_size, sha256, asset_id, failure_state, updated_at, replayed,
    ...(detail_url ? {detail_url} : {}) };
}
function safeName(value) {
  if (typeof value !== 'string') fail('invalid_filename');
  const name = path.basename(value);
  if (!name || name === '.' || name === '..' || /[\0<>:"/\\|?*]/u.test(name)) fail('invalid_filename');
  const windowsName = name.replace(/[. ]+$/u, '');
  const stem = (windowsName.split('.', 1)[0] || '').replace(/[. ]+$/u, '');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(stem)) fail('invalid_filename');
  return name;
}
function mediaType(name) { const ext = path.extname(name).toLowerCase(); return ({'.md':'text/markdown','.txt':'text/plain','.csv':'text/csv','.json':'application/json','.pdf':'application/pdf','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'})[ext] || 'application/octet-stream'; }
async function readState() { try { return JSON.parse(await fsp.readFile(stateFile(), 'utf8')); } catch { return {}; } }
async function writeState(state) {
  await at('transfer_state', 'file_write', async () => {
    const file = stateFile();
    await fsp.mkdir(path.dirname(file), { recursive:true });
    const tmp = file + '.tmp-' + process.pid;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode:0o600 });
    await fsp.rename(tmp, file);
  });
}
async function failureBody(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      size += value.length;
      if (size>2048) return null;
      chunks.push(value);
    }
  } catch { return null; }
  finally { void reader.cancel().catch(() => {}); }
}

async function request(stage, suffix, decode, init={}) {
  const url = endpoint() + suffix;
  if (url.toLowerCase().startsWith('https:')) await at('config', 'certificate_setup', useSystemTrust);
  const response = await at(stage, 'network', () => fetch(url, {
    ...init, redirect:'error', headers:{authorization:'Bearer ' + token(), ...init.headers},
  }));
  if (!response.ok) {
    if (response.status === 410) fail('upload_expired',stage,'expired');
    const body = response.status === 413 || response.status === 422 ? await failureBody(response) : null;
    if (body?.error === 'asset_quota_exceeded') {
      if (body.detail?.resource === 'asset_upload_starts_month') fail('asset_monthly_limit',stage,'monthly_quota');
      if (['asset_user_bytes','asset_tenant_bytes','asset_installation_bytes'].includes(body.detail?.resource)) {
        fail('asset_byte_limit',stage,'byte_quota');
      }
      fail('asset_quota_exceeded',stage,'quota');
    }
    if (['scanner_timeout','scanner_unavailable','scanner_definitions_stale','scan_rejected'].includes(body?.error)) fail(body.error,stage,'scan');
    fail('asset_http_' + response.status,stage,response.status >= 500 ? 'indeterminate' : 'http');
  }
  return at(stage, 'invalid_response', () => decode(response));
}
async function publish(file, themeId, idempotencyKey) {
  const localPath = path.resolve(file);
  const name = safeName(path.basename(localPath));
  const bytes = await at('read_source', 'file_read', () => fsp.readFile(localPath));
  if (!bytes.length || bytes.length > MAX_BYTES) fail('invalid_size', 'read_source', 'input');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const state = await readState();
  const key = idempotencyKey || crypto.randomUUID();
  const binding = {...requestContext(), theme_id:themeId, filename:name, byte_size:bytes.length, sha256:hash};
  const existing = Object.hasOwn(state, key) ? state[key] : undefined;
  if (existing) {
    validateBinding(existing, binding);
    if (existing.stage === 'available') return publicReceipt(existing, true);
  }
  const begin = await request('begin', '/begin', response => response.json(), {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({theme_id:themeId, filename:name, byte_size:bytes.length, idempotency_key:key}),
  });
  const uploadId = begin?.upload_id;
  if (typeof uploadId !== 'string') fail('asset_begin_invalid', 'begin', 'invalid_response');
  const started = {operation_id:key, ...binding, stage:'begun', upload_id:uploadId, local_path:localPath, updated_at:new Date().toISOString()};
  await writeState({...state, [key]:started});
  const result = await request('upload', '/' + encodeURIComponent(uploadId) + '/upload', response => response.json(),
    {method:'PUT', headers:{'content-type':mediaType(name)}, body:bytes});
  const assetId = result?.asset_id;
  if (result?.state !== 'available') {
    await writeState({...state, [key]:{...started, stage:'failed',
      asset_id:typeof assetId === 'string' ? assetId : undefined, failure_state:result?.state || 'unknown',
      updated_at:new Date().toISOString()}});
    if (['scanner_timeout','scanner_unavailable','scanner_definitions_stale','scan_rejected'].includes(result?.reason)) fail(result.reason,'upload','scan');
    if (result?.state === 'failed') fail('asset_not_available','upload','scan');
    fail('asset_not_available','upload','indeterminate');
  }
  if (typeof assetId !== 'string') fail('asset_upload_invalid', 'upload', 'invalid_response');
  const saved = {...started, stage:'available', asset_id:assetId, updated_at:new Date().toISOString()};
  await writeState({...state, [key]:saved});
  return publicReceipt(saved, false);
}
async function checkDestination(target) {
  try { await fsp.lstat(target); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    await at('save', 'file_write', () => { throw error; }, 'asset_destination_unavailable');
  }
  fail('asset_destination_exists', 'save', 'file_write');
}
async function saveDestination(target, body) {
  const dir = path.dirname(target);
  await at('save', 'file_write', () => fsp.mkdir(dir, {recursive:true}), 'asset_destination_write_failed');
  const tmp = path.join(dir, '.' + path.basename(target) + '.tmp-' + process.pid + '-' + crypto.randomUUID());
  try {
    await at('save', 'file_write', () => fsp.writeFile(tmp, body, {mode:0o600, flag:'wx'}), 'asset_destination_write_failed');
    await at('save', 'file_write', async () => {
      try { await fsp.copyFile(tmp, target, fs.constants.COPYFILE_EXCL); }
      catch (error) {
        if (error?.code === 'EEXIST') fail('asset_destination_exists', 'save', 'file_write', 'EEXIST');
        throw error;
      }
    }, 'asset_destination_write_failed');
  } finally {
    await fsp.unlink(tmp).catch(() => {});
  }
}
async function fetchAsset(assetId, destination, expectedHash) {
  const target = path.resolve(destination);
  safeName(path.basename(target));
  await checkDestination(target);
  requestContext();
  const asset = '/' + encodeURIComponent(assetId);
  const status = await request('status', asset + '/status', response => response.json());
  if (status?.state !== 'available') fail('asset_not_available', 'status', 'unavailable');
  const filename = safeName(status.original_filename || assetId + '.bin');
  const body = Buffer.from(await request('content', asset + '/content', response => response.arrayBuffer()));
  if (body.length !== Number(status.byte_size)) fail('asset_size_mismatch', 'verify', 'integrity');
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  if ((Object.hasOwn(status, 'content_hash') && String(status.content_hash).replace(/^\\x/u,'').toLowerCase() !== hash)
      || (expectedHash && expectedHash !== hash)) fail('asset_hash_mismatch', 'verify', 'integrity');
  await saveDestination(target, body);
  return {asset_id:assetId, local_path:target, filename, byte_size:body.length, sha256:hash};
}
async function resume(key, themeId) {
  const state = await readState();
  if (!Object.hasOwn(state, key) || !state[key]) fail('transfer_not_found');
  const row = state[key];
  const context = requestContext();
  if (!row.local_path) fail('resume_local_path_missing', 'read_source', 'file_read');
  const file = path.resolve(row.local_path);
  const bytes = await at('read_source', 'file_read', () => fsp.readFile(file), 'resume_local_path_missing');
  if (!bytes.length || bytes.length > MAX_BYTES) fail('invalid_size', 'read_source', 'input');
  validateBinding(row, {...context, theme_id:themeId, filename:safeName(path.basename(file)),
    byte_size:bytes.length, sha256:crypto.createHash('sha256').update(bytes).digest('hex')});
  if (row.stage === 'available') return publicReceipt(row, true);
  return publish(file, themeId, key);
}
const usage = [
  'asset-transfer.js publish <local_path> <theme_id> [idempotency_key]',
  'asset-transfer.js fetch <asset_id> <destination> [--sha256 <64 hex digits>]',
  'asset-transfer.js resume <operation_id> <theme_id>',
];
async function main(argv) {
  const [command, first, second, option, value] = argv;
  const argError = code => fail(code, 'arguments', 'input');
  if (argv.includes('--help') || argv.includes('-h')) argError('usage');
  if (command === 'publish' && first && second && argv.length <= 4) {
    return at('publish', 'input', () => publish(first, second, option));
  }
  if (command === 'resume' && argv.length <= 3) {
    if (!first) argError('transfer_not_found');
    if (!second) argError('asset_transfer_theme_required');
    return at('resume', 'transfer_state', () => resume(first, second));
  }
  if (command === 'fetch') {
    if (!second || !second.trim()) argError('asset_destination_required');
    if (!first || (argv.length !== 3 && !(argv.length === 5 && option === '--sha256' && /^[0-9a-f]{64}$/i.test(value)))) {
      argError('usage');
    }
    return at('fetch', 'input', () => fetchAsset(first, second, value?.toLowerCase()));
  }
  argError('usage');
}
function diagnostic(error) {
  const known = error instanceof TransferError;
  const result = {error:known ? error.code : 'asset_transfer_failed',
    stage:known ? error.stage ?? 'transfer' : 'transfer', kind:known ? error.kind ?? 'transfer' : 'internal'};
  if (known && error.nodeCode) result.node_code = error.nodeCode;
  if (result.stage === 'arguments') result.usage = usage;
  if (result.error === 'asset_transfer_config_missing') result.hint = 'Set PRIORS_ASSET_ENDPOINT and ' + TOKEN_ENV + '.';
  if (result.kind === 'certificate') {
    result.hint = 'Verify the server hostname and OS CA trust. Use a supported Node release with system CA support or configure NODE_EXTRA_CA_CERTS before Node starts.';
  }
  return result;
}
module.exports = { safeName, mediaType, MAX_BYTES };
if (require.main === module) main(process.argv.slice(2)).then(value => {
  process.stdout.write(JSON.stringify(value) + '\n');
}).catch(error => {
  process.stderr.write(JSON.stringify(diagnostic(error)) + '\n');
  process.exitCode = 1;
});
