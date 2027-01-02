// Restricted containers can still use the provider relay without starting a
// process. This path intentionally has no filesystem or execution capabilities.
import { retryPolicy, upstreamRetryStatus } from './upstream-retry.mjs';

const failureMessage = '纯对话回复失败，请检查提供商配置或稍后重试。';
const invalidOutput = () => new Error('纯对话兼容模式只接受文本回复。');
const textInstructions = '当前为纯对话兼容模式。你只能根据用户消息和提供的文字历史回答。没有工具、文件访问、命令执行或子智能体能力。不要声称已经读取文件、执行命令、修改项目或完成其他外部操作；需要这些能力时说明限制，并给出可供用户手动执行的建议。';

function openTextRelay(provider, signal, instructions) {
  return new Promise((resolve, reject) => {
    let settled = false;
    function abort() {
      if (settled) return;
      settled = true;
      reject(new DOMException('已停止生成。', 'AbortError'));
    }
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => provider.openTextRelay(signal, instructions)).then(relay => {
      signal.removeEventListener('abort', abort);
      if (settled) { relay.close(); return; }
      settled = true;
      resolve(relay);
    }, error => {
      signal.removeEventListener('abort', abort);
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function historyInput(messages) {
  const selected = [];
  let remaining = 48_000;
  for (const message of (Array.isArray(messages) ? messages : []).slice().reverse()) {
    if (selected.length >= 24 || !remaining) break;
    if (!['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string' || !message.text) continue;
    const text = message.text.slice(-remaining);
    remaining -= text.length;
    selected.push({ role: message.role, content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text }] });
  }
  return selected.reverse();
}

export async function runTextTurn({
  provider, prompt = '', messages = [], images = [], instructions = '', effort, onEvent = () => {}, signal,
}) {
  if (signal?.aborted) throw new DOMException('已停止生成。', 'AbortError');
  if (images.length) throw new Error('纯对话兼容模式暂不支持图片，请发送文字。');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请输入消息。');
  if (!provider?.openTextRelay) throw new Error('请先配置提供商。');
  // Give the relay its complete retry budget before the ordinary reply allowance.
  const timeout = AbortSignal.timeout(retryPolicy.budgetMs + 90_000);
  const stop = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
  const effectiveInstructions = [textInstructions, instructions].filter(Boolean).join('\n\n');
  let relay;
  const progress = () => onEvent({ type: 'pulse', source: 'model' });
  const retry = event => onEvent({ type: 'status', text: upstreamRetryStatus(event.detail) });
  try {
    relay = await openTextRelay(provider, stop, effectiveInstructions);
    relay.retryEvents?.addEventListener('retry', retry);
    relay.progressEvents?.addEventListener('progress', progress);
    const input = historyInput(messages);
    input.push({ role: 'user', content: [{ type: 'input_text', text: prompt }] });
    const response = await fetch(relay.url.replace(/\/$/, '') + '/responses', {
      method: 'POST', signal: stop,
      headers: { authorization: 'Bearer ' + relay.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: provider.model, input, instructions: effectiveInstructions,
        tools: [], tool_choice: 'none', stream: true, store: false,
        ...(effort ? { reasoning: { effort } } : {}) }),
    });
    if (!response.ok || !response.body) throw new Error(failureMessage);
    const parts = new Map();
    const indices = new Map();
    let visible = '';
    let terminal = false;
    let size = 0;
    function partFor(event, item) {
      const index = event.output_index ?? 0;
      const id = item?.id || event.item_id;
      let key = indices.get(index) || id || 'output-' + index;
      if (!parts.has(key)) parts.set(key, { text: '', complete: false });
      indices.set(index, key);
      return parts.get(key);
    }
    function publish() {
      const text = [...parts.values()].map(part => part.text).filter(Boolean).join('\n\n');
      if (text === visible) return;
      const replace = !text.startsWith(visible);
      onEvent({ type: 'delta', text: replace ? text : text.slice(visible.length), replace });
      visible = text;
    }
    function acceptItem(event, item, complete) {
      if (!item || !['message', 'reasoning'].includes(item.type)) throw invalidOutput();
      if (item.type === 'reasoning') return;
      if (item.role && item.role !== 'assistant') throw invalidOutput();
      if (item.content && (!Array.isArray(item.content) || item.content.some(content => content.type !== 'output_text' || typeof content.text !== 'string'))) {
        throw invalidOutput();
      }
      const part = partFor(event, item);
      if (part.complete) return;
      if (item.content?.length) part.text = item.content.map(content => content.text).join('');
      part.complete = complete;
      publish();
    }
    function eventData(data) {
      if (!data || data === '[DONE]') { if (data) terminal = true; return; }
      let event;
      try { event = JSON.parse(data); } catch { throw new Error(failureMessage); }
      if (!event || typeof event !== 'object') throw new Error(failureMessage);
      if (event.type === 'error' || ['response.failed', 'response.incomplete'].includes(event.type)) throw new Error(failureMessage);
      if (/function_call|tool_call|computer_call|file_search_call|web_search_call|code_interpreter_call|image_generation_call/.test(event.type || '')) throw invalidOutput();
      if (event.item) acceptItem(event, event.item, event.type === 'response.output_item.done');
      if (event.type === 'response.output_text.delta') {
        if (typeof event.delta !== 'string') throw invalidOutput();
        const part = partFor(event);
        if (!part.complete) { part.text += event.delta; publish(); }
      }
      if (event.type === 'response.output_text.done') {
        if (typeof event.text !== 'string') throw invalidOutput();
        const part = partFor(event);
        if (!part.complete) { part.text = event.text; publish(); }
      }
      if (event.type === 'response.completed') {
        if (event.response?.status && event.response.status !== 'completed') throw new Error(failureMessage);
        if (event.response?.output && !Array.isArray(event.response.output)) throw invalidOutput();
        for (const [output_index, item] of (event.response?.output || []).entries()) {
          acceptItem({ output_index }, item, true);
        }
        terminal = true;
      }
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let data = [];
    function line(value) {
      if (!value) { if (data.length) eventData(data.join('\n')); data = []; }
      else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
    }
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 4 * 1024 * 1024) throw new Error('纯对话回复过长，请缩短请求。');
        buffer += decoder.decode(chunk.value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          line(buffer.slice(0, end).replace(/\r$/, ''));
          buffer = buffer.slice(end + 1);
          if (terminal) break;
        }
        if (terminal) break;
      }
      if (!terminal) {
        buffer += decoder.decode();
        if (buffer) line(buffer.replace(/\r$/, ''));
        line('');
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!terminal || !visible.trim()) throw new Error(failureMessage);
  } catch (error) {
    if (signal?.aborted) throw new DOMException('已停止生成。', 'AbortError');
    if (relay?.terminalError) throw relay.terminalError;
    if (timeout.aborted) throw new Error('模型回复超时，请稍后重试。');
    if (relay?.error) throw relay.error;
    if ([failureMessage, '纯对话兼容模式只接受文本回复。', '纯对话回复过长，请缩短请求。'].includes(error.message)) throw error;
    throw new Error(failureMessage);
  } finally {
    relay?.retryEvents?.removeEventListener('retry', retry);
    relay?.progressEvents?.removeEventListener('progress', progress);
    relay?.close();
  }
}
