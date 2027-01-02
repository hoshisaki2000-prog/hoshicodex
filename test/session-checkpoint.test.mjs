import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSessionCheckpoint, sessionCheckpointMarker } from '../session-checkpoint.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-checkpoint-'));
  const cwd = join(home, 'workspace');
  mkdirSync(cwd, { mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, cwd, threadId: 'offline-thread', prompt: '修复现有任务并发布；已经完成的操作不要重复。' };
}

const history = () => [
  { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'internal engine instruction' }] },
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the existing task.' }] },
  { type: 'reasoning', encrypted_content: 'private-encrypted-content', summary: [{ text: 'private reasoning' }] },
  { type: 'message', role: 'assistant', phase: 'analysis', content: [{ type: 'output_text', text: 'private analysis' }] },
  { type: 'function_call', call_id: 'plan-call', name: 'update_plan', arguments: JSON.stringify({ plan: [
    { step: '修复实现', status: 'completed' }, { step: '发布', status: 'in_progress' },
  ] }) },
  { type: 'function_call_output', call_id: 'plan-call', output: 'Plan updated' },
  { type: 'function_call', call_id: 'completed-command', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pwd' }) },
  { type: 'function_call_output', call_id: 'completed-command', output: 'Exit code: 0\n/working/path\n' },
  { type: 'custom_tool_call', call_id: 'failed-patch', name: 'apply_patch', input: '*** Begin Patch\n...' },
  { type: 'custom_tool_call_output', call_id: 'failed-patch', output: 'Patch failed: stale file' },
  { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '实现已修复，正在核实发布。' }] },
];

test('saves full public task history privately and transfers received tool results without claiming success', t => {
  const options = fixture(t);
  const checkpoint = createSessionCheckpoint(history(), options);
  const archive = JSON.parse(readFileSync(checkpoint.artifactPath, 'utf8'));
  assert.equal(archive.objective, options.prompt);
  assert.equal(archive.cwd, options.cwd);
  assert.equal(archive.threadId, options.threadId);
  assert.equal(checkpoint.sequence, 1);
  assert.equal(checkpoint.recordCount, archive.input.length);
  assert.equal(lstatSync(checkpoint.artifactPath).mode & 0o777, 0o600);
  assert.equal(lstatSync(join(options.home, '.codex/hoshicodex-checkpoints')).mode & 0o777, 0o700);
  assert.equal(archive.input.find(item => item.call_id === 'completed-command' && item.type === 'function_call_output').output,
    'Exit code: 0\n/working/path\n');
  assert.match(checkpoint.prompt, /completed-command/);
  assert.match(checkpoint.prompt, /result_received/);
  assert.match(checkpoint.prompt, /Patch failed/);
  assert.match(checkpoint.prompt, /工具有结果不等于执行成功/);
  assert.match(checkpoint.prompt, /发布/);
  assert.ok(checkpoint.prompt.startsWith(sessionCheckpointMarker));
  assert.doesNotMatch(JSON.stringify(archive) + checkpoint.prompt, /private reasoning|private analysis|private-encrypted|internal engine instruction/);
});

test('multiple handoffs retain a chain of full records without recursively expanding prompts', t => {
  const options = fixture(t);
  const first = createSessionCheckpoint(history(), options);
  let previous = first;
  for (let i = 0; i < 5; i++) {
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: previous.prompt }] },
      { type: 'function_call', call_id: 'new-' + i, name: 'exec_command', arguments: '{"cmd":"git status --short"}' },
      { type: 'function_call_output', call_id: 'new-' + i, output: 'Exit code: 0' },
    ];
    const next = createSessionCheckpoint(input, { ...options, prompt: previous.prompt, previous });
    const archive = JSON.parse(readFileSync(next.artifactPath, 'utf8'));
    assert.equal(archive.objective, options.prompt);
    assert.equal(archive.previousArtifactPath, previous.artifactPath);
    assert.equal(archive.input[0].type, 'checkpoint_reference');
    assert.equal(archive.input[0].artifactPath, previous.artifactPath);
    assert.ok(next.prompt.length < 5000);
    assert.equal(next.prompt.split(sessionCheckpointMarker).length, 2);
    previous = next;
  }
  assert.equal(previous.sequence, 6);
  assert.ok(JSON.parse(readFileSync(first.artifactPath, 'utf8')).input.some(item => item.call_id === 'completed-command'));
});

