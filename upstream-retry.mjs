import { setTimeout as delay } from 'node:timers/promises';

export const retryPolicy = Object.freeze({ attempts: 3, budgetMs: 60_000, maxDelayMs: 8_000 });

// Retry a single upstream request before its response is exposed. A successful
// stream is never replayed here, and no workspace turn or tool is repeated.
export async function withUpstreamRetry(request, { signal, onRetry,
  attempts = retryPolicy.attempts, budgetMs = retryPolicy.budgetMs,
  state = { retries: 0 },
  now = Date.now, sleep = (ms, stop) => delay(ms, undefined, { signal: stop }),
  deadline: requestDeadline, timeoutError = exhausted,
} = {}) {
  const deadline = requestDeadline ?? now() + budgetMs;
  for (let attempt = 1; attempt <= attempts; attempt++) {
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
      const pause = Math.max(count * 1000, error.retryAfterMs || 0);
      if (count >= attempts || pause > retryPolicy.maxDelayMs || now() + pause >= deadline) {
        error.upstreamRetryExhausted = true;
        throw error;
      }
      state.retries++;
      onRetry?.({ attempt: state.retries + 1, maxAttempts: attempts, delayMs: pause });
      await sleep(pause, signal);
    } finally { clearTimeout(timer); }
  }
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
