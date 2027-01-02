import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProviderError, copyUpstreamDiagnostics, upstreamDiagnostics, upstreamError, upstreamReply,
  formatUpstreamReply, isUpstreamFailure } from '../upstream-errors.mjs';

const privateMessage = 'private-prompt private-reply https://private.example.test/path?token=private-token';
const sessionCodes = ['session_turn_limit_exceeded', 'session_request_limit_exceeded',
  'session_call_limit_exceeded', 'conversation_turn_limit_exceeded'];

function assertSession(error, code, httpStatus) {
  assert.ok(error instanceof ProviderError);
  assert.equal(error.sessionTurnLimitExceeded, true);
  assert.match(error.message, /回复次数上限/);
  assert.equal(error.rateLimited, undefined);
  assert.equal(error.quotaExceeded, undefined);
  assert.equal(error.rejectedOption, undefined);
  assert.doesNotMatch(error.message, /private-prompt|private-reply|private\.example/);
  const detail = upstreamDiagnostics(error);
  assert.equal(detail.httpStatus, httpStatus);
  assert.equal(detail.upstreamCode, code);
  assert.equal(detail.category, 'session_limit');
  assert.doesNotMatch(JSON.stringify(detail), /private-prompt|private-reply|private\.example/);
}

test('explicit session codes take precedence over generic request types and HTTP status guesses', () => {
  for (const status of [400, 409, 413, 422, 429, 500]) {
    for (const code of sessionCodes) {
      assertSession(upstreamError(status, { error: { code, type: 'invalid_request_error',
        param: 'reasoning.effort', message: privateMessage } }), code, status);
    }
  }
});

test('session diagnostics survive supported HTTP gateway envelopes', () => {
  const code = 'session_request_limit_exceeded';
  const detail = { code, type: 'invalid_request_error', message: privateMessage };
  const envelopes = [detail, { error: detail }, { response: { error: detail } },
    { data: { error: detail } }, { body: { error: detail } }, { details: { error: detail } },
    { error: { error: detail } }, { error: { details: { innererror: detail } } },
    { error: { cause: detail } }, { body: JSON.stringify({ error: detail }) }];
  for (const envelope of envelopes) assertSession(upstreamError(400, envelope), code, 400);
});

test('top-level Responses SSE errors retain the real code and HTTP 200 status', () => {
  const code = 'session_turn_limit_exceeded';
  for (const event of [{ type: 'error', code, message: privateMessage },
    { type: 'response.failed', response: { error: { code, message: privateMessage } } },
    { type: 'response.incomplete', response: { error: { code, message: privateMessage } } }]) {
    assertSession(upstreamError(200, event, { stream: true, operation: '/responses' }), code, 200);
  }
});

test('a session code supplied as the upstream type is recognized without inventing an error code', () => {
  const type = 'session_call_limit_exceeded';
  const error = upstreamError(422, { error: { type, message: privateMessage } });
  assert.equal(error.sessionTurnLimitExceeded, true);
  assert.equal(upstreamDiagnostics(error).upstreamType, type);
  assert.equal(upstreamDiagnostics(error).upstreamCode, undefined);
});

test('body status and HTTP transport status remain distinct for SSE rate limits', () => {
  const error = upstreamError(200, { type: 'error', error: { code: 'rate_limit_exceeded',
    type: 'rate_limit_error', status: 429, message: privateMessage } },
  { stream: true, operation: '/chat/completions' });
  assert.equal(error.rateLimited, true);
  assert.equal(error.retryable, true);
  assert.deepEqual(upstreamDiagnostics(error), {
    httpStatus: 200, upstreamStatus: 429, upstreamCode: 'rate_limit_exceeded',
    upstreamType: 'rate_limit_error', category: 'rate_limited', operation: '/chat/completions',
  });
});

test('HTTP authentication and access failures keep their priority over session recovery', () => {
  for (const [status, category] of [[401, 'authentication'], [403, 'permission']]) {
    const error = upstreamError(status, { error: { code: 'session_turn_limit_exceeded', message: privateMessage } });
    assert.equal(error.sessionTurnLimitExceeded, undefined);
    assert.equal(upstreamDiagnostics(error).category, category);
    assert.equal(upstreamDiagnostics(error).upstreamCode, 'session_turn_limit_exceeded');
  }
});

test('unknown HTTP 400 errors retain their message without triggering session recovery', () => {
  for (const detail of [null, { error: { code: 'invalid_request_error', message: privateMessage } },
    { error: { message: 'session_turn_limit_exceeded' } },
    { error: { message: 'The prompt quoted session_turn_limit_exceeded as an example.' } }]) {
    const error = upstreamError(400, detail);
    assert.equal(error.sessionTurnLimitExceeded, undefined);
    assert.doesNotMatch(error.message, /请求格式/);
    assert.equal(upstreamDiagnostics(error).category, detail?.error?.code ? 'protocol' : 'upstream_rejected');
    assert.equal(upstreamReply(error).message, detail?.error?.message?.replace('private-token', '[redacted]'));
  }
});

