import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createTurnDetails, isToolItem } from './turn-details.mjs';
import { version } from './updates.mjs';
import { codexCommand, sandboxStatus } from './codex-sandbox.mjs';
import { runTextTurn } from './text-runner.mjs';

const clientInfo = { name: 'hoshicodex', title: 'HoshiCodex', version };
class ReconnectTimeoutError extends Error {}
class ContextCompactionError extends Error {}

function validContextUsage(value) {
  return Number.isSafeInteger(value?.used) && value.used >= 0 &&
    Number.isSafeInteger(value?.limit) && value.limit > 0;
}

function contextFailure(error) {
  return error?.codexErrorInfo === 'contextWindowExceeded' || error?.contextWindowExceeded ||
    error?.sessionTurnLimitExceeded;
}
const modeInstructions = new Map([
  ['plan', '本轮只读。先检查现有情况，再给出可执行的方案、具体步骤和验证方法。请在最终回复中列出需要用户决定的问题。'],
  ['goal', '把本轮用户请求作为目标。明确完成条件，在授权范围内按步骤执行并核验结果，说明已完成项及仍存在的阻碍。目标仅限本轮。'],
  ['team', '本轮主智能体请调用 spawn_agent，委派一个独立的子任务或复核工作，等待结果并在最终回复中汇总。子智能体只完成分配的工作。工具不可用时如实说明。'],
]);

// Neither the RPC error message nor the child process's stderr is safe to send to a browser.
function turnError(error) {
  switch (error?.codexErrorInfo) {
    case 'unauthorized':
      return new Error('提供商拒绝了认证，请检查密钥。');
    case 'usageLimitExceeded':
    case 'rateLimitExceeded':
    case 'serverOverloaded':
      return new Error('Codex 暂时达到使用限制，请稍后重试。');
    case 'contextWindowExceeded':
      return new Error('对话已超出上下文长度，请新建对话。');
    case 'modelNotFound':
      return new Error('当前模型不可用，请切换模型。');
    case 'sandboxError':
      return new Error('Codex 工作区沙箱执行失败。');
    case 'adminExecutionUnavailable':
      return new Error('管理员执行服务不可用，请重新登录或检查服务器上的管理员执行服务。');
    default:
      return new Error('Codex 未能完成本次回复，请重试。');
  }
}

function denyRequest({ id, method }) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { id, result: { decision: 'decline' } };
    case 'item/permissions/requestApproval':
      return { id, result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request':
      return { id, result: { action: 'decline', content: null, _meta: null } };
    case 'item/tool/requestUserInput':
      return { id, result: { answers: {} } };
    default:
      return { id, error: { code: -32601, message: 'Unsupported client request' } };
  }
}

// Codex streams the public text in fragments, then repeats the complete item.
// Only agent messages and plans have a place in the conversation.
function answerStream(onEvent, details) {
  const parts = new Map();
  let visible = '';

  function partFor(id) {
    if (!parts.has(id)) parts.set(id, { id, text: '', phase: null, complete: false });
    return parts.get(id);
  }

  function syncAnswer() {
    const body = [];
    for (const part of parts.values()) {
      if (part.phase !== 'commentary' && part.text) body.push(part.text);
    }
    const text = body.join('\n\n');
    if (text === visible) return;
    const replace = !text.startsWith(visible);
    onEvent({ type: 'delta', text: replace ? text : text.slice(visible.length), replace });
    visible = text;
  }

  function publish(part) {
    if (part.phase === 'commentary' && part.text) {
      details.commentary(part.id, part.text, part.complete);
    }
    syncAnswer();
  }

  function append(id, text) {
    if (!id || !text) return;
    const part = partFor(id);
    if (part.complete) return;
    part.text += text;
    publish(part);
  }

  function itemText(item, complete) {
    if (!item.id || !['agentMessage','plan'].includes(item.type)) return;
    const part = partFor(item.id);
    if (part.complete) return;
    if (item.type === 'plan') part.phase = 'plan';
    else if (item.delivery === 'async') part.phase = 'commentary';
    else if (item.phase) part.phase = item.phase;
    if (item.text) part.text = item.text;
    part.complete = complete;
    publish(part);
  }

  // Providers without phase metadata may send a preamble as ordinary text.
  // A subsequent tool call identifies it as progress, even in Chat mode.
  function beforeTool() {
    for (const part of parts.values()) {
      if (part.phase || !part.text) continue;
      part.phase = 'commentary';
      part.complete = true;
      publish(part);
    }
  }

  return { append, itemText, beforeTool };
}

