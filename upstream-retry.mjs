import { setTimeout as delay } from 'node:timers/promises';

export const retryPolicy = Object.freeze({ attempts: 3, budgetMs: 60_000, maxDelayMs: 8_000,
  rateLimitAttempts: 5, rateLimitDelayMs: 2_000, maxRateLimitDelayMs: 60_000 });

// Retry a single upstream request before its response is exposed. A successful
// stream is never replayed here, and no workspace turn or tool is repeated.
export async function withUpstreamRetry(request, { signal, onRetry,
  attempts = retryPolicy.attempts, budgetMs = retryPolicy.budgetMs,
  rateLimitAttempts = retryPolicy.rateLimitAttempts,
  state = { retries: 0 },
  now = Date.now, sleep = (ms, stop) => delay(ms, undefined, { signal: stop }),
  deadline: requestDeadline, timeoutError = exhausted,
} = {}) {
  const deadline = requestDeadline ?? now() + budgetMs;
  for (;;) {
    signal?.throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) throw timeoutError();
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(timeoutError()), remaining);
    const stop = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
    try {
      return await request(stop);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (limit.signal.aborted) throw limit.signal.reason;
      if (!error.retryable) throw error;
      const count = state.retries + 1;
      const rateLimited = error.rateLimited === true;
      const maxAttempts = rateLimited ? Math.max(attempts, rateLimitAttempts) : attempts;
      const backoff = rateLimited ? retryPolicy.rateLimitDelayMs * 2 ** Math.min(count - 1, 5) : count * 1000;
      const pause = Math.max(backoff, error.retryAfterMs || 0);
      const maxDelay = rateLimited ? retryPolicy.maxRateLimitDelayMs : retryPolicy.maxDelayMs;
      if (count >= maxAttempts || pause > maxDelay || now() + pause >= deadline) {
        error.upstreamRetryExhausted = true;
        throw error;
      }
      state.retries++;
      onRetry?.({ attempt: state.retries + 1, maxAttempts, delayMs: pause,
        ...(rateLimited ? { kind: 'rate_limit' } : {}) });
      try { await sleep(pause, stop); }
      catch (waitError) {
        if (signal?.aborted) throw signal.reason;
        if (limit.signal.aborted) throw limit.signal.reason;
        throw waitError;
      }
    } finally { clearTimeout(timer); }
  }
}

// Only fixed text and bounded numbers reach status messages. Provider error
// bodies are never used to explain a cooldown to the user.
export function upstreamRetryStatus(detail = {}) {
  detail ||= {};
  const maxAttempts = Number.isSafeInteger(detail.maxAttempts) && detail.maxAttempts >= 2 && detail.maxAttempts <= 10
    ? detail.maxAttempts : retryPolicy.attempts;
  const attempt = Number.isSafeInteger(detail.attempt) && detail.attempt >= 2 && detail.attempt <= maxAttempts
    ? detail.attempt : 2;
  if (detail.kind === 'rate_limit') {
    const seconds = Number.isFinite(detail.delayMs) && detail.delayMs >= 0
      ? Math.ceil(Math.min(detail.delayMs, retryPolicy.maxRateLimitDelayMs) / 1000) : 2;
    return '提供商暂时限流，等待' + seconds + '秒后重试（第' + attempt + '/' + maxAttempts + '次）';
  }
  const numbers = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  return '上游暂时不可用，正在进行第' + numbers[attempt] + '次尝试，共' + numbers[maxAttempts] + '次';
}

function exhausted() {
  const error = new Error('上游重试已达到等待上限，请稍后重试。');
  error.upstreamRetryExhausted = true;
  return error;
}

export function retryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 128) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
