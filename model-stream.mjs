import { isUpstreamFailure } from './upstream-errors.mjs';

// A gateway can keep sending SSE comments after generation has stopped. Socket
// timeouts alone cannot detect that case. This limit applies to one model HTTP
// request, never to a tool or a whole workspace task.
export class ModelStreamError extends Error {}

export function isModelProgress(event) {
  if (typeof event?.type === 'string' && event.type.endsWith('.delta') && !event.delta) return false;
  return /^response\.(?:output_|content_part\.|function_call_arguments\.|custom_tool_call_input\.|reasoning|refusal\.|completed$)/.test(event?.type) ||
    (Array.isArray(event?.choices) && event.choices.some(choice =>
      choice.finish_reason || choice.delta?.content || choice.delta?.reasoning_content ||
      choice.delta?.reasoning || choice.delta?.tool_calls?.length));
}

export async function* modelLines(stream, { idleMs = 300_000, maxBytes = 16 * 1024 * 1024, onProgress } = {}) {
  let timer;
  let size = 0;
  let pending = '';
  let data = [];
  function progress() {
    clearTimeout(timer);
    timer = setTimeout(() => stream.destroy(new ModelStreamError('模型长时间未返回有效进度，请稍后重试。')), idleMs);
    timer.unref?.();
  }
  function line(value) {
    // Transport keepalives are not evidence of model progress. Reasoning events
    // count as progress here, but their content is never published by this code.
    if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
    if (value || !data.length) return value;
    const payload = data.join('\n');
    data = [];
    if (payload && payload !== '[DONE]') {
      try {
        const event = JSON.parse(payload);
        // Report only a content-free signal. Hidden reasoning is meaningful
        // progress even when the CLI has no public notification to forward.
        if (isModelProgress(event)) {
          progress();
          onProgress?.();
        }
      } catch { /* The protocol reader reports invalid payloads. */ }
    }
    return value;
  }
  stream.setEncoding('utf8');
  progress();
  try {
    for await (const chunk of stream) {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) throw new ModelStreamError('模型回复过长，请缩短请求。');
      const pieces = (pending + chunk).split('\n');
      pending = pieces.pop();
      for (const piece of pieces) yield line(piece.replace(/\r$/, ''));
    }
    if (pending) yield line(pending.replace(/\r$/, ''));
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
}

// End at the protocol's terminal event. Several compatible gateways leave the
// HTTP connection open after response.completed, so waiting for EOF can hang.
export async function* responseStream(stream, options) {
  let data = [];
  function eventOf(value, ended = false) {
    try { return JSON.parse(value); }
    catch {
      if (ended) throw interruptedResponse();
      throw new ModelStreamError('模型服务返回了无效的流式数据，请检查接口协议。');
    }
  }
  function completed(event) {
    if (isUpstreamFailure(event)) { options?.onFailure?.(event); return true; }
    if (event?.type === 'response.completed') options?.onCompleted?.();
    return ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event?.type);
  }
  for await (const line of modelLines(stream, options)) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    if (line || !data.length) { yield line + '\n'; continue; }
    const value = data.join('\n');
    data = [];
    if (value === '[DONE]') { yield line + '\n'; return; }
    // Notify before publishing the final event delimiter. The CLI cannot report
    // this response's usage until it has consumed that complete SSE event.
    const terminal = completed(eventOf(value));
    yield line + '\n';
    if (terminal) return;
  }
  // Compatible gateways sometimes omit only the last empty delimiter. Accept
  // their complete terminal event, but never mistake an EOF after partial text
  // or tool arguments for a successful model response.
  if (data.length) {
    const value = data.join('\n');
    if (value === '[DONE]' || completed(eventOf(value, true))) {
      yield '\n';
      return;
    }
  }
  throw interruptedResponse();
}

function interruptedResponse() {
  return Object.assign(new ModelStreamError('模型连接中断，请稍后重试。'), { streamInterrupted: true });
}