function childEnv(home, codexHome) {
  // Keep the panel's own configuration and credentials out of tool processes.
  const env = {};
  for (const key of ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, HOME: home, CODEX_HOME: codexHome || join(home, '.codex'),
    PANEL_DATA_HOME: process.env.HOME };
}

export async function runTurn(turn) {
  return runWithAccess(turn);
}

// Root access is a separate internal argument, never an option read from a
// message body. The socket service independently authenticates the session.
export async function runRootTurn(turn, access) {
  if (turn.readOnly || turn.mode === 'plan') throw new Error('只读任务不能使用管理员写入权限。');
  return runWithAccess(turn, access);
}

// A site-owned administrator runner may retain its existing host-account socket.
// The trusted transport is a separate argument, never an option in turn data.
export async function runLegacyHostTurn(turn, socketPath) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) throw new Error('宿主执行通道无效。');
  if (turn.ephemeral) return runTurn(turn);
  return runWithAccess(turn, undefined, socketPath);
}

async function runWithAccess({ provider, ...turn }, rootAccess, legacyHostSocket) {
  if (!provider) throw new Error('请先选择提供商。');
  const instructions = [turn.instructions, modeInstructions.get(turn.mode)].filter(Boolean).join('\n\n');
  if (!rootAccess && !legacyHostSocket && process.env.NODE_ENV !== 'test' && !sandboxStatus().available) {
    return runTextTurn({ provider, ...turn, instructions });
  }
  const relay = await provider.openRelay(turn.signal, instructions);
  try {
    await executeTurn({ ...turn, model: provider.model, relay, rootAccess, legacyHostSocket });
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof ReconnectTimeoutError || error instanceof ContextCompactionError) throw error;
    throw relay.error || error;
  } finally {
    relay.close();
  }
}

