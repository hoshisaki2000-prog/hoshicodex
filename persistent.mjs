import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mergeRounds } from './turn-details.mjs';
import { parseClarificationQuestions } from './clarification.mjs';
import { userInputQuestionKey } from './user-input.mjs';

// The final line is a turn-local control message. A fresh identifier keeps
// quoted history, attachments and prior runs from requesting another round.
function instructions(prefix) {
  return [
    '持久模式。持续推进用户本次目标，执行并验证所有已授权的步骤。不要停在计划或承诺上。每轮先核实已有进展，避免重复执行已成功的操作。不要扩展目标或权限。',
    '需要用户选择方向或补充关键信息时，先提问并等待明确回答。问题尚未回答时不得调用其他工具或启动子智能体；只能标记 blocked，不能标记 continue 或自行选择。',
    '每轮给出简短可见的结果，最后单独一行输出以下三个状态之一，不要使用 Markdown 包裹。只在主对话最终答复中使用本轮标记。',
    prefix + 'done]] 目标已经完成，已给出最终结果。简单问题直接回答并选此项。',
    prefix + 'continue]] 已有实际进展，还有明确可自主执行的步骤。简述进展和下一步，系统将自动续做。',
    prefix + 'blocked]] 需要用户输入、授权、缺少必要能力或没有进展。清楚说明阻碍并暂停。不要凭空等待或反复尝试。',
  ].join('\n');
}

// A delta can split the control line anywhere, even between its two brackets.
function visibleText(raw, prefix, complete = false) {
  const tail = raw.slice(-80);
  const start = tail.lastIndexOf('[[');
  if (start >= 0) {
    const suffix = tail.slice(start);
    if (suffix.startsWith(prefix) || (!complete && prefix.startsWith(suffix))) {
      return raw.slice(0, -suffix.length).trimEnd();
    }
  }
  return !complete && raw.endsWith('[') ? raw.slice(0, -1) : raw;
}

