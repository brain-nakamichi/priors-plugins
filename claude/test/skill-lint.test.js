'use strict';
// SKILL.md の規律検査（docs/claude-plugin-design.md 4 節「server が正本の事実を書かない」）。
// 版ずれの主因になる 3 種だけを機械的に弾く:
//   1. テーマ prefix の実例（`theme: "GEN"` や `GEN-3` のような実 ID）
//   2. 接頭辞つきの tool 名（mcp__…）
//   3. 部分列挙になりやすい enum の値をコードスパンで並べる書き方（kind / memory_type / phase の値）
// 完全列挙か部分列挙かは機械で判定できないので、enum の値そのものを禁止語にする。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SKILL = path.join(__dirname, '..', 'skills', 'priors', 'SKILL.md');
// monorepo（Priors/plugin + Priors/codex-plugins/priors）と公開ミラー（claude/ + codex/）の両方で動かす
const MIRROR_CODEX = path.join(__dirname, '..', '..', 'codex');
const CODEX_ROOT = fs.existsSync(MIRROR_CODEX) ? MIRROR_CODEX : path.join(__dirname, '..', '..', 'codex-plugins', 'priors');
const CODEX_SKILL = path.join(CODEX_ROOT, 'skills', 'priors', 'SKILL.md');
const CODEX_SKILL_DIR = path.dirname(CODEX_SKILL);
const text = fs.readFileSync(SKILL, 'utf8').replace(/\r\n?/g, '\n');
const body = text.replace(/^---[\s\S]*?---\n/, ''); // frontmatter を除く

test('SKILL.md exists with frontmatter name/description', () => {
  assert.match(text, /^---\nname: priors\ndescription: .+\n---\n/);
});

