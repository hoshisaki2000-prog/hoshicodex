#!/usr/bin/env node
// Offline control of automatic/manual compaction, including partial protocols.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const relay = process.argv.find(value => value.startsWith('model_providers.panel='))?.match(/base_url="([^"]+)"/)?.[1];
const scenario = readFileSync(join(process.cwd(), 'context-scenario'), 'utf8');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const lifetime = new AbortController();
let threadId, activeTurn, counter = 0;

async function turn(request, compact) {
  const id = (compact ? 'compact-' : 'turn-') + (++counter);
  activeTurn = id;
  if (!compact && scenario === 'rpc-context' && counter === 1) {
    send({ id: request.id, error: { code: -32000, data: { codexErrorInfo: 'contextWindowExceeded' } } });
    return;
  }
  send({ id: request.id, result: compact ? {} : { turn: { id } } });
  if (!(compact && scenario.startsWith('standalone'))) send({ method: 'turn/started', params: { threadId, turn: { id } } });
  let path = '/step';
  try {
    for (;;) {
      const response = await fetch(relay + path, { method: 'POST', signal: lifetime.signal,
        body: JSON.stringify({ compact, scenario, ...request }) });
      const messages = await response.json();
      let finished = false;
      for (const { withoutTurn, ...message } of messages) {
        send({ ...message, params: { threadId, ...(withoutTurn ? {} : { turnId: id }), ...message.params,
          ...(message.params?.turn ? { turn: { id, ...message.params.turn } } : {}) } });
        if (message.method === 'turn/completed' || (compact && scenario.startsWith('standalone') && message.method === 'thread/compacted')) finished = true;
      }
      if (finished && scenario !== 'wait-child-rollover') return;
      path = '/continue';
    }
  } catch { /* The controller or EOF ends this offline turn. */ }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(join(process.cwd(), 'context-rpc.jsonl'), JSON.stringify(request) + '\n');
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) {
    threadId = request.params.threadId || 'context-thread';
    send({ id: request.id, result: { thread: { id: threadId }, approvalPolicy: 'never', sandbox: {
      type: request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
  }
  if (request.method === 'turn/start') void turn(request, false);
  if (request.method === 'thread/compact/start') {
    if (scenario === 'compact-rpc-unsupported') {
      send({ id: request.id, error: { code: -32601, message: 'private native diagnostics' } });
    } else void turn(request, true);
  }
  if (request.method === 'turn/interrupt') {
    lifetime.abort();
    send({ method: 'turn/completed', params: { threadId, turn: { id: activeTurn, status: 'interrupted' } } });
  }
}
lifetime.abort();
