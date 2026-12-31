'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { inspectSensitiveInput, hasDisclosureReport, MAX_PROMPT_BYTES, MAX_CANDIDATE_CHARS } = require('../hooks/sensitive-input.js');
const { MAX_RAW_BYTES, readHookInput } = require('../hooks/bounded-input.js');
const { main: autoRecall } = require('../hooks/auto-recall.js');
const { proactiveSignals, proactiveGuidance, proactiveConfidence } = require('../hooks/user-prompt-submit.js');
const ROOT = path.join(__dirname, '..');
const DEV_CODEX = path.join(ROOT, '..', 'codex-plugins', 'priors');
const CODEX = fs.existsSync(DEV_CODEX) ? DEV_CODEX : path.join(ROOT, '..', 'codex');

const CODEX_HOOKS=fs.existsSync(path.join(ROOT,'../codex-plugins/priors-hooks'))?path.join(ROOT,'../codex-plugins/priors-hooks'):path.join(ROOT,'../codex-hooks');
// All values are synthetic, built here. Tests never read a live credential.
const cases = [
  ['credential_prefix', 'pv1h' + 'q'.repeat(59)],
  ['credential_prefix', 'pv1a' + 'q'.repeat(8)],
  ['credential_prefix', 'sbp_' + 'q'.repeat(8)],
  ['authorization_value', 'Authorization: Bearer q'],
  ['authorization_value', '"Authorization": "Bearer qqqqqqqq"'],
  ['jwt_shape', 'q'.repeat(16) + '.' + 'r'.repeat(8) + '.' + 's'.repeat(8)],
  ['credential_assignment', 'TOKEN=q'],
  ['credential_assignment', '"api_key": "synthetic-example"'],
  ['credential_assignment', 'PRIORS_TOKEN_CODEX_V1=synthetic-example'],
  ['connection_password', 'postgresql://dummy:synthetic-example@example.invalid/database'],
  ['credential_prefix', 'sk-ant-' + 'q'.repeat(8)],
  ['credential_prefix', 'sk-proj-' + 'q'.repeat(8)],
  ['credential_prefix', 'sk-' + 'q'.repeat(20)],
  ['credential_prefix', 'ghp_' + 'q'.repeat(8)],
  ['credential_prefix', 'github_pat_' + 'q'.repeat(8)],
  ['credential_assignment', 'SUPABASE_ACCESS_TOKEN=synthetic-example'],
  ['credential_assignment', 'VERCEL_TOKEN=synthetic-example'],
  ['credential_assignment', 'PGPASSWORD=synthetic-example'],
];
for (const [index, [code, prompt]] of cases.entries()) test(`local detector: ${code} fixture ${index}`, () => {
  const result = inspectSensitiveInput(prompt);
  assert.equal(result.state, 'suspected');
  assert.equal(result.suppress_auto_recall, true);
  assert.ok(result.codes.includes(code));
  assert.deepEqual(Object.keys(result), ['state', 'codes', 'suppress_auto_recall']);
  assert.ok(!JSON.stringify(result).includes(prompt));
});

test('whole placeholders and unrelated IDs remain clear; mixed placeholders do not', () => {
  for (const prompt of ['token=<TOKEN>', 'password="${ENV_NAME}"', 'Bearer REDACTED', 'Authorization: Bearer YOUR_TOKEN', 'secret=*****', 'password=xxxx', 'sk-example', 'sk-ant-<TOKEN>', 'ghp_<TOKEN>', 'github_pat_***', 'https://example.invalid/path', 'dpl_' + 'q'.repeat(32), '00000000-0000-0000-0000-000000000000', '後回しにしない', '前回の仕様を再開']) {
    assert.equal(inspectSensitiveInput(prompt).state, 'clear');
  }
  for (const prompt of ['token=<TOKEN>suffix', 'Bearer dummy-but-real-shaped', 'token=part…', 'token=part...', 'secret="prefix ${ENV_NAME}"']) {
    assert.equal(inspectSensitiveInput(prompt).state, 'suspected');
  }
});