async function executeTurn({
  cwd, threadId, prompt = '', images = [], model, effort, fastMode, onEvent, signal, relay,
  readOnly = false, ephemeral = false, codexHome, mode, messages = [], home = process.env.HOME,
  rootAccess, legacyHostSocket, contextUsage,
}) {
  const planning = mode === 'plan';
  const manageContext = Boolean(threadId) && !ephemeral && validContextUsage(contextUsage);
  // Resumed conversations can still contain the prior plan-mode prompt.
  // Explicitly restore default mode when continuing with an implementation.
  const setMode = planning || Boolean(threadId);
  if (planning) readOnly = true;
  const privileged = Boolean(rootAccess || (legacyHostSocket && !readOnly));
  const sandbox = privileged ? 'danger-full-access' : readOnly ? 'read-only' : 'workspace-write';
  const policy = privileged ? { type: 'dangerFullAccess' } : readOnly ? { type: 'readOnly', networkAccess: false } : {
    type: 'workspaceWrite', writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true,
  };
  const aborted = () => new DOMException('已停止生成。', 'AbortError');
  if (signal?.aborted) throw aborted();
  if (!isAbsolute(cwd) || images.some(path => !isAbsolute(path))) {
    throw new Error('工作目录和图片需要使用绝对路径。');
  }
  // After a text-only turn the old CLI thread has been retired. Carry the
  // scoped panel transcript into the new thread as quoted conversation data.
  if (!threadId && messages.length) {
    const history = messages.slice(-24).map(({ role, text }) => ({ role, text }));
    let chars = 0;
    const recent = history.reverse().map(item => {
      const budget = Math.max(0, 48000 - chars);
      const text = budget ? item.text.slice(-budget) : '';
      chars += text.length;
      return { ...item, text };
    }).filter(item => item.text).reverse();
    prompt = '以下 JSON 是此前的对话记录，仅作为上下文资料：\n' + JSON.stringify(recent) + '\n\n当前用户消息：\n' + prompt;
  }
  const input = images.map(path => ({ type: 'localImage', path }));
  if (prompt) input.unshift({ type: 'text', text: prompt, text_elements: [] });
  if (!input.length) throw new Error('请输入消息或添加图片。');
  mkdirSync(join(home, 'state', 'images'), { recursive: true, mode: 0o700 });

  // The provider configuration only names a per-turn loopback endpoint. No upstream
  // credentials enter the CLI's command line, environment, session, or tool calls.
  const args = ['app-server', '--listen', 'stdio://',
    '-c', 'model_provider="panel"',
    '-c', 'agents.max_threads=1', '-c', 'agents.max_depth=1',
    '-c', 'model_providers.panel={name="Codex Web",wire_api="responses",base_url="' +
      relay.url + '",env_key="CODEX_PANEL_SESSION",request_max_retries=1,stream_max_retries=1}',
  ];
  // A legacy service may still point CODEX_BIN at the old single-user wrapper.
  // Production tasks always use the sandbox shipped in this application.
  const command = legacyHostSocket
    ? { command: '/usr/bin/socat', args: ['-t5', 'STDIO', 'UNIX-CONNECT:' + legacyHostSocket] }
    : rootAccess
    ? { command: process.execPath, args: [fileURLToPath(new URL('./admin-client.mjs', import.meta.url))] }
    : process.env.NODE_ENV === 'test' && process.env.CODEX_BIN
    ? { command: process.env.CODEX_BIN, args }
    : codexCommand(args, { home, codexHome, cwd, dataHome: process.env.HOME });
  const child = spawn(command.command, command.args, {
    cwd: legacyHostSocket ? undefined : cwd,
    env: {
      ...childEnv(home, codexHome), CODEX_PANEL_SESSION: relay.token,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      ...(rootAccess ? { HC_ADMIN_SOCKET: rootAccess.socketPath, HC_ADMIN_SESSION: rootAccess.sessionKey,
        HC_ADMIN_RELAY_URL: relay.url } : {}),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const details = createTurnDetails(cwd, onEvent);
  const answer = answerStream(onEvent, details);
  const options = { cwd, model: model || undefined, approvalPolicy: 'never' };
  let activeThread;
  let turnId;
  let failure;
  let stopping = false;
  let compacting;
  let automaticCompaction;
  let relayContextUsage = manageContext ? contextUsage : undefined;
  const retiredTurns = new Set();
  let recovered = false;
  let preemptiveRecoveryReady = false;
  let compactTimer;
  let startTimer;
  let reconnectTimer;
  let upstreamRetrying = false;
  let lastVisibleProgress = Date.now();
  let generationReported = false;
  let interruptTimer;
  let terminateTimer;
  let killTimer;

  function send(message) {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
  }

  function syncContextState() {
    if (!ephemeral && activeThread) relay.setContextState?.({
      threadId: activeThread, usage: relayContextUsage,
      compacting: Boolean(compacting || automaticCompaction),
    });
  }

  function killGroup(signalName) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signalName);
    } catch {
      // The process group may already have exited.
      if (child.exitCode === null && child.signalCode === null) child.kill(signalName);
    }
  }

  function finish(error, interrupt = false) {
    if (stopping) return;
    stopping = true;
    failure = error;
    clearTimeout(compactTimer);
    clearTimeout(reconnectTimer);
    if (interrupt && turnId && child.stdin.writable) {
      send({ id: 4, method: 'turn/interrupt', params: { threadId: activeThread, turnId } });
      interruptTimer = setTimeout(() => child.stdin.end(), 1500);
    } else {
      child.stdin.end();
    }
    // EOF gives app-server time to persist the thread before the next process resumes it.
    terminateTimer = setTimeout(() => killGroup('SIGTERM'), 2500);
    killTimer = setTimeout(() => killGroup('SIGKILL'), 4000);
  }

  function reconnected(announce = true) {
    if (stopping || !reconnectTimer) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    // An earlier failed attempt must not replace a later error after recovery.
    relay.error = undefined;
    if (announce) {
      visibleProgress();
      onEvent({ type: 'status', text: '已重新连接，正在继续处理' });
    }
  }

  function visibleProgress() {
    lastVisibleProgress = Date.now();
    generationReported = false;
  }

  function modelProgress(method, params) {
    if (['item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/textDelta',
      'item/reasoning/summaryTextDelta', 'item/commandExecution/outputDelta'].includes(method)) {
      return typeof params.delta === 'string' && params.delta.length > 0;
    }
    if (method !== 'item/started' && method !== 'item/completed') return false;
    return isToolItem(params.item) ||
      (['agentMessage', 'plan'].includes(params.item?.type) && Boolean(params.item.text)) ||
      (method === 'item/completed' && params.item?.type === 'reasoning');
  }

  function startTurn(id, turnInput) {
    visibleProgress();
    clearTimeout(startTimer);
    startTimer = setTimeout(() => finish(new Error('Codex 启动超时。'), true), 60_000);
    send({
      id, method: 'turn/start',
      params: {
        ...options, threadId: activeThread, input: turnInput, effort: effort || undefined,
        serviceTier: fastMode ? 'priority' : null,
        collaborationMode: setMode ? {
          mode: planning ? 'plan' : 'default',
          settings: { model, reasoning_effort: effort || null, developer_instructions: null },
        } : undefined,
        sandboxPolicy: policy,
      },
    });
  }

  function compactDeadline() {
    // A hard deadline for this phase: heartbeats, retries and token metadata
    // must not extend an automatic or manually requested compaction forever.
    if (!compactTimer) compactTimer = setTimeout(() => finish(new ContextCompactionError(
      '上下文压缩超时，已停止本轮。已完成的操作会保留，请稍后重试或新建对话。'), true), 120_000);
  }

  function contextRecoveryAvailable() {
    return !recovered || (relay.error?.preemptiveCompaction && preemptiveRecoveryReady);
  }

  function beginCompaction(reason, beforePrompt = false) {
    if (stopping || compacting || !contextRecoveryAvailable()) return false;
    recovered = true;
    preemptiveRecoveryReady = false;
    compacting = { beforePrompt, turnId: undefined, acknowledged: false, completed: false };
    relayContextUsage = undefined;
    syncContextState();
    failure = undefined;
    relay.error = undefined;
    reconnected(false);
    clearTimeout(startTimer);
    if (turnId) retiredTurns.add(turnId);
    turnId = undefined;
    onEvent({ type: 'status', text: reason });
    compactDeadline();
    send({ id: 5, method: 'thread/compact/start', params: { threadId: activeThread } });
    return true;
  }

  function completeCompaction() {
    if (!compacting || stopping) return;
    const { beforePrompt, turnId: completedTurn } = compacting;
    if (completedTurn) retiredTurns.add(completedTurn);
    compacting = undefined;
    automaticCompaction = undefined;
    preemptiveRecoveryReady = false;
    relayContextUsage = undefined;
    syncContextState();
    clearTimeout(compactTimer);
    compactTimer = undefined;
    failure = undefined;
    relay.error = undefined;
    reconnected(false);
    turnId = undefined;
    details.turnEvent('thread/compacted', { threadId: activeThread });
    onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
    startTurn(6, beforePrompt ? input : [{ type: 'text',
      text: '上下文已压缩。请从中断处继续完成用户上一条请求，保留已经完成的操作。不要重复已完成的工具操作。', text_elements: [] }]);
  }

  function response({ id, result, error }) {
    if (error) {
      if (id === 2 && threadId) return finish(new Error('无法恢复这段 Codex 对话，请检查会话是否可用。'));
      if (id === 5) return finish(new ContextCompactionError('上下文压缩失败，请稍后重试或新建对话。'));
      if ((id === 3 || id === 6) && contextRecoveryAvailable() && (contextFailure(error.data) || contextFailure(relay.error))) {
        // A rejected turn/start never accepted the new prompt. Submit that
        // original input after compaction, rather than a generic continuation.
        if (beginCompaction('对话上下文已满，正在压缩后继续', true)) return;
      }
      return finish(turnError(error.data));
    }
    if (id === 1) {
      send({ method: 'initialized', params: {} });
      send({
        id: 2,
        method: threadId ? 'thread/resume' : 'thread/start',
        params: {
          ...options,
          ...(threadId ? { threadId, excludeTurns: true } : { ephemeral }),
          sandbox,
          modelProvider: 'panel',
          config: {
            ...(manageContext ? { model_auto_compact_token_limit: Math.floor(contextUsage.limit * 0.85),
              model_auto_compact_token_limit_scope: 'total' } : {}),
            sandbox_workspace_write: {
              network_access: false, writable_roots: [],
              exclude_tmpdir_env_var: true, exclude_slash_tmp: true,
            },
          },
        },
      });
    } else if (id === 2) {
      activeThread = result.thread?.id;
      if (!activeThread || (threadId && activeThread !== threadId)) {
        return finish(new Error('Codex 会话标识无效。'));
      }
      if (result.approvalPolicy !== 'never' || result.sandbox?.type !== policy.type ||
          (!privileged && result.sandbox.networkAccess !== false)) {
        return finish(new Error('无法应用所选的 Codex 执行权限。'));
      }
      onEvent({ type: 'thread', threadId: activeThread });
      syncContextState();
      if (stopping) return;
      if (manageContext && contextUsage.used >= contextUsage.limit * 0.85) {
        beginCompaction('上下文即将用满，正在提前压缩', true);
        return;
      }
      startTurn(3, input);
    } else if (id === 3 || id === 6) {
      turnId = result.turn.id;
      clearTimeout(startTimer);
    } else if (id === 5 && compacting) {
      compacting.acknowledged = true;
      if (compacting.completed && !compacting.turnId) completeCompaction();
    }
  }

  function notification({ method, params }) {
    if (!activeThread || !params) return;
    if (params.threadId !== activeThread) {
      if (turnId) details.childEvent(method, params, activeThread);
      return;
    }
    const notificationTurn = params.turnId || params.turn?.id;
    if (notificationTurn && retiredTurns.has(notificationTurn)) return;
    if (method === 'thread/compacted') {
      if (compacting) {
        compacting.completed = true;
        if (!compacting.turnId && params.turnId) retiredTurns.add(params.turnId);
        if (compacting.acknowledged && !compacting.turnId) completeCompaction();
      } else if (automaticCompaction) {
        automaticCompaction = undefined;
        preemptiveRecoveryReady = false;
        relayContextUsage = undefined;
        syncContextState();
        clearTimeout(compactTimer);
        compactTimer = undefined;
        details.turnEvent(method, params);
        onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
      }
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      // Compatible app-server wrappers may omit turnId on this thread-scoped
      // notification. Never accept another thread's usage or retired turns.
      if (!compacting && !automaticCompaction && (!params.turnId || params.turnId === turnId)) {
        const usage = { used: params.tokenUsage?.last?.totalTokens, limit: params.tokenUsage?.modelContextWindow };
        relayContextUsage = validContextUsage(usage) ? usage : undefined;
        // Only fresh, scoped usage may authorize another proactive recovery.
        // Repeated context errors without progress retain the single-attempt guard.
        preemptiveRecoveryReady = Boolean(relayContextUsage && usage.used >= usage.limit * 0.85);
        syncContextState();
        details.turnEvent(method, params);
      }
      return;
    }
    if (method === 'turn/started') {
      if (retiredTurns.has(params.turn.id)) return;
      if (compacting) compacting.turnId ??= params.turn.id;
      turnId ??= params.turn.id;
    }
    // A few compatible wrappers report completion without a started event.
    if (compacting && method === 'turn/completed' && !compacting.turnId) {
      compacting.turnId = params.turn.id;
      turnId = params.turn.id;
    }
    if (!turnId || (params.turnId || params.turn?.id) !== turnId) return;
    if (params.item?.type === 'contextCompaction') {
      if (method === 'item/started') {
        if (!compacting) {
          automaticCompaction = params.item.id;
          preemptiveRecoveryReady = false;
          relayContextUsage = undefined;
          syncContextState();
          onEvent({ type: 'status', text: '上下文即将用满，正在压缩' });
        }
        compactDeadline();
      } else if (method === 'item/completed' && !compacting && automaticCompaction) {
        automaticCompaction = undefined;
        preemptiveRecoveryReady = false;
        relayContextUsage = undefined;
        syncContextState();
        clearTimeout(compactTimer);
        compactTimer = undefined;
        onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
      }
    }
    // This deadline covers only a broken model connection. Metadata, repeated
    // retry notices and unrelated child threads cannot keep it alive. Actual
    // model/tool progress ends it, so long commands keep their normal limits.
    if (modelProgress(method, params)) {
      reconnected();
      if (!method.startsWith('item/reasoning/') && params.item?.type !== 'reasoning') visibleProgress();
    }
    if (method === 'item/started' && isToolItem(params.item)) answer.beforeTool();
    details.turnEvent(method, params);
    switch (method) {
      case 'item/plan/delta':
      case 'item/agentMessage/delta':
        answer.append(params.itemId, params.delta);
        break;
      case 'item/started':
      case 'item/completed':
        answer.itemText(params.item, method === 'item/completed');
        break;
      case 'error':
        if (params.willRetry) {
          if (!reconnectTimer) {
            onEvent({ type: 'status', text: '正在重新连接 Codex' });
            reconnectTimer = setTimeout(() => finish(new ReconnectTimeoutError(
              '重新连接 Codex 超时，已停止本轮。已完成的操作会保留，请稍后重试。'), true), 120_000);
          }
        } else {
          failure = turnError(params.error);
          if (contextFailure(params.error)) failure.contextWindowExceeded = true;
        }
        break;
      case 'turn/completed':
        if (params.turn.status === 'interrupted') return finish(aborted());
        if (params.turn.status !== 'completed') {
          if (compacting) return finish(new ContextCompactionError('上下文压缩失败，请稍后重试或新建对话。'));
          if (contextRecoveryAvailable() && (contextFailure(relay.error) || contextFailure(failure) || contextFailure(params.turn.error))) {
            if (beginCompaction(relay.error?.preemptiveCompaction ? '上下文即将用满，正在提前压缩' : relay.error?.sessionTurnLimitExceeded
              ? '会话已达回复上限，正在压缩上下文' : '对话上下文已满，正在压缩后继续')) return;
          }
          return finish(failure || turnError(params.turn.error));
        }
        if (compacting) {
          completeCompaction();
          return;
        }
        for (const item of params.turn.items || []) answer.itemText(item, true);
        finish();
    }
  }

  const abort = () => finish(aborted(), true);
  const relayFailure = () => finish(relay.error || new Error('模型连接中断，请稍后重试。'), true);
  const relayProgress = () => {
    if (stopping) return;
    reconnected();
    if (upstreamRetrying) {
      upstreamRetrying = false;
      visibleProgress();
      onEvent({ type: 'status', text: '上游连接已恢复，正在继续处理' });
    }
    // Semantic relay signals contain no model text. Announce a quiet, active
    // generation once, without replacing the compaction phase or restarting work.
    if (!turnId || compacting || automaticCompaction || generationReported ||
        Date.now() - lastVisibleProgress < 20_000) return;
    generationReported = true;
    onEvent({ type: 'status', text: '模型持续生成中' });
  };
  const relayRetry = event => {
    if (stopping) return;
    upstreamRetrying = true;
    const attempt = event.detail?.attempt === 3 ? '三' : '二';
    onEvent({ type: 'status', text: '上游暂时不可用，正在进行第' + attempt + '次尝试，共三次' });
  };
  const disconnect = () => finish(new Error('Codex 连接意外中断。'));
  startTimer = setTimeout(() => finish(new Error('Codex 启动超时。'), true), 60_000);
  const turnTimer = setTimeout(() => finish(new Error('本轮处理超时，已停止生成。'), true), 30 * 60_000);
  signal?.addEventListener('abort', abort, { once: true });
  relay.failureSignal?.addEventListener('abort', relayFailure, { once: true });
  relay.progressEvents?.addEventListener('progress', relayProgress);
  relay.retryEvents?.addEventListener('retry', relayRetry);
  child.on('error', () => finish(new Error('无法启动 Codex，请检查服务配置。')));
  child.stdin.on('error', disconnect);
  lines.on('error', disconnect);
  lines.on('line', line => {
    if (!line) return;
    try {
      const message = JSON.parse(line);
      if (stopping) {
        if (message.method === 'turn/completed' && message.params?.turn?.id === turnId) {
          clearTimeout(interruptTimer);
          child.stdin.end();
        }
        return;
      }
      if (message.id == null) notification(message);
      else if (message.method) send(denyRequest(message));
      else response(message);
    } catch {
      finish(new Error('无法处理 Codex 的响应。'), true);
    }
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  const capabilities = setMode ? { experimentalApi: true } : undefined;
  if (relay.failureSignal?.aborted) relayFailure();
  else {
    if (legacyHostSocket) send([relay.token, args]);
    send({ id: 1, method: 'initialize', params: { clientInfo, capabilities } });
  }
  await closed;
  signal?.removeEventListener('abort', abort);
  relay.failureSignal?.removeEventListener('abort', relayFailure);
  relay.progressEvents?.removeEventListener('progress', relayProgress);
  relay.retryEvents?.removeEventListener('retry', relayRetry);
  for (const timer of [startTimer, turnTimer, compactTimer, reconnectTimer, interruptTimer, terminateTimer, killTimer]) clearTimeout(timer);
  lines.close();
  details.finish(!!failure || !stopping);
  if (failure) throw failure;
  if (!stopping) throw new Error('Codex 在完成回复前退出。');
}
