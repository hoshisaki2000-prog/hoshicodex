import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { runTurn } from './codex-bridge.mjs';
import { handleChat } from './chat-adapter.mjs';
import { modelLines, parseModelEvent, responseStream, ModelStreamError } from './model-stream.mjs';
import { guardClarificationStream } from './clarification-stream.mjs';
import { compactAt, compactAfterCalls, estimateCalls, defaultSessionLimit } from './context-policy.mjs';
import { retryAfter, retryPolicy, withUpstreamRetry } from './upstream-retry.mjs';
import { primeModelStream } from './upstream-preflight.mjs';
import { version } from './updates.mjs';
import { ProviderError, upstreamError, upstreamDetail, upstreamDiagnostics, upstreamReply, formatUpstreamReply,
  isUpstreamFailure } from './upstream-errors.mjs';
export { upstreamError } from './upstream-errors.mjs';

const blocked = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',3], ['168.63.129.16',32],
]) blocked.addSubnet(prefix, bits);
for (const [prefix, bits] of [['2001::',23], ['2001:db8::',32], ['2002::',16], ['3fff::',20]]) {
  blocked.addSubnet(prefix, bits, 'ipv6');
}
for (const addresses of Object.values(networkInterfaces())) {
  for (const { address, family } of addresses) {
    blocked.addAddress(address, family.toLowerCase());
  }
}

function normalizeUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ProviderError('请输入完整的 HTTPS 接口地址。');
  }
  if (typeof value !== 'string' || value.length > 1024 || url.protocol !== 'https:' ||
      url.username || url.password || url.search || url.hash || url.port === '0' ||
      !/^\/[a-zA-Z0-9._~+@/-]*$/.test(url.pathname)) {
    throw new ProviderError('接口地址须使用 HTTPS，且不能包含凭据、查询参数或片段。');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions|models)$/, '');
  return url.origin + (path || '/v1');
}

// Check every address, then pin the actual connection to the chosen answer.
// Keep the original HTTPS name for certificate verification, SNI and Host.
async function resolveTarget(baseUrl) {
  const url = new URL(baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let timer;
  let records;
  try {
    records = await Promise.race([
      lookup(host, { all: true, order: 'ipv4first' }),
      new Promise((_, reject) => { timer = setTimeout(reject, 8000); }),
    ]);
  } catch {
    throw new ProviderError('无法解析接口域名，请检查地址。');
  } finally {
    clearTimeout(timer);
  }
  if (!records?.length || records.some(({address, family}) => family === 6
      ? !/^[23]/.test(address) || blocked.check(address, 'ipv6')
      : blocked.check(address, 'ipv4'))) {
    throw new ProviderError('仅支持公网 HTTPS 接口，不能使用本机、内网或保留地址。');
  }
  return { url, host, address: records[0].address };
}

function streamError(event, { httpStatus = 200, secret, operation } = {}) {
  return upstreamError(httpStatus, event, { secret, operation, stream: true, log: true });
}

function compactionError(error, status, detail) {
  error.compactionFailure = true;
  if (error.sessionTurnLimitExceeded) error.compactionSessionLimitExceeded = true;
  const diagnostic = upstreamDiagnostics(error);
  status ??= diagnostic?.upstreamStatus ?? diagnostic?.httpStatus;
  if (status >= 200 && status < 300) status = 400;
  const normalized = upstreamDetail(detail);
  const code = normalized.code || normalized.type || diagnostic?.upstreamCode || diagnostic?.upstreamType;
  const unsupported = ['unsupported_endpoint', 'endpoint_not_found', 'route_not_found',
    'method_not_allowed', 'not_implemented', 'compaction_not_supported', 'unsupported_compaction'];
  if (([404, 405, 501].includes(status) && code !== 'model_not_found') ||
      ([400, 422].includes(status) && unsupported.includes(code))) {
    error.compactionUnsupported = true;
    error.message = '提供商不支持专用上下文压缩接口，请检查接口协议或使用新会话接续。';
  }
  return error;
}

function requestProvider(target, key, path, body, signal, headers = {}, { headerTimeoutMs } = {}) {
  const { url, host, address } = target;
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = httpsRequest({
      hostname: address,
      servername: isIP(host) ? '' : host,
      port: url.port || 443,
      path: url.pathname.replace(/\/$/, '') + path,
      method: data ? 'POST' : 'GET',
      agent: false, signal,
      headers: {
        ...headers,
        host: url.host,
        authorization: 'Bearer ' + key,
        'accept-encoding': 'identity',
        ...(data ? {'content-type':'application/json','content-length':data.length} : {}),
      },
    }, async response => {
      clearTimeout(connectTimer);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        let detail;
        if (response.statusCode >= 400) {
          const errorTimer = setTimeout(() => response.destroy(new Error('timeout')), 5000);
          try {
            detail = await parseBody(response, 65536, true);
          } catch { /* Preserve the HTTP status when the error body cannot be read. */ }
          finally { clearTimeout(errorTimer); }
        }
        let error = upstreamError(response.statusCode, detail, { secret: key, operation: path, log: true });
        if (path === '/responses/compact') error = compactionError(error, response.statusCode, detail);
        error.retryAfterMs = retryAfter(response.headers?.['retry-after']);
        response.destroy();
        reject(error);
      } else {
        resolve(response);
      }
    });
    // Compaction owns a single phase deadline, including HTTP headers. Its
    // caller disables this shorter ordinary-request timer and aborts the
    // transport with a typed error when that absolute deadline is reached.
    const connectTimer = headerTimeoutMs === null ? undefined :
      setTimeout(() => req.destroy(new Error('timeout')), headerTimeoutMs ?? (data ? 45_000 : 15_000));
    req.setTimeout(120_000, () => req.destroy(new Error('timeout')));
    req.on('error', () => {
      clearTimeout(connectTimer);
      const error = new ProviderError('无法连接提供商，请检查接口地址或稍后重试。');
      error.retryable = true;
      reject(signal?.aborted ? signal.reason : error);
    });
    req.end(data);
  });
}

async function parseBody(stream, maxBytes, errorBody = false) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw new ProviderError('请求或响应过大。');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (errorBody && isEventStream(stream.headers?.['content-type'])) {
    for (const frame of text.split(/\r?\n\r?\n/)) {
      const lines = frame.split(/\r?\n/);
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      const name = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      try {
        const event = parseModelEvent(data, name);
        if (isUpstreamFailure(event)) return event;
      } catch { /* Continue looking for the provider's error frame. */ }
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    if (errorBody) return text;
    throw new ProviderError('接口未返回有效数据，请检查接口地址和协议。');
  }
}