test('normalization, one ASCII escape pass and code ordering', () => {
  for (const prompt of ['ｔｏｋｅｎ＝synthetic-example', 'to\u200bken=synthetic-example', '\\u0074oken=synthetic-example', 'postgresql:\\/\\/dummy:synthetic-example@example.invalid/db']) {
    assert.equal(inspectSensitiveInput(prompt).state, 'suspected');
  }
  const result = inspectSensitiveInput(cases.map(x => x[1]).join('\n'));
  assert.deepEqual(result.codes, ['connection_password', 'credential_prefix', 'authorization_value', 'jwt_shape']);
});

test('GEN-940 redacted output and shell variable references remain clear on both clients', () => {
  const clear = [
    '"Authorization": "[REDACTED]"',
    'Authorization: Bearer [REDACTED]',
    '"Authorization": "Bearer $t"',
    'Bearer $t',
    'Bearer $TOKEN_2',
    'token=$t',
    'password="[REDACTED]"',
    '$t = (Get-Clipboard).Trim(); claude mcp add priors --header "Authorization: Bearer $t"; $t = $null',
  ];
  const suspect = [
    'Bearer [REDACTED]suffix',
    'Bearer prefix[REDACTED]',
    'Bearer $t-suffix',
    'Bearer $t.synthetic',
    'Bearer $t$other',
    'token="prefix $t"',
    '"Authorization": "[REDACTED]", "SUPABASE_ACCESS_TOKEN": "sbp_' + 'q'.repeat(40) + '"',
    'Bearer $t\nAuthorization: Bearer synthetic-sensitive-example',
  ];
  for (const root of [ROOT, CODEX]) {
    const inspect = require(path.join(root===CODEX?CODEX:root,root===CODEX?'scripts/lib':'hooks','sensitive-input.js')).inspectSensitiveInput;
    for (const prompt of clear) assert.deepEqual(inspect(prompt), { state: 'clear', codes: [], suppress_auto_recall: false });
    for (const prompt of suspect) {
      assert.equal(inspect(prompt).state, 'suspected');
      assert.equal(inspect(prompt).suppress_auto_recall, true);
    }
  }
});

test('prompt and candidate bounds are inclusive; oversized input cannot pass', () => {
  for (const count of [MAX_PROMPT_BYTES - 1, MAX_PROMPT_BYTES]) assert.equal(inspectSensitiveInput('z'.repeat(count)).state, 'clear');
  assert.equal(inspectSensitiveInput('z'.repeat(MAX_PROMPT_BYTES + 1)).state, 'uninspectable');
  assert.equal(inspectSensitiveInput('あ'.repeat(Math.ceil(MAX_PROMPT_BYTES / 3))).state, 'uninspectable');
  for (const count of [MAX_CANDIDATE_CHARS - 1, MAX_CANDIDATE_CHARS, MAX_CANDIDATE_CHARS + 1]) {
    assert.equal(inspectSensitiveInput('token=' + 'q'.repeat(count)).state, 'suspected');
  }
  for (const prompt of [null, {}, 7, undefined]) assert.equal(inspectSensitiveInput(prompt).state, 'uninspectable');
  assert.equal(inspectSensitiveInput('').state, 'clear');
});

