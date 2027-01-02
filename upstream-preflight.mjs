import { Readable } from 'node:stream';
import { parseModelEvent } from './model-stream.mjs';
import { isUpstreamFailure } from './upstream-errors.mjs';

const some = (values, predicate) => Array.isArray(values) && values.some(predicate);

function contentGenerated(part) {
  return Boolean(part?.text || part?.refusal || part?.delta);
}

function itemGenerated(item) {
  if (!item) return false;
  if (item.type === 'message' || item.type === 'reasoning') {
    return Boolean(item.encrypted_content || some(item.content, contentGenerated) || some(item.summary, contentGenerated));
  }
  // An executable item can affect the workspace even before its arguments are
  // complete. Treat its first frame as a barrier.
  return typeof item.type === 'string';
}

function outputGenerated(event) {
  return Boolean(some(event?.response?.output ?? event?.output, itemGenerated) || itemGenerated(event?.item) ||
    contentGenerated(event?.part) ||
    (/^response\.(?:output_text|refusal|reasoning|plan)/.test(event?.type) && contentGenerated(event)) ||
    /^response\.(?:function_call_arguments|custom_tool_call_input)\./.test(event?.type) ||
    some(event?.choices, choice => {
      const item = choice?.delta || choice?.message;
      return contentGenerated(item) || item?.content || item?.reasoning_content || item?.reasoning || item?.tool_calls?.length;
    }));
}

function completed(event) {
  return event?.type === 'response.completed' || event?.status === 'completed' ||
    some(event?.choices, choice => choice?.finish_reason);
}

// Some gateways return HTTP 200 and then an SSE overload/rate-limit error.
// Keep only their empty prelude private until actual generation begins. After
// that boundary the stream belongs to the CLI and is never replayed here.
export async function primeModelStream(upstream, failure) {
  const iterator = upstream[Symbol.asyncIterator]();
  const buffered = [];
  let pending = '', data = [], bytes = 0, name, json = false;
  const decoder = new TextDecoder();
  function accept(event) {
    if (outputGenerated(event)) return replay(true);
    if (isUpstreamFailure(event)) throw failure(event);
    if (completed(event)) return replay();
  }
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      buffered.push(next.value);
      bytes += Buffer.byteLength(next.value);
      pending += typeof next.value === 'string' ? next.value : decoder.decode(next.value, { stream: true });
      if (json || pending.trimStart().startsWith('{')) {
        json = true;
        let value;
        try { value = JSON.parse(pending); } catch { /* A fragmented JSON completion. */ }
        const source = accept(value);
        if (source) return source;
      } else {
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end).replace(/\r$/, '');
          pending = pending.slice(end + 1);
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          if (line.startsWith('event:')) name = line.slice(6).trim();
          if (!line && data.length) {
            const raw = data.join('\n'); data = [];
            if (raw === '[DONE]') return replay();
            let event;
            try { event = parseModelEvent(raw, name); } catch { return replay(); }
            const source = accept(event);
            if (source) return source;
          }
          if (!line) name = undefined;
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
      try { event = parseModelEvent(raw, name); } catch { /* A truncated final event is retryable before exposure. */ }
      if (isUpstreamFailure(event) || completed(event)) {
        const source = accept(event);
        if (source) return source;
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
  function replay(outputStarted = false) {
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
    source.outputStarted = outputStarted;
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