test('limits the inline handoff while preserving full original objective and tool output in its file', t => {
  const options = { ...fixture(t), prompt: '用例'.repeat(50_000) };
  const output = 'x'.repeat(100_000);
  const checkpoint = createSessionCheckpoint([
    { type: 'function_call', call_id: 'large', name: 'exec_command', arguments: '{"cmd":"cat large.log"}' },
    { type: 'function_call_output', call_id: 'large', output },
  ], options);
  const archive = JSON.parse(readFileSync(checkpoint.artifactPath, 'utf8'));
  assert.ok(checkpoint.prompt.length < 20_000);
  assert.equal(archive.objective, options.prompt);
  assert.equal(archive.input[1].output, output);
  assert.match(checkpoint.prompt, /完整记录见历史文件/);
});

test('redacts known credentials without logging or serializing engine reasoning', t => {
  const options = fixture(t);
  const key = 'sk-proj-' + 'a'.repeat(32);
  const input = [
    { type: 'function_call', call_id: 'secret', name: 'exec_command', arguments: JSON.stringify({ cmd: 'curl url', apiKey: key }) },
    { type: 'function_call_output', call_id: 'secret', output: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz\npassword=supersecretvalue\nhttps://user:secret@example.com' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '-----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----' }], encrypted_content: 'never retain' },
  ];
  const checkpoint = createSessionCheckpoint(input, { ...options, prompt: 'API_KEY=' + key });
  const all = readFileSync(checkpoint.artifactPath, 'utf8') + checkpoint.prompt;
  assert.doesNotMatch(all, /sk-proj-|abcdefghijklmnopqrstuvwxyz|supersecretvalue|user:secret|private material|never retain/);
  assert.match(all, /已脱敏/);
});

test('rejects symlinked homes, CLI homes and checkpoint directories without writing elsewhere', t => {
  const options = fixture(t);
  const outside = join(options.home, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(options.home, '.codex'));
  assert.throws(() => createSessionCheckpoint(history(), { ...options, allowStateFallback: true }), /无法安全保存/);
  assert.deepEqual(readdirSync(outside), []);
  rmSync(join(options.home, '.codex'));
  mkdirSync(join(options.home, '.codex'), { mode: 0o700 });
  symlinkSync(outside, join(options.home, '.codex/hoshicodex-checkpoints'));
  assert.throws(() => createSessionCheckpoint(history(), { ...options, allowStateFallback: true }), /无法安全保存/);
  assert.deepEqual(readdirSync(outside), []);
  const alias = options.home + '-alias';
  symlinkSync(options.home, alias);
  t.after(() => rmSync(alias));
  assert.throws(() => createSessionCheckpoint(history(), { ...options, home: alias, cwd: join(alias, 'workspace') }), /无法安全保存/);
});

test('rejects unsafe permissions, foreign references, missing histories and workspaces outside the account', t => {
  const options = fixture(t);
  mkdirSync(join(options.home, '.codex'), { mode: 0o777 });
  chmodSync(join(options.home, '.codex'), 0o777);
  assert.throws(() => createSessionCheckpoint(history(), options), /无法安全保存/);
  chmodSync(join(options.home, '.codex'), 0o700);
  assert.throws(() => createSessionCheckpoint([], options), /无法安全保存/);
  assert.throws(() => createSessionCheckpoint([{ type: 'reasoning', summary: [] }], options), /无法安全保存/);
  assert.throws(() => createSessionCheckpoint(history(), { ...options, cwd: '/tmp' }), /无法安全保存/);
  assert.throws(() => createSessionCheckpoint(history(), { ...options, previous: {
    artifactPath: '/tmp/other-account/checkpoint-00000000-0000-0000-0000-000000000000.json', objective: 'other', sequence: 1,
  } }), /无法安全保存/);
  assert.equal(readdirSync(join(options.home, '.codex')).length, 0);
});

test('rejects a pre-existing unsafe checkpoint file as a directory', t => {
  const options = fixture(t);
  mkdirSync(join(options.home, '.codex'), { mode: 0o700 });
  writeFileSync(join(options.home, '.codex/hoshicodex-checkpoints'), 'keep this', { mode: 0o600 });
  assert.throws(() => createSessionCheckpoint(history(), { ...options, allowStateFallback: true }), /无法安全保存/);
  assert.equal(readFileSync(join(options.home, '.codex/hoshicodex-checkpoints'), 'utf8'), 'keep this');
});

test('keeps mandatory safety text and the private artifact reference within the configured inline budget', t => {
  const options = { ...fixture(t), prompt: '精确原始任务'.repeat(25_000) };
  const input = history();
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'follow-up '.repeat(50_000) }] });
  for (const maxPromptChars of [1200, 2400, 5000, 24_000]) {
    const checkpoint = createSessionCheckpoint(input, { ...options, maxPromptChars });
    assert.ok(checkpoint.prompt.length <= maxPromptChars, checkpoint.prompt.length + ' > ' + maxPromptChars);
    assert.ok(checkpoint.prompt.includes(checkpoint.artifactPath));
    assert.ok(checkpoint.prompt.startsWith(sessionCheckpointMarker));
    assert.match(checkpoint.prompt, /需要用户选择或等待回答时必须暂停/);
    assert.match(checkpoint.prompt, /不要重放已有工具操作/);
    assert.match(checkpoint.prompt, /原用户目标/);
    assert.match(checkpoint.prompt, /近期工具回执/);
    assert.equal(JSON.parse(readFileSync(checkpoint.artifactPath, 'utf8')).objective, options.prompt);
  }
});