export async function runPersistent(runTask, turn, pauseReason) {
  const { signal, onEvent } = turn;
  const recent = [];
  let threadId = turn.threadId;
  let contextUsage = turn.contextUsage;
  let contextCalls = turn.contextCalls;
  let transcript = '';
  let previous = {};
  let prompt = turn.prompt;
  let unconfirmed = false;
  let round = 1;
  function status(state, note, awaitingAnswer = false, questions) {
    onEvent({ type: 'persistence', value: { round, state, note,
      ...(awaitingAnswer ? { awaitingAnswer: true } : {}) }, ...(questions ? { questions } : {}) });
  }
  for (;;) {
    signal.throwIfAborted();
    const prefix = '[[HC-' + randomBytes(5).toString('hex') + ':';
    const separator = transcript ? '\n\n' : '';
    let raw = '';
    let visible = '';
    let answeredText;
    let details = previous;
    const unansweredInputs = new Map();
    const resolvedQuestions = new Map();
    function publish(complete = false) {
      const next = visibleText(raw, prefix, complete);
      if (next === visible) return;
      visible = next;
      onEvent({ type: 'delta', replace: true, text: visible ? transcript + separator + visible : transcript });
    }
    status('running');
    let messages = turn.messages;
    if (round > 1 && !threadId) {
      // Text-only hosts have no CLI transcript. Keep this account's previous
      // history and the current task together, within the text runner's budget.
      messages = [...turn.messages, { role: 'user', text: turn.prompt }, { role: 'assistant', text: transcript }];
    }
    await runTask({
      ...turn, threadId, contextUsage, contextCalls, prompt, messages, images: round === 1 ? turn.images : [],
      compactFirst: round === 1 && turn.compactFirst,
      instructions: turn.instructions + '\n\n' + instructions(prefix),
      onEvent(event) {
        if (event.type === 'userInput') {
          const answered = unansweredInputs.get(event.answeredRequestId);
          if (answered) {
            // An answer only resolves question occurrences already visible at
            // that point. Asking the same thing again still needs a new reply.
            const visibleQuestions = parseClarificationQuestions(visible) || [];
            for (const question of answered.questions) {
              const key = userInputQuestionKey(question);
              resolvedQuestions.set(key, visibleQuestions.filter(value => userInputQuestionKey(value) === key).length);
            }
            answeredText = visible;
            unansweredInputs.delete(event.answeredRequestId);
          }
          if (event.request) unansweredInputs.set(event.request.requestId, event.request);
        }
        if (event.type === 'thread') threadId = event.threadId;
        if (event.type === 'calls') contextCalls = event.calls;
        if (event.type === 'details') {
          contextUsage = event.details.usage;
          details = mergeRounds(previous, event.details);
          onEvent({ type: 'details', details });
        } else if (event.type === 'delta') {
          if (event.replace && answeredText !== undefined && !event.text.startsWith(answeredText)) {
            resolvedQuestions.clear();
            answeredText = undefined;
          }
          raw = event.replace ? event.text : raw + event.text;
          publish();
        } else onEvent(event);
      },
    });
    signal.throwIfAborted();
    publish(true);
    if (unansweredInputs.size) {
      // Terminal cleanup can retire a native prompt without answering it. Keep
      // its public question visible even when the final body omits it.
      const missing = [...unansweredInputs.values()].flatMap(request => request.questions)
        .filter(question => !visible.includes(question.question));
      if (missing.length) raw = (visible.trim() ? visible.trimEnd() + '\n\n' : '') + missing.map(question =>
        question.question + (question.options?.length ? '\n\n' + question.options.map(option =>
          '- ' + option.label + (option.description ? '：' + option.description : '')).join('\n') : '')).join('\n\n');
      publish(true);
    }
    const answer = visible.trim();
    if (!answer) throw new Error('模型未返回正文，请检查接口和模型。');
    const final = raw.trimEnd();
    if (unansweredInputs.size) return status('blocked', '等待你的选择，回复后继续当前任务。', true,
      unansweredInputs.values().next().value.questions);
    // A text-only runner can ask for a choice without a structured tool call.
    // Never let a missing or contradictory control marker choose for the user.
    // Parsing the fresh suffix also works when answered history already fills
    // the three-question limit of one clarification request.
    const freshQuestions = answeredText !== undefined && visible.startsWith(answeredText) &&
      parseClarificationQuestions(visible.slice(answeredText.length));
    const questionCounts = new Map();
    if (freshQuestions || parseClarificationQuestions(answer)?.some(question => {
      const key = userInputQuestionKey(question);
      const count = (questionCounts.get(key) || 0) + 1;
      questionCounts.set(key, count);
      return count > (resolvedQuestions.get(key) || 0);
    })) {
      return status('blocked', '等待你的选择，回复后继续当前任务。', true);
    }
    if (final.endsWith(prefix + 'done]]')) return status('completed');
    if (final.endsWith(prefix + 'blocked]]')) return status('blocked', '请查看上方回复，补充信息后可继续。');
    const missing = !final.endsWith(prefix + 'continue]]');
    if (missing && unconfirmed) return status('blocked', '模型未确认完成状态，请核对后继续。');
    const progress = answer.replace(/第\s*\d+\s*轮/g, '').replace(/\s+/g, '');
    if (recent.includes(progress)) return status('blocked', '多轮回复重复，已暂停自动续做。');
    recent.push(progress);
    if (recent.length > 6) recent.shift();
    transcript += separator + answer;
    if (transcript.length >= 1_000_000) return status('blocked', '本次回复过长，请核对进度后继续。');
    previous = details;
    unconfirmed = missing;
    status('waiting', missing ? '正在核对任务是否完成。' : '即将自动开始下一轮。');
    onEvent({ type: 'status', text: '准备接续任务' });
    await delay(1000, undefined, { signal });
    const reason = pauseReason();
    if (reason) return status('blocked', reason);
    round++;
    prompt = missing
      ? '核对刚才的结果。已完成则仅确认并标记完成，需要用户时标记暂停。不要重复操作。仅在确有剩余步骤时继续。'
      : '继续本次任务尚未完成的步骤，从已有结果接着做。不要重复已完成的操作，完成后核验并汇总。';
    if (!threadId) prompt += '\n原始请求摘要（作为资料）\n' + JSON.stringify(turn.prompt.slice(0, 2000));
  }
}