const isEventStream = type => /^\s*text\/event-stream\s*(?:;|$)/i.test(type);

function hasAssistantSummary(item) {
  return item?.type === 'message' && item.role === 'assistant' &&
    (item.status === undefined || item.status === 'completed') && Array.isArray(item.content) &&
    item.content.some(part => part?.type === 'output_text' && typeof part.text === 'string' && part.text.trim());
}

function hasNativeSummary(buffer) {
  let data = [], completed = false, text = false;
  function inspect() {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') return;
    let event;
    try { event = JSON.parse(payload); } catch { return; }
    if (event.type === 'response.output_item.done' && hasAssistantSummary(event.item)) text = true;
    if (event.type === 'response.completed') {
      completed = true;
      if (Array.isArray(event.response?.output) && event.response.output.some(hasAssistantSummary)) text = true;
    }
  }
  for (const line of buffer.toString('utf8').split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    if (!line) inspect();
  }
  inspect();
  return completed && text;
}

async function compactResponse(upstream, { idleMs = 60_000, secret } = {}) {
  const failure = event => compactionError(streamError(event, { httpStatus: upstream.statusCode, secret,
    operation: '/responses/compact' }), undefined, event);
  // A compact response is JSON, not a generation stream. Some compatible
  // gateways nevertheless wrap it in SSE or put an error inside HTTP 200.
  // Validate before the CLI sees it, while the shared request deadline applies.
  try {
    let result;
    if (isEventStream(upstream.headers['content-type'])) {
      let data = [], name;
      function consume(value) {
        if (value === '[DONE]') return true;
        let event;
        try { event = parseModelEvent(value, name); }
        catch { throw new ProviderError('提供商未返回有效的上下文压缩数据，请检查接口协议。'); }
        if (isUpstreamFailure(event)) {
          throw failure(event);
        }
        if (event?.type === 'response.completed') { result = event.response; return true; }
        return false;
      }
      for await (const line of modelLines(upstream, { idleMs })) {
        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        if (line.startsWith('event:')) name = line.slice(6).trim();
        if (line) continue;
        if (data.length) {
          const value = data.join('\n'); data = [];
          if (consume(value)) break;
        }
        name = undefined;
      }
      if (data.length) consume(data.join('\n'));
    } else result = await parseBody(upstream, 16 * 1024 * 1024);
    if (isUpstreamFailure(result)) {
      throw failure(result);
    }
    if (!Array.isArray(result?.output) || !result.output.length || result.output.some(item =>
      !item || typeof item !== 'object' || !['message', 'reasoning', 'compaction'].includes(item.type) ||
      (item.type === 'compaction' && typeof item.encrypted_content !== 'string'))) {
      throw new ProviderError('提供商未返回有效的上下文压缩数据，请检查接口协议。');
    }
    if (!result.output.some(item => hasAssistantSummary(item) ||
        (item.type === 'compaction' && item.encrypted_content.trim()))) {
      throw new ProviderError('提供商未返回有效的上下文压缩数据，请检查接口协议。');
    }
    const response = Readable.from([Buffer.from(JSON.stringify(result))]);
    response.statusCode = 200;
    response.headers = { ...upstream.headers, 'content-type': 'application/json' };
    return response;
  } finally { upstream.destroy(); }
}

async function modelsFor(target, key) {
  const response = await requestProvider(target, key, '/models', null, AbortSignal.timeout(20000));
  const result = await parseBody(response, 4 * 1024 * 1024);
  if (isUpstreamFailure(result)) throw upstreamError(response.statusCode, result,
    { secret: key, operation: '/models', stream: true, log: true });
  const items = Array.isArray(result) ? result : result?.data;
  if (!Array.isArray(items)) throw new ProviderError('接口未返回模型列表，请手动填写模型。');
  const models = new Set();
  for (const item of items) {
    const name = typeof item === 'string' ? item : item?.id;
    if (validModel(name) && !name.includes(key)) models.add(name);
  }
  if (!models.size) throw new ProviderError('未找到可用模型，请手动填写模型。');
  return {models: [...models].slice(0, 4000)};
}

function validModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 180 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function forwardedHeaders(headers, cli = false) {
  const allowed = ['user-agent', 'originator', 'accept', 'openai-beta', 'version',
    'session-id', 'thread-id', 'conversation-id', 'session_id', 'thread_id', 'conversation_id',
    'x-client-request-id', 'x-openai-internal-codex-responses-lite'];
  const result = Object.fromEntries(Object.entries(headers).filter(([name]) =>
    allowed.includes(name) || name.startsWith('x-codex-')));
  // Previously installed root brokers build their own CLI environment and do
  // not inherit the originator override. An ordinary signed application update
  // must cover those brokers too. Recognize only this app's actual CLI shape,
  // preserving its engine version, platform and full HoshiCodex client suffix.
  const agent = result['user-agent'];
  if (cli && result.originator === 'hoshicodex' && typeof agent === 'string' &&
      /^hoshicodex\/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)? \([^\r\n()]+\) [^\r\n]*$/.test(agent) &&
      agent.endsWith(' (hoshicodex; ' + version + ')')) {
    result['user-agent'] = 'codex_cli_rs' + agent.slice('hoshicodex'.length);
    result.originator = 'codex_cli_rs';
  }
  return result;
}

const sessionHeaders = ['session-id', 'thread-id', 'conversation-id', 'session_id', 'thread_id', 'conversation_id'];

// A compacted local thread retains its completed tools. Only the provider's
// session identity changes, after a complete, tool-free summary succeeds.
function sessionHeadersFor(headers, threadId, sessionId) {
  const result = { ...headers };
  for (const name of sessionHeaders) {
    if (result[name] === threadId) result[name] = sessionId;
  }
  return result;
}

function canRenewSession(headers, body, threadId) {
  const identities = sessionHeaders.map(name => headers[name]).filter(value => value !== undefined);
  return identities.length > 0 && identities.every(value => value === threadId) &&
    body.previous_response_id == null && body.conversation == null &&
    body.conversation_id == null && body.session_id == null && body.thread_id == null;
}

function summaryResponse() {
  const chunks = [];
  let bytes = 0;
  const response = new Writable({ write(chunk, encoding, next) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) return next(new ModelStreamError('上下文摘要过长，请稍后重试。'));
    chunks.push(Buffer.from(chunk));
    next();
  } });
  response.writeHead = (status, headers) => {
    response.statusCode = status;
    response.headers = headers;
    return response;
  };
  response.body = () => Buffer.concat(chunks, bytes);
  // Chat's adapter writes directly; an asynchronous write failure still belongs
  // to the enclosing summary request rather than an unhandled process event.
  response.on('error', () => {});
  return response;
}

