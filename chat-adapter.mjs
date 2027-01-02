import { randomUUID } from 'node:crypto';
import { modelLines, parseModelEvent, failedModelEvent, isModelProgress, choiceIdleMs, ModelStreamError } from './model-stream.mjs';
import { isUpstreamFailure, ProviderError } from './upstream-errors.mjs';
import { createClarificationCall, findUserInputTool, isUserInputCall } from './clarification.mjs';

const invalid = () => new Error('模型服务返回了无法识别的对话内容。');
const outputPart = text => ({ type: 'output_text', annotations: [], text });

function parts(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const result = [];
  for (const part of content) {
    if (typeof part?.text === 'string') result.push({ type: 'text', text: part.text });
    if (part?.type === 'input_image' && typeof part.image_url === 'string') {
      result.push({ type: 'image_url', image_url: { url: part.image_url } });
    }
  }
  return result;
}

function textOf(content) {
  return content.filter(p => p.type === 'text').map(p => p.text).join('\n');
}

// Chat Completions has a single namespace and requires JSON arguments.
// Keep the original Codex name and input type so the reply can round-trip.
function toolName(tool) {
  return [tool.namespace, tool.name].filter(Boolean).join('__').replace(/[^\w-]/g, '_').slice(0, 64);
}

function decodeTools(body) {
  const tools = new Map();
  function add(list, namespace) {
    for (const spec of list || []) {
      if (spec.type === 'namespace') {
        add(spec.tools, spec.name);
        continue;
      }
      if (!['function', 'custom'].includes(spec.type) || !spec.name) continue;
      const tool = { ...spec, namespace: namespace || spec.namespace };
      tools.set(toolName(tool), tool);
    }
  }
  add(body.tools);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item.type === 'additional_tools') add(item.tools);
    }
  }
  return tools;
}

const rawInput = {
  type: 'object',
  properties: { input: { type: 'string', description: 'Verbatim tool input, including newlines.' } },
  required: ['input'], additionalProperties: false,
};

function chatMessages(body) {
  const messages = [];
  function push(role, content) {
    if (role === 'system' && messages.at(-1)?.role === role) messages.at(-1).content += '\n\n' + content;
    else messages.push({ role, content });
  }
  if (body.instructions) push('system', body.instructions);
  if (typeof body.input === 'string') {
    push('user', body.input);
    return messages;
  }
  // Match by call ID first. Completions requires every call to be answered
  // immediately, even when Codex recorded parallel results out of order.
  const outputs = new Map();
  for (const item of body.input || []) {
    if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      outputs.set(item.call_id, parts(item.output));
    }
  }
  for (const item of body.input || []) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const result = outputs.get(item.call_id);
      if (!result) continue;
      const args = item.type === 'custom_tool_call' ? JSON.stringify({ input: item.input }) : item.arguments;
      const call = { id: item.call_id, type: 'function', function: { name: toolName(item), arguments: args } };
      messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      messages.push({ role: 'tool', content: textOf(result), tool_call_id: item.call_id });
      const images = result.filter(p => p.type === 'image_url');
      if (images.length) push('user', images);
    } else if (item.type === 'agent_message') {
      const text = textOf(parts(item.content));
      if (text) push('user',text);
    } else if (item.type === 'message' || !item.type) {
      const role = item.role === 'developer' ? 'system' : item.role;
      if (!['assistant', 'user', 'system'].includes(role)) continue;
      const content = parts(item.content);
      const text = textOf(content);
      if (role === 'user' && content.some(p => p.type === 'image_url')) push(role, content);
      else if (text) push(role, text);
    }
  }
  return messages;
}

export function toChat(body, tools = decodeTools(body)) {
  const payload = { model: body.model, messages: chatMessages(body), stream: true };
  if (tools.size && body.tool_choice !== 'none') {
    payload.tools = Array.from(tools, ([name, tool]) => ({
      type: 'function',
      function: {
        name, description: tool.description,
        parameters: tool.type === 'custom' ? rawInput : tool.parameters || { type: 'object', properties: {} },
      },
    }));
    payload.tool_choice = body.tool_choice?.type === 'function'
      ? { type: 'function', function: { name: toolName(body.tool_choice) } }
      : body.tool_choice === 'required' ? 'required' : 'auto';
  }
  if (Number.isSafeInteger(body.max_output_tokens)) payload.max_tokens = body.max_output_tokens;
  if (body.reasoning?.effort) payload.reasoning_effort = body.reasoning.effort;
  if (body.service_tier === 'priority') payload.service_tier = 'priority';
  return payload;
}