test('bounded reader rejects malformed, missing, non-string and invalid UTF8', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-bounded-'));
  function read(data) {
    const file = path.join(dir, 'input'); fs.writeFileSync(file, data);
    const fd = fs.openSync(file, 'r');
    try { return readHookInput(fd); } finally { fs.closeSync(fd); }
  }
  try {
    for (const data of ['', '{broken', '{}', '{"prompt":4}', '[]', Buffer.from([0xff])]) assert.equal(read(data).reason, 'invalid_input');
    assert.deepEqual(read('{"prompt":""}'), { ok: true, input: { prompt: '' } });
    for (const size of [MAX_RAW_BYTES - 1, MAX_RAW_BYTES]) assert.equal(read('{"prompt":""}' + ' '.repeat(size - 13)).ok, true);
    assert.deepEqual(read('z'.repeat(MAX_RAW_BYTES + 1)), { ok: false, reason: 'input_too_large' });
    assert.deepEqual(readHookInput(-1), { ok: false, reason: 'invalid_input' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('standalone recall blocks before env, cwd, token/config and fetch access', async () => {
  const saved = global.fetch;
  let calls = 0;
  global.fetch = () => { calls++; throw new Error('must not fetch'); };
  const env = new Proxy({}, { get() { throw new Error('must not read environment'); } });
  try {
    for (const prompt of [...cases.map(x => x[1]), 'z'.repeat(MAX_PROMPT_BYTES + 1), undefined]) {
      const input = { prompt, get cwd() { throw new Error('must not read config'); } };
      const result = await autoRecall(input, env);
      assert.equal(result.ok, false);
      assert.ok(['input_suspected_sensitive', 'input_uninspectable'].includes(result.reason));
    }
    assert.equal(calls, 0);
  } finally { global.fetch = saved; }
});

test('Claude prompt hook suppresses spawn, prompt/hash/candidate writes and raw errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-sensitive-hook-'));
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(preload, "require('node:child_process').spawnSync = () => { require('node:fs').writeFileSync(process.env.SPAWN_MARKER, 'called'); throw new Error('synthetic-raw-error'); };\n");
  try {
    for (const root of [ROOT]) for (const remember of ['0', '1']) {
      const audit = path.join(dir, 'audit'); const candidate = path.join(dir, 'candidate'); const marker = path.join(dir, 'spawn');
      for (const file of [audit, candidate, marker]) fs.rmSync(file, { force: true });
      const prompt = '前回の仕様を再開する。 token=synthetic-sensitive-example';
      const hash = crypto.createHash('sha256').update(prompt).digest('hex');
      const child = spawnSync(process.execPath, ['--require', preload, path.join(ROOT, 'hooks', 'user-prompt-submit.js')], { input: JSON.stringify({ prompt }), encoding: 'utf8', env: { ...process.env, PRIORS_AUTO_RECALL: '1', PRIORS_AUTO_RECALL_LIVE: '1', PRIORS_AUTO_REMEMBER: remember, PRIORS_DECISION_AUDIT_FILE: audit, PRIORS_PROACTIVE_CANDIDATE_FILE: candidate, SPAWN_MARKER: marker } });
      assert.equal(child.status, 0);
      assert.match(JSON.parse(child.stdout).hookSpecificOutput.additionalContext, /hash/);
      const event = JSON.parse(fs.readFileSync(audit, 'utf8'));
      assert.equal(event.decision, 'pending'); assert.equal(event.prompt_sha256, undefined);
      assert.equal(fs.existsSync(candidate), false); assert.equal(fs.existsSync(marker), false);
      for (const text of [child.stdout, child.stderr, fs.readFileSync(audit, 'utf8')]) {
        for (const value of [prompt, 'synthetic-sensitive-example', hash, 'synthetic-raw-error']) assert.ok(!text.includes(value));
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing detector/reader and CLI malformed input fail closed with fixed output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-sensitive-fault-'));
  try {
    fs.cpSync(path.join(ROOT, 'hooks'), path.join(dir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(dir,'scripts'));
    fs.copyFileSync(path.join(ROOT,'scripts/retry-file-operation.js'),path.join(dir,'scripts/retry-file-operation.js'));
    const env = { ...process.env, PRIORS_AUTO_RECALL: '1', PRIORS_AUTO_RECALL_LIVE: '1', PRIORS_AUTO_REMEMBER: '0', PRIORS_DECISION_AUDIT_FILE: path.join(dir, 'audit'), PRIORS_PROACTIVE_CANDIDATE_FILE: path.join(dir, 'candidate') };
    for (const fault of ['malformed', 'sensitive-input.js', 'bounded-input.js']) {
      if (fault !== 'malformed') fs.rmSync(path.join(dir, 'hooks', fault));
      for (const name of ['user-prompt-submit.js', 'auto-recall.js']) {
        const child = spawnSync(process.execPath, [path.join(dir, 'hooks', name)], { env, input: fault === 'malformed' ? '{bad' : '{"prompt":"前回の仕様を再開"}', encoding: 'utf8' });
        assert.equal(child.status, 0); assert.equal(child.stderr, '');
        const result = JSON.parse(child.stdout);
        if (name === 'auto-recall.js') assert.deepEqual(result, { ok: false, reason: 'input_uninspectable' });
        else {
          assert.match(result.hookSpecificOutput.additionalContext, /検査できない|検査できないため/);
          assert.match(result.systemMessage, /保持基準|重要情報/);
          assert.doesNotMatch(result.hookSpecificOutput.additionalContext, /毎回|use-read \/ write-candidate \/ skip/);
        }
      }
    }
    assert.equal(fs.existsSync(path.join(dir, 'candidate')), false);
    assert.ok(!fs.readFileSync(path.join(dir, 'audit'), 'utf8').includes('prompt_sha256'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deferred cues use existing categories and shared guidance; hand alone is low', () => {
  for (const prompt of ['対応は後回しにする', 'あとで交換する', '修正を延期します']) {
    const signals = proactiveSignals(prompt);
    assert.ok(signals.includes('unresolved-candidate')); assert.ok(signals.includes('work-item-candidate'));
    assert.equal(proactiveConfidence(prompt, signals), 'high');
    assert.match(proactiveGuidance(signals, prompt), /否定・引用・完了報告/);
  }
  const prompt = 'お手元に資料があります';
  assert.equal(proactiveConfidence(prompt, proactiveSignals(prompt)), 'low');
  for (const prompt of ['後回しにしないで対応する', '引用「あとで対応する」', '延期した対応は完了した']) {
    assert.match(proactiveGuidance(proactiveSignals(prompt), prompt), /否定・引用・完了報告/);
  }
});

test('Codex helper copies match and verified native hooks use bounded candidate guidance', () => {
  for (const name of ['sensitive-input.js', 'bounded-input.js']) assert.equal(fs.readFileSync(path.join(ROOT, 'hooks', name), 'utf8'), fs.readFileSync(path.join(CODEX, 'scripts/lib', name), 'utf8'));
  const hooks = JSON.parse(fs.readFileSync(path.join(CODEX_HOOKS, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse','PreCompact','SessionStart','Stop','UserPromptSubmit']);
  assert.ok(hooks.Stop);
  assert.equal(hooks.UserPromptSubmit.length, 1);
  const auditFile = path.join(os.tmpdir(), `priors-codex-guidance-no-audit-${process.pid}.jsonl`);
  fs.rmSync(auditFile, { force: true });
  const promptHook = spawnSync(process.execPath, [path.join(CODEX_HOOKS, 'hooks', 'user-prompt-submit.js')], {
    input: JSON.stringify({ prompt: '今後の方針を採用 synthetic-private-prompt', hook_event_name: 'UserPromptSubmit',session_id:'11111111-1111-4111-8111-111111111111',turn_id:'22222222-2222-4222-8222-222222222222' }), encoding: 'utf8',
    env: { ...process.env, PRIORS_DECISION_AUDIT_FILE: auditFile,PRIORS_CODEX_HOOK_STATE_FILE:auditFile+'.state' },
  });
  assert.equal(promptHook.status, 0);
  const promptOutput = JSON.parse(promptHook.stdout);
  assert.equal(promptOutput.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(promptOutput.hookSpecificOutput.additionalContext, /保存候補/);
  assert.ok(!promptHook.stdout.includes('synthetic-private-prompt'));
  assert.equal(fs.existsSync(auditFile), false);
  fs.rmSync(auditFile+'.state',{force:true});
  for (const root of [ROOT, CODEX]) {
    const skillDir = path.join(root, 'skills', 'priors');
    const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')
      + fs.readFileSync(path.join(skillDir, 'deferred-work.md'), 'utf8');
    assert.match(skill, /UUID/); assert.match(skill, /full brief/); assert.match(skill, /idempotency_key/);
  }
});

test('October 6 config-output shape uses synthetic Authorization and PAT fixtures', () => {
  const prompt = JSON.stringify({ projects: { 'unrelated-example': { mcpServers: { priors: { headers: { Authorization: 'Bearer ' + 'pv1i' + 'q'.repeat(59) } }, supabase: { env: { SUPABASE_ACCESS_TOKEN: 'sbp_' + 'q'.repeat(40) } } } } } });
  const result = inspectSensitiveInput(prompt);
  assert.equal(result.state, 'suspected');
  assert.ok(result.codes.includes('credential_prefix'));
  assert.ok(result.codes.includes('authorization_value'));
  assert.ok(result.codes.includes('credential_assignment'));
});

test('value-free reports are work cues, not an automatic search veto', () => {
  for (const prompt of [
    '私が認証情報を貼ってしまったので対応します',
    '私のAPIキーが漏洩しました',
    '私は昨日トークンを貼った',
    '私は昨日誤ってトークンを貼った',
    'I pasted my password',
    'I have pasted my token',
    'I just pasted my token',
    'I pasted my token and have not revoked it yet',
    '私がトークンを貼ったのでまだ対応していません',
  ]) {
    assert.equal(hasDisclosureReport(prompt), true);
    assert.equal(inspectSensitiveInput(prompt).suppress_auto_recall, false);
  }
  for (const prompt of [
    '認証情報を貼ってしまったので対応します',
    '漏洩した可能性のあるパスワード',
    '私のAPIキーが漏洩した可能性があります',
    '私が認証情報を貼ったわけではない',
    'My token was not leaked',
    '私がトークンを貼ったかは不明です',
    'I think I pasted my token',
    '別の利用者が認証情報を貼ってしまったと報告した',
    '別の利用者は私が認証情報を貼ったと報告した',
    'Alice said I pasted my token',
    'Alice said my token leaked',
    'Yesterday Alice said my token leaked',
    'Alice told me my token leaked',
    'Aliceによると、私がトークンを貼った',
    'Aliceは私がトークンを貼ったと報告した',
    'Aliceが私のトークンが漏れたと報告した',
    'Claude が「私が認証情報を貼ってしまった」と報告した',
    'もし私が認証情報を貼ってしまったら、どうすればよいですか',
    '> 私が認証情報を貼ってしまったので対応します',
    '`私は昨日トークンを貼った`',
    '`I pasted my password`',
    'I might paste my token if I need to test this',
    'I pasted my token, maybe',
  ]) assert.equal(hasDisclosureReport(prompt), false, prompt);
  assert.equal(inspectSensitiveInput('トークンを貼った token=synthetic-example').suppress_auto_recall, true);
});

test('legacy audit notices stay separate from Codex native-turn candidate reminders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-safe-notice-'));
  try {
    for (const [root, client] of [[ROOT, 'claude'], [CODEX, 'codex']]) {
      const audit = require(path.join(root===CODEX?CODEX:root,root===CODEX?'scripts/lib':'hooks','decision-audit.js'));
      const env = { ...process.env, PRIORS_AUTO_REMEMBER: '1', PRIORS_DECISION_AUDIT_FILE: path.join(dir, path.basename(root) + '-audit'), PRIORS_STOP_DIAGNOSTIC_FILE: path.join(dir, 'stop'), PRIORS_PROACTIVE_CANDIDATE_FILE: path.join(dir, 'candidate') };
      const notice = audit.recordDecision({ decision: 'pending', client, phase: 'turn-start', source: 'hook', inputSafety: 'suspected', promptHash: 'a'.repeat(64) }, env);
      assert.equal(notice.event.prompt_sha256, undefined);
      assert.match(notice.event.safety_notice_id, /^[0-9a-f-]{36}$/);
      audit.recordDecision({ decision: 'skip', client, phase: 'conversation-end' }, env);
      assert.equal(audit.inputSafetySummary(env).suspected, 1);
      if (root === ROOT) {
        const stop = spawnSync(process.execPath, [path.join(root===CODEX?CODEX_HOOKS:root, 'hooks', 'conversation-end.js')], { env, input: '{}', encoding: 'utf8' });
        assert.equal(stop.status, 0); assert.match(stop.stdout, /秘密疑い 1件/); assert.match(stop.stdout, /作業項目があるか/);
      } else {
        assert.ok(fs.existsSync(path.join(root===CODEX?CODEX_HOOKS:root, 'hooks', 'conversation-end.js')));
        assert.ok(JSON.parse(fs.readFileSync(path.join(root===CODEX?CODEX_HOOKS:root, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop);
        const stop=spawnSync(process.execPath,[path.join(root===CODEX?CODEX_HOOKS:root, 'hooks','conversation-end.js')],{env,input:'{}',encoding:'utf8'});
        assert.equal(stop.status,0);assert.equal(stop.stdout,'');
      }
      audit.recordDecision({ decision: 'pending', client, phase: 'turn-start', source: 'hook' }, env);
      assert.equal(audit.inputSafetySummary(env).suspected, 0);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('both clients register end reminders and successful save observation', () => {
  const codexHooks = require(path.join(CODEX_HOOKS, 'hooks', 'hooks.json')).hooks;
  assert.ok(codexHooks.UserPromptSubmit);
  assert.ok(codexHooks.Stop);
  assert.ok(codexHooks.PostToolUse);
  const claudeHooks = require(path.join(ROOT, 'hooks', 'hooks.json')).hooks;
  assert.ok(claudeHooks.UserPromptSubmit);
  assert.ok(claudeHooks.Stop);
  assert.ok(claudeHooks.PostToolUse);
});

test('audit I/O failures never echo sensitive input; CLI oversize drains and emits fixed output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-sensitive-io-'));
  try {
    const blocker = path.join(dir, 'blocker'); fs.writeFileSync(blocker, 'not a directory');
    const env = { ...process.env, PRIORS_AUTO_RECALL: '1', PRIORS_AUTO_REMEMBER: '0', PRIORS_DECISION_AUDIT_FILE: path.join(blocker, 'audit'), PRIORS_PROACTIVE_CANDIDATE_FILE: path.join(dir, 'candidate') };
    for (const input of [JSON.stringify({ prompt: 'token=synthetic-error-case' }), ' '.repeat(MAX_RAW_BYTES + 1)]) {
      for (const name of ['user-prompt-submit.js', 'auto-recall.js']) {
        const result = spawnSync(process.execPath, [path.join(ROOT, 'hooks', name)], { env, input, encoding: 'utf8' });
        assert.equal(result.status, 0); assert.equal(result.error, undefined); assert.equal(result.stderr, '');
        assert.ok(!result.stdout.includes('synthetic-error-case')); assert.ok(!result.stdout.includes(blocker));
        const parsed = JSON.parse(result.stdout);
        if (name === 'auto-recall.js') assert.equal(parsed.ok, false);
      }
    }
    assert.equal(fs.existsSync(path.join(dir, 'candidate')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex explicit safety recorder accepts only fixed categories and counts without extra pending decisions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-codex-safety-cli-'));
  try {
    const env = { ...process.env, PRIORS_DECISION_AUDIT_FILE: path.join(dir, 'audit') };
    const script = path.join(CODEX, 'scripts', 'record-input-safety.js');
    const good = spawnSync(process.execPath, [script, '--kind', 'reported'], { env, encoding: 'utf8' });
    assert.equal(good.status, 0);
    const audit = require(path.join(CODEX, 'scripts/lib', 'decision-audit.js'));
    assert.equal(audit.inputSafetySummary(env).reported, 1);
    assert.equal(audit.auditHealth(env).pending_turn_starts, 0);
    const bad = spawnSync(process.execPath, [script, '--kind', 'synthetic-sensitive-value'], { env, encoding: 'utf8' });
    assert.equal(bad.status, 2); assert.ok(!bad.stdout.includes('synthetic-sensitive-value'));
    assert.equal(fs.readFileSync(env.PRIORS_DECISION_AUDIT_FILE, 'utf8').trim().split('\n').length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('other client decisions cannot clear or contaminate a safety notice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-client-notice-'));
  try {
    const env = { PRIORS_DECISION_AUDIT_FILE: path.join(dir, 'audit') };
    const audit = require('../hooks/decision-audit.js');
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', inputSafety: 'suspected' }, env);
    audit.recordDecision({ decision: 'skip', client: 'codex', phase: 'conversation-end', inputSafety: 'reported' }, env);
    audit.recordDecision({ decision: 'pending', client: 'codex', phase: 'turn-start' }, env);
    assert.deepEqual(audit.inputSafetySummary(env), { suspected: 1, reported: 0, uninspectable: 0 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a safety notice is counted only for its own turn, even when no explicit end decision is recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-notice-turn-scope-'));
  try {
    for (const [root, client] of [[ROOT, 'claude'], [CODEX, 'codex']]) {
      const audit = require(path.join(root===CODEX?CODEX:root,root===CODEX?'scripts/lib':'hooks','decision-audit.js'));
      const env = { PRIORS_DECISION_AUDIT_FILE: path.join(dir, client + '-audit') };
      audit.recordDecision({ decision: 'pending', client, phase: 'turn-start', source: 'hook', inputSafety: 'reported' }, env);
      assert.equal(audit.inputSafetySummary(env).reported, 1, 'the notice belongs to its own turn');
      // later turns arrive without any explicit conversation-end decision in between
      audit.recordDecision({ decision: 'pending', client, phase: 'turn-start', source: 'hook' }, env);
      audit.recordDecision({ decision: 'pending', client, phase: 'turn-start', source: 'hook' }, env);
      assert.deepEqual(audit.inputSafetySummary(env), { suspected: 0, uninspectable: 0, reported: 0 }, client);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('another session or an agent-report turn does not clear this session notice before its Stop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-notice-session-'));
  try {
    const audit = require('../hooks/decision-audit.js');
    const env = { PRIORS_DECISION_AUDIT_FILE: path.join(dir, 'audit') };
    const A = '11111111-1111-4111-8111-111111111111'; const B = '22222222-2222-4222-8222-222222222222';
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: A, inputSafety: 'reported' }, env);
    // a parallel session starts a turn, and an agent report arrives in session A mid-turn
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: B }, env);
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'harness-message', sessionId: A }, env);
    assert.equal(audit.inputSafetySummary(env, 'claude', A).reported, 1, 'A keeps its notice until its Stop');
    assert.equal(audit.inputSafetySummary(env, 'claude', B).reported, 0, 'B never sees A notice');
    // the next user turn in A starts a new count
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: A }, env);
    assert.equal(audit.inputSafetySummary(env, 'claude', A).reported, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('another session or an agent-report turn does not clear this session notice before its Stop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priors-notice-session-'));
  try {
    const audit = require('../hooks/decision-audit.js');
    const env = { PRIORS_DECISION_AUDIT_FILE: path.join(dir, 'audit') };
    const A = '11111111-1111-4111-8111-111111111111'; const B = '22222222-2222-4222-8222-222222222222';
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: A, inputSafety: 'reported' }, env);
    // a parallel session starts a turn, and an agent report arrives in session A mid-turn
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: B }, env);
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'harness-message', sessionId: A }, env);
    assert.equal(audit.inputSafetySummary(env, 'claude', A).reported, 1, 'A keeps its notice until its Stop');
    assert.equal(audit.inputSafetySummary(env, 'claude', B).reported, 0, 'B never sees A notice');
    // the next user turn in A starts a new count
    audit.recordDecision({ decision: 'pending', client: 'claude', phase: 'turn-start', source: 'hook', invocationKind: 'client-hook', sessionId: A }, env);
    assert.equal(audit.inputSafetySummary(env, 'claude', A).reported, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