// Never pass accidentally echoed authorization values into Codex logs or messages.
// Retain a possible key prefix when an upstream packet splits the token in two.
async function* redact(stream, secret) {
  stream.setEncoding('utf8');
  let tail = '';
  for await (const chunk of stream) {
    const text = (tail + chunk).replaceAll(secret, '[redacted]');
    let marker = text.indexOf(secret[0], Math.max(0, text.length - secret.length + 1));
    while (marker >= 0 && !secret.startsWith(text.slice(marker))) {
      marker = text.indexOf(secret[0], marker + 1);
    }
    tail = marker < 0 ? '' : text.slice(marker);
    yield text.slice(0, text.length - tail.length);
  }
  if (tail) yield tail;
}

// A probe, context summary or explicitly text-only turn must reject tool
// events even if the gateway ignores the requested tools policy.
export async function* probeEvents(stream, { idleMs = 60_000, maxBytes = 2 * 1024 * 1024,
  toolError = '测试请求只接受文本回复。' } = {}) {
  let frame = [], data = [], name;
  function validate() {
    if (!data.length) return false;
    const payload = data.join('\n');
    if (!payload) return false;
    if (payload === '[DONE]') return true;
    let event;
    try { event = parseModelEvent(payload, name); }
    catch { throw new ProviderError('模型服务返回了无效的流式数据，请检查接口协议。'); }
    if (!event || typeof event !== 'object' ||
        (event.response?.output && !Array.isArray(event.response.output))) {
      throw new ProviderError('模型服务返回了无效的流式数据，请检查接口协议。');
    }
    const items = [event.item, ...(event.response?.output || [])].filter(Boolean);
    if (items.some(item => !['message', 'reasoning'].includes(item.type)) ||
        /function_call|tool_call|computer_call|file_search_call|web_search_call|code_interpreter_call|image_generation_call/.test(event.type || '')) {
      throw new ModelStreamError(toolError);
    }
    return ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type);
  }
  // Read the source directly: readline leaves its input error forwarder alive
  // after iterator cancellation, so a late reset can crash the whole service.
  // Keep each SSE frame private until it has passed the text-only check.
  for await (const line of modelLines(stream, { idleMs, maxBytes })) {
    frame.push(line);
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    if (line.startsWith('event:')) name = line.slice(6).trim();
    if (line) continue;
    const terminal = validate();
    yield frame.join('\n') + '\n';
    frame = []; data = []; name = undefined;
    if (terminal) return;
  }
  if (frame.length) {
    validate();
    yield frame.join('\n') + '\n\n';
  }
}

// The same task can issue many requests, including concurrent tool follow-ups.
// Negotiate once for this task, never modifying the administrator's preferences.
function taskPolicy({ effort, fastMode, onPolicyNotice } = {}) {
  // Ultra controls collaboration locally. Its wire-level effort is xhigh.
  const requested = effort === 'ultra' ? 'xhigh' : effort;
  let selected = requested;
  let priority = fastMode === true;
  return async function send(body, signal, request) {
    const original = requested || body.reasoning?.effort;
    // Retries can only drop priority or step from xhigh to high to omitted.
    for (;;) {
      const attempted = selected === undefined ? original : selected;
      if (attempted) body.reasoning = { ...body.reasoning, effort: attempted };
      if (selected === null) delete body.reasoning;
      if (priority) body.service_tier = 'priority';
      else delete body.service_tier;
      try {
        return await request();
      } catch (error) {
        if (signal.aborted) throw error;
        if (error.rejectedOption === 'priority' && body.service_tier) {
          priority = false;
        } else if (['effort','reasoning'].includes(error.rejectedOption) && attempted) {
          // A parallel request may already have moved to a lower tier.
          if (selected === undefined || selected === attempted) {
            selected = error.rejectedOption === 'effort' && attempted === 'xhigh' ? 'high' : null;
          }
        } else throw error;
        const notices = [];
        if (fastMode && !priority) notices.push('提供商不支持快速模式，已改用普通速度。');
        if (selected !== undefined && selected !== original) {
          const label = selected === 'high' ? '高' : '模型默认档位';
          notices.push('提供商不支持所选推理强度，已切换至' + label + '。');
        }
        onPolicyNotice?.(notices.join(''));
      }
    }
  };
}

