// Provider bodies are untrusted: they can contain credentials and conversation
// text. Only bounded identifiers cross this diagnostic boundary; raw messages
// are used for classification locally and are never attached to an Error.
export class ProviderError extends Error {}

const diagnostics = new WeakMap();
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
  const selected = inner.find(node => codeOf(node) !== undefined &&
    !genericCodes.has(canonical(codeOf(node))) && !/^\d{3}$/.test(String(codeOf(node)))) ||
    inner.find(node => codeOf(node) !== undefined) ||
    inner.find(node => typeof node.type === 'string' && !envelopes.has(node.type)) || inner[0] || {};
  const type = [selected, ...inner].map(node => node.type).find(value =>
    value !== undefined && !envelopes.has(value));
  const status = [selected, ...inner].map(node => statusOf(node.status ?? node.status_code ?? node.statusCode))
    .find(value => value !== undefined);
  const message = [selected, ...inner].map(node => node.message).find(value => typeof value === 'string');
  const param = [selected, ...inner].map(node => node.param).find(value => typeof value === 'string');
  return { code: codeOf(selected), type, status, message: message?.slice(0, 4096), param };
}

export function isUpstreamFailure(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.error || event.response?.error || envelopes.has(event.type) ||
      ['failed', 'incomplete'].includes(event.status) ||
      ['failed', 'incomplete'].includes(event.response?.status)) return true;
  const detail = upstreamDetail(event);
  const status = statusOf(detail.code);
  return (detail.code !== undefined && ![0, '0', 'success', 'ok'].includes(detail.code) &&
      !(status >= 200 && status < 300)) ||
    (typeof detail.type === 'string' && detail.type.endsWith('_error'));
}

export function upstreamDiagnostics(error) {
  return error && typeof error === 'object' ? diagnostics.get(error) : undefined;
}

export function copyUpstreamDiagnostics(source, target) {
  const detail = upstreamDiagnostics(source);
  if (detail && target && typeof target === 'object') diagnostics.set(target, detail);
  return target;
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

export function upstreamError(httpStatus, body, { secret, operation, stream = false, log = false } = {}) {
  const detail = upstreamDetail(body);
  const codes = [canonical(detail.code), canonical(detail.type)];
  const has = values => codes.some(code => values.has(code));
  const status = statusOf(httpStatus);
  const semanticStatus = status >= 400 ? status : detail.status || (stream ? 400 : status);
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
  } else if (semanticStatus === 401) {
    error = fail('authentication', '认证失败，请检查密钥。');
  } else if (semanticStatus === 403) {
    error = codes.includes('client_not_allowed')
      ? fail('client_restricted', '提供商仅允许指定客户端，当前请求的客户端类型未被接受，请检查渠道的客户端限制。')
      : fail('permission', '提供商拒绝访问，请检查模型和接口权限。');
  } else if (has(sessionCodes)) {
    error = fail('session_limit', '当前会话已达到提供商的回复次数上限，请压缩上下文后继续，或新建对话。',
      { sessionTurnLimitExceeded: true });
  } else if (has(contextCodes) || ([400, 413, 422].includes(semanticStatus) &&
      /maximum context length|context window.*(?:exceed|full)|exceed.*context.*(?:length|window)|prompt (?:is )?too long/i.test(detail.message || ''))) {
    error = fail('context_full', '对话上下文已满，正在准备压缩后继续。', { contextWindowExceeded: true });
  } else if (has(quotaCodes)) {
    error = fail('quota_exceeded', '提供商可用额度不足，请检查余额或用量上限后继续。',
      { retryable: false, quotaExceeded: true });
  } else if (has(rateCodes) || semanticStatus === 429) {
    error = fail('rate_limited', '提供商暂时限流，已保留收到的内容，请稍后继续。',
      { retryable: true, rateLimited: true });
  } else if (semanticStatus === 402) {
    error = fail('balance', '账户余额不足，请检查提供商的计费设置。');
  } else if (semanticStatus === 404) {
    error = fail('model_unavailable', '接口或模型不存在，请核对地址、协议与模型。');
  } else if (codes.some(code => /^(?:server_error|overloaded|overloaded_error|temporarily_unavailable)$/.test(code))) {
    error = fail('provider_unavailable', '提供商暂时不可用，请稍后重试。', { retryable: true });
  } else if ([400, 422].includes(semanticStatus)) {
    error = fail('protocol', '请求格式不受支持，请检查模型和接口协议。', { rejectedOption: rejectedOption(detail) });
  } else {
    error = fail('provider_unavailable', '提供商暂时不可用，请稍后重试。',
      { retryable: [408, 425, 500, 502, 503, 504].includes(semanticStatus) });
  }
  const safe = { ...(status !== undefined ? { httpStatus: status } : {}), category };
  if (detail.status !== undefined) safe.upstreamStatus = detail.status;
  const code = identifier(detail.code, secret), type = identifier(detail.type, secret);
  if (code !== undefined) safe.upstreamCode = code;
  if (type !== undefined) safe.upstreamType = type;
  if (operations.has(operation)) safe.operation = operation;
  diagnostics.set(error, Object.freeze(safe));
  if (log) console.warn('提供商请求失败', JSON.stringify(safe));
  return error;
}
