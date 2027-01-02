// Only bounded identifiers enter logs. Keep the redacted provider response
// separately so a private account can see it without exposing it through the
// exception stack or the CLI's logs.
export class ProviderError extends Error {}

const diagnostics = new WeakMap();
const replies = new WeakMap();
const operations = new Set(['/responses', '/responses/compact', '/chat/completions', '/models']);
const wrappers = ['error', 'response', 'data', 'body', 'details', 'detail', 'innererror', 'inner_error', 'cause'];
const envelopes = new Set(['error', 'response.failed', 'response.incomplete', 'failed', 'incomplete']);
const genericCodes = new Set(['invalid_request_error', 'bad_request', 'api_error', 'http_error', 'error']);

function identifier(value, secret) {
  if (secret && (typeof value === 'string' || Number.isSafeInteger(value)) && String(value).includes(secret)) return '[redacted]';
  if (Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') return;
  if (!value || value.length > 96 ||
      !/^(?:[A-Za-z][A-Za-z0-9_.:-]*|-?\d{1,10})$/.test(value) ||
      /(?:^|[_.:])(?:sk|rk|pk|sess)-/i.test(value) ||
      /^Bearer/i.test(value) || /^[a-f0-9]{32,}$/i.test(value) ||
      /^eyJ[A-Za-z0-9_-]*\./.test(value)) return '[redacted]';
  return value;
}

const statusOf = value => {
  const status = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
};
const codeOf = value => [value?.code, value?.error_code, value?.errorCode].find(code =>
  typeof code === 'string' || Number.isSafeInteger(code));
const canonical = value => typeof value === 'string' && value.length <= 96
  ? value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[.-]/g, '_') : '';
const typedError = type => typeof type === 'string' && !envelopes.has(type);
const failureStatus = node => [node.status, node.status_code, node.statusCode, codeOf(node)]
  .map(statusOf).find(status => status >= 400);

export function upstreamDetail(detail) {
  const nodes = [], seen = new Set();
  function visit(value, depth) {
    if (depth > 6 || nodes.length >= 32) return;
    if (typeof value === 'string' && value.length <= 65_536 && value.trimStart().startsWith('{')) {
      try { value = JSON.parse(value); } catch { return; }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || seen.has(value)) return;
    seen.add(value);
    nodes.push(value);
    for (const field of wrappers) visit(value[field], depth + 1);
  }
  visit(detail, 0);
  // An outer gateway often supplies a generic code while its body retains the
  // actionable provider code. Prefer that inner code without inspecting input,
  // output, headers, tool arguments or arbitrary objects.
  const inner = nodes.slice().reverse();
  const selected = inner.find(node => (codeOf(node) !== undefined &&
    !genericCodes.has(canonical(codeOf(node))) && !/^\d{3}$/.test(String(codeOf(node)))) ||
    (typedError(node.type) && !genericCodes.has(canonical(node.type)))) ||
    inner.find(failureStatus) ||
    inner.find(node => codeOf(node) !== undefined) ||
    inner.find(node => typedError(node.type)) || inner[0] || {};
  const types = [selected, ...inner].map(node => node.type).filter(typedError);
  const type = types.find(value => !genericCodes.has(canonical(value))) ?? types[0];
  const status = [selected, ...inner].flatMap(node => [node.status, node.status_code, node.statusCode]).map(statusOf)
    .find(value => value !== undefined);
  const message = [selected, ...inner].flatMap(node => [node.message, node.error_description, node.msg,
    ...[node.error, node.detail].filter(value => typeof value === 'string' && !value.trimStart().startsWith('{'))])
    .find(value => typeof value === 'string' && value.trim()) ||
    (typeof detail === 'string' && detail.trim() && !nodes.length ? detail : undefined);
  const param = [selected, ...inner].map(node => node.param).find(value => typeof value === 'string');
  const reason = [selected, ...inner].map(node => node.incomplete_details?.reason)
    .find(value => typeof value === 'string');
  return { code: codeOf(selected), type, status, message, param, reason };
}

export function isUpstreamFailure(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.error || event.response?.error || envelopes.has(event.type) ||
      event.success === false ||
      ['failed', 'incomplete'].includes(event.status) ||
      ['failed', 'incomplete'].includes(event.response?.status)) return true;
  const detail = upstreamDetail(event);
  const status = statusOf(detail.code);
  const type = canonical(detail.type);
  return detail.status >= 400 ||
    (detail.code !== undefined && ![0, '0', 'success', 'ok'].includes(detail.code) &&
      !(status >= 200 && status < 300)) || type.endsWith('_error') ||
    [sessionCodes, contextCodes, quotaCodes, rateCodes, unavailableCodes, validationCodes,
      authenticationCodes, permissionCodes].some(codes => codes.has(type)) ||
    Boolean(detail.message && !event.type && !event.object && !event.status && !Array.isArray(event) &&
      !Array.isArray(event.data) && !Array.isArray(event.choices) && !Array.isArray(event.output));
}