test('context, quota, client restriction and temporary failure categories remain distinct', () => {
  const examples = [
    [413, { code: 'context_length_exceeded' }, 'context_full', 'contextWindowExceeded'],
    [400, { type: 'context_window_exceeded' }, 'context_full', 'contextWindowExceeded'],
    [429, { code: 'insufficient_quota' }, 'quota_exceeded', 'quotaExceeded'],
    [429, { code: 'rate_limit_exceeded' }, 'rate_limited', 'rateLimited'],
    [403, { code: 'client_not_allowed' }, 'client_restricted'],
    [503, { code: 'server_error' }, 'provider_unavailable'],
  ];
  for (const [status, detail, category, flag] of examples) {
    const error = upstreamError(status, { error: { ...detail, message: privateMessage } });
    assert.equal(upstreamDiagnostics(error).category, category);
    if (flag) assert.equal(error[flag], true);
    assert.equal(error.sessionTurnLimitExceeded, undefined);
    assert.doesNotMatch(error.message, /private-prompt|private-reply|private\.example/);
  }
});

test('safe unknown string and numeric upstream error codes remain available to diagnostics', () => {
  for (const code of ['vendor.validation_error.v2', 32001]) {
    const error = upstreamError(400, { error: { code, type: 'invalid_request_error', message: privateMessage } });
    assert.equal(upstreamDiagnostics(error).upstreamCode, code);
    assert.equal(upstreamDiagnostics(error).category, 'protocol');
  }
});

test('structured logs retain the genuine code while excluding upstream private fields', t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const secret = 'offline-provider-key';
  const error = upstreamError(400, { error: { code: 'session_turn_limit_exceeded',
    type: 'invalid_request_error', message: privateMessage + ' ' + secret,
    request: { prompt: 'private-prompt' }, headers: { authorization: 'Bearer ' + secret },
    user: 'private-user@example.test' } }, { secret, log: true, operation: '/responses' });
  assert.equal(logs.length, 1);
  const printed = logs.flat().map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
  assert.match(printed, /session_turn_limit_exceeded/);
  assert.match(printed, /invalid_request_error/);
  assert.match(printed, /400/);
  assert.doesNotMatch(printed, /private-prompt|private-reply|private\.example|private-user|offline-provider-key|Bearer/);
  assert.equal(upstreamDiagnostics(error).operation, '/responses');
});

test('untrusted identifiers and operations cannot leak credentials or inject log lines', t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const secret = 'privateProviderSecret';
  const values = [secret, 'prefix_' + secret + '_suffix', 'sk-proj-' + 'a'.repeat(48),
    'https://private.example.test/token', 'private-prompt\nforged_log_entry', 'a'.repeat(97)];
  for (const code of values) {
    const error = upstreamError(400, { error: { code, type: code, status: privateMessage,
      message: privateMessage } }, { secret, log: true, operation: privateMessage });
    const data = JSON.stringify(upstreamDiagnostics(error));
    assert.ok(!data.includes(code));
    assert.doesNotMatch(data, /private-prompt|private-reply|private\.example|privateProviderSecret|forged_log_entry/);
  }
  const printed = JSON.stringify(logs);
  for (const code of values) assert.ok(!printed.includes(code));
  assert.doesNotMatch(printed, /private-prompt|private-reply|private\.example|privateProviderSecret|forged_log_entry/);
});

test('ordinary errors cannot forge trusted upstream diagnostics through public properties', () => {
  const error = Object.assign(new Error(privateMessage), { code: 'private-api-key',
    upstreamCode: 'private-api-key', upstreamDiagnostics: { upstreamCode: 'private-api-key' } });
  assert.equal(upstreamDiagnostics(error), undefined);
  const target = new Error('safe wrapper');
  assert.equal(copyUpstreamDiagnostics(error, target), target);
  assert.equal(upstreamDiagnostics(target), undefined);
});

test('a safe wrapper preserves trusted diagnostics without copying private exception fields', () => {
  const original = upstreamError(422, { error: { code: 'session_request_limit_exceeded', message: privateMessage } });
  const target = new Error('safe wrapper');
  assert.equal(copyUpstreamDiagnostics(original, target), target);
  assert.deepEqual(upstreamDiagnostics(target), upstreamDiagnostics(original));
  assert.deepEqual(upstreamReply(target), upstreamReply(original));
  assert.equal(target.sessionTurnLimitExceeded, undefined);
  assert.equal(target.message, 'safe wrapper');
});