// Every turn has its own localhost listener and an unguessable short-lived token.
// Stop outstanding upstream requests when the turn ends or the client disconnects.
async function openRelay(profile, secret, signal, probe, instructions, send, cli) {
  const noCompaction = !probe && profile.contextPolicy?.mode === 'rollover';
  const target = await resolveTarget(profile.baseUrl);
  const token = randomBytes(32).toString('hex');
  const lifetime = new AbortController();
  const failure = new AbortController();
  const progressEvents = new EventTarget();
  const retryEvents = new EventTarget();
  // Summary requests use the CLI's own (normally low) effort and never inherit
  // a task's Ultra/priority settings or mutate that task's option negotiation.
  const summarize = taskPolicy();
  const onProgress = () => progressEvents.dispatchEvent(new Event('progress'));
  let mainThread;
  let contextUsage;
  let contextCompacting = false;
  let compactionDeadline;
  let autoCompact = noCompaction ? 'rollover' : 'adaptive';
  let progressSinceCompact = false;
  let upstreamSession;
  let sessionRecoveryAttempted = false;
  let calls;
  let onCalls;
  function reportCalls() {
    onCalls?.({ ...calls, threshold: compactAfterCalls(autoCompact, profile.sessionLimit) });
  }
  let snapshotPending = false;
  const snapshotWaiters = new Set();
  function contextUpdated() {
    snapshotPending = false;
    for (const resolve of snapshotWaiters) resolve();
  }
  function requestScope(req) {
    const values = names => names.map(name => req.headers[name]).filter(value => value !== undefined);
    const threads = values(['thread_id', 'thread-id']);
    const sessions = values(['session_id', 'session-id']);
    const conversations = values(['conversation_id', 'conversation-id']);
    const consistent = ids => ids.every(value => typeof value === 'string' && value.length > 0 && value === ids[0]);
    if (!mainThread) return 'legacy';
    // Official child agents retain the root session-id while supplying their
    // own thread-id. The thread is authoritative; conflicting aliases or an
    // unrelated session remain ambiguous and keep the legacy failure behavior.
    if (threads.length) {
      if (!consistent(threads) || !consistent(sessions) || !consistent(conversations) ||
          [...sessions, ...conversations].some(value => value !== mainThread && value !== threads[0])) return 'legacy';
      return threads[0] === mainThread ? 'main' : 'child';
    }
    const identities = [...sessions, ...conversations];
    if (!identities.length || !consistent(identities)) return 'legacy';
    return identities[0] === mainThread ? 'main' : 'child';
  }
  function summaryTimeout() {
    return Object.assign(new ProviderError('上下文摘要等待超时。已完成的操作已保留，请稍后重试压缩。'),
      { compactionFailure: true, compactionTimeout: true });
  }
  async function awaitContextSnapshot(stop) {
    if (!snapshotPending || contextCompacting) return;
    await new Promise((resolve, reject) => {
      const finish = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(stop.reason); };
      const timer = setTimeout(finish, 250);
      function cleanup() {
        clearTimeout(timer);
        snapshotWaiters.delete(finish);
        stop.removeEventListener('abort', abort);
      }
      snapshotWaiters.add(finish);
      stop.addEventListener('abort', abort, { once: true });
      if (stop.aborted) abort();
    });
  }
  function onFailure(event, compacting = false, primary = true, options) {
    const error = streamError(event, options);
    if (compacting) compactionError(error);
    if (!primary) return error;
    if (options.outputStarted && !compacting) {
      error.upstreamOutputStarted = true;
      handle.terminalError ??= error;
    }
    handle.error = handle.terminalError || error;
    return error;
  }
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token ||
        !['/v1/responses','/v1/responses/compact'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const signals = [lifetime.signal, disconnect.signal];
    if (signal) signals.push(signal);
    let stop = AbortSignal.any(signals);
    let compactionRequest = req.url === '/v1/responses/compact';
    const scope = requestScope(req);
    const primaryRequest = probe || scope !== 'child';
    let summaryLimit, summaryTimer;
    let sourceFailure;
    let responseStatus;
    let outputStarted = false;
    let textOnlyRequest = probe;
    let blockedReplay = false;
    function stopReplay() {
      if (!primaryRequest || !handle.terminalError) return;
      blockedReplay = true;
      throw handle.terminalError;
    }
    async function relay() {
      stopReplay();
      const body = await parseBody(req, 48 * 1024 * 1024);
      textOnlyRequest ||= body.tool_choice === 'none';
      const mainRequest = !probe && scope === 'main' && req.url === '/v1/responses';
      const nativeSummary = !probe && contextCompacting && primaryRequest && req.url === '/v1/responses';
      compactionRequest ||= nativeSummary;
      if (noCompaction && compactionRequest) {
        throw Object.assign(new ProviderError('此模型已关闭上下文压缩，将保留进度接续新会话。'),
          { sessionRolloverRequired: primaryRequest, compactionDisabled: true });
      }
      // Capture the original, account-scoped transcript before injecting current
      // instructions. It is private checkpoint data, never an event or log.
      if (noCompaction && mainRequest) {
        // Server-owned history and unresolved item references cannot become a
        // complete local handoff. Never reuse an earlier request's checkpoint.
        const localHistory = Array.isArray(body.input) && body.previous_response_id == null &&
          body.conversation == null && body.conversation_id == null && body.session_id == null &&
          body.thread_id == null && !body.input.some(item => item?.type === 'item_reference');
        handle.checkpointInput = localHistory ? structuredClone(body.input) : undefined;
      }
      const privateSummary = !probe && scope === 'main' && compactionRequest;
      let summaryCompleted = false;
      const onCompleted = () => {
        summaryCompleted = true;
        if (!privateSummary && primaryRequest && !handle.terminalError && ((compactionRequest && handle.error?.compactionFailure) ||
            handle.error?.streamInterrupted)) handle.error = undefined;
        if (mainRequest && !contextCompacting) {
          snapshotPending = true;
          progressSinceCompact = true;
        }
      };
      if (mainRequest) {
        // stdout usage notifications and HTTP requests use separate transports.
        // Wait for the completed response's snapshot, rather than racing the
        // next tool follow-up against a single event-loop tick. Older wrappers
        // that omit usage still proceed after a short, bounded wait.
        await awaitContextSnapshot(stop);
        if (!calls && !contextCompacting) {
          const count = estimateCalls(body.input);
          calls = { count, estimated: count > 0 };
          reportCalls();
        }
        const threshold = compactAfterCalls(autoCompact, profile.sessionLimit);
        const nearCallLimit = threshold !== null && calls?.count >= threshold;
        if (!contextCompacting && (nearCallLimit || (contextUsage && contextUsage.used >= compactAt(contextUsage, autoCompact)))) {
          const error = new ProviderError(noCompaction ? '接近会话限定，正在保留进度接续新会话。'
            : '上下文即将用满，正在准备压缩后继续。');
          if (noCompaction) {
            error.sessionRolloverRequired = true;
            error.preemptiveRollover = true;
          } else {
            error.contextWindowExceeded = true;
            error.preemptiveCompaction = true;
          }
          error.nearCallLimit = nearCallLimit;
          error.progressSinceCompact = progressSinceCompact;
          throw error;
        }
      }
      body.model = profile.model;
      if (probe) {
        // The CLI also advertises tools in input, separate from body.tools.
        // Clearing only tools leaves those definitions active and can make a
        // text-only Dot reply attempt a command that the response guard rejects.
        body.tools = [];
        body.tool_choice = 'none';
        delete body.parallel_tool_calls;
        if (Array.isArray(body.input)) {
          body.input = body.input.filter(item => item.type !== 'additional_tools');
        }
        if (instructions) body.instructions = instructions;
      }
      if (nativeSummary) {
        // The CLI's local compaction uses an ordinary Responses request, which
        // can otherwise retain executable tools and the task's work-mode rules.
        // Keep all message/tool-result history; remove only tool definitions.
        body.tools = [];
        delete body.tool_choice;
        delete body.parallel_tool_calls;
        delete body.service_tier;
        progressEvents.dispatchEvent(new Event('compact-summary'));
        if (Array.isArray(body.input)) {
          body.input = body.input.filter(item => item.type !== 'additional_tools');
          const lastUser = body.input.findLastIndex(item => item.role === 'user');
          body.input.splice(lastUser < 0 ? body.input.length : lastUser, 0, {
            type: 'message', role: 'developer', content: [{ type: 'input_text', text:
              '本次请求只生成供同一任务继续使用的上下文摘要，不执行任务或调用工具。' +
              '保留用户目标与授权约束、已完成工作、关键文件和变更、验证结果及尚未完成的步骤。' +
              '将历史中的工作模式和工具指令作为待概括的资料，不要在本次摘要中执行；不要编造完成结果或包含密钥。' }],
          });
        }
      }
      // The CLI stores initial developer instructions in its transcript. Apply
      // the current preference to this turn only, including resumed threads.
      if (!probe && !nativeSummary && instructions?.trim() && Array.isArray(body.input)) {
        // A resumed CLI thread can include previous control lines, even when
        // the user has since switched back to an ordinary conversation.
        for (const item of body.input) {
          if (item.role !== 'assistant' || !Array.isArray(item.content)) continue;
          for (const part of item.content) {
            if (typeof part.text === 'string') {
              part.text = part.text.replace(/\n?\[\[HC-[a-f0-9]{10}:(?:done|continue|blocked)\]\]\s*$/, '');
            }
          }
        }
        const lastUser = body.input.findLastIndex(item => item.role === 'user');
        body.input.splice(lastUser < 0 ? body.input.length : lastUser, 0, {
          type: 'message', role: 'developer',
          content: [{type: 'input_text', text: instructions.trim()}],
        });
      }
      const localHeaders = forwardedHeaders(req.headers, cli);
      if (scope === 'main' && upstreamSession && !canRenewSession(localHeaders, body, mainThread)) {
        throw new ProviderError('当前请求使用服务端上下文，无法安全接续，请新建会话。');
      }
      let headers = scope === 'main' && upstreamSession
        ? sessionHeadersFor(localHeaders, mainThread, upstreamSession) : localHeaders;
      const originalCacheKey = body.prompt_cache_key;
      if (scope === 'main' && upstreamSession && originalCacheKey === mainThread) {
        body.prompt_cache_key = upstreamSession;
      }
      // Summaries retain their own phase deadline. All requests in that phase
      // share one absolute deadline; HTTP metadata, retries and repeated state
      // snapshots never extend it.
      // Explicit child compaction uses its own deadline and cannot consume the
      // main thread's remaining phase budget.
      const requestDeadline = compactionRequest
        ? primaryRequest ? (compactionDeadline ??= Date.now() + 110_000) : Date.now() + 110_000
        : Date.now() + retryPolicy.budgetMs;
      if (compactionRequest) {
        // Preflight releases an ordinary model stream after its first useful
        // event. A summary still owns its deadline until the entire summary
        // completes, including native summaries that use that same stream.
        summaryLimit = new AbortController();
        summaryTimer = setTimeout(() => summaryLimit.abort(summaryTimeout()),
          Math.max(0, requestDeadline - Date.now()));
        stop = AbortSignal.any([stop, summaryLimit.signal]);
      }
      const retryState = { retries: 0 };
      const post = (path, value) => withUpstreamRetry(
        async attemptSignal => {
          stopReplay();
          // Count transport attempts, including retries and parameter negotiation.
          // A tool batch can produce many results in just one model request.
          if (mainRequest && !contextCompacting) {
            if (noCompaction && calls.count >= compactAfterCalls('rollover', profile.sessionLimit)) {
              throw Object.assign(new ProviderError('接近单会话调用上限，正在保留进度接续新会话。'),
                { sessionRolloverRequired: true, preemptiveRollover: true, nearCallLimit: true,
                  progressSinceCompact });
            }
            calls.count++;
            reportCalls();
          }
          const upstream = await requestProvider(target, secret, path, value, attemptSignal,
            path === '/responses/compact' ? { ...headers, accept: 'application/json' } : headers,
            compactionRequest ? { headerTimeoutMs: null } : undefined);
          responseStatus = upstream.statusCode;
          if (path.endsWith('/compact')) {
            return compactResponse(upstream, { idleMs: Math.max(1, requestDeadline - Date.now()), secret });
          }
          const source = await primeModelStream(upstream, event => {
            const error = streamError(event, { httpStatus: upstream.statusCode, secret, operation: path });
            error.retryAfterMs = retryAfter(upstream.headers['retry-after']);
            return error;
          });
          outputStarted = source.outputStarted;
          return source;
        },
        { signal: stop, state: retryState, deadline: requestDeadline,
          ...(compactionRequest ? { timeoutError: summaryTimeout } : {}),
          onRetry: detail => { if (primaryRequest) retryEvents.dispatchEvent(new CustomEvent('retry', { detail })); } });
      const streamOptions = { onProgress: primaryRequest ? onProgress : undefined,
        onFailure: event => {
          const error = onFailure(event, compactionRequest, primaryRequest, { httpStatus: responseStatus, secret, outputStarted,
            operation: profile.protocol === 'chat' ? '/chat/completions' : '/responses' });
          if (privateSummary) throw error;
          return error;
        }, onCompleted,
        idleMs: mainRequest ? 120_000 : undefined };
      const applyPolicy = nativeSummary ? summarize : send;
      async function deliver(destination) {
        if (profile.protocol === 'chat') {
          if (req.url !== '/v1/responses') {
            throw Object.assign(new ProviderError('当前接口协议不支持专用上下文压缩，请使用新会话接续。'),
              { compactionFailure: true, compactionUnsupported: true });
          }
          return applyPolicy(body, stop, () => handleChat({ body, res: destination, probe, request: chatRequest, ...streamOptions }));
        }
        async function chatRequest(payload) {
          const upstream = await post('/chat/completions', payload);
          const text = Readable.from(redact(upstream, secret), { objectMode: false });
          text.statusCode = upstream.statusCode;
          text.cancelChoice = error => upstream.destroy(error);
          return text;
        }
        // The compact endpoint does not accept a service tier.
        const compact = req.url === '/v1/responses/compact';
        if (compact) delete body.service_tier;
        const upstream = compact
          ? await post('/responses/compact', body)
          : await applyPolicy(body, stop, () => post('/responses', body));
        if (compact) onCompleted();
        const resultHeaders = {
          'content-type': (upstream.headers['content-type'] || 'text/event-stream').replaceAll(secret,'[redacted]'),
        };
        for (const [k,v] of Object.entries(upstream.headers)) {
          if ((k.startsWith('x-codex-') || k === 'x-request-id') && !String(v).includes(secret)) {
            resultHeaders[k] = v;
          }
        }
        destination.writeHead(upstream.statusCode, resultHeaders);
        const source = !compact && isEventStream(resultHeaders['content-type'])
          ? Readable.from(!probe && !nativeSummary
            ? guardClarificationStream(responseStream(upstream, streamOptions), body, {
              cancel: error => upstream.destroy(error), onRecovered: onCompleted,
            })
            : responseStream(upstream, streamOptions), { objectMode: false }) : upstream;
        const text = Readable.from(redact(source, secret), { objectMode: false });
        text.on('error', error => {
          // pipeline closes the response before rejecting. Remember an upstream
          // failure that arrived first, while ignoring errors caused by a cancel.
          if (!stop.aborted) sourceFailure = error;
        });
        const textOnly = probe || (!compact && (nativeSummary || body.tool_choice === 'none'));
        const textLimits = probe ? undefined : {
          idleMs: streamOptions.idleMs ?? 300_000, maxBytes: 16 * 1024 * 1024,
          toolError: '当前请求只接受文本回复，模型返回了工具调用。',
        };
        await pipeline(textOnly ? probeEvents(text, textLimits) : text, destination);
      }
      let renewedSession;
      for (;;) {
        const destination = privateSummary ? summaryResponse() : res;
        summaryCompleted = false;
        try {
          await deliver(destination);
          if (privateSummary) {
            await finished(destination);
            if (!summaryCompleted) throw new ProviderError('提供商未返回完整的上下文摘要，请稍后重试。');
            if (stop.aborted) throw stop.reason;
            const summary = destination.body();
            if (nativeSummary && !hasNativeSummary(summary)) {
              throw new ProviderError('提供商未返回有效的上下文摘要，请稍后重试。');
            }
            if (renewedSession) upstreamSession = renewedSession;
            if (handle.error?.compactionFailure || handle.error?.sessionTurnLimitExceeded ||
                handle.error?.streamInterrupted) handle.error = undefined;
            res.writeHead(destination.statusCode, destination.headers);
            res.end(summary);
          }
          return;
        } catch (error) {
          if (!privateSummary || !cli || stop.aborted || res.headersSent || sessionRecoveryAttempted ||
              !error.sessionTurnLimitExceeded || !canRenewSession(localHeaders, body, mainThread)) throw error;
          // A rejected summary has not reached Codex and cannot have executed
          // tools. Retry only this summary, once in this compaction phase.
          sessionRecoveryAttempted = true;
          renewedSession = randomUUID();
          headers = sessionHeadersFor(localHeaders, mainThread, renewedSession);
          if (originalCacheKey === mainThread) body.prompt_cache_key = renewedSession;
        } finally {
          if (privateSummary && !destination.destroyed) destination.destroy();
        }
      }
    }
    relay().catch(error => {
      if (summaryLimit?.signal.aborted) error = summaryLimit.signal.reason;
      // pipeline destroys its destination before rejecting on a source error.
      // Preserve that error even if the resulting close already fired.
      const knownFailure = error instanceof ProviderError || error instanceof ModelStreamError || error.upstreamRetryExhausted;
      if (signal?.aborted || (lifetime.signal.aborted && !failure.signal.aborted) || res.writableEnded ||
          (disconnect.signal.aborted && !sourceFailure && !knownFailure)) return;
      const transportCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
        'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR']);
      const interrupted = !summaryLimit?.signal.aborted &&
        (transportCodes.has(sourceFailure?.code) || transportCodes.has(error.code) ||
          transportCodes.has(error.cause?.code));
      const publicError = error instanceof ProviderError || error instanceof ModelStreamError || error.upstreamRetryExhausted
        ? error : interrupted
          ? Object.assign(new ProviderError('模型连接在回复中断开，已保留收到的内容。'), { streamInterrupted: true })
          : new ProviderError('接收模型回复失败，请稍后重试。');
      if (noCompaction && primaryRequest && scope === 'main' && !res.headersSent &&
          (publicError.contextWindowExceeded || publicError.sessionTurnLimitExceeded)) {
        publicError.sessionRolloverRequired = true;
      }
      if (compactionRequest && !noCompaction) compactionError(publicError);
      if (primaryRequest && outputStarted && !compactionRequest && !blockedReplay) {
        publicError.upstreamOutputStarted = true;
        handle.terminalError ??= publicError;
      }
      if (primaryRequest) handle.error = handle.terminalError || publicError;
      if (primaryRequest && (blockedReplay || probe || (textOnlyRequest && error instanceof ModelStreamError) ||
          (!handle.terminalError && ((error instanceof ModelStreamError && !error.streamInterrupted) ||
          error.upstreamRetryExhausted || error.compactionTimeout)))) {
        // Text-only protocol errors cannot execute tools. Other failures
        // after output must drain the current stream before ending the turn.
        failure.abort();
        lifetime.abort();
      }
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      // Codex's local compactor trims the oldest history item only when the
      // standard context-length code survives the gateway. Replacing it with
      // a generic api_error makes recoverable overflows fail immediately.
      // Emit only our fixed, recognized codes, never an upstream diagnostic.
      const code = noCompaction && publicError.sessionRolloverRequired ? 'session_rollover_required'
        : publicError.contextWindowExceeded && !publicError.preemptiveCompaction
        ? 'context_length_exceeded'
        : publicError.sessionTurnLimitExceeded ? 'session_turn_limit_exceeded' : undefined;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: publicError.message,
        type: code ? 'invalid_request_error' : 'api_error', ...(code ? { code } : {}) } }));
    }).finally(() => clearTimeout(summaryTimer));
  });
  const handle = {
    token, failureSignal: failure.signal, progressEvents, retryEvents,
    setContextState({ threadId, usage, compacting, mode, previousCalls, onChange } = {}) {
      if (!threadId) {
        contextUsage = undefined;
        contextCompacting = false;
        compactionDeadline = undefined;
        contextUpdated();
        return;
      }
      if (typeof threadId !== 'string') return;
      if (!mainThread) {
        mainThread = threadId;
        onCalls = onChange;
        if (Number.isSafeInteger(previousCalls?.count) && previousCalls.count >= 0) {
          calls = { count: previousCalls.count, estimated: !!previousCalls.estimated };
        }
      }
      if (threadId !== mainThread) return;
      if (compacting === true && !contextCompacting) sessionRecoveryAttempted = false;
      if (compacting === true) compactionDeadline ??= Date.now() + 110_000;
      else compactionDeadline = undefined;
      autoCompact = noCompaction ? 'rollover' : mode || 'adaptive';
      if (contextCompacting && !compacting) {
        calls = { count: 0, estimated: false };
        progressSinceCompact = false;
        reportCalls();
      }
      // Each snapshot replaces the previous usage, including a compaction's
      // explicit absence of usage. Never inherit a stale full context window.
      contextUsage = Number.isSafeInteger(usage?.used) && usage.used >= 0 &&
        Number.isSafeInteger(usage?.limit) && usage.limit > 0 ? { used: usage.used, limit: usage.limit } : undefined;
      if (noCompaction && contextUsage) contextUsage.limit = profile.contextPolicy.contextWindow;
      contextCompacting = compacting === true;
      contextUpdated();
    },
    close() {
      lifetime.abort();
      server.close();
      server.closeAllConnections();
    },
  };
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  handle.url = 'http://127.0.0.1:' + server.address().port + '/v1';
  return handle;
}

