import { createClarificationCall, findUserInputTool, isUserInputCall } from './clarification.mjs';
import { choiceIdleMs, isModelProgress, ModelStreamError, parseModelEvent } from './model-stream.mjs';
import { isUpstreamFailure } from './upstream-errors.mjs';

const publicItem = item => ['message', 'reasoning'].includes(item?.type);
const outputText = item => item?.type === 'message' && item.role === 'assistant' &&
  Array.isArray(item.content) && item.content.some(part => part?.type === 'output_text')
  ? item.content.filter(part => part?.type === 'output_text').map(part => part.text || '').join('\n') : null;

// A plain-text choice can precede executable calls in the same model response.
// Keep text streaming, but do not expose any executable item until the complete
// response has established whether the user needs to choose first.
export async function* guardClarificationStream(source, body, { cancel, onRecovered, idleMs = choiceIdleMs } = {}) {
  if (!findUserInputTool(body)) { yield* source; return; }
  const items = new Map();
  const finished = new Set();
  const publicFinished = new Set();
  const itemKeys = new Map();
  const indexes = new Map();
  const buffered = [];
  const text = new Map();
  const fragments = new Map();
  const toolArguments = new Map();
  const decoder = new TextDecoder();
  let nextIndex = 0;
  let sequence = 0;
  let pending = '';
  let ended = false;
  let responseInfo;
  let idleTimer;
  let idleChoice;
  const idleError = new Error('Clarification stream stopped without a terminal event');

  function keyOf(event) {
    const id = event.item?.id || event.item_id;
    if (itemKeys.has(id)) return itemKeys.get(id);
    if (Number.isSafeInteger(event.output_index) && event.output_index >= 0) return event.output_index;
    return id;
  }
  function recordItem(key, item, terminal) {
    if (item.id) itemKeys.set(item.id, key);
    if (publicItem(item)) {
      items.set(key, item);
      const complete = outputText(item);
      if (terminal) {
        publicFinished.add(key);
        if (complete?.trim()) text.set(key, complete);
      }
      return;
    }
    const previous = items.get(key);
    const merged = { ...previous, ...item };
    if (terminal) {
      if (['function_call', 'custom_tool_call'].includes(item.type)) {
        // A response snapshot cannot make a previously unsuccessful terminal
        // call executable, even when the snapshot omits or contradicts status.
        merged.status = finished.has(key) && previous?.status !== 'completed'
          ? previous?.status : item.status ?? 'completed';
      }
      finished.add(key);
      for (const field of ['arguments', 'input']) {
        if (typeof item[field] !== 'string' || !item[field]) continue;
        let value = toolArguments.get(key);
        if (!value) toolArguments.set(key, value = {});
        value[field] = item[field];
      }
    }
    items.set(key, merged);
  }
  function remember(event) {
    const key = keyOf(event);
    if (key === undefined) return key;
    if (finished.has(key)) return key;
    if (event.item_id) itemKeys.set(event.item_id, key);
    if (event.item) recordItem(key, event.item, event.type === 'response.output_item.done');
    const argumentField = /^response\.function_call_arguments\./.test(event.type) ? 'arguments' :
      /^response\.custom_tool_call_input\./.test(event.type) ? 'input' : null;
    if (argumentField) {
      let value = toolArguments.get(key);
      if (!value) toolArguments.set(key, value = {});
      if (event.type.endsWith('.delta') && typeof event.delta === 'string') value[argumentField] =
        (value[argumentField] || '') + event.delta;
      if (event.type.endsWith('.done') && typeof event[argumentField] === 'string' && event[argumentField]) {
        value[argumentField] = event[argumentField];
      }
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      let parts = fragments.get(key);
      if (!parts) fragments.set(key, parts = new Map());
      const part = event.content_index ?? 0;
      parts.set(part, (parts.get(part) || '') + event.delta);
    }
    const doneText = event.type === 'response.output_text.done' ? event.text :
      event.type === 'response.content_part.done' && event.part?.type === 'output_text' ? event.part.text : null;
    if (typeof doneText === 'string' && doneText.trim()) {
      let parts = fragments.get(key);
      if (!parts) fragments.set(key, parts = new Map());
      parts.set(event.content_index ?? 0, doneText);
    }
    return key;
  }
  function indexFor(key) {
    if (!indexes.has(key)) indexes.set(key, nextIndex++);
    return indexes.get(key);
  }
  function emit(event, key = keyOf(event)) {
    const result = { ...event, sequence_number: sequence++ };
    if (key !== undefined && (result.item || result.item_id ||
        (Number.isSafeInteger(result.output_index) && result.output_index >= 0))) result.output_index = indexFor(key);
    return 'event: ' + result.type + '\ndata: ' + JSON.stringify(result) + '\n\n';
  }
  function executable(event, key) {
    if (event.item) return !publicItem(event.item);
    if (items.has(key)) return !publicItem(items.get(key));
    return /^response\.(?:function_call_arguments|custom_tool_call_input|.*_call)[.]/.test(event.type || '');
  }
  function finalItems(event) {
    if (Array.isArray(event.response?.output)) {
      for (const [originalIndex, item] of event.response.output.entries()) {
        const key = itemKeys.get(item.id) ?? originalIndex;
        recordItem(key, item, true);
      }
    }
    for (const [key, item] of items) {
      const values = toolArguments.get(key);
      if (!values) continue;
      const complete = { ...item };
      for (const field of ['arguments', 'input']) {
        if (typeof values[field] === 'string' && values[field]) complete[field] = values[field];
      }
      items.set(key, complete);
    }
    return [...items.entries()];
  }
  function assistantText() {
    return [...new Set([...items.keys(), ...fragments.keys(), ...text.keys()])].flatMap(key => {
      const item = items.get(key);
      if (item && !(item.type === 'message' && item.role === 'assistant')) return [];
      const value = text.get(key) ?? [...(fragments.get(key) || new Map()).entries()]
        .sort((a, b) => a[0] - b[0]).map(([, part]) => part).join('\n');
      return value.trim() ? [value] : [];
    });
  }
  function trailingChoice() {
    return createClarificationCall(body, assistantText().join('\n\n'), { trailing: true });
  }
  function restartIdleTimer() {
    clearTimeout(idleTimer);
    if (!cancel || (!fragments.size && !text.size)) return;
    idleTimer = setTimeout(() => {
      if (ended) return;
      idleChoice = trailingChoice();
      if (idleChoice) cancel(idleError);
    }, idleMs);
    idleTimer.unref?.();
  }
  function* recover(synthetic, reason) {
    // A nonstandard terminal marker never confirms executable calls. Only
    // dispatch the locally generated choice, keeping already streamed text.
    for (const [key, item] of items) {
      if (item?.type !== 'message' || item.role !== 'assistant' || publicFinished.has(key)) continue;
      const parts = fragments.get(key);
      if (!parts?.size) continue;
      const completed = { ...item, status: 'completed', content: [...parts.entries()]
        .sort(([a], [b]) => a - b).map(([, value]) => ({ type: 'output_text', text: value, annotations: [] })) };
      recordItem(key, completed, true);
      yield emit({ type: 'response.output_item.done', output_index: 0, item: completed }, key);
    }
    const response = { ...responseInfo, id: responseInfo?.id || synthetic.id.replace(/^fc_/, 'resp_'),
      status: 'completed', output: [] };
    onRecovered?.({ reason });
    yield* complete({ type: 'response.completed', response }, synthetic);
  }
  function* complete(event, recoveredChoice) {
    const entries = finalItems(event);
    const native = recoveredChoice ? [] : entries.filter(([, item]) => isUserInputCall(item));
    const synthetic = recoveredChoice || (native.length ? null : createClarificationCall(body, assistantText().join('\n\n')));
    const asking = native.length > 0 || synthetic;
    const allowed = new Set(entries.filter(([, item]) => !asking || publicItem(item) ||
      (!recoveredChoice && isUserInputCall(item))).map(([key]) => key));
    // Validate the entire batch before releasing even the first command.
    for (const [key, item] of entries) {
      if (allowed.has(key) && ['function_call', 'custom_tool_call'].includes(item.type) &&
          (!finished.has(key) || item.status !== 'completed')) {
        throw new ModelStreamError('模型返回了未完成的工具调用，请检查接口协议。');
      }
    }
    const started = new Set();
    const released = new Set();
    function* start(key, item) {
      if (started.has(key)) return;
      started.add(key);
      yield emit({ type: 'response.output_item.added', output_index: 0,
        item: { ...item, status: 'in_progress', ...(item.type === 'function_call' ? { arguments: '' } :
          item.type === 'custom_tool_call' ? { input: '' } : {}) } }, key);
    }
    for (const entry of buffered) {
      if (!allowed.has(entry.key) || released.has(entry.key)) continue;
      const item = items.get(entry.key);
      if (entry.event.type === 'response.output_item.added') {
        if (started.has(entry.key)) continue;
        started.add(entry.key);
      } else yield* start(entry.key, item);
      let value = entry.event;
      if (value.type === 'response.output_item.done') value = { ...value, item };
      else if (value.type === 'response.function_call_arguments.done') value = { ...value, arguments: item.arguments };
      else if (value.type === 'response.custom_tool_call_input.done') value = { ...value, input: item.input };
      yield emit(value, entry.key);
      if (entry.event.type === 'response.output_item.done') released.add(entry.key);
    }
    for (const [key, item] of entries) {
      if (!allowed.has(key)) continue;
      indexFor(key);
      // Compatible gateways may include a finished call only in the final
      // output array. Give the CLI the same item lifecycle in that case.
      if (!publicItem(item) && !released.has(key)) {
        yield* start(key, item);
        yield emit({ type: 'response.output_item.done', output_index: 0, item }, key);
      }
    }
    if (synthetic) {
      const key = 'clarification:' + synthetic.id;
      items.set(key, synthetic);
      allowed.add(key);
      indexFor(key);
      yield emit({ type: 'response.output_item.added', output_index: 0,
        item: { ...synthetic, status: 'in_progress', arguments: '' } }, key);
      yield emit({ type: 'response.output_item.done', output_index: 0, item: synthetic }, key);
    }
    const output = [...items.entries()].filter(([key]) => allowed.has(key))
      .sort(([a], [b]) => indexFor(a) - indexFor(b)).map(([, item]) => item);
    yield emit({ ...event, response: { ...event.response, output } });
  }
  function* frame(raw) {
    const lines = raw.split('\n').map(line => line.replace(/\r$/, ''));
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) { yield raw + '\n\n'; return; }
    if (data === '[DONE]') {
      ended = true;
      clearTimeout(idleTimer);
      const synthetic = trailingChoice();
      if (synthetic) yield* recover(synthetic, 'done');
      else yield 'data: [DONE]\n\n';
      return;
    }
    let event;
    try { event = parseModelEvent(data, lines.find(line => line.startsWith('event:'))?.slice(6).trim()); }
    catch { throw new ModelStreamError('模型服务返回了无效的流式数据，请检查接口协议。'); }
    const key = remember(event);
    if (event.response?.id) {
      const { id, model, created_at, object, usage } = event.response;
      responseInfo = { ...responseInfo, id, ...(model ? { model } : {}), ...(created_at ? { created_at } : {}),
        ...(object ? { object } : {}), ...(usage ? { usage } : {}) };
    }
    if (event.type === 'response.completed' && !isUpstreamFailure(event) &&
        (event.response?.status == null || event.response.status === 'completed')) {
      ended = true;
      clearTimeout(idleTimer);
      yield* complete(event);
      return;
    }
    if (isModelProgress(event)) restartIdleTimer();
    if (['response.failed', 'response.incomplete', 'error'].includes(event.type) || isUpstreamFailure(event)) {
      if (Array.isArray(event.response?.output)) event = { ...event, response: {
        ...event.response, output: event.response.output.filter(publicItem),
      } };
      ended = true;
      clearTimeout(idleTimer);
      yield emit(event);
      return;
    }
    if (executable(event, key)) { buffered.push({ key, event }); return; }
    // The prelude must not expose an executable item carried by a gateway's
    // full response snapshot before its successful terminal event.
    if (Array.isArray(event.response?.output)) event = { ...event, response: {
      ...event.response, output: event.response.output.filter(publicItem),
    } };
    yield emit(event, key);
  }

  try {
    for await (const chunk of source) {
      pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let end;
      while ((end = pending.search(/\r?\n\r?\n/)) >= 0) {
        const match = pending.slice(end).match(/^\r?\n\r?\n/)[0];
        const raw = pending.slice(0, end);
        pending = pending.slice(end + match.length);
        yield* frame(raw);
        if (ended) return;
      }
    }
    pending += decoder.decode();
    if (pending.trim()) yield* frame(pending);
  } catch (error) {
    if (idleChoice && !ended && (error === idleError || error?.cause === idleError)) {
      ended = true;
      yield* recover(idleChoice, 'idle');
      return;
    }
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }
}