test('malformed, cyclic and deeply wrapped error payloads are bounded', () => {
  const cyclic = {};
  cyclic.error = cyclic;
  let deep = { error: { code: 'session_turn_limit_exceeded' } };
  for (let index = 0; index < 1000; index++) deep = { body: deep };
  for (const detail of [null, undefined, 42, true, 'private-prompt', [], cyclic, deep]) {
    const error = upstreamError(400, detail);
    assert.ok(error instanceof ProviderError);
    assert.equal(upstreamDiagnostics(error).httpStatus, 400);
    assert.doesNotMatch(error.message, /private-prompt/);
  }
  for (const code of [{ toString: null }, {}, [], ['private-prompt'], true, false]) {
    const error = upstreamError(400, { error: { code, message: privateMessage } });
    assert.equal(upstreamDiagnostics(error).upstreamCode, undefined);
    assert.equal(upstreamDiagnostics(error).category, 'upstream_rejected');
  }
});

test('successful gateway codes do not turn model lists or completed replies into failures', () => {
  for (const code of [0, '0', 200, '200', 201, '204', 'success', 'ok']) {
    assert.equal(isUpstreamFailure({ code, data: [{ id: 'model-a' }] }), false);
    assert.equal(isUpstreamFailure({ type: 'response.completed', code, response: { status: 'completed', output: [] } }), false);
  }
  assert.equal(isUpstreamFailure({ code: 200, error: { code: 'session_turn_limit_exceeded' } }), true);
});

test('numeric secrets are redacted in numeric upstream code fields', () => {
  const error = upstreamError(400, { error: { code: 12345678 } }, { secret: '12345678' });
  assert.equal(upstreamDiagnostics(error).upstreamCode, '[redacted]');
});

test('explicit upstream_error drives temporary retry despite generic request type or param', () => {
  for (const status of [200, 400, 404, 409, 422, 429, 502]) {
    for (const inner of [{ code: 'upstream_error' }, { type: 'upstream_error' }, { status_code: 502 }]) {
      const error = upstreamError(status, { type: 'error', error: { code: 'invalid_request_error',
        type: 'invalid_request_error', message: 'Gateway request rejected.',
        body: JSON.stringify({ ...inner, status: 'failed', param: 'reasoning.effort',
          message: 'Upstream failed while checking the maximum context length.' }) } },
      { stream: status === 200 });
      assert.equal(error.retryable, true);
      assert.equal(error.rejectedOption, undefined);
      assert.equal(error.contextWindowExceeded, undefined);
      assert.equal(error.rateLimited, undefined);
      assert.equal(upstreamDiagnostics(error).category, 'provider_unavailable');
      assert.equal(upstreamReply(error).message, 'Upstream failed while checking the maximum context length.');
    }
  }
});

test('HTTP 409 upstream_error is temporary without guessing that all conflicts are rate limits', () => {
  const error = upstreamError(409, { error: { type: 'upstream_error', message: 'Upstream request failed' } });
  assert.equal(error.retryable, true);
  assert.equal(error.rateLimited, undefined);
  assert.equal(upstreamDiagnostics(error).category, 'provider_unavailable');
  assert.equal(formatUpstreamReply(upstreamReply(error)), 'HTTP 409 · type=upstream_error\n\nUpstream request failed');
  const conflict = upstreamError(409, { error: { message: 'Conflict' } });
  assert.equal(conflict.retryable, undefined);
  assert.equal(upstreamDiagnostics(conflict).category, 'upstream_rejected');
  for (const status of [401, 403]) {
    assert.equal(upstreamError(status, { error: { type: 'upstream_error' } }).retryable, undefined);
  }
  const quota = upstreamError(409, { error: { code: 'insufficient_quota', type: 'upstream_error' } });
  assert.equal(quota.retryable, false);
  assert.equal(quota.quotaExceeded, true);
});

test('upstream message preserves whitespace, punctuation and text beyond 4096 characters with secrets redacted', t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const secret = 'offline+provider/key';
  const message = 'Request failed: “keep me”\n' + '.'.repeat(5000) +
    '\nAuthorization: Bearer ' + secret + ' | ' + encodeURIComponent(secret) + ' | sk-0123456789abcdefghijk\n';
  const error = upstreamError(502, { error: { code: 'upstream_error', message } }, { secret, log: true });
  assert.equal(upstreamReply(error).message, 'Request failed: “keep me”\n' + '.'.repeat(5000) +
    '\nAuthorization: Bearer [redacted] | [redacted] | [redacted]\n');
  assert.match(formatUpstreamReply(upstreamReply(error)), /^HTTP 502 · code=upstream_error\n\nRequest failed:/);
  assert.doesNotMatch(error.stack, /keep me/);
  assert.doesNotMatch(JSON.stringify(logs), /keep me|Authorization|offline/);
});

test('message-only envelopes and plain-text HTTP errors retain their original wording', () => {
  const message = '返回原文 Error: backend disconnected\nTrace ID = example';
  for (const body of [message, { message }, { error: message }, { data: { message } }]) {
    const error = upstreamError(502, body);
    assert.equal(upstreamReply(error).message, message);
    assert.equal(error.retryable, true);
  }
  assert.equal(isUpstreamFailure({ message }), true);
  assert.equal(isUpstreamFailure({ type: 'overloaded', message }), true);
  assert.equal(isUpstreamFailure({ status: 413, message }), true);
});