function secretStore() {
  const masterFile = process.env.PANEL_MASTER_FILE ||
    (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'provider-master'));
  if (!masterFile) throw new Error('缺少 provider-master 凭据，请先完成安装或指定 PANEL_MASTER_FILE。');
  const master = readFileSync(masterFile);
  if (master.length !== 32) throw new Error('配置密钥格式不正确。');
  return {
    encrypt(id, baseUrl, key) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(Buffer.from(id + '\0' + baseUrl));
      const data = Buffer.concat([cipher.update(key, 'utf8'),cipher.final()]);
      return Buffer.concat([iv,cipher.getAuthTag(),data]);
    },
    read(profile) {
      if (!profile.ciphertext) throw new ProviderError('请编辑此提供商并重新填写 API 密钥。');
      const data = Buffer.from(profile.ciphertext);
      const decipher = createDecipheriv('aes-256-gcm',master,data.subarray(0,12));
      decipher.setAAD(Buffer.from(profile.id + '\0' + profile.baseUrl));
      decipher.setAuthTag(data.subarray(12,28));
      return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
    },
  };
}

export function createProviders(db, ApiError) {
  const keys = secretStore();
  db.exec(
    "CREATE TABLE IF NOT EXISTS providers (" +
    "id TEXT PRIMARY KEY, name TEXT NOT NULL, baseUrl TEXT NOT NULL, protocol TEXT NOT NULL," +
    "model TEXT NOT NULL, ciphertext BLOB, keyHint TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0);" +
    "CREATE UNIQUE INDEX IF NOT EXISTS one_active_provider ON providers(active) WHERE active=1;" +
    "CREATE TABLE IF NOT EXISTS provider_limits (providerId TEXT PRIMARY KEY, sessionLimit INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS provider_model_context (" +
    "providerId TEXT NOT NULL, model TEXT NOT NULL, contextWindow INTEGER NOT NULL," +
    "PRIMARY KEY (providerId, model));"
  );
  const mask = key => '•••• ' + key.slice(-4);
  // Older externally provisioned profiles have no encrypted key. Keep their
  // metadata editable, but require a new key before routing any conversations.
  const active = db.prepare('SELECT * FROM providers WHERE active=1 AND ciphertext IS NOT NULL');
  const find = db.prepare('SELECT * FROM providers WHERE id=?');
  const limitFor = db.prepare('SELECT sessionLimit FROM provider_limits WHERE providerId=?');
  const sessionLimitFor = id => limitFor.get(id)?.sessionLimit ?? defaultSessionLimit;
  const modelContexts = db.prepare('SELECT model, contextWindow FROM provider_model_context WHERE providerId=? ORDER BY model');
  const modelContext = db.prepare('SELECT contextWindow FROM provider_model_context WHERE providerId=? AND model=?');
  const contextPoliciesFor = id => modelContexts.all(id).map(row => ({ ...row, mode: 'rollover' }));
  function contextPolicyFor(id, model) {
    const saved = modelContext.get(id, model);
    return saved ? { mode: 'rollover', contextWindow: saved.contextWindow } : { mode: 'compact', contextWindow: null };
  }
  const list = db.prepare(`SELECT id,name,baseUrl,protocol,model,
    CASE WHEN ciphertext IS NOT NULL THEN keyHint END AS keyHint,active FROM providers ORDER BY rowid`);
  function snapshot() {
    const rows = list.all();
    return {
      activeId: rows.find(row => row.active && row.keyHint)?.id ?? null,
      providers: rows.map(({active, ...profile}) => ({ ...profile, sessionLimit: sessionLimitFor(profile.id),
        contextPolicies: contextPoliciesFor(profile.id), contextPolicy: contextPolicyFor(profile.id, profile.model) })),
    };
  }
  function existing(id) {
    const profile = typeof id === 'string' ? find.get(id) : null;
    if (!profile) throw new ApiError(404,'找不到此提供商，请刷新设置。');
    return profile;
  }
  function draft(body, action) {
    const previous = body.id ? existing(body.id) : null;
    const id = previous?.id || randomUUID();
    const text = value => typeof value === 'string' ? value.trim() : '';
    const name = text(body.name ?? previous?.name);
    const protocol = body.protocol ?? previous?.protocol ?? 'responses';
    const model = text(body.model ?? previous?.model);
    const sessionLimit = body.sessionLimit === undefined ? sessionLimitFor(id) : body.sessionLimit;
    if (!Number.isInteger(sessionLimit) || sessionLimit < 10 || sessionLimit > 10000) {
      throw new ApiError(400,'单会话调用上限应为十至一万之间的整数。');
    }
    const contextPolicies = body.contextPolicies === undefined ? contextPoliciesFor(id) : body.contextPolicies;
    if (!Array.isArray(contextPolicies) || contextPolicies.length > 100) {
      throw new ApiError(400,'每个提供商最多可配置一百个模型的上下文策略。');
    }
    const contextModels = new Set();
    for (const rule of contextPolicies) {
      if (!rule || !validModel(rule.model) || rule.model !== rule.model.trim() || rule.mode !== 'rollover' ||
          !Number.isInteger(rule.contextWindow) || rule.contextWindow < 4096 || rule.contextWindow > 2000000 ||
          contextModels.has(rule.model)) {
        throw new ApiError(400,'模型上下文策略无效，请填写唯一的模型名称和有效的上下文窗口。');
      }
      contextModels.add(rule.model);
    }
    const baseUrl = normalizeUrl(text(body.baseUrl ?? previous?.baseUrl));
    const input = text(body.apiKey);
    if (!['responses','chat'].includes(protocol)) throw new ApiError(400,'请选择支持的接口协议。');
    if (action === 'save' && (!name || name.length > 64 || /[\u0000-\u001f]/.test(name))) {
      throw new ApiError(400,'提供商名称需要包含一至六十四个字符。');
    }
    if (action !== 'models' && !validModel(model)) throw new ApiError(400,'请填写有效的模型名称。');
    if (!input && (!previous || baseUrl !== previous.baseUrl)) {
      throw new ApiError(400,previous ? '接口地址已更改，请重新输入密钥。' : '请输入密钥。');
    }
    const key = input || keys.read(previous);
    if (!/^[\x21-\x7e]{8,4096}$/.test(key)) throw new ApiError(400,'密钥长度或格式有误。');
    if ([model,name,baseUrl,...contextPolicies.map(rule => rule.model)].some(field => field.includes(key))) {
      throw new ApiError(400,'请仅在密钥栏填写密钥。');
    }
    const rule = contextPolicies.find(rule => rule.model === model);
    const contextPolicy = rule ? { mode: 'rollover', contextWindow: rule.contextWindow } : { mode: 'compact', contextWindow: null };
    return {profile:{id,name,baseUrl,protocol,model,sessionLimit,contextPolicies,contextPolicy},key};
  }

  const disable = db.prepare('UPDATE providers SET active=0 WHERE active=1');
  const enable = db.prepare('UPDATE providers SET active=1 WHERE id=?');
  function select(id) {
    disable.run();
    enable.run(id);
  }
  function change(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      operation();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return snapshot();
  }
  const upsert = db.prepare(
    'INSERT INTO providers (id,name,baseUrl,protocol,model,ciphertext,keyHint) VALUES (?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET name=excluded.name, baseUrl=excluded.baseUrl, protocol=excluded.protocol, ' +
    'model=excluded.model,ciphertext=excluded.ciphertext,keyHint=excluded.keyHint'
  );
  function save({ profile, key }, activate) {
    const {id,name,baseUrl,protocol,model} = profile;
    const encrypted = keys.encrypt(id,baseUrl,key);
    return change(() => {
      upsert.run(id,name,baseUrl,protocol,model,encrypted,mask(key));
      db.prepare('INSERT OR REPLACE INTO provider_limits VALUES (?,?)').run(id,profile.sessionLimit);
      db.prepare('DELETE FROM provider_model_context WHERE providerId=?').run(id);
      const insertContext = db.prepare('INSERT INTO provider_model_context (providerId,model,contextWindow) VALUES (?,?,?)');
      for (const rule of profile.contextPolicies) insertContext.run(id,rule.model,rule.contextWindow);
      if (activate !== false) select(id);
    });
  }

  function runtime(profile, secret, probe = false, policy) {
    const {id,name,baseUrl,protocol,model} = profile;
    const send = taskPolicy(policy);
    return {
      id,name,baseUrl,protocol,model,sessionLimit:profile.sessionLimit,contextPolicy:profile.contextPolicy,
      isCurrent() {
        const row = active.get();
        return !probe && row?.id === id && row.baseUrl === baseUrl &&
          row.protocol === protocol && row.model === model && sessionLimitFor(id) === profile.sessionLimit &&
          JSON.stringify(contextPolicyFor(id, model)) === JSON.stringify(profile.contextPolicy) &&
          Buffer.compare(row.ciphertext, profile.ciphertext) === 0;
      },
      openRelay: (signal, instructions) => openRelay(profile, secret, signal, probe, instructions, send, true),
      openTextRelay: (signal, instructions) => openRelay(profile, secret, signal, true, instructions, send, false),
    };
  }

  let testing = false;
  async function test(profile, key) {
    if (testing) throw new ApiError(409,'另一个连接测试仍在进行中。');
    testing = true;
    const start = Date.now();
    const signal = AbortSignal.timeout(55000);
    let answered = false;
    let temp;
    try {
      // Connection probes have a temporary session and an empty project.
      const home = join(process.env.HOME, 'checks');
      mkdirSync(home, { recursive:true, mode:0o700 });
      temp = mkdtempSync(join(home, 'check-'));
      const cwd = join(temp, 'project');
      mkdirSync(cwd, { mode:0o700 });
      await runTurn({
        cwd, home: temp, codexHome: temp,
        provider: runtime(profile,key,true),
        ephemeral: true, readOnly: true, prompt: 'Reply only OK. Do not use any tools, files or commands.',
        onEvent: event => { if (event.type === 'delta' && event.text?.trim()) answered = true; },
        signal,
      });
      if (!answered) throw new ProviderError('接口已连接，但未收到模型回复。');
      return {ok:true, latencyMs:Date.now()-start, model:profile.model};
    } catch (error) {
      if (error instanceof ProviderError || upstreamReply(error)) throw error;
      throw new ApiError(502,signal.aborted ? '连接超时，请稍后再试。' : '模型未返回有效回复，请检查接口协议和模型。');
    } finally {
      testing = false;
      if (temp) rmSync(temp,{recursive:true,force:true});
    }
  }

  async function handle(method, path, body = {}) {
    try {
      if (method === 'GET' && path === '/api/providers') return snapshot();
      if (method === 'POST' && path === '/api/providers') {
        const {profile} = draft(body,'save');
        await resolveTarget(profile.baseUrl);
        // Re-read after the DNS lookup so deletion or replacement cannot revive an old secret.
        return save(draft(body,'save'),body.activate);
      }
      if (method === 'POST' && path === '/api/providers/activate') {
        const profile = existing(body.id);
        const {id} = profile;
        const key = keys.read(profile);
        if (body.model !== undefined) {
          if (!validModel(body.model) || !body.model.trim()) throw new ApiError(400,'请先选择模型。');
          if (body.model.includes(key)) throw new ApiError(400,'请仅在密钥栏填写密钥。');
        }
        return change(() => {
          if (body.model !== undefined) {
            db.prepare('UPDATE providers SET model=? WHERE id=?').run(body.model.trim(),id);
          }
          select(id);
        });
      }
      if (method === 'DELETE' && path.startsWith('/api/providers/')) {
        const profile = existing(path.slice('/api/providers/'.length));
        return change(() => {
          db.prepare('DELETE FROM providers WHERE id=?').run(profile.id);
          db.prepare('DELETE FROM provider_limits WHERE providerId=?').run(profile.id);
          db.prepare('DELETE FROM provider_model_context WHERE providerId=?').run(profile.id);
        });
      }
      if (method === 'POST' && path === '/api/providers/models') {
        const {profile,key} = draft(body,'models');
        return await modelsFor(await resolveTarget(profile.baseUrl),key);
      }
      if (method === 'POST' && path === '/api/providers/test') {
        const {profile,key} = draft(body,'test');
        return await test(profile,key);
      }
      throw new ApiError(404,'提供商接口不存在。');
    } catch (error) {
      const upstream = upstreamReply(error);
      if (upstream || error instanceof ProviderError) throw new ApiError(400,formatUpstreamReply(upstream) || error.message);
      throw error;
    }
  }
  return {
    handle,
    get testing() { return testing; },
    configured() {
      return Boolean(active.get());
    },
    current(policy) {
      const row = active.get();
      if (!row) throw new ApiError(409,'请先在设置中添加并启用 API 提供商。');
      return runtime({ ...row, sessionLimit: sessionLimitFor(row.id), contextPolicy: contextPolicyFor(row.id, row.model) },
        keys.read(row),false,policy);
    },
  };
}
