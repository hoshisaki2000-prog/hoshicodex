import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createTurnDetails, isToolItem, mergeRounds } from './turn-details.mjs';
import { version } from './updates.mjs';
import { codexCommand, sandboxStatus } from './codex-sandbox.mjs';
import { runTextTurn } from './text-runner.mjs';
import { compactAt, compactAfterCalls } from './context-policy.mjs';
import { agentThreads } from './agent-policy.mjs';
import { randomUUID } from 'node:crypto';
import { constants as osConstants } from 'node:os';
import { normalizeUserInputQuestions, validateUserInputAnswers } from './user-input.mjs';
import { upstreamRetryStatus } from './upstream-retry.mjs';
import { copyUpstreamDiagnostics } from './upstream-errors.mjs';
import { createSessionCheckpoint } from './session-checkpoint.mjs';

const clientInfo = { name: 'hoshicodex', title: 'HoshiCodex', version };
class ReconnectTimeoutError extends Error {}
class ContextCompactionError extends Error {}
class SessionRolloverError extends Error {}
// The CLI clamps its auto-compaction threshold to 90% of its local window.
// Keep both local limits high; the relay enforces the administrator's real window.
const noCompactionConfig = { model_context_window: 1_000_000_000,
  model_auto_compact_token_limit: 900_000_000, model_post_turn_compact_threshold_percent: 0 };
const processSignals = new Set(Object.keys(osConstants.signals));

function validContextUsage(value) {
  return Number.isSafeInteger(value?.used) && value.used >= 0 &&
    Number.isSafeInteger(value?.limit) && value.limit > 0;
}

function contextFailure(error) {
  return error?.codexErrorInfo === 'contextWindowExceeded' || error?.contextWindowExceeded ||
    error?.sessionTurnLimitExceeded || error?.sessionRolloverRequired;
}
const modeInstructions = new Map([
  ['plan', '本轮只读。先检查现有情况，再给出可执行的方案、具体步骤和验证方法。请在最终回复中列出需要用户决定的问题。'],
  ['goal', '把本轮用户请求作为目标。明确完成条件，在授权范围内按步骤执行并核验结果，说明已完成项及仍存在的阻碍。目标仅限本轮。'],
  ['team', '本轮主智能体请调用 spawn_agent，委派一个独立的子任务或复核工作，等待结果并在最终回复中汇总。需要用户选择方向时，必须先提问并等待回答，确认方向后再委派。子智能体只完成分配的工作。工具不可用时如实说明。'],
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
      return { id, error: { code: -32000, message: 'User input request is unavailable for this turn' } };
    default:
      return { id, error: { code: -32601, message: 'Unsupported client request' } };
  }
}

// Codex streams the public text in fragments, then repeats the complete item.
// Only agent messages and plans have a place in the conversation.
function answerStream(onEvent, details) {
  const parts = new Map();
  let visible = '';
  let completedFinal;

  function resetFinal() {
    completedFinal = undefined;
  }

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
    if (part.phase !== 'commentary') resetFinal();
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
    if (part.phase !== 'commentary') {
      resetFinal();
      if (complete && part.phase === 'final_answer' && part.text.trim()) completedFinal = part.id;
    }
    publish(part);
  }

  // Providers without phase metadata may send a preamble as ordinary text.
  // A subsequent tool call identifies it as progress, even in Chat mode.
  function beforeTool() {
    resetFinal();
    for (const part of parts.values()) {
      if (part.phase || !part.text) continue;
      part.phase = 'commentary';
      part.complete = true;
      publish(part);
    }
  }

  const hasFinal = () => Boolean(completedFinal);
  return { append, itemText, beforeTool, hasFinal, resetFinal };
}

