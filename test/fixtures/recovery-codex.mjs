#!/usr/bin/env node
// Exercise the app-server recovery protocol without a model or external network.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const relay = process.argv.find(value => value.startsWith('model_providers.panel='))?.match(/base_url="([^"]+)"/)?.[1];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let threadId;
let scenario;
async function turn(request, compact = false) {
  const id = randomUUID();
  send({ id: request.id, result: compact ? {} : { turn: { id } } });
  send({ method: 'turn/started', params: { threadId, turn: { id } } });
  const response = await fetch(relay + (compact ? '/responses/compact' : '/responses'), {
    method: 'POST', headers: { authorization: 'Bearer ' + process.env.CODEX_PANEL_SESSION,
      'content-type': 'application/json' },
    body: JSON.stringify({ scenario, ...request.params }),
  });
  await response.text();
  if (!response.ok) {
    send({ method: 'error', params: { threadId, turnId: id, willRetry: false, error: {} } });
    send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'failed', error: {} } } });
  } else {
    if (compact) send({ method: 'thread/compacted', params: { threadId, turnId: id } });
    send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed',
      items: compact ? [] : [{ id: randomUUID(), type: 'agentMessage', text: 'Recovered reply', phase: 'final_answer' }] } } });
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send({ id: request.id, result: {} });
  if (['thread/start', 'thread/resume'].includes(request.method)) {
    threadId = request.params.threadId || randomUUID();
    send({ id: request.id, result: { thread: { id: threadId }, approvalPolicy: 'never',
      sandbox: { type: request.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } });
  }
  if (request.method === 'turn/start') {
    scenario ??= request.params.input[0].text;
    await turn(request);
  }
  if (request.method === 'thread/compact/start') {
    if (scenario === 'compact-rpc-error') send({ id: request.id, error: { code: -32601, message: 'Unsupported' } });
    else await turn(request, true);
  }
}
