import { Readable } from 'node:stream';
import { isModelProgress } from './model-stream.mjs';

// Some gateways return HTTP 200 and then an SSE overload/rate-limit error.
// Keep only their empty prelude private until actual generation begins. After
// that boundary the stream belongs to the CLI and is never replayed here.
export async function primeModelStream(upstream, failure) {
  const iterator = upstream[Symbol.asyncIterator]();
  const buffered = [];
  let pending = '', data = [], bytes = 0;
  const decoder = new TextDecoder();
  function accept(event) {
    if (event?.error || ['error', 'response.failed', 'response.incomplete'].includes(event?.type)) throw failure(event);
    return isModelProgress(event) || event?.choices?.some(choice => choice.message?.content);
  }
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      buffered.push(next.value);
      bytes += Buffer.byteLength(next.value);
      pending += typeof next.value === 'string' ? next.value : decoder.decode(next.value, { stream: true });
      if (pending.trimStart().startsWith('{')) {
        let value;
        try { value = JSON.parse(pending); } catch { /* A fragmented JSON completion. */ }
        if (value && accept(value)) return replay();
      }
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        if (!line && data.length) {
          const raw = data.join('\n'); data = [];
          if (raw === '[DONE]') return replay();
          let event;
          try { event = JSON.parse(raw); } catch { return replay(); }
          if (accept(event)) return replay();
        }
      }
      if (bytes > 128 * 1024) throw new Error('模型服务未返回有效进度，请稍后重试。');
    }
    // Some gateways omit the last SSE delimiter. Preserve a complete terminal
    // event at EOF, including failures that must retain their safe category.
    // A partial generation or metadata-only response still has no completion.
    if (pending.startsWith('data:')) data.push(pending.slice(5).replace(/^ /, '').replace(/\r$/, ''));
    if (data.length) {
      const raw = data.join('\n');
      if (raw === '[DONE]') return replay();
      let event;
      try { event = JSON.parse(raw); } catch { /* A truncated final event is retryable before exposure. */ }
      if (event?.error || ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event?.type) ||
          event?.choices?.some(choice => choice.finish_reason)) {
        if (accept(event)) return replay();
      }
    }
    throw Object.assign(new Error('模型连接在回复开始前中断，请稍后重试。'), { retryable: true });
  } catch (error) {
    upstream.destroy();
    await iterator.return?.().catch(() => {});
    if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) {
      throw Object.assign(new Error('模型连接在回复开始前中断，请稍后重试。'), { retryable: true });
    }
    throw error;
  }
  function replay() {
    const source = Readable.from((async function* () {
      try {
        yield* buffered;
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          yield next.value;
        }
      } finally {
        upstream.destroy();
        await iterator.return?.().catch(() => {});
      }
    })(), { objectMode: false });
    source.statusCode = upstream.statusCode;
    source.headers = upstream.headers;
    // Cancel immediately: Readable.from otherwise waits for the generator's
    // pending next() before emitting close, which itself waits on upstream.
    const destroy = source._destroy;
    source._destroy = function (error, callback) {
      upstream.destroy();
      destroy.call(this, error, callback);
    };
    return source;
  }
}