test('no theme prefix examples (theme argument or real short IDs)', () => {
  // theme: "GEN" / theme: 'GEN' の形（<prefix> プレースホルダは許す）
  assert.doesNotMatch(body, /theme:\s*["'][A-Z][A-Z0-9]{1,7}["']/);
  // 実 ID（GEN-3 / GEN-c12）。ZZPROBE は評価専用テーマとして設計文書が名指ししているので許す
  const ids = body.match(/\b[A-Z][A-Z0-9]{1,7}-c?\d+\b/g) || [];
  assert.deepEqual(ids, [], `real short IDs found: ${ids.join(', ')}`);
  const prefixes = (body.match(/\b[A-Z][A-Z0-9]{1,7}\b/g) || [])
    .filter((w) => !['ZZPROBE', 'ID', 'MCP', 'JSON', 'CLAUDE', 'DB', 'AI', 'UUID', 'A', 'B'].includes(w));
  assert.deepEqual(prefixes, [], `possible theme prefixes found: ${prefixes.join(', ')}`);
});

test('no prefixed tool names (mcp__…) except the rule that forbids them', () => {
  const hits = (body.match(/mcp__[A-Za-z0-9_]*/g) || []);
  // 7 節の禁止規則の 1 箇所（`mcp__…`）だけ許す
  assert.deepEqual(hits, ['mcp__'], `prefixed tool names found: ${hits.join(', ')}`);
});

test('no enum values written as code spans (kind / memory_type / phase / amend mode)', () => {
  const banned = [
    'goal', 'rule', 'decision', 'experiment', 'finding', 'hypothesis', 'retraction', 'question', 'answer', 'handoff',
    'episodic', 'semantic', 'procedural', 'profile', 'working',
    'precompact', 'stop', 'session_end', 'manual',
    'revise', 'supersede', 'retract', 'dispute', 'accept', 'reject', 'unpin',
  ];
  const found = banned.filter((v) => new RegExp('`' + v + '`').test(body));
  assert.deepEqual(found, [], `enum values in code spans: ${found.join(', ')}`);
});

test('states the rules the design requires', () => {
  assert.match(body, /context_open/);
  assert.match(body, /resolved_session_id/);
  assert.match(body, /idempotency_key/);
  assert.match(body, /theme_switch_required/);
  assert.match(body, /利用者に提示/);
  assert.match(body, /ZZPROBE/);
  // hook input の session_id はクライアント側の識別子で、Priors tool へ渡すと別セッション扱いになる
  assert.match(body, /hook input の `session_id`.*渡さない/);
});

test('both skills require user consent for cross-theme writes outside the personal routing exception', () => {
  const codexBody = fs.readFileSync(CODEX_SKILL, 'utf8');
  assert.match(body, /Tier B.*検索.*題名だけ.*`get`.*本文/);
  assert.match(body, /個人テーマ.*確認なしの書き込みを明記.*応答の報告.*prefix と表示名/);
  assert.match(body, /共有テーマ.*決まりにないテーマ.*決まりが読めない.*曖昧.*毎回同意.*書込権限を広げず/);
  assert.match(body, /表のセッションを開く手順とは別に、この手順書のテーマをまたぐ書き込みの同意/);
  assert.match(codexBody, /Tier B.*search.*only the title.*body with `get`/);
  assert.match(codexBody, /personal theme.*without asking.*prefix and display name in the same response/);
  assert.match(codexBody, /shared theme.*missing from the rule.*unreadable rule.*uncertainty.*consent before each write.*cannot expand existing write permissions/);
  assert.match(codexBody, /theme_switch_required.*confirm_theme_switch: true.*same `idempotency_key`/);
});

test('Codex/Claude 共通の保持・Recall基準と機能合成を明記する', () => {
  assert.match(body, /自発的に考えるための手掛かり（Claude \/ Codex 共通）/);
  assert.match(body, /Recall候補/);
  assert.match(body, /Remember候補/);
  assert.match(body, /未解決候補/);
  assert.match(body, /明示的な保存依頼を待たず会話完了前/);
  assert.match(body, /過去情報が今回の回答や重要操作を左右し、最新文脈に不足する場合/);
  assert.match(body, /必要に応じて検索・本文取得・関係辿り・出典付き保存を組み合わせられる/);
  assert.match(body, /A→B→Cの話題移行検出や一括再構成は行わない/);
  assert.match(body, /work_item.*resolve.*reopen/);
  assert.match(body, /曖昧な候補は提示して選択を待つ/);
  assert.match(body, /work_item/);
  assert.match(body, /未検出は不要の証明ではない/);
});

test('both skills name concrete moments to recall and let the AI maintain subthemes without prior approval', () => {
  const codexBody = fs.readFileSync(CODEX_SKILL, 'utf8').replace(/\r\n?/g, '\n');
  // recall moments are examples, not a fixed procedure, and never replace checking the artifact
  assert.match(body, /判断の直前に当てはまりやすい例（固定手順ではない/);
  assert.match(body, /実物の確認を置き換えない/);
  assert.match(body, /本番へ配備・適用する前/);
  assert.match(codexBody, /examples, not a fixed procedure/);
  assert.match(codexBody, /does not replace checking the actual artifact/);
  // the permission comes with its guardrails: ownership scope, soft_delete only, erase only on request
  assert.match(body, /利用者の事前の許可なく行い、行ったことを報告してよい範囲（所有権・安全の条件は変わらない/);
  // GEN-1023/1640: authorship is provenance, not a subtheme writer authorization gate.
  assert.match(body, /同じテナントの認証済み Claude と Codex は、作成者を問わず/);
  assert.match(body, /既存の書込認可/);
  assert.match(body, /現在の本文・版を読み直し/);
  assert.match(codexBody, /same tenant.*regardless of creator/);
  assert.match(codexBody, /existing write authorization/);
  assert.doesNotMatch(codexBody, /except subthemes known to be created by another client/);
  assert.match(body, /削除は `soft_delete`（`restore` で戻せる）だけ。消去（`erase_\*`）は利用者が明示的に依頼したときだけ/);
  assert.match(body, /親テーマの解決済み記憶の削除は禁止/);
  assert.match(codexBody, /without prior user approval and report what you did \(ownership and safety requirements do not change/);
  assert.match(codexBody, /do not substitute manual copy-and-delete/);
  assert.match(codexBody, /"Delete" here means `soft_delete` only/);
  assert.match(codexBody, /Use `erase_\*` only when the user explicitly asks/);
});

// No length budget (user decision GEN-1418): the 8,000-character / 120-line cap was a Priors-only lint rule,
// not a Claude Code or Codex limit. Guidance is written in full rather than trimmed to a size.
test('Codex skill keeps the always-on rules in its body and ships its references', () => {
  const codexText = fs.readFileSync(CODEX_SKILL, 'utf8').replace(/\r\n?/g, '\n');
  const codexBody = codexText.replace(/^---[\s\S]*?---\n/, '');
  // Rules that apply on every turn must stay in the always-loaded body, not only in on-demand references.
  assert.match(codexBody, /`guard`/, 'Codex SKILL.md body requires an explicit guard before material changes');
  assert.match(codexBody, /PRIORS_TOKEN_CODEX_V1/, 'Codex SKILL.md body keeps the token-handling rule');
  assert.match(codexBody, /Keep the active theme explicit/, 'Codex SKILL.md body keeps the explicit-theme rule');
  assert.match(codexBody, /human-protected/, 'Codex SKILL.md body keeps the human-protected boundary');
  for (const reference of [
    'daily-cross-client-route.md', 'theme-organization.md',
    'retention-and-search-cards.md',
    'working-cache.md', 'deferred-work.md', 'search-card-recovery.md',
  ]) {
    assert.ok(fs.existsSync(path.join(CODEX_SKILL_DIR, reference)),
      `missing Codex skill reference: ${reference}`);
  }
});
test('both skills send long work to the work ledger before it starts', () => {
  const codexBody = fs.readFileSync(CODEX_SKILL, 'utf8').replace(/\r\n?/g, '\n');
  assert.match(body, /長い作業（複数ファイルの変更、本番操作を含む、他の AI と競合しうる）は、始める前に`brief`で同じ事象の work を確かめ、無ければ`work_create`/);
  assert.match(codexBody, /## Long work goes in the work ledger/);
  assert.match(codexBody, /register it with `work_create` if none exists/);
});
