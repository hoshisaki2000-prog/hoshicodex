#!/usr/bin/env node
// Offline app-server that deliberately closes without turn/completed.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const threadId = 'exit-thread';
let turns = 0;
let scenario;
function notification(method, params = {}) {
  send({ method, params: { threadId, turnId: 'exit-turn-' + turns, ...params } });
}
function item(type, phase = 'final_answer') {
  notification('item/completed', { item: { id: type + '-' + turns, type: 'agentMessage',
    phase, text: type === 'empty' ? '  ' : 'Offline completed answer' } });
}
function exit(code = 0, signal) {
  // Drain the protocol stream before ending the transport.
  process.stdout.write('', () => signal ? process.kill(process.pid, signal) : process.exit(code));
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(join(process.cwd(), 'rpc.jsonl'), JSON.stringify(request) + '\n');
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) send({ id: request.id,
    result: { thread: { id: threadId }, approvalPolicy: 'never',
      sandbox: { type: 'readOnly', networkAccess: false } } });
  if (request.method === 'thread/compact/start') {
    send({ id: request.id, result: {} });
    notification('turn/started', { turnId: undefined, turn: { id: 'compact-turn' } });
    notification('turn/completed', { turnId: undefined, turn: { id: 'compact-turn', status: 'completed', items: [] } });
  }
  if (request.method !== 'turn/start') continue;
  scenario ||= request.params.input[0].text;
  turns++;
  send({ id: request.id, result: { turn: { id: 'exit-turn-' + turns } } });
  notification('turn/started', { turn: { id: 'exit-turn-' + turns } });
  if (scenario === 'old-final-after-compaction' && turns === 1) {
    item('final');
    notification('turn/completed', { turn: { id: 'exit-turn-' + turns, status: 'failed',
      error: { codexErrorInfo: 'contextWindowExceeded' }, items: [] } });
    continue;
  }
  if (scenario === 'old-final-after-compaction') { exit(); continue; }
  if (scenario === 'tool-completed' || scenario === 'tool-pending') {
    notification('item/started', { item: { id: 'tool', type: 'commandExecution', status: 'inProgress', command: 'private-command' } });
    if (scenario === 'tool-completed') notification('item/completed', {
      item: { id: 'tool', type: 'commandExecution', status: 'completed', exitCode: 0 } });
  }
  if (scenario === 'incomplete') {
    notification('item/started', { item: { id: 'incomplete', type: 'agentMessage', phase: 'final_answer' } });
    notification('item/agentMessage/delta', { itemId: 'incomplete', delta: 'Offline partial answer' });
  } else if (scenario !== 'exit-17' && scenario !== 'signal-term' && scenario !== 'empty') {
    item('final', scenario === 'commentary' ? 'commentary' : scenario === 'unphased' ? null : 'final_answer');
  } else if (scenario === 'empty') item('empty');
  if (scenario === 'final-then-tool') notification('item/started', {
    item: { id: 'tool', type: 'commandExecution', status: 'inProgress', command: 'private-command' } });
  if (scenario === 'failed') notification('error', {
    willRetry: false, error: { codexErrorInfo: 'unauthorized', message: 'private-native-error' } });
  if (scenario === 'question-pending' || scenario === 'question-resolved') send({ id: 900, method: 'item/tool/requestUserInput',
    params: { threadId, turnId: 'exit-turn-' + turns, itemId: 'question', questions: [
      { id: 'direction', question: 'Choose the next direction', options: [
        { label: 'First direction', description: 'Offline option' } ] } ] } });
  if (scenario === 'question-resolved') notification('serverRequest/resolved', { requestId: 900 });
  if (scenario === 'automatic-compaction') notification('item/started', {
    item: { id: 'compaction', type: 'contextCompaction' } });
  process.stderr.write('private-stderr-must-stay-private\n');
  exit(scenario === 'exit-17' ? 17 : 0, scenario === 'signal-term' ? 'SIGTERM' : undefined);
}
