// Track public task state only. Questions and answers never enter notifications.
export function createTaskAlerts() {
  let running = new Set();
  const seenQuestions = new Map();
  return {
    reset() {
      running.clear();
      seenQuestions.clear();
    },
    observe(chats) {
      const waiting = [];
      const finished = [];
      for (const chat of chats) {
        if (chat.running && typeof chat.pendingInput === 'string' && chat.pendingInput) {
          let seen = seenQuestions.get(chat.id);
          if (!seen) seenQuestions.set(chat.id, seen = new Set());
          if (!seen.has(chat.pendingInput)) waiting.push({ kind:'input', chat });
          seen.add(chat.pendingInput);
        }
        if (running.has(chat.id) && !chat.running && ['done','error'].includes(chat.status)) {
          finished.push({ kind:'result', chat });
        }
      }
      running = new Set(chats.filter(chat => chat.running).map(chat => chat.id));
      return [...waiting, ...finished];
    },
  };
}

export function describeTaskAlerts(events) {
  if (!events.length) return null;
  const waiting = events.filter(event => event.kind === 'input');
  const finished = events.filter(event => event.kind === 'result');
  const target = (waiting[0] || finished[0]).chat;
  const status = waiting.length && finished.length
    ? waiting.length + ' 个任务等待你回答，' + finished.length + ' 个任务已有结果'
    : waiting.length ? waiting.length > 1 ? waiting.length + ' 个任务等待你回答' : '任务等待你回答'
    : finished.length > 1 ? finished.length + ' 个任务已有结果'
    : target.status === 'error' ? '任务遇到问题' : '任务已有结果';
  return { target, status, text:events.length === 1 ? status + ' · ' + target.title.slice(0,48) : status };
}

export function mergeTaskAlerts(previous, incoming, chats) {
  // A question answered in another tab must not reappear when this tab returns.
  const current = new Map(chats.map(chat => [chat.id,chat]));
  const combined = new Map();
  for (const event of [...previous, ...incoming]) {
    if (event.kind === 'input' && (!current.get(event.chat.id)?.running ||
        current.get(event.chat.id)?.pendingInput !== event.chat.pendingInput)) continue;
    combined.set(event.kind + ':' + event.chat.id, event);
  }
  return [...combined.values()];
}