function childEnv(home, codexHome) {
  // Keep the panel's own configuration and credentials out of tool processes.
  const env = {};
  for (const key of ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // app-server otherwise derives its engine identity from clientInfo.name.
  // Keep the official CLI originator while retaining HoshiCodex in its UA suffix.
  // Only actual CLI processes receive this; the HTTP text fallback keeps its identity.
  return { ...env, HOME: home, CODEX_HOME: codexHome || join(home, '.codex'),
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_cli_rs',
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
  const rollover = provider.contextPolicy?.mode === 'rollover' && !turn.ephemeral;
  const budget = { remaining: 30 * 60_000 };
  let next = turn;
  let checkpoint;
  let rounds = 0;
  let noProgress = 0;
  const completedCalls = new Set();
  let previousDetails = {};
  let transcript = '';
  for (;;) {
    turn.signal?.throwIfAborted();
    const relay = await provider.openRelay(turn.signal, instructions);
    let currentDetails = {};
    let currentText = '';
    let currentThread = next.threadId;
    let rolloverError;
    const onEvent = rollover ? event => {
      if (event.type === 'thread') currentThread = event.threadId;
      if (event.type === 'details') {
        currentDetails = event.details;
        turn.onEvent({ type: 'details', details: mergeRounds(previousDetails, currentDetails) });
      } else if (event.type === 'delta') {
        currentText = event.replace ? event.text : currentText + event.text;
        turn.onEvent({ type: 'delta', replace: true,
          text: transcript + (transcript && currentText ? '\n\n' : '') + currentText });
      } else turn.onEvent(event);
    } : turn.onEvent;
    try {
      await executeTurn({ ...next, onEvent, model: provider.model, sessionLimit: provider.sessionLimit,
        contextPolicy: provider.contextPolicy, sessionContinuation: rounds > 0, budget, relay, rootAccess, legacyHostSocket });
      return;
    } catch (error) {
      if (rollover && error instanceof SessionRolloverError) rolloverError = error;
      else {
        if (error.name === 'AbortError' || error instanceof ReconnectTimeoutError || error instanceof ContextCompactionError) throw error;
        const failure = relay.error || error;
        if (error.cliExit) failure.cliExit = error.cliExit;
        throw failure;
      }
    } finally {
      relay.close();
    }
    // executeTurn has awaited the old process's close. No tool from that
    // process can overlap work started by the replacement CLI session.
    turn.signal?.throwIfAborted();
    if (budget.remaining <= 0) throw new Error('本轮处理超时，已停止生成。');
    const input = relay.checkpointInput;
    let progressed = false;
    for (const item of Array.isArray(input) ? input : []) {
      if (!['function_call_output', 'custom_tool_call_output'].includes(item?.type) ||
          typeof item.call_id !== 'string' || completedCalls.has(item.call_id)) continue;
      completedCalls.add(item.call_id);
      progressed = true;
    }
    noProgress = progressed ? 0 : noProgress + 1;
    if (noProgress > 1 || ++rounds > 100) {
      throw new Error('新会话仍无法容纳任务记录，已保留进度。请检查模型上下文限定后继续。');
    }
    checkpoint = createSessionCheckpoint(input, {
      cwd: turn.cwd, home: turn.home || process.env.HOME, threadId: currentThread,
      prompt: turn.prompt, images: turn.images, messages: turn.messages, previous: checkpoint,
      allowStateFallback: Boolean(rootAccess || legacyHostSocket),
      maxPromptChars: Math.max(1200, Math.min(24000, Math.floor(provider.contextPolicy.contextWindow * 0.2))),
    });
    previousDetails = mergeRounds(previousDetails, currentDetails);
    if (currentText) transcript += (transcript ? '\n\n' : '') + currentText;
    turn.onEvent({ type: 'rollover', reason: rolloverError.message });
    turn.onEvent({ type: 'status', text: '已保留操作记录，正在接续新会话' });
    turn.onEvent({ type: 'calls', calls: { count: 0, estimated: false,
      threshold: Math.max(1, (provider.sessionLimit || 100) - 1) } });
    next = { ...turn, threadId: undefined, contextUsage: undefined, contextCalls: { count: 0 },
      compactFirst: false, prompt: checkpoint.prompt, images: checkpoint.images || [], messages: [] };
  }
}

async function executeTurn({
  cwd, threadId, prompt = '', images = [], model, effort, fastMode, onEvent, signal, relay,
  readOnly = false, ephemeral = false, codexHome, mode, messages = [], home = process.env.HOME,
  rootAccess, legacyHostSocket, contextUsage, autoCompact = 'adaptive', compactFirst = false, setProgressRequest,
  sessionLimit, contextCalls, maxThreads, setUserInputRequest, contextPolicy, sessionContinuation = false, budget,
}) {
  const noCompaction = contextPolicy?.mode === 'rollover' && !ephemeral;
  const planning = mode === 'plan';
  const manageContext = Boolean(threadId) && !ephemeral && validContextUsage(contextUsage);
  const callThreshold = noCompaction ? null : compactAfterCalls(autoCompact,sessionLimit);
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
    '-c', 'features.default_mode_request_user_input=true',
    ...(noCompaction ? Object.entries(noCompactionConfig).flatMap(([key, value]) => ['-c', key + '=' + value]) : []),
    '-c', 'agents.max_threads=' + agentThreads(maxThreads), '-c', 'agents.max_depth=1',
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
  let runningAgents = false;
  const knownChildren = new Set();
  let waitingRollover;
  const continuationReceipts = [];
  const details = createTurnDetails(cwd, event => {
    if (event.type === 'details') {
      for (const agent of event.details.agents || []) knownChildren.add(agent.id);
      runningAgents = event.details.agents?.some(agent => agent.status === 'running') || false;
    }
    onEvent(event);
    if (waitingRollover && !runningAgents && !pendingTools.size) queueMicrotask(() => beginRollover(waitingRollover));
  });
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
  let nextRequestId = 100;
  let progressRequest;
  let idleTimer;
  const userInputRequests = new Map();
  const pendingTools = new Set();
  const pendingChildTerminals = new Map();
  let turnTimer;
  let turnTimerStarted;
  let turnTimeRemaining = budget?.remaining ?? 30 * 60_000;

  function resumeTurnTimer() {
    if (stopping || userInputRequests.size || turnTimer) return;
    turnTimerStarted = Date.now();
    turnTimer = setTimeout(() => finish(new Error('本轮处理超时，已停止生成。'), true), turnTimeRemaining);
  }

  function pauseTurnTimer() {
    if (!turnTimer) return;
    clearTimeout(turnTimer);
    turnTimer = undefined;
    turnTimeRemaining = Math.max(1, turnTimeRemaining - (Date.now() - turnTimerStarted));
  }

  function publishUserInput(answeredRequestId) {
    const request = userInputRequests.values().next().value;
    setUserInputRequest?.(request || null);
    onEvent({ type: 'userInput', request: request ? {
      requestId: request.requestId, questions: request.questions,
    } : null, ...(answeredRequestId ? { answeredRequestId } : {}) });
  }

  function clearUserInputs() {
    if (!userInputRequests.size) return;
    userInputRequests.clear();
    publishUserInput();
  }

  function removeUserInput(key, answered = false) {
    const first = userInputRequests.keys().next().value;
    const removed = userInputRequests.get(key);
    if (!userInputRequests.delete(key)) return;
    if (first === key) publishUserInput(answered ? removed.requestId : undefined);
    if (!userInputRequests.size && !stopping) {
      visibleProgress();
      resumeTurnTimer();
      setProgressRequest?.(requestProgress);
      onEvent({ type: 'status', text: answered ? '已收到选择，正在继续处理' : '问题已结束，正在继续处理' });
    }
  }

  function userInputRequest(message) {
    const { id, params } = message;
    const questions = normalizeUserInputQuestions(params?.questions);
    if (!questions || !['number', 'string'].includes(typeof id) ||
        (typeof id === 'number' && !Number.isSafeInteger(id)) || stopping || !turnId || compacting || automaticCompaction ||
        params.threadId !== activeThread || params.turnId !== turnId || userInputRequests.size >= 8) {
      send(denyRequest(message));
      return;
    }
    const key = typeof id + ':' + id;
    if (userInputRequests.has(key)) return;
    const request = {
      requestId: randomUUID(), questions,
      respond(answers) {
        if (stopping || userInputRequests.get(key) !== request ||
            userInputRequests.keys().next().value !== key || params.turnId !== turnId) return false;
        const normalized = validateUserInputAnswers(questions, answers);
        if (!normalized || !child.stdin.writable) return false;
        send({ id, result: { answers: normalized } });
        removeUserInput(key, true);
        return true;
      },
    };
    answer.resetFinal();
    userInputRequests.set(key, request);
    pauseTurnTimer();
    clearTimeout(startTimer);
    clearTimeout(idleTimer);
    idleTimer = undefined;
    reconnected(false);
    setProgressRequest?.(null);
    resolveProgress();
    if (userInputRequests.size === 1) publishUserInput();
    onEvent({ type: 'status', text: '等待你的选择' });
  }

  function send(message) {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
  }

  function resolveProgress(accepted = false) {
    if (!progressRequest) return;
    clearTimeout(progressRequest.timer);
    progressRequest.resolve(accepted);
    progressRequest = undefined;
  }

  // Only steer the exact active turn. A late acknowledgement, rejection or
  // transport failure must not end the underlying job or start another one.
  function requestProgress() {
    if (stopping || !turnId || userInputRequests.size || progressRequest || compacting || automaticCompaction || reconnectTimer || idleTimer) return false;
    const id = nextRequestId++;
    return new Promise(resolve => {
      progressRequest = { id, turnId, resolve, timer: setTimeout(resolveProgress, 6000) };
      send({ id, method: 'turn/steer', params: {
        threadId: activeThread, expectedTurnId: turnId,
        input: [{ type: 'text', text_elements: [], text: '请通过 commentary 简短汇报当前实际进展、阻碍和下一步，随后继续原任务。保留已完成的操作，只说明公开进度。' }],
      } });
    });
  }

  function syncContextState() {
    if (!ephemeral && activeThread) relay.setContextState?.({
      threadId: activeThread, usage: relayContextUsage, mode: autoCompact,
      previousCalls: threadId ? contextCalls : { count: 0 },
      onChange: calls => onEvent({ type: 'calls', calls }),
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
    clearUserInputs();
    setProgressRequest?.(null);
    resolveProgress();
    clearTimeout(idleTimer);
    failure = signal?.aborted || error instanceof ContextCompactionError
      ? error : relay.terminalError || error;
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
    if (!relay.terminalError) relay.error = undefined;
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
    answer.resetFinal();
    visibleProgress();
    clearTimeout(idleTimer);
    idleTimer = undefined;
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
    if (!compactTimer) compactTimer = setTimeout(() => finish(compactionFailure(undefined,
      '上下文压缩超时，已停止本轮。已完成的操作会保留，可以换新会话接续任务。', true), true), 120_000);
  }

  function compactionFailure(nativeError, fallback, timedOut = false) {
    // Relay errors are already mapped to public messages. RPC messages and CLI
    // stderr are not safe diagnostics, so only inspect their typed error data.
    const cause = relay.terminalError || relay.error;
    let message = fallback || '上下文压缩失败。已完成的操作会保留，可以换新会话接续任务。';
    // A hard timeout or disconnected CLI is the terminal cause, even when an
    // earlier recoverable upstream attempt left a diagnostic behind.
    if (!fallback) {
      if (cause?.sessionTurnLimitExceeded) {
        message = '提供商已拒绝当前会话的压缩请求。已完成的操作会保留，请换新会话接续任务。';
      } else if (cause?.contextWindowExceeded) {
        message = '压缩请求也超过了模型的上下文长度。已完成的操作会保留，可以换新会话接续任务。';
      } else if (cause?.message) {
        message = '上下文压缩失败。' + cause.message;
      } else if (contextFailure(nativeError) || contextFailure(failure)) {
        message = '压缩请求也超过了模型的上下文长度。已完成的操作会保留，可以换新会话接续任务。';
      } else if (nativeError?.codexErrorInfo) {
        message = '上下文压缩失败。' + turnError(nativeError).message;
      } else if (failure?.message) {
        message = '上下文压缩失败。' + failure.message;
      }
    }
    const error = new ContextCompactionError(message);
    error.compactionFailure = true;
    if (timedOut || (!fallback && cause?.compactionTimeout)) error.compactionTimeout = true;
    if (!fallback && cause?.upstreamRetryExhausted) error.upstreamRetryExhausted = true;
    if (!fallback && cause?.contextWindowExceeded) error.contextWindowExceeded = true;
    if (cause?.sessionTurnLimitExceeded) error.sessionTurnLimitExceeded = true;
    if (cause?.compactionUnsupported) error.compactionUnsupported = true;
    return copyUpstreamDiagnostics(cause, error);
  }

  function contextRecoveryAvailable() {
    return !relay.terminalError && (!recovered || (relay.error?.preemptiveCompaction &&
      (preemptiveRecoveryReady || (relay.error.nearCallLimit && relay.error.progressSinceCompact))));
  }

  function beginRollover(reason) {
    if (!noCompaction || stopping || relay.terminalError || userInputRequests.size) return false;
    // Wait for background PTY commands and child tasks before retiring their
    // owning app-server. A yielded exec receipt is not process completion.
    if (pendingTools.size || runningAgents) {
      waitingRollover = reason || '已达到会话限定，正在保留进度接续新会话';
      clearTimeout(idleTimer);
      idleTimer = undefined;
      clearTimeout(startTimer);
      reconnected(false);
      setProgressRequest?.(null);
      resolveProgress();
      onEvent({ type: 'status', text: pendingTools.size ? '等待运行中的工具完成后接续新会话' : '等待子任务完成后接续新会话' });
      return true;
    }
    // Only a captured ordinary request contains the completed tool receipts.
    // A persisted full context is deferred to that first HTTP boundary.
    if (!Array.isArray(relay.checkpointInput) || !relay.checkpointInput.length) return false;
    if (continuationReceipts.length) relay.checkpointInput = [...relay.checkpointInput, ...continuationReceipts];
    waitingRollover = undefined;
    const error = new SessionRolloverError(reason || '已达到会话限定，正在保留进度接续新会话');
    finish(error);
    return true;
  }

  function beginCompaction(reason, beforePrompt = false) {
    if (noCompaction) return relay.error?.sessionRolloverRequired === true &&
      beginRollover('已达到会话限定，正在保留进度接续新会话');
    if (stopping || userInputRequests.size || compacting || !contextRecoveryAvailable()) return false;
    recovered = true;
    preemptiveRecoveryReady = false;
    compacting = { beforePrompt, turnId: undefined, acknowledged: false, completed: false };
    setProgressRequest?.(null);
    resolveProgress();
    clearTimeout(idleTimer);
    idleTimer = undefined;
    onEvent({ type: 'compaction', reason });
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
    onEvent({ type: 'compacted' });
    onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
    startTurn(6, beforePrompt ? input : [{ type: 'text',
      text: '上下文已压缩。请从中断处继续完成用户上一条请求，保留已经完成的操作。不要重复已完成的工具操作。', text_elements: [] }]);
  }

  function response({ id, result, error }) {
    if (typeof id === 'number' && id >= 100) {
      if (id === progressRequest?.id) {
        resolveProgress(!error && result?.turnId === progressRequest.turnId && turnId === progressRequest.turnId);
      }
      return;
    }
    if (error) {
      if (id === 2 && threadId) return finish(new Error('无法恢复这段 Codex 对话，请检查会话是否可用。'));
      if (id === 5) {
        const failed = compactionFailure(error.data);
        if (error.code === -32601 && !relay.error) {
          failed.message = '当前 Codex 执行器不支持主动压缩。已完成的操作会保留，可以换新会话接续任务。';
          failed.compactionUnsupported = true;
        }
        return finish(failed);
      }
      if ((id === 3 || id === 6) && contextRecoveryAvailable() && (contextFailure(error.data) || contextFailure(relay.error))) {
        // A rejected turn/start never accepted the new prompt. Submit that
        // original input after compaction, rather than a generic continuation.
        if (beginCompaction('对话上下文已满，正在压缩后继续', true)) return;
      }
      return finish(relay.error || turnError(error.data));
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
            // Apply to resumed threads and older installed administrator workers
            // as well as the process defaults above.
            'agents.max_threads': agentThreads(maxThreads),
            'agents.max_depth': 1,
            'features.default_mode_request_user_input': true,
            ...(noCompaction ? noCompactionConfig : manageContext ? {
              model_auto_compact_token_limit: compactAt(contextUsage, autoCompact),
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
      if (sessionContinuation) onEvent({ type: 'rolledOver' });
      syncContextState();
      if (stopping) return;
      if (!noCompaction && compactFirst && threadId && !ephemeral) {
        beginCompaction('正在按要求整理上下文', true);
        return;
      }
      if (threadId && !ephemeral && callThreshold && contextCalls?.count >= callThreshold) {
        beginCompaction('接近单会话调用上限，正在提前整理', true);
        return;
      }
      if (!noCompaction && manageContext && contextUsage.used >= compactAt(contextUsage, autoCompact)) {
        beginCompaction('上下文即将用满，正在提前压缩', true);
        return;
      }
      startTurn(3, input);
    } else if (id === 3 || id === 6) {
      turnId = result.turn.id;
      setProgressRequest?.(requestProgress);
      clearTimeout(startTimer);
    } else if (id === 5 && compacting) {
      compacting.acknowledged = true;
      if (compacting.completed && !compacting.turnId) completeCompaction();
    }
  }

  function trackPendingTool(method, params) {
    const item = params.item;
    if (!isToolItem(item)) return;
    const key = params.threadId + ':' + item.id;
    if (method === 'item/started') pendingTools.add(key);
    else if (method === 'item/completed') {
      // A yielded PTY receipt is not process completion, including on
      // compatible workers that label that receipt as a completed item.
      const yielded = noCompaction && item.type === 'commandExecution' && item.processId != null &&
        !Number.isInteger(item.exitCode) && !['failed', 'declined', 'interrupted', 'cancelled'].includes(item.status);
      if (yielded) pendingTools.add(key);
      else if (pendingTools.delete(key) && noCompaction &&
          (waitingRollover || relay.error?.sessionRolloverRequired || pendingChildTerminals.has(params.threadId)) && item.type === 'commandExecution') {
        continuationReceipts.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text:
          '会话接续前收到的后台命令终态（已退出，请核对结果，避免重复执行）：' + JSON.stringify({
            threadId: params.threadId, command: item.command, status: item.status,
            exitCode: item.exitCode, output: item.aggregatedOutput,
          }) }] });
      }
    }
  }

  function childHasPendingTools(threadId) {
    return Array.from(pendingTools).some(key => key.startsWith(threadId + ':'));
  }

  function notification({ method, params }) {
    if (!activeThread || !params) return;
    if (params.threadId !== activeThread) {
      if (turnId) {
        // Child work may finish after the main model request reaches its limit.
        // Retain those public receipts before retiring the old app-server.
        if (noCompaction && knownChildren.has(params.threadId) && method === 'turn/completed') {
          const text = (params.turn?.items || []).filter(item => item.type === 'agentMessage' && item.phase !== 'commentary')
            .map(item => item.text || '').filter(Boolean).join('\n\n');
          continuationReceipts.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text:
            '会话接续前收到的子任务公开结果（来自该子任务，不代表完整工具记录或主任务完成）：' + JSON.stringify({
              threadId: params.threadId, status: params.turn?.status, text,
            }) }] });
        }
        if (noCompaction && knownChildren.has(params.threadId)) {
          trackPendingTool(method, params);
          if (method === 'turn/completed' && childHasPendingTools(params.threadId)) {
            // A child may finish its model turn while its yielded PTY is
            // still running. Keep its activity and app-server alive too.
            pendingChildTerminals.set(params.threadId, params);
            return;
          }
        }
        details.childEvent(method, params, activeThread);
        const deferred = pendingChildTerminals.get(params.threadId);
        if (deferred && !childHasPendingTools(params.threadId)) {
          pendingChildTerminals.delete(params.threadId);
          details.childEvent('turn/completed', deferred, activeThread);
        }
      }
      return;
    }
    const notificationTurn = params.turnId || params.turn?.id;
    if (notificationTurn && retiredTurns.has(notificationTurn)) return;
    if (method === 'serverRequest/resolved') {
      removeUserInput(typeof params.requestId + ':' + params.requestId);
      return;
    }
    if (method === 'thread/status/changed') {
      if (params.status?.type === 'active') {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      } else if (params.status?.type === 'idle' && turnId && !userInputRequests.size && !compacting && !automaticCompaction && !waitingRollover && !idleTimer) {
        // A missing terminal notification can otherwise leave a finished
        // thread looking busy until the thirty-minute turn limit.
        idleTimer = setTimeout(() => {
          if (relay.terminalError || (!failure && answer.hasFinal())) finish();
          else finish(new Error('会话已空闲，未收到完整结果。请核对进度后继续。'));
        }, 5000);
      }
      return;
    }
    if (method === 'thread/compacted') {
      if (compacting) {
        compacting.completed = true;
        if (!compacting.turnId && params.turnId) retiredTurns.add(params.turnId);
        if (compacting.acknowledged && !compacting.turnId) completeCompaction();
      } else if (automaticCompaction) {
        automaticCompaction = undefined;
        failure = undefined;
        relay.error = undefined;
        reconnected(false);
        preemptiveRecoveryReady = false;
        relayContextUsage = undefined;
        syncContextState();
        clearTimeout(compactTimer);
        compactTimer = undefined;
        details.turnEvent(method, params);
        onEvent({ type: 'compacted' });
        setProgressRequest?.(requestProgress);
        onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
      }
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      // Compatible app-server wrappers may omit turnId on this thread-scoped
      // notification. Never accept another thread's usage or retired turns.
      if (!compacting && !automaticCompaction && (!params.turnId || params.turnId === turnId)) {
        const usage = { used: params.tokenUsage?.last?.totalTokens,
          limit: noCompaction ? contextPolicy.contextWindow : params.tokenUsage?.modelContextWindow };
        if (noCompaction) params = { ...params, tokenUsage: { ...params.tokenUsage,
          modelContextWindow: contextPolicy.contextWindow } };
        relayContextUsage = validContextUsage(usage) ? usage : undefined;
        // Only fresh, scoped usage may authorize another proactive recovery.
        // Repeated context errors without progress retain the single-attempt guard.
        preemptiveRecoveryReady = Boolean(relayContextUsage && usage.used >= compactAt(usage, autoCompact));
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
    if (noCompaction && params.item?.type === 'contextCompaction') {
      // A compatible worker that ignores the local disable settings must not
      // leak a summary upstream. Stop before treating its summary as task work;
      // without a fresh ordinary request boundary, automatic replacement could
      // omit tools the worker executed after the last captured request.
      if (method === 'item/started') {
        return finish(new Error('执行器未能关闭上下文压缩，已保留进度。请检查执行器设置。'), true);
      }
      return;
    }
    trackPendingTool(method, params);
    if (params.item?.type === 'contextCompaction') {
      if (method === 'item/started') {
        if (!compacting) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
          automaticCompaction = params.item.id;
          setProgressRequest?.(null);
          resolveProgress();
          onEvent({ type: 'compaction', reason: 'Codex 自动整理上下文' });
          preemptiveRecoveryReady = false;
          relayContextUsage = undefined;
          syncContextState();
          onEvent({ type: 'status', text: '上下文即将用满，正在压缩' });
        }
        compactDeadline();
      } else if (method === 'item/completed' && !compacting && automaticCompaction) {
        automaticCompaction = undefined;
        failure = undefined;
        relay.error = undefined;
        reconnected(false);
        preemptiveRecoveryReady = false;
        relayContextUsage = undefined;
        syncContextState();
        clearTimeout(compactTimer);
        compactTimer = undefined;
        onEvent({ type: 'compacted' });
        setProgressRequest?.(requestProgress);
        onEvent({ type: 'status', text: '上下文已压缩，正在继续' });
      }
    }
    // This deadline covers only a broken model connection. Metadata, repeated
    // retry notices and unrelated child threads cannot keep it alive. Actual
    // model/tool progress ends it, so long commands keep their normal limits.
    if (modelProgress(method, params)) {
      reconnected();
      // The last full message can be delivered just after the idle state.
      // It should let the idle fallback succeed, not disable it.
      if (method !== 'item/completed') {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      const source = method.startsWith('item/commandExecution/') || isToolItem(params.item) ? 'tool' : 'model';
      onEvent({ type: 'pulse', source });
      if (!method.startsWith('item/reasoning/') && params.item?.type !== 'reasoning') visibleProgress();
    }
    if (method === 'item/started' && isToolItem(params.item)) answer.beforeTool();
    // A failed model turn can coexist with a still-running PTY or child.
    // Keep their activity live until the independent terminal notification.
    if (!(noCompaction && (waitingRollover || relay.error?.sessionRolloverRequired) && method === 'turn/completed' &&
        (pendingTools.size || runningAgents))) details.turnEvent(method, params);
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
        // Waiting is governed by the original active execution budget; late
        // main-model reconnect notices cannot impose a shorter tool deadline.
        if (waitingRollover) break;
        if (relay.terminalError) return finish(compacting || automaticCompaction
          ? compactionFailure(params.error) : relay.terminalError, Boolean(params.willRetry));
        if (params.willRetry) {
          if (!userInputRequests.size && !reconnectTimer) {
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
        // The main request can terminate after a relay failure has already
        // started waiting. Its late terminal event cannot cancel that handoff.
        if (waitingRollover && beginRollover(waitingRollover)) return;
        if (relay.terminalError) {
          for (const item of params.turn.items || []) answer.itemText(item, true);
          return finish(compacting || automaticCompaction ? compactionFailure(params.turn.error) : relay.terminalError);
        }
        if (params.turn.status === 'interrupted') return finish(aborted());
        if (params.turn.status !== 'completed') {
          if (compacting || automaticCompaction) return finish(compactionFailure(params.turn.error));
          if (contextRecoveryAvailable() && (contextFailure(relay.error) || contextFailure(failure) || contextFailure(params.turn.error))) {
            if (beginCompaction(relay.error?.nearCallLimit ? '接近单会话调用上限，正在提前整理'
              : relay.error?.preemptiveCompaction ? '上下文即将用满，正在提前压缩' : relay.error?.sessionTurnLimitExceeded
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
  const relayFailure = () => {
    if (!relay.terminalError && noCompaction && relay.error?.sessionRolloverRequired && beginRollover()) return;
    finish(compacting || automaticCompaction ? compactionFailure()
      : relay.terminalError || relay.error || new Error('模型连接中断，请稍后重试。'), true);
  };
  const relayProgress = () => {
    if (stopping) return;
    clearTimeout(idleTimer);
    idleTimer = undefined;
    onEvent({ type: 'pulse', source: 'model' });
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
    onEvent({ type: 'status', text: upstreamRetryStatus(event.detail) });
  };
  const disconnect = () => finish(compacting || automaticCompaction ? compactionFailure(undefined,
    '压缩时 Codex 连接中断。已完成的操作会保留，可以换新会话接续任务。') : new Error('Codex 连接意外中断。'));
  startTimer = setTimeout(() => finish(new Error('Codex 启动超时。'), true), 60_000);
  resumeTurnTimer();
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
        const params = message.params;
        if (failure === relay.terminalError && failure?.upstreamOutputStarted &&
            params?.threadId === activeThread && (params.turnId || params.turn?.id) === turnId) {
          // The relay can observe a reconnect before stdout drains. Retain the
          // text already generated for this turn while the CLI shuts down.
          if (message.method === 'item/agentMessage/delta' || message.method === 'item/plan/delta') {
            answer.append(params.itemId, params.delta);
          } else if (['item/started', 'item/completed'].includes(message.method)) {
            answer.itemText(params.item, message.method === 'item/completed');
          } else if (message.method === 'turn/completed') {
            for (const item of params.turn.items || []) answer.itemText(item, true);
          }
        }
        if (message.method === 'turn/completed' && params?.turn?.id === turnId) {
          clearTimeout(interruptTimer);
          child.stdin.end();
        }
        return;
      }
      if (message.id == null) notification(message);
      else if (message.method === 'item/tool/requestUserInput') userInputRequest(message);
      else if (message.method) send(denyRequest(message));
      else response(message);
    } catch {
      finish(new Error('无法处理 Codex 的响应。'), true);
    }
  });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const capabilities = setMode ? { experimentalApi: true } : undefined;
  if (relay.failureSignal?.aborted) relayFailure();
  else {
    if (legacyHostSocket) send([relay.token, args]);
    send({ id: 1, method: 'initialize', params: { clientInfo, capabilities } });
  }
  const exit = await closed;
  const hadPendingUserInputs = userInputRequests.size > 0;
  // Some transports close cleanly after a complete final item without forwarding
  // turn/completed. Accept only this turn's terminal answer, with no work pending.
  if (!stopping && !failure && !relay.error && exit.code === 0 && !exit.signal &&
      !compacting && !automaticCompaction && !hadPendingUserInputs && !pendingTools.size && answer.hasFinal()) {
    stopping = true;
  }
  if (!stopping) {
    const diagnostic = Object.freeze({
      category: 'cli_exit',
      transport: legacyHostSocket ? 'host' : rootAccess ? 'admin' : 'sandbox',
      phase: compacting || automaticCompaction ? 'compaction' : hadPendingUserInputs ? 'user_input'
        : pendingTools.size ? 'tool' : 'reply',
      ...(Number.isSafeInteger(exit.code) ? { exitCode: exit.code } : {}),
      ...(processSignals.has(exit.signal) ? { signal: exit.signal } : {}),
    });
    failure ||= compacting || automaticCompaction ? compactionFailure(undefined,
      'Codex 在完成上下文压缩前退出。已完成的操作会保留，可以换新会话接续任务。')
      : relay.terminalError || new Error('Codex 在完成回复前退出。已完成的操作会保留，请核对进度后继续。');
    failure.cliExit = diagnostic;
    console.warn('Codex 执行器提前退出', JSON.stringify(diagnostic));
  }
  pauseTurnTimer();
  if (budget) budget.remaining = turnTimeRemaining;
  clearUserInputs();
  clearTimeout(idleTimer);
  setProgressRequest?.(null);
  resolveProgress();
  signal?.removeEventListener('abort', abort);
  relay.failureSignal?.removeEventListener('abort', relayFailure);
  relay.progressEvents?.removeEventListener('progress', relayProgress);
  relay.retryEvents?.removeEventListener('retry', relayRetry);
  for (const timer of [startTimer, turnTimer, compactTimer, reconnectTimer, interruptTimer, terminateTimer, killTimer]) clearTimeout(timer);
  lines.close();
  details.finish(!!failure || !stopping);
  if (failure) throw failure;
}