const doneMarker = Symbol('Chat DONE');
const interrupted = () => Object.assign(new ModelStreamError('模型连接中断，请稍后重试。'), { streamInterrupted: true });

async function* chunks(upstream, options) {
  // Some compatible gateways return a single JSON completion despite stream=true.
  let raw = '';
  let data = [], name;
  let streaming = false;
  const decode = () => parseModelEvent(data.join('\n'), name);
  for await (const line of modelLines(upstream, options)) {
    if (line.startsWith('event:')) { name = line.slice(6).trim(); continue; }
    if (line.startsWith('data:')) {
      streaming = true;
      data.push(line.slice(5).replace(/^ /, ''));
    } else if (!streaming && (raw || line.trimStart().startsWith('{'))) {
      raw += line;
    }
    if (line) continue;
    if (data.length && data.join('\n').trim()) {
      if (data.join('\n') === '[DONE]') { yield doneMarker; return; }
      const chunk = decode();
      yield chunk;
      if (chunk?.choices?.[0]?.finish_reason || isUpstreamFailure(chunk)) return;
    }
    data = [];
    name = undefined;
  }
  if (data.join('\n') === '[DONE]') { yield doneMarker; return; }
  if (data.length) {
    const chunk = decode();
    yield chunk;
    if (chunk?.choices?.[0]?.finish_reason || isUpstreamFailure(chunk)) return;
  }
  // Do not execute a partially received tool call after an unexpected disconnect.
  if (streaming) throw interrupted();
  if (!streaming && raw) yield JSON.parse(raw);
}

function collectCalls(calls, deltas) {
  for (const [position, delta] of deltas.entries()) {
    const index = delta.index ?? position;
    if (!Number.isInteger(index) || index < 0 || index >= 128) throw invalid();
    const call = calls.get(index) || { name: '', args: '' };
    if (delta.id) call.id = delta.id;
    call.name += delta.function?.name || '';
    call.args += delta.function?.arguments || '';
    calls.set(index, call);
  }
}

function toolOutput(call, tools) {
  const tool = tools.get(call.name);
  if (!tool) throw invalid();
  const item = {
    id: 'fc_' + randomUUID(), call_id: call.id || 'call_' + randomUUID(),
    namespace: tool.namespace, name: tool.name, status: 'completed',
  };
  if (tool.type === 'custom') {
    const { input } = JSON.parse(call.args);
    if (typeof input !== 'string') throw invalid();
    return { ...item, type: 'custom_tool_call', input };
  }
  return { ...item, type: 'function_call', arguments: call.args || '{}' };
}

function usage(info) {
  const input = info?.prompt_tokens || 0;
  const output = info?.completion_tokens || 0;
  return {
    input_tokens: input, output_tokens: output, total_tokens: info?.total_tokens || input + output,
    input_tokens_details: { cached_tokens: info?.prompt_tokens_details?.cached_tokens || 0 },
    output_tokens_details: { reasoning_tokens: info?.completion_tokens_details?.reasoning_tokens || 0 },
  };
}