test('only an explicitly privileged caller can use state when the CLI home is inaccessible', {
  skip: process.getuid() === 0 ? 'root ignores the restricted directory mode' : false,
}, t => {
  const options = fixture(t);
  const cliHome = join(options.home, '.codex');
  mkdirSync(cliHome, { mode: 0o700 });
  chmodSync(cliHome, 0);
  try {
    assert.throws(() => createSessionCheckpoint(history(), options), /无法安全保存/);
    const checkpoint = createSessionCheckpoint(history(), { ...options, allowStateFallback: true });
    assert.equal(checkpoint.artifactAccess, 'private');
    assert.ok(checkpoint.artifactPath.startsWith(join(options.home, 'state/hoshicodex-checkpoints') + '/'));
    assert.equal(lstatSync(checkpoint.artifactPath).mode & 0o777, 0o600);
    assert.match(checkpoint.prompt, /原有管理员执行权限读取/);
  } finally { chmodSync(cliHome, 0o700); }
});

test('marks a legacy compaction as omitted and carries public panel task context before continuing', t => {
  const options = { ...fixture(t), prompt: '继续', maxPromptChars: 1200,
    messages: [
      { role: 'user', text: '原始任务：修复结算页面并等待管理员确认后再发布。' },
      { role: 'assistant', text: '页面已修复，尚未发布；等待管理员确认。' },
    ] };
  const checkpoint = createSessionCheckpoint([
    { type: 'compaction', encrypted_content: 'opaque-prior-session-state' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
    { type: 'function_call', call_id: 'verify', name: 'exec_command', arguments: '{"cmd":"git status"}' },
    { type: 'function_call_output', call_id: 'verify', output: 'Exit code: 0' },
  ], options);
  const archive = JSON.parse(readFileSync(checkpoint.artifactPath, 'utf8'));
  assert.equal(archive.historyScope.input, 'visible_after_compaction');
  assert.equal(archive.historyScope.opaqueCompactionOmitted, true);
  assert.equal(archive.historyScope.sourceThreadId, options.threadId);
  assert.equal(archive.messages[0].text, options.messages[0].text);
  assert.match(checkpoint.prompt, /旧压缩记录，其隐藏内容未迁移/);
  assert.match(checkpoint.prompt, /先查阅文件中的 messages、input 和原 CLI 会话记录/);
  assert.match(checkpoint.prompt, /目标仍不明确时先向用户确认/);
  assert.ok(checkpoint.prompt.length <= 1200);
  assert.doesNotMatch(JSON.stringify(archive), /opaque-prior-session-state/);
});

test('does not claim full history for a visible request or accept only an opaque compaction', t => {
  const options = fixture(t);
  const checkpoint = createSessionCheckpoint(history(), options);
  assert.equal(checkpoint.historyScope.input, 'visible_request_history');
  assert.equal(checkpoint.historyScope.opaqueCompactionOmitted, false);
  assert.throws(() => createSessionCheckpoint([{ type: 'compaction', encrypted_content: 'hidden' }], options), /无法安全保存/);
});
