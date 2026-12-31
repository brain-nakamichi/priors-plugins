#!/usr/bin/env node
'use strict';

// Small, explicit Asset transfer helper. It never uses a Supabase key.
// Endpoint and bearer token must be supplied by the caller's environment.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');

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
function mediaType(name) {
  const ext=/\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase();
  return Object.hasOwn(mediaTypes,ext)?mediaTypes[ext]:undefined;
}
const mediaTypes={md:'text/markdown',markdown:'text/markdown',txt:'text/plain',csv:'text/csv',json:'application/json',
 pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',
 xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};
async function validateSourceType(file,size,type) {
 const fileHandle=await at('read_source','file_read',()=>fsp.open(file,'r'));
 try {
  const header=Buffer.alloc(Math.min(size,16));
  await at('read_source','file_read',()=>fileHandle.read(header,0,header.length,0));
  const text=header.toString('latin1');
  let actual;
  if(text.startsWith('\x89PNG\r\n\x1a\n')) actual=mediaTypes.png;
  else if(text.startsWith('\xff\xd8\xff')) actual=mediaTypes.jpg;
  else if(text.startsWith('GIF87a')||text.startsWith('GIF89a')) actual=mediaTypes.gif;
  else if(text.startsWith('RIFF')&&text.slice(8,12)==='WEBP') actual=mediaTypes.webp;
  else if(text.startsWith('%PDF-')) actual=mediaTypes.pdf;
  else if(text.startsWith('PK')&&(type===mediaTypes.xlsx||
    ['PK\x03\x04','PK\x05\x06','PK\x07\x08'].some(signature=>text.startsWith(signature)))) actual=mediaTypes.xlsx;
  if(actual ? actual!==type : !type.startsWith('text/')&&type!==mediaTypes.json)
   fail('asset_type_mismatch','read_source','input');
 } finally { await fileHandle.close(); }
}
async function readState(file=stateFile()) {
  return at('transfer_state','file_read',async()=>{
    try {
      const state=JSON.parse(await fsp.readFile(file,'utf8'));
      if (!state || typeof state!=='object' || Array.isArray(state)) fail('asset_transfer_state_invalid');
      return state;
    } catch (error) {
      if (error.code==='ENOENT') return {};
      if (error instanceof SyntaxError) fail('asset_transfer_state_invalid');
      throw error;
    }
  });
}
const {retryFile} = require('./retry-file-operation.js');
async function writeState(key,row,previous) {
  await at('transfer_state','file_write',async()=>{
    const file=stateFile();
    await fsp.mkdir(path.dirname(file),{recursive:true});
    const lock=file+'.lock';
    const started=performance.now();
    let handle;
    for (;;) {
      try { handle=await retryFile(()=>fsp.open(lock,'wx',0o600)); unfinishedFiles.add(lock); break; }
      catch (error) {
        if (error.code!=='EEXIST') throw error;
        if (performance.now()-started>=3_000) fail('asset_transfer_state_busy');
        await delay(40);
      }
    }
    const tmp=file+'.tmp-'+crypto.randomUUID();
    try {
      const state=await readState(file);
      const current=Object.hasOwn(state,key)?state[key]:undefined;
      if (!isDeepStrictEqual(current,previous)) fail('asset_transfer_state_conflict');
      // Reserve a private path, then rewrite our own file from byte zero on failure.
      const reservation=await retryFile(()=>fsp.open(tmp,'wx',0o600));
      unfinishedFiles.add(tmp);
      try {
        const bytes=Buffer.from(JSON.stringify({...state,[key]:row},null,2)+'\n');
        await retryFile(async()=>{
          await reservation.truncate(0);
          for(let offset=0;offset<bytes.length;){
            const {bytesWritten}=await reservation.write(bytes,offset,bytes.length-offset,offset);
            if(!bytesWritten)throw new Error('transfer state write stalled');
            offset+=bytesWritten;
          }
        });
      } finally {await reservation.close();}
      await retryFile(()=>fsp.rename(tmp,file));
    } finally {
      await forgetTemporary(tmp);
      await handle.close();
      try { await retryFile(()=>fsp.unlink(lock)); }
      catch (error) { if(error?.code!=='ENOENT')throw error; }
      unfinishedFiles.delete(lock);
    }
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

let requestStage='request';
let publishOperation;
let hasSavedReceipt=false;
const unfinishedFiles=new Set(),unfinishedDirectories=new Set();
function trackedWriteStream(file){
  const stream=fs.createWriteStream(file,{flags:'wx',mode:0o600});
  stream.once('open',()=>unfinishedFiles.add(file));
  return stream;
}
async function forgetTemporary(file){
  try {await retryFile(()=>fsp.unlink(file));unfinishedFiles.delete(file);} catch(error) {
    if(error?.code==='ENOENT')unfinishedFiles.delete(file);
  }
}
async function request(stage, suffix, decode, init={}) {
  requestStage=stage;
  const url = endpoint() + suffix;
  if (url.toLowerCase().startsWith('https:')) await at('config', 'certificate_setup', useSystemTrust);
  const response = await at(stage, 'network', () => fetch(url, {
    ...init, redirect:'error', headers:{authorization:'Bearer ' + token(), ...init.headers},
  }));
  if (!response.ok) {
    if (response.status === 410) fail('upload_expired',stage,'expired');
    const body = [400,413,422,503].includes(response.status) ? await failureBody(response) : null;
    if (body?.error === 'asset_file_too_large') {
      const error=new TransferError('asset_file_too_large',stage,'size');
      if (Number.isSafeInteger(body.detail?.current) && Number.isSafeInteger(body.detail?.limit))
        error.size={actual:body.detail.current,limit:body.detail.limit};
      throw error;
    }
    if (['asset_name_invalid','asset_extension_unsupported','asset_type_mismatch','asset_text_encoding_invalid','asset_xlsx_validation_failed','asset_xlsx_unsupported_zip'].includes(body?.error))fail(body.error,stage,'input');
    if (body?.error === 'asset_upload_metadata_unavailable') fail(body.error,stage,'unavailable');
    if (body?.error === 'xlsx_expansion_limit') fail(body.error,stage,'size');
    if (body?.error === 'asset_busy') fail('asset_busy',stage,'busy');
    if (response.status===422 && body?.error==='upload_timeout') fail('upload_timeout',stage,'timeout');
    if (body?.error === 'asset_quota_exceeded') {
      if (body.detail?.resource === 'asset_upload_starts_month') fail('asset_monthly_limit',stage,'monthly_quota');
      if (['asset_user_bytes','asset_tenant_bytes','asset_installation_bytes'].includes(body.detail?.resource)) {
        fail('asset_byte_limit',stage,'byte_quota');
      }
      fail('asset_quota_exceeded',stage,'quota');
    }
    if (['scanner_timeout','scanner_unavailable','scanner_definitions_stale','scanner_limit','scan_rejected'].includes(body?.error)) fail(body.error,stage,'scan');
    fail('asset_http_' + response.status,stage,response.status >= 500 ? 'indeterminate' : 'http');
  }
  return at(stage, 'invalid_response', () => decode(response));
}
async function serverLimit() {
  try {
    const response=await request('limits','/limits',result=>result.json());
    if (!Number.isSafeInteger(response?.max_bytes) || response.max_bytes<MAX_BYTES || response.max_bytes>25_000_000)
      fail('asset_limit_invalid','limits','invalid_response');
    return response.max_bytes;
  } catch (error) {
    if (error.code==='asset_http_404') return MAX_BYTES;
    throw error;
  }
}

function sizeError(actual,limit) {
  const error=new TransferError('asset_file_too_large','read_source','size');
  error.size={actual,limit};
  return error;
}

async function snapshot(source,limit,task) {
  const info=await at('read_source','file_read',()=>fsp.stat(source));
  if (!info.isFile()||!info.size) fail('invalid_size','read_source','input');
  if (info.size>limit) throw sizeError(info.size,limit);
  const dir=await at('read_source','file_write',()=>fsp.mkdtemp(path.join(os.tmpdir(),'priors-transfer-')));
  unfinishedDirectories.add(dir);
  const staged=path.join(dir,'source');
  const sha=crypto.createHash('sha256');
  let size=0;
  try {
    await at('read_source','file_read',()=>pipeline(fs.createReadStream(source),new Transform({
      transform(chunk,_encoding,callback) {
        size+=chunk.length;
        if(size>limit) return callback(sizeError(size,limit));
        sha.update(chunk);callback(null,chunk);
      },
    }),trackedWriteStream(staged)));
    if(!size) fail('invalid_size','read_source','input');
    return await task(staged,size,sha.digest('hex'));
  } finally {
    await forgetTemporary(staged);
    try {await fsp.rmdir(dir);unfinishedDirectories.delete(dir);} catch {}
  }
}

async function publish(file, themeId, idempotencyKey, resuming = false) {
  const localPath=path.resolve(file);
  const basename=path.basename(localPath);
  if(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(basename))fail('asset_name_invalid','read_source','input');
  const name=safeName(basename);
  const declaredType=mediaType(name);
  if(!declaredType)fail('asset_extension_unsupported','read_source','input');
  const source=await at('read_source','file_read',()=>fsp.stat(localPath));
  if (!source.isFile() || !source.size) fail('invalid_size','read_source','input');
  await validateSourceType(localPath,source.size,declaredType);
  const context=requestContext();
  const state=await readState();
  const key=idempotencyKey||crypto.randomUUID();
  const existing=Object.hasOwn(state,key)?state[key]:undefined;
  publishOperation=key;
  if(existing) {
    // Reject a different destination or token before probing either endpoint.
    if(existing.endpoint_fingerprint!==context.endpoint_fingerprint || existing.credential_fingerprint!==context.credential_fingerprint ||
        existing.theme_id!==themeId) validateBinding(existing,{...context,theme_id:themeId});
  }
  hasSavedReceipt=existing!==undefined;
  // An already committed operation can return its bound result without a new network request.
  const limit=existing ? 25_000_000 : source.size>MAX_BYTES ? await serverLimit() : MAX_BYTES;
  return snapshot(localPath,limit,async(staged,byte_size,sha256)=>{
    await validateSourceType(staged,byte_size,declaredType);
    const binding={...context,theme_id:themeId,filename:name,byte_size,sha256};
    if(existing) {
      validateBinding(existing,binding);
      if(existing.stage==='available') {
        const current=await request('status','/'+encodeURIComponent(existing.asset_id)+'/status',response=>response.json());
        if (['scheduled','storage_pending','deleted'].includes(current?.state)) fail('asset_deleted','status','unavailable');
        if (current?.state!=='available') fail('asset_not_available','status','indeterminate');
        return publicReceipt(existing,true);
      }
      if(byte_size>MAX_BYTES) {
        const current=await serverLimit();
        if(byte_size>current) throw sizeError(byte_size,current);
      }
    }
    let reservationKey=existing?.reservation_key ?? key;
    let started, beginState, lastSaved=existing;
    const save=async row=>{
      await writeState(key,row,lastSaved);
      hasSavedReceipt=true;
      // Compare the representation that will be read back from JSON.
      lastSaved=JSON.parse(JSON.stringify(row));
    };
    const readBegin=()=>request('begin','/begin',response=>response.json(),{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({theme_id:themeId,filename:name,media_type:declaredType,byte_size,idempotency_key:reservationKey}),
      });
    const send=async () => {
      const begin=await readBegin();
      beginState=begin?.state;
      if (['scheduled','storage_pending','deleted'].includes(begin?.state)) fail('asset_deleted','begin','unavailable');
      if(typeof begin?.upload_id!=='string') fail('asset_begin_invalid','begin','invalid_response');
      const uploadId=begin.upload_id;
      started={...existing,operation_id:key,...binding,stage:'begun',upload_id:uploadId,local_path:localPath,
        reservation_key:reservationKey,updated_at:new Date().toISOString()};
      await save(started);
      if (begin.state==='available') return begin;
      const uploadPath='/'+encodeURIComponent(uploadId);
      if (resuming && beginState==='staging') {
        try { await request('upload_status',uploadPath+'/upload-status',response=>response.json()); }
        catch (error) { if (error.code!=='asset_http_404') throw error; }
      }
      return request('upload',uploadPath+'/upload',response=>response.json(),
        {method:'PUT',duplex:'half',headers:{'content-type':declaredType,'content-length':String(byte_size)},body:fs.createReadStream(staged)});
    };
    let result;
    try {
      result=await send();
    } catch (error) {
      if (!resuming || beginState!=='staging' || error.code!=='upload_expired' || error.stage!=='upload_status' || !started) throw error;
      // Recheck the idempotent receipt in case a preceding PUT committed.
      // An indeterminate response never earns a new reservation.
      const previous=await readBegin();
      if (previous?.upload_id!==started.upload_id) throw error;
      if (previous.state==='available') result=previous;
      else {
        if (previous.state!=='staging') throw error;
        reservationKey='resume-'+crypto.createHash('sha256').update(JSON.stringify([key,started.upload_id])).digest('hex');
        started={...started,reservation_key:reservationKey};
        await save(started);
        result=await send();
      }
    }
    const assetId=result?.asset_id;
    if(result?.state!=='available') {
      await save({...started,stage:'failed',asset_id:typeof assetId==='string'?assetId:undefined,
        failure_state:result?.state||'unknown',updated_at:new Date().toISOString()});
      if(['scanner_timeout','scanner_unavailable','scanner_definitions_stale','scanner_limit','scan_rejected'].includes(result?.reason)) fail(result.reason,'upload','scan');
      if(result?.state==='failed') fail('asset_not_available','upload','scan');
      fail('asset_not_available','upload','indeterminate');
    }
    if(typeof assetId!=='string') fail('asset_upload_invalid','upload','invalid_response');
    const saved={...started,stage:'available',asset_id:assetId,updated_at:new Date().toISOString()};
    await save(saved);
    return publicReceipt(saved,false);
  });
}
async function checkDestination(target) {
  try { await fsp.lstat(target); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    await at('save', 'file_write', () => { throw error; }, 'asset_destination_unavailable');
  }
  fail('asset_destination_exists', 'save', 'file_write');
}
async function fetchAsset(assetId,destination,expectedHash) {
  const target=path.resolve(destination);
  safeName(path.basename(target));
  await checkDestination(target);
  requestContext();
  const asset='/'+encodeURIComponent(assetId);
  const status=await request('status',asset+'/status',response=>response.json());
  if(status?.state!=='available') fail('asset_not_available','status','unavailable');
  const filename=safeName(status.original_filename||assetId+'.bin');
  const expected=Number(status.byte_size);
  if(!Number.isSafeInteger(expected)||expected<1) fail('asset_size_mismatch','verify','integrity');
  const dir=path.dirname(target);
  await at('save','file_write',()=>fsp.mkdir(dir,{recursive:true}),'asset_destination_write_failed');
  const tmp=path.join(dir,'.'+path.basename(target)+'.tmp-'+process.pid+'-'+crypto.randomUUID());
  let size=0;
  const hash=crypto.createHash('sha256');
  try {
    await request('content',asset+'/content',response=>at('save','file_write',()=>pipeline(
      Readable.fromWeb(response.body),new Transform({
        transform(chunk,_encoding,callback) {
          size+=chunk.length;
          if(size>expected) return callback(new TransferError('asset_size_mismatch','verify','integrity'));
          hash.update(chunk);callback(null,chunk);
        },
      }),trackedWriteStream(tmp)
    )));
    if(size!==expected) fail('asset_size_mismatch','verify','integrity');
    const sha256=hash.digest('hex');
    if((Object.hasOwn(status,'content_hash')&&String(status.content_hash).replace(/^\\x/u,'').toLowerCase()!==sha256)
        || (expectedHash&&expectedHash.toLowerCase()!==sha256)) fail('asset_hash_mismatch','verify','integrity');
    await at('save','file_write',async()=>{
      try {await fsp.copyFile(tmp,target,fs.constants.COPYFILE_EXCL);}
      catch(error) {if(error?.code==='EEXIST')fail('asset_destination_exists','save','file_write');throw error;}
    },'asset_destination_write_failed');
    return {asset_id:assetId,local_path:target,filename,byte_size:size,sha256};
  } finally {
    await forgetTemporary(tmp);
  }
}
async function resume(key,themeId) {
  const state=await readState();
  if(!Object.hasOwn(state,key)||!state[key]) fail('transfer_not_found');
  const row=state[key];
  if(!row.local_path) fail('resume_local_path_missing','read_source','file_read');
  return publish(row.local_path,themeId,key,true);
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
  if (['asset_transfer_unfinished','upload_timeout','upload_expired'].includes(result.error)&&publishOperation!==undefined) {
    result.operation_id=publishOperation;
    result.hint=hasSavedReceipt?'Check or continue this upload with resume <operation_id> <theme_id>.':
      'Repeat publish with the same operation_id.';
  }
  if (result.error==='asset_name_invalid') result.hint='Remove control or directional characters from the filename.';
  if (result.error==='asset_extension_unsupported') result.hint='Use a supported final filename extension.';
  if (result.error==='asset_type_mismatch') result.hint='The filename extension and file contents must match.';
  if (result.error==='asset_text_encoding_invalid') result.hint='Save the text file as UTF-8.';
  if (result.error==='asset_xlsx_unsupported_zip') result.hint='Save as a standard single-part XLSX with fewer ZIP members.';
  if (result.error==='asset_xlsx_validation_failed') result.hint='Save a valid XLSX without embedded objects or macros.';
  if (result.error==='asset_upload_metadata_unavailable') result.hint='The server cannot read this upload’s filename. Ask the server administrator.';
  if (result.error==='xlsx_expansion_limit') result.hint='XLSX expansion exceeds a workbook limit. Keep [Content_Types].xml within 1 MiB for this upload.';
  if (known && error.size) result.detail=error.size;
  if (known && error.nodeCode) result.node_code = error.nodeCode;
  if (result.stage === 'arguments') result.usage = usage;
  if (result.error === 'asset_transfer_config_missing') result.hint = 'Set PRIORS_ASSET_ENDPOINT and ' + TOKEN_ENV + '.';
  if (result.kind === 'certificate') {
    result.hint = 'Verify the server hostname and OS CA trust. Use a supported Node release with system CA support or configure NODE_EXTRA_CA_CERTS before Node starts.';
  }
  return result;
}
module.exports = { safeName, mediaType, MAX_BYTES };
if (require.main === module) {
  const reportFailure = error => {
    process.stderr.write(JSON.stringify(diagnostic(error)) + '\n');
    process.exitCode = 1;
  };
  const cleanUnfinished = () => {
    for(const file of unfinishedFiles)try{fs.unlinkSync(file);}catch{}
    for(const directory of unfinishedDirectories)try{fs.rmdirSync(directory);}catch{}
  };
  const unfinished = () => {
    cleanUnfinished();
    reportFailure(new TransferError('asset_transfer_unfinished',requestStage,'network'));
  };
  process.once('beforeExit',unfinished);
  main(process.argv.slice(2)).then(value => {
    process.removeListener('beforeExit',unfinished);
    cleanUnfinished();
    process.stdout.write(JSON.stringify(value) + '\n');
  },error => {
    process.removeListener('beforeExit',unfinished);
    cleanUnfinished();
    reportFailure(error);
  });
}
