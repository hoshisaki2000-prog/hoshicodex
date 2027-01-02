import { randomUUID } from 'node:crypto';
import { normalizeUserInputQuestions } from './user-input.mjs';

// A compatibility fallback for models that ask for a direction in prose even
// though the native blocking tool is available. Only inspect public assistant
// text, never reasoning, tool output or quoted examples.
const listItem = /^ {0,3}(?:[-*+•]\s+|(?:[0-9０-９]{1,2}|[A-Ha-h])(?:[.)]\s+|[、．）]\s*))(\S.*)$/u;
const clean = text => text.trim().replace(/^#{1,6}\s+/, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

function asksForChoice(text) {
  if (!text || text.length > 1000) return false;
  if (/^我(?:们)?(?:已(?:经)?|会|将)?(?:决定|选择|倾向)/u.test(text) && !/[你您？?]/u.test(text)) return false;
  const chinese = /(?:哪(?:个|一|项|种|条|部分|方面)|什么方向|(?:先|优先)做什么|从哪(?:里|儿)开始|怎么(?:继续|推进|安排)|选(?:择|一)|决定|偏好|倾向)/u.test(text) &&
    /(?:你|您|想|希望|要|需要|请选择|选一|决定|确认|先|优先|这轮|本轮|接下来|继续|偏好|倾向)/u.test(text) &&
    /[？?：:]$|(?:请选择|请选一|选一个|选一项)/u.test(text);
  const english = /(?:\b(?:which|what)\b.*\b(?:would you|do you|should we|should I|prefer|like|want)\b|\b(?:choose|select|pick)\b.*\b(?:one|option|direction|approach|priority)\b)/i.test(text) &&
    /[?：:]$|\b(?:please choose|please select|pick one)\b/i.test(text);
  return chinese || english;
}

function canPauseEarly(question, options) {
  if (!/[？?]$|(?:请选择|请选一|\bplease (?:choose|select|pick)\b)/iu.test(question)) return false;
  return options.every(({ label }) => {
    // A streaming prefix can end in an untouched list marker or mid-phrase.
    // Require at least a word and no obvious dangling separator for a pause.
    const characters = label.match(/[\p{L}\p{N}]/gu);
    return characters?.length >= 2 && !/[,，、；：:…—-]$|\.{2,}$|(?:以及|并且)$|\b(?:and|or|with)\s*$/iu.test(label);
  });
}

export function parseClarificationQuestions(text, { trailing = false } = {}) {
  if (typeof text !== 'string' || text.length > 128_000) return null;
  let fence;
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  const lines = raw.map(line => {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (fence[0] === delimiter[1][0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = undefined;
      return null;
    }
    return fence || /^\s*>|^ {4}\S/.test(line) ? null : line;
  });
  const questions = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index] == null || !listItem.test(lines[index])) continue;
    let before = index - 1;
    while (before >= 0 && lines[before]?.trim() === '') before--;
    let question = clean(lines[before] || '');
    if (/^(?:可选(?:方向|项)?|选项|options|choices)[：:]$/i.test(question)) {
      before--;
      while (before >= 0 && lines[before]?.trim() === '') before--;
      question = clean(lines[before] || '');
    }
    const options = [];
    let current;
    let end = index;
    for (; end < lines.length; end++) {
      const line = lines[end];
      if (line == null) break;
      if (!line.trim()) continue;
      const match = line.match(listItem);
      if (match) {
        current = { label: clean(match[1]), description: '' };
        options.push(current);
      } else if (/^\s{2,}\S/.test(line) && current) {
        current.description += (current.description ? '\n' : '') + clean(line);
      } else break;
    }
    index = Math.max(index, end - 1);
    if (!asksForChoice(question) || options.length < 2 || options.length > 8) continue;
    const context = lines.slice(trailing ? 0 : Math.max(0, before - 2), before + 1).join('\n');
    const quoted = /(?:示例|举例|例如|常见问答|引用|原文|(?:此前|之前|刚才|曾经).*(?:问|选)|你已(?:经)?选择|用户(?:曾|之前)?问|example|quoted|you (?:already )?(?:chose|selected))/iu.test(context);
    if (quoted) {
      if (trailing) return null;
      continue;
    }
    if (trailing && (!canPauseEarly(question, options) || raw.slice(end).some(line => line.trim()))) return null;
    questions.push({ id: 'direction_' + (questions.length + 1), header: '选择方向',
      question, isOther: true, isSecret: false, options });
    if (questions.length > 3) return null;
  }
  return questions.length ? normalizeUserInputQuestions(questions) : null;
}

export function findUserInputTool(body) {
  function find(list, namespace) {
    if (!Array.isArray(list)) return null;
    for (const tool of list) {
      if (!tool || typeof tool !== 'object') continue;
      if (tool.type === 'namespace') {
        const nested = find(tool.tools, tool.name);
        if (nested) return nested;
      } else if (tool.type === 'function' && tool.name === 'request_user_input') {
        return { name: tool.name, ...(namespace || tool.namespace ? { namespace: namespace || tool.namespace } : {}) };
      }
    }
    return null;
  }
  if (body?.tool_choice === 'none') return null;
  return find(body?.tools) || (Array.isArray(body?.input) ?
    body.input.map(item => item?.type === 'additional_tools' && find(item.tools)).find(Boolean) : null) || null;
}

export const isUserInputCall = item => item?.type === 'function_call' && item.name === 'request_user_input';

export function createClarificationCall(body, text, options) {
  const tool = findUserInputTool(body);
  if (!tool) return null;
  const questions = parseClarificationQuestions(text, options);
  if (!questions) return null;
  return { id: 'fc_' + randomUUID(), type: 'function_call', call_id: 'call_' + randomUUID(),
    ...tool, arguments: JSON.stringify({ questions }), status: 'completed' };
}