export function upstreamDiagnostics(error) {
  return error && typeof error === 'object' ? diagnostics.get(error) : undefined;
}

export function upstreamReply(error) {
  return error && typeof error === 'object' ? replies.get(error) : undefined;
}

export function formatUpstreamReply(reply) {
  if (!reply) return;
  const info = [reply.httpStatus && 'HTTP ' + reply.httpStatus,
    reply.status && reply.status !== reply.httpStatus && 'status=' + reply.status,
    reply.code != null && 'code=' + reply.code,
    reply.type && reply.type !== reply.code && 'type=' + reply.type,
    reply.reason && reply.reason !== reply.code && 'reason=' + reply.reason].filter(Boolean).join(' · ');
  return [info, reply.message].filter(Boolean).join('\n\n');
}

export function copyUpstreamDiagnostics(source, target) {
  const detail = upstreamDiagnostics(source);
  if (target && typeof target === 'object') {
    if (detail) diagnostics.set(target, detail);
    const reply = upstreamReply(source);
    if (reply) replies.set(target, reply);
  }
  return target;
}

function redactMessage(message, secret) {
  if (typeof message !== 'string') return;
  if (secret) {
    // Providers sometimes include serialized headers or an encoded URL.
    for (const token of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) {
      message = message.replaceAll(token, '[redacted]');
    }
  }
  return message
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]')
    .replace(/\bBearer([ \t]+)[A-Za-z0-9_.~+/=-]{8,}/gi, 'Bearer$1[redacted]')
    .replace(/\b(?:sk|rk|pk|sess)-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|token)["']?\s*[:=]\s*["']?)[^"'\s,;&<>]{8,}/gi, '$1[redacted]');
}

// A retry is only safe on a validation error naming the rejected field.
function rejectedOption(detail) {
  const message = detail.message || '';
  let param = detail.param;
  if (!param && /unsupported|not supported|not support|invalid value|unknown parameter|unrecognized|不支持/i.test(message)) {
    param = message.match(/\b(service_tier|reasoning[._]effort|reasoning)\b/i)?.[1].toLowerCase();
  }
  if (param === 'service_tier') return 'priority';
  if (param === 'reasoning') return 'reasoning';
  if (param !== 'reasoning_effort' && param !== 'reasoning.effort') return;
  if (['unknown_parameter', 'unsupported_parameter'].includes(detail.code) ||
      /(?:unsupported|unknown|unrecognized) (?:request )?(?:parameter|field|argument)/i.test(message)) return 'reasoning';
  return 'effort';
}

const sessionCodes = new Set(['session_turn_limit_exceeded', 'session_request_limit_exceeded',
  'session_call_limit_exceeded', 'conversation_turn_limit_exceeded', 'session_turns_limit_exceeded',
  'conversation_request_limit_exceeded', 'conversation_call_limit_exceeded', 'max_session_turns_exceeded']);
const contextCodes = new Set(['context_length_exceeded', 'context_window_exceeded', 'context_window_exhausted',
  'max_context_length_exceeded', 'prompt_too_long', 'input_too_long']);
const quotaCodes = new Set(['insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached', 'usage_limit_reached']);
const rateCodes = new Set(['rate_limit_exceeded', 'rate_limit_error', 'rate_limited', 'too_many_requests']);
const unavailableCodes = new Set(['upstream_error', 'upstream_unavailable', 'upstream_timeout', 'upstream_connection_error',
  'server_error', 'internal_server_error', 'overloaded', 'overloaded_error', 'temporarily_unavailable',
  'service_unavailable', 'bad_gateway', 'gateway_timeout', 'provider_unavailable', 'provider_overloaded']);
const validationCodes = new Set(['invalid_request_error', 'invalid_request', 'validation_error',
  'unsupported_parameter', 'unknown_parameter', 'unsupported_value', 'invalid_value', 'invalid_parameter']);
const authenticationCodes = new Set(['invalid_api_key', 'authentication_error', 'unauthorized', 'invalid_token', 'invalid_authentication']);
const permissionCodes = new Set(['permission_denied', 'permission_error', 'forbidden', 'client_not_allowed']);

