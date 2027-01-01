import { basename, relative, resolve } from 'node:path';

// Only report known tool labels. Command lines, outputs, and reasoning items
// must never enter the activity stream.
const toolStatus = new Map([
  ['commandExecution', ['command', '执行命令']],
  ['fileChange', ['edit', '修改文件']],
  ['webSearch', ['web', '搜索网页']],
  ['imageView', ['image', '查看图片']],
  ['imageGeneration', ['image', '生成图片']],
  ['mcpToolCall', ['tool', '调用工具']],
  ['dynamicToolCall', ['tool', '调用工具']],
  ['collabAgentToolCall', ['agent', '协同处理']],
  ['subAgentActivity', ['agent', '协同处理']],
  ['contextCompaction', ['compact', '压缩上下文']],
  ['sleep', ['status', '等待']],
  ['plan', ['plan', '编写方案']],
]);

export function isToolItem(item) {
  return item?.type !== 'plan' && toolStatus.has(item?.type);
}

const commandKinds = new Map([
  ['read', ['read', '读取文件']],
  ['listFiles', ['list', '列出文件']],
  ['search', ['search', '搜索文件']],
]);
const agentActions = new Map([
  ['spawnAgent', '启动子智能体'], ['started', '启动子智能体'],
  ['wait', '等待子智能体'], ['completed', '子智能体完成任务'],
  ['sendInput', '发送协作消息'], ['sendMessage', '发送协作消息'],
  ['followupTask', '分配后续任务'], ['resumeAgent', '恢复子智能体'],
  ['closeAgent', '关闭子智能体'], ['interruptAgent', '中断子智能体'],
  ['interrupted', '中断子智能体'], ['listAgents', '查看子智能体'],
]);
const commands = new Set([
  'cat', 'ls', 'find', 'rg', 'grep', 'sed', 'awk', 'head', 'tail', 'wc', 'stat', 'pwd',
  'git', 'node', 'npm', 'pnpm', 'yarn', 'bun', 'python', 'python3', 'pytest', 'go',
  'cargo', 'rustc', 'make', 'cmake', 'java', 'gcc', 'which', 'command', 'date',
  'curl', 'wget', 'dig', 'openssl', 'ssh', 'scp', 'rsync', 'tar', 'unzip', 'gzip',
  'df', 'du', 'free', 'ps', 'top', 'id', 'whoami', 'uname', 'uptime', 'ss', 'ip',
  'systemctl', 'journalctl', 'docker', 'nginx', 'haproxy', 'certbot', 'sleep',
]);
const maxActivities = 300;
const maxFiles = 60;
const maxDiff = 32_000;
const perFile = 12_000;
const maxAgents = 12;

// Each CLI turn publishes a cumulative snapshot. Merge it with the frozen
// previous rounds, never with an earlier partial snapshot of this same turn.
export function mergeRounds(previous, current) {
  const result = { ...previous, ...current };
  // Usage belongs to the current snapshot; compaction deliberately clears it.
  if (!current.usage) delete result.usage;
  if (previous.activity && current.activity) {
    const offset = previous.activity.at(-1)?.seq || 0;
    const events = current.activity.map(event => ({ ...event, seq: offset + event.seq }));
    result.activity = previous.activity.concat(events).slice(-maxActivities);
  }
  if (previous.agents && current.agents) {
    const agents = new Map([...previous.agents, ...current.agents].map(agent => [agent.id, agent]));
    result.agents = [...agents.values()].slice(-maxAgents);
  }
  if (previous.changes && current.changes) {
    const files = new Map(previous.changes.map(file => [file.path, file]));
    for (const file of current.changes) {
      const old = files.get(file.path);
      files.delete(file.path);
      files.set(file.path, old ? {
        ...file, added: old.added + file.added, removed: old.removed + file.removed,
        diff: preview([old.diff, file.diff].filter(Boolean).join('\n'), perFile),
      } : file);
    }
    let budget = maxDiff;
    result.changes = [...files.values()].slice(-maxFiles).map(file => {
      const diff = preview(file.diff, budget);
      budget = Math.max(0, budget - diff.length);
      return { ...file, diff };
    });
  }
  return result;
}