async function relay(upstream, res, model, tools, probe, options) {
  const response = {
    id: 'resp_' + randomUUID(), object: 'response', status: 'in_progress',
    created_at: Math.floor(Date.now() / 1000), model, output: [],
  };
  const msg = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'in_progress', content: [] };
  const textInfo = { item_id: msg.id, output_index: 0, content_index: 0 };
  let sequence = 0;
  function emit(type, payload) {
    if (res.destroyed || res.writableEnded) throw invalid();
    const data = { type, sequence_number: sequence++, ...payload };
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  emit('response.created', { response });
  const calls = new Map();
  const choiceBody = { tools: [...tools.values()], tool_choice: options.toolChoice };
  const canAsk = !probe && findUserInputTool(choiceBody);
  let text = '';
  let finish;
  let tokens;
  let choiceTimer, recoveredChoice;
  const choiceTimeout = new Error('Pending explicit clarification');
  const strictChoice = () => canAsk && createClarificationCall(choiceBody, text, { trailing: true });
  try {
    for await (const chunk of chunks(upstream, options)) {
      if (chunk === doneMarker) {
        recoveredChoice = strictChoice();
        if (!recoveredChoice) throw interrupted();
        break;
      }
      if (isUpstreamFailure(chunk)) {
        const error = options.onFailure?.(chunk);
        if (!error) throw invalid();
        const failed = failedModelEvent(error, response);
        emit(failed.type, { response: failed.response });
        return;
      }
      if (chunk.usage) tokens = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta || choice.message;
      if (choice.finish_reason) finish = choice.finish_reason;
      if (!delta) continue;
      const fragment = delta.content || delta.refusal;
      if (typeof fragment === 'string' && fragment) {
        if (!text) {
          emit('response.output_item.added', { item: msg, output_index: 0 });
          emit('response.content_part.added', { ...textInfo, part: outputPart('') });
        }
        text += fragment;
        emit('response.output_text.delta', { ...textInfo, delta: fragment });
      }
      if (!tools.size && delta.tool_calls?.length) {
        throw new ModelStreamError(probe ? '测试请求只接受文本回复。' : '当前请求只接受文本回复，模型返回了工具调用。');
      }
      collectCalls(calls, delta.tool_calls || []);
      if (canAsk && isModelProgress(chunk)) {
        clearTimeout(choiceTimer);
        if (!finish && text) {
          choiceTimer = setTimeout(() => {
            recoveredChoice = strictChoice();
            if (recoveredChoice) (upstream.cancelChoice || (error => upstream.destroy(error)))(choiceTimeout);
          }, options.choiceIdleMs ?? choiceIdleMs);
          choiceTimer.unref?.();
        }
      }
    }
  } catch (error) {
    if (!recoveredChoice || (error !== choiceTimeout && error.cause !== choiceTimeout)) throw error;
  } finally {
    clearTimeout(choiceTimer);
  }
  if (!text && !calls.size) throw invalid();
  if (text) {
    const part = outputPart(text);
    msg.status = 'completed';
    msg.content.push(part);
    emit('response.output_text.done', { ...textInfo, text });
    emit('response.content_part.done', { ...textInfo, part });
    emit('response.output_item.done', { item: msg, output_index: 0 });
    response.output.push(msg);
  }
  if (finish === 'length' || finish === 'content_filter') {
    response.status = 'incomplete';
    response.incomplete_details = { reason: finish === 'length' ? 'max_output_tokens' : finish };
    emit('response.incomplete', { response });
    return;
  }
  // Some gateways return an unfinished JSON message despite stream=true.
  // A parseable message alone does not confirm that its calls can run.
  if (!recoveredChoice && calls.size && !['tool_calls', 'stop', 'function_call'].includes(finish)) throw invalid();
  let items = recoveredChoice ? [recoveredChoice] : Array.from(calls.values(), call => toolOutput(call, tools));
  const questions = items.filter(isUserInputCall);
  const fallback = canAsk && !questions.length && createClarificationCall(choiceBody, text);
  // Clarification owns this response: commands and child agents generated in
  // the same batch must wait for a subsequent model response after the answer.
  if (questions.length) items = questions;
  else if (fallback) items = [fallback];
  for (const item of items) {
    const output_index = response.output.length;
    const key = item.type === 'function_call' ? 'arguments' : 'input';
    emit('response.output_item.added', { item: { ...item, status: 'in_progress', [key]: '' }, output_index });
    emit('response.output_item.done', { item, output_index });
    response.output.push(item);
  }
  response.status = 'completed';
  response.usage = usage(tokens);
  options.onCompleted?.();
  emit('response.completed', { response });
}

export async function handleChat({ body, res, request, probe = false, onProgress, onFailure, onCompleted, idleMs, choiceIdleMs }) {
  const tools = probe || body.tool_choice === 'none' ? new Map() : decodeTools(body);
  const upstream = await request(toChat(body, tools));
  const cancel = () => upstream.destroy();
  res.once('close', cancel);
  try {
    if (res.destroyed) return;
    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      const code = upstream.statusCode >= 400 && upstream.statusCode <= 599 ? upstream.statusCode : 502;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '模型服务拒绝请求。', type: 'api_error' } }));
      return;
    }
    await relay(upstream, res, body.model, tools, probe, { onProgress, onFailure, onCompleted, idleMs, choiceIdleMs, toolChoice: body.tool_choice });
    res.end();
  } catch (error) {
    // Let the owning relay preserve phase deadlines and interrupted-stream
    // classification. Converting an aborted transport into response.failed
    // would hide a summary timeout after Chat has already emitted text.
    if (error instanceof ProviderError || (onFailure && error instanceof ModelStreamError) || error.compactionTimeout || error.upstreamRetryExhausted ||
        ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET',
          'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR'].includes(error.code) ||
        error.cause?.compactionTimeout) throw error;
    // Upstream errors can echo request headers or input. Never forward raw messages.
    if (!res.destroyed && !res.writableEnded) {
      const error = { code: 'server_error', message: '模型服务响应异常。' };
      const failure = { type: 'response.failed', response: { status: 'failed', error } };
      res.end('event: response.failed\ndata: ' + JSON.stringify(failure) + '\n\n');
    }
  } finally {
    res.off('close', cancel);
    upstream.destroy();
  }
}