export function upstreamError(httpStatus, body, { secret, operation, stream = false, log = false } = {}) {
  const detail = upstreamDetail(body);
  const codes = [canonical(detail.code), canonical(detail.type)];
  const has = values => codes.some(code => values.has(code));
  const status = statusOf(httpStatus);
  const innerStatus = detail.status ?? statusOf(detail.code);
  const semanticStatus = [401, 403].includes(status) ? status : innerStatus >= 400 ? innerStatus : status;
  const canInferContext = codes.every(code => !code || genericCodes.has(code) || validationCodes.has(code) || /^\d{3}$/.test(code));
  const explicitRateLimit = has(rateCodes);
  let category;
  const fail = (kind, message, flags) => {
    category = kind;
    return Object.assign(new ProviderError(message), flags);
  };
  let error;
  // Authentication and access restrictions remain terminal even if a gateway
  // supplies an unrelated body. For other responses the semantic code wins.
  if (semanticStatus >= 300 && semanticStatus < 400) {
    error = fail('redirect', '接口返回跳转，请填写最终地址。');
  } else if (semanticStatus === 401 || (semanticStatus !== 403 && has(authenticationCodes))) {
    error = fail('authentication', '认证失败，请检查密钥。');
  } else if (semanticStatus === 403 || has(permissionCodes)) {
    error = codes.includes('client_not_allowed')
      ? fail('client_restricted', '提供商仅允许指定客户端，当前请求的客户端类型未被接受，请检查渠道的客户端限制。')
      : fail('permission', '提供商拒绝访问，请检查模型和接口权限。');
  } else if (has(sessionCodes)) {
    error = fail('session_limit', '当前会话已达到提供商的回复次数上限，请压缩上下文后继续，或新建对话。',
      { sessionTurnLimitExceeded: true });
  } else if (has(contextCodes) || (canInferContext && [400, 413, 422].includes(semanticStatus) &&
      /maximum context length|context window.*(?:exceed|full)|exceed.*context.*(?:length|window)|prompt (?:is )?too long/i.test(detail.message || ''))) {
    error = fail('context_full', '对话上下文已满，正在准备压缩后继续。', { contextWindowExceeded: true });
  } else if (has(quotaCodes)) {
    error = fail('quota_exceeded', '提供商可用额度不足，请检查余额或用量上限后继续。',
      { retryable: false, quotaExceeded: true });
  } else if (has(unavailableCodes) && !explicitRateLimit) {
    error = fail('provider_unavailable', '提供商暂时不可用，请稍后重试。', { retryable: true });
  } else if (explicitRateLimit || semanticStatus === 429) {
    error = fail('rate_limited', '提供商暂时限流，已保留收到的内容，请稍后继续。',
      { retryable: true, rateLimited: true });
  } else if (semanticStatus === 402) {
    error = fail('balance', '账户余额不足，请检查提供商的计费设置。');
  } else if (semanticStatus === 404) {
    error = fail('model_unavailable', '接口或模型不存在，请核对地址、协议与模型。');
  } else if ([400, 422].includes(semanticStatus) || (stream && semanticStatus === status && status < 300)) {
    const option = has(validationCodes) || /unsupported|not supported|not support|invalid value|unknown parameter|unrecognized|不支持/i
      .test(detail.message || '') ? rejectedOption(detail) : undefined;
    error = option || has(validationCodes)
      ? fail('protocol', '提供商拒绝了请求参数。', { rejectedOption: option })
      : fail('upstream_rejected', '提供商拒绝了请求。');
  } else {
    const retryable = [408, 425, 500, 502, 503, 504].includes(semanticStatus);
    error = retryable
      ? fail('provider_unavailable', '提供商暂时不可用，请稍后重试。', { retryable })
      : fail('upstream_rejected', '提供商返回失败。');
  }
  const safe = { ...(status !== undefined ? { httpStatus: status } : {}), category };
  if (detail.status !== undefined) safe.upstreamStatus = detail.status;
  const code = identifier(detail.code, secret), type = identifier(detail.type, secret);
  if (code !== undefined) safe.upstreamCode = code;
  if (type !== undefined) safe.upstreamType = type;
  if (operations.has(operation)) safe.operation = operation;
  diagnostics.set(error, Object.freeze(safe));
  const reply = {
    httpStatus: status, status: detail.status, code, type,
    reason: identifier(detail.reason, secret), message: redactMessage(detail.message, secret),
  };
  if (reply.message || reply.code != null || reply.type || reply.reason || status >= 300 || detail.status >= 400) {
    replies.set(error, Object.freeze(reply));
  }
  if (log) console.warn('提供商请求失败', JSON.stringify(safe));
  return error;
}