function preview(value, limit) {
  if (typeof value !== 'string' || !value) return '';
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

function workspacePath(cwd, value) {
  if (!value || typeof value !== 'string' || /[\\\x00-\x1f\x7f]/.test(value)) return;
  const path = relative(cwd, resolve(cwd, value));
  if (!path || path.length > 512 || path.split('/').some(part => part.startsWith('.') || part === 'node_modules')) return;
  return path;
}

function commandName(command) {
  if (typeof command !== 'string') return;
  // The CLI sometimes wraps the original command in "/bin/bash -lc '…'".
  const inner = command.trimStart().replace(/^(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh)\s+-l?c\s+['"]?/, '');
  const match = /^(?:sudo\s+(?:-n\s+)?)?(?:\/(?:usr\/)?(?:local\/)?s?bin\/)?([\w-]+)(?=\s|$|['"])/.exec(inner);
  if (commands.has(match?.[1])) return match[1];
}

function fileName(cwd, value) {
  const path = workspacePath(cwd, value);
  if (!path) return;
  const name = basename(path);
  if (!/^[\p{L}\d][\p{L}\d_.-]{0,62}\.(?:[cm]?[jt]sx?|py|go|rs|html|css|vue|md|txt|json|yaml|yml|sh|conf|sql|php|png|jpe?g|webp)$/iu.test(name)) return;
  if (/secret|passw|credential|token|key|auth|sk-|[a-z0-9]{24}|密码|密钥/i.test(name)) return;
  return name;
}

function toolSummary(cwd, item) {
  let [kind, text] = toolStatus.get(item.type);
  let subject;
  let count;
  if (kind === 'command') {
    const action = item.commandActions?.[0];
    if (commandKinds.has(action?.type)) [kind, text] = commandKinds.get(action.type);
    if (kind === 'read' && action.path) {
      subject = fileName(cwd, resolve(item.cwd || cwd, action.path));
    }
    subject ||= commandName(action?.command) || commandName(item.command);
  } else if (kind === 'edit') {
    count = item.changes?.length;
    if (count === 1) subject = fileName(cwd, item.changes[0].path);
  } else if (kind === 'agent') {
    text = agentActions.get(item.tool || item.kind) || text;
  } else if (kind === 'web' && item.action?.type === 'openPage') {
    text = '查看网页';
  } else if (item.type === 'imageView') {
    subject = fileName(cwd, item.path);
  }
  const summary = { kind, text };
  if (subject) summary.subject = subject;
  if (count) summary.count = count;
  if (Number.isSafeInteger(item.exitCode)) summary.exitCode = item.exitCode;
  return summary;
}

function resultStatus(item) {
  if (['interrupted', 'cancelled'].includes(item.status) || item.kind === 'interrupted') return 'interrupted';
  if (['failed', 'declined', 'errored'].includes(item.status) || item.success === false ||
      item.result?.isError || item.error || (Number.isInteger(item.exitCode) && item.exitCode !== 0)) return 'failed';
  return 'completed';
}

function fileDiff(path, kind, diff) {
  let added = 0;
  let removed = 0;
  for (let i = 0; i < diff.length; ) {
    if (diff[i] === '+') added++;
    if (diff[i] === '-') removed++;
    const end = diff.indexOf('\n', i);
    if (end < 0) break;
    i = end + 1;
  }
  return { path, kind, added, removed, diff: preview(diff, perFile) };
}

function headerPath(cwd, header) {
  if (header === '/dev/null') return null;
  return workspacePath(cwd, header.replace(/^[ab]\//, ''));
}

// The CLI reports a cumulative diff for each turn, even outside a Git repo.
// Count +/- only after the headers, including source lines starting with +++.
function parseDiff(cwd, diff) {
  const files = new Map();
  for (const section of diff.split(/^diff --git /m, maxFiles + 1)) {
    const header = /^--- (.+)\n\+\+\+ (.+)$/m.exec(section);
    if (!header) continue;
    const oldPath = headerPath(cwd, header[1]);
    const newPath = headerPath(cwd, header[2]);
    if (oldPath === undefined || newPath === undefined || !(oldPath || newPath)) continue;
    let kind = 'update';
    if (!oldPath) kind = 'add';
    else if (!newPath) kind = 'delete';
    else if (oldPath !== newPath) kind = 'rename';
    const path = newPath || oldPath;
    const hunks = section.slice(header.index + header[0].length + 1);
    files.set(path, fileDiff(path, kind, hunks));
  }
  return files;
}

// File-change items arrive before the cumulative diff. For adds/deletes
// their "diff" contains the raw file; only updates already contain hunks.
function patchItem(cwd, change) {
  const moved = change.kind?.move_path || change.kind?.movePath;
  const path = workspacePath(cwd, moved || change.path);
  if (!path || (moved && !workspacePath(cwd, change.path))) return;
  const kind = moved ? 'rename' : change.kind?.type;
  if (!['add', 'delete', 'update', 'rename'].includes(kind)) return;
  let diff = change.diff || '';
  if (moved) diff = diff.split('\n\nMoved to: ')[0];
  if (diff && (kind === 'add' || kind === 'delete')) {
    const added = kind === 'add';
    let count = diff.endsWith('\n') ? 0 : 1;
    for (let i = diff.indexOf('\n'); i >= 0; i = diff.indexOf('\n', i + 1)) count++;
    const raw = preview(diff, perFile).replace(/\n$/, '');
    const range = added ? '-0,0 +1,' + count : '-1,' + count + ' +0,0';
    diff = '@@ ' + range + ' @@\n' + raw.replace(/^/gm, added ? '+' : '-') + '\n';
    return { path, kind, added: added ? count : 0, removed: added ? 0 : count, diff: preview(diff, perFile) };
  }
  return fileDiff(path, kind, diff);
}

function agentStatus(status) {
  if (status === 'completed') return 'completed';
  if (['errored', 'failed', 'notFound'].includes(status)) return 'failed';
  if (['interrupted', 'shutdown'].includes(status)) return 'interrupted';
  return 'running';
}

export function createTurnDetails(cwd, onEvent) {
  // Track only this turn's agents. Each child has its own cumulative diff.
  const agents = new Map();
  const changes = new Map();
  // Map replacement preserves start order even when concurrent tools finish
  // out of order. Each published snapshot keeps its own immutable entries.
  const activity = new Map();
  let sequence = 0;
  let steps = [];
  let usage;

  function publish() {
    const details = {};
    if (activity.size) details.activity = Array.from(activity.values());
    if (agents.size) details.agents = Array.from(agents.values());
    if (steps.length) details.steps = steps;
    if (usage) details.usage = usage;
    const files = new Map();
    for (const group of changes.values()) {
      for (const [path, file] of group) {
        if (files.size === maxFiles) break;
        files.set(path, file);
      }
    }
    if (files.size) {
      let budget = maxDiff;
      details.changes = Array.from(files.values(), file => {
        const diff = preview(file.diff, budget);
        budget = Math.max(0, budget - diff.length);
        return { ...file, diff };
      });
    }
    onEvent({ type: 'details', details });
  }

  function reportStatus() {
    const current = Array.from(activity.values()).findLast(event => event.status === 'running');
    let text = '正在等待模型继续';
    if (current) text = current.kind === 'commentary' ? '正在更新进度' : '正在' + current.text;
    onEvent({ type: 'status', text });
  }

  function record(key, summary, status, startedAt, completedAt) {
    const previous = activity.get(key);
    if (previous && previous.status !== 'running') return;
    const at = previous?.at ?? startedAt ?? Date.now();
    const entry = { ...previous, ...summary, seq: previous?.seq ?? ++sequence, at, status };
    if (status !== 'running') entry.endedAt = Math.max(at, completedAt ?? Date.now());
    activity.set(key, entry);
    if (activity.size > maxActivities) {
      // Keep outstanding tools so their completion can update the same row.
      const oldest = Array.from(activity).find(([, event]) => event.status !== 'running');
      activity.delete(oldest?.[0] ?? activity.keys().next().value);
    }
    if (!previous || status !== 'running') reportStatus();
    publish();
  }

  function commentary(id, text, completed = false) {
    if (!id || !text) return;
    const key = 'commentary:' + id;
    const summary = { kind: 'commentary', text: preview(text, 3000) };
    if (!completed && activity.get(key)?.text === summary.text) return;
    record(key, summary, completed ? 'completed' : 'running');
  }

  function closeActivity(status, threadId) {
    let changed = false;
    for (const [key, event] of activity) {
      if (event.status !== 'running' || (threadId && !key.startsWith(threadId + ':'))) continue;
      activity.set(key, { ...event, status, endedAt: Math.max(event.at, Date.now()) });
      changed = true;
    }
    if (changed) reportStatus();
    return changed;
  }

  function updateAgent(id, { name, status, task, result }) {
    if (!id || typeof id !== 'string' || id.length > 128) return;
    const previous = agents.get(id);
    if (!previous && agents.size >= maxAgents) return;
    const next = {
      id, name: preview(name, 70) || previous?.name || '子智能体 ' + (agents.size + 1),
      status: status || previous?.status || 'running',
      task: preview(task, 300) || previous?.task,
      result: preview(result, 1200) || previous?.result,
      updatedAt: Date.now(),
    };
    if (next.status === 'running') delete next.result;
    agents.set(id, next);
  }

  function trackAgents(item) {
    if (item.type === 'subAgentActivity') {
      const name = item.agentPath?.split('/').at(-1)?.replaceAll('_', ' ');
      const status = agentStatus(item.kind);
      updateAgent(item.agentThreadId, { name, status });
    } else {
      const states = item.agentsStates || {};
      const ids = new Set([...(item.receiverThreadIds || []), ...Object.keys(states)]);
      for (const id of ids) {
        const state = states[id];
        const status = state && agentStatus(state.status);
        updateAgent(id, {
          status,
          task: item.tool === 'spawnAgent' ? item.prompt : undefined,
          result: status === 'completed' ? state.message : undefined,
        });
      }
    }
  }

  function trackFiles(method, { threadId, item, diff }) {
    if (method === 'turn/diff/updated') {
      const files = parseDiff(cwd, diff);
      if (files.size || !diff) changes.set(threadId, files);
    } else if (method === 'item/completed' && item.type === 'fileChange' && item.status === 'completed') {
      const files = changes.get(threadId) || new Map();
      for (const change of item.changes || []) {
        if (files.size === maxFiles) break;
        const file = patchItem(cwd, change);
        if (file) files.set(file.path, file);
      }
      changes.set(threadId, files);
    }
  }

  function trackItem(method, params) {
    const { item, threadId } = params;
    if (!item?.id || !toolStatus.has(item.type)) return;
    const key = threadId + ':' + item.id;
    const completed = method === 'item/completed';
    const previous = activity.get(key);
    if (previous && (!completed || previous.status !== 'running')) return;
    if (completed) {
      trackFiles(method, params);
      if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') trackAgents(item);
    }
    const endedAt = params.completedAtMs ?? item.completedAtMs ?? Date.now();
    const estimated = completed && item.durationMs > 0 ? endedAt - item.durationMs : endedAt;
    const at = params.startedAtMs ?? item.startedAtMs ?? estimated;
    const summary = toolSummary(cwd, item);
    if (summary.kind === 'agent') {
      const ids = new Set([item.agentThreadId, ...(item.receiverThreadIds || []), ...Object.keys(item.agentsStates || {})]);
      summary.agentIds = Array.from(ids).filter(id => agents.has(id));
    }
    // Completion notifications may carry just the result, without the
    // parsed command actions supplied by the initial notification.
    if (previous && item.type === 'commandExecution' && !item.commandActions?.length) {
      summary.kind = previous.kind;
      summary.text = previous.text;
      if (previous.subject) summary.subject = previous.subject;
    }
    record(key, summary, completed ? resultStatus(item) : 'running', at, endedAt);
  }

  function childEvent(method, params, rootId) {
    if (method === 'thread/started') {
      const thread = params.thread;
      const spawn = thread.source?.subAgent?.thread_spawn;
      if ((thread.parentThreadId || spawn?.parent_thread_id) !== rootId) return;
      updateAgent(thread.id, { name: thread.agentNickname || spawn?.agent_nickname });
      publish();
      return;
    }
    if (!agents.has(params.threadId)) return;
    if (method === 'item/started' || method === 'item/completed') return trackItem(method, params);
    if (method === 'turn/diff/updated') {
      trackFiles(method, params);
      publish();
    } else if (method === 'turn/completed') {
      const message = params.turn.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary');
      const status = agentStatus(params.turn.status);
      closeActivity(status, params.threadId);
      updateAgent(params.threadId, { status, result: message?.text });
      publish();
    }
  }

  function turnEvent(method, params) {
    if (method === 'item/started' || method === 'item/completed') {
      if (method === 'item/completed' && params.item?.type === 'contextCompaction') usage = undefined;
      return trackItem(method, params);
    }
    if (method === 'turn/diff/updated') {
      trackFiles(method, params);
    } else if (method === 'turn/plan/updated') {
      steps = params.plan.slice(0, 30).map(entry => ({ text: preview(entry.step, 240), status: entry.status }));
      return record('plan:' + (sequence + 1), { kind: 'plan', text: '更新计划' }, 'completed');
    } else if (method === 'turn/completed') {
      if (!closeActivity(agentStatus(params.turn.status))) return;
    } else if (method === 'thread/compacted') {
      usage = undefined;
    } else if (method === 'thread/tokenUsage/updated') {
      const used = params.tokenUsage?.last?.totalTokens;
      const limit = params.tokenUsage?.modelContextWindow;
      if (!Number.isSafeInteger(used) || used < 0) return;
      usage = { used };
      if (Number.isSafeInteger(limit) && limit > 0) usage.limit = limit;
    } else return;
    publish();
  }

  function finish(interrupted) {
    let changed = closeActivity(interrupted ? 'interrupted' : 'completed');
    for (const agent of agents.values()) {
      if (agent.status !== 'running') continue;
      updateAgent(agent.id, { status: 'interrupted' });
      changed = true;
    }
    if (interrupted && steps.some(step => step.status === 'inProgress')) {
      steps = steps.map(step => step.status === 'inProgress' ? { ...step, status: 'interrupted' } : step);
      changed = true;
    }
    if (changed) publish();
  }

  return { turnEvent, childEvent, commentary, finish };
}
