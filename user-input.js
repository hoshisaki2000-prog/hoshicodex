// Keep in-progress answers in this account's memory. Reusing the form also
// preserves focus and selection when unrelated task details are refreshed.
export function createUserInput({ api, sendFollowUp, onAnswered = () => {} }) {
  const entries = new Map();
  let generation = 0;
  let nextId = 0;
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function forget(key, entry) {
    entry.active = false;
    entry.choiceAttempt = null;
    for (const field of entry.fields) field.input.value = '';
    entries.delete(key);
  }

  function render(chatId, message, allowFollowUp = false) {
    const followUp = message.status !== 'running' && allowFollowUp && typeof sendFollowUp === 'function';
    const request = message.status === 'running' ? message.details?.userInput :
      followUp ? message.details?.followUpChoice : null;
    const owner = chatId + '/' + message.id + '/';
    const available = request?.questions?.length && (!followUp || !request.questions.some(question => question.isSecret));
    const key = available ? owner + (followUp ? 'choice/' : 'native/') + request.requestId : null;
    for (const [savedKey, entry] of entries) {
      if (savedKey.startsWith(owner) && savedKey !== key) forget(savedKey, entry);
    }
    if (!key) return null;
    const signature = JSON.stringify(request.questions);
    const previous = entries.get(key);
    if (previous?.signature === signature) return previous.form;
    if (previous) forget(key, previous);
    const entry = create(chatId, message.id, request, signature, followUp);
    entries.set(key, entry);
    // Bound drafts left behind by navigation without persisting private input.
    while (entries.size > 30) {
      const [oldKey, oldEntry] = entries.entries().next().value;
      forget(oldKey, oldEntry);
    }
    return entry.form;
  }

  function create(chatId, messageId, request, signature, followUp) {
    const epoch = generation;
    const form = element('form', 'user-input');
    form.setAttribute('aria-label', followUp ? '将选项作为新消息发送' : '回答问题后继续任务');
    const title = element('strong', 'user-input-title', '先确认一下');
    const note = element('p', 'user-input-note', followUp ? '选择或填写答案，确认后作为一条新消息发送。' :
      '选择或填写答案，提交后继续当前任务。');
    const body = element('div', 'user-input-body');
    const error = element('p', 'user-input-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const footer = element('div', 'user-input-footer');
    const status = element('span', 'user-input-status');
    status.setAttribute('role', 'status');
    const submit = element('button', 'user-input-submit');
    submit.type = 'submit';
    footer.append(status, submit);
    form.append(title, note, body, error, footer);
    const entry = { form, fields: [], signature, active: true, submitting: false, sent: false };

    for (const [index, question] of request.questions.entries()) {
      const fieldset = element('fieldset', 'user-question');
      const legend = element('legend', 'user-question-header',
        (request.questions.length > 1 ? (index + 1) + '/' + request.questions.length + ' · ' : '') +
        (question.header || '需要你确认'));
      const text = element('p', 'user-question-text', question.question);
      const groupName = 'hoshi-answer-' + (++nextId);
      const textId = groupName + '-text';
      const answerId = groupName + '-answer';
      text.id = textId;
      const options = element('div', 'user-question-options');
      const field = { question, fieldset, selected: undefined, radios: [], input: null };
      function radio(labelText, description, value) {
        const label = element('label', 'user-question-option');
        const input = element('input');
        input.type = 'radio';
        input.name = groupName;
        input.value = String(field.radios.length);
        const content = element('span');
        content.append(element('span', 'user-question-label', labelText));
        if (description) content.append(element('small', 'user-question-description', description));
        label.append(input, content);
        input.addEventListener('change', () => {
          if (input.checked) field.selected = value;
          sync();
        });
        field.radios.push({ input, value });
        options.append(label);
      }
      const choices = Array.isArray(question.options) ? question.options : [];
      for (const option of choices) radio(option.label, option.description, option.label);
      if (choices.length) radio('自己填写', '', null);
      const input = element(question.isSecret ? 'input' : 'textarea', 'user-question-answer');
      if (question.isSecret) {
        input.type = 'password';
        input.autocomplete = 'off';
      } else input.rows = 2;
      input.id = answerId;
      input.maxLength = 8_000;
      input.placeholder = choices.length ? '也可以填写自己的答案' : '填写你的答案';
      input.setAttribute('aria-labelledby', textId);
      input.addEventListener('input', () => {
        field.selected = null;
        sync();
      });
      field.input = input;
      entry.fields.push(field);
      fieldset.append(legend, text, options, input);
      body.append(fieldset);
    }

    function value(field) {
      return typeof field.selected === 'string' ? field.selected :
        (field.question.isSecret ? field.input.value : field.input.value.trim());
    }
    function complete(field) {
      return Boolean(value(field).trim());
    }
    function sync() {
      const busy = entry.submitting || entry.sent || !entry.active;
      for (const field of entry.fields) {
        field.fieldset.disabled = busy;
        for (const radio of field.radios) {
          radio.input.checked = radio.value === field.selected;
        }
      }
      form.setAttribute('aria-busy', String(entry.submitting));
      submit.disabled = busy || !entry.fields.every(complete);
      submit.textContent = entry.submitting ? '提交中…' : entry.sent ? '已提交' : followUp ? '发送答案' : '提交并继续';
    }

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!entry.active || entry.submitting || entry.sent || (followUp && !form.isConnected) ||
          !entry.fields.every(complete)) return;
      entry.submitting = true;
      error.hidden = true;
      error.textContent = '';
      status.textContent = '正在提交答案…';
      const answers = Object.fromEntries(entry.fields.map(field => [field.question.id, { answers: [value(field)] }]));
      sync();
      try {
        const reply = { messageId, requestId: request.requestId, answers };
        if (followUp) {
          // A lost response must retry with the same send ID for unchanged answers.
          const selection = JSON.stringify(answers);
          if (entry.choiceAttempt?.selection !== selection) entry.choiceAttempt = { selection, id: crypto.randomUUID() };
          await sendFollowUp(chatId, reply, entry.choiceAttempt.id);
        } else await api('chats/' + chatId + '/answer', reply);
        if (epoch !== generation || !entry.active) return;
        entry.sent = true;
        for (const field of entry.fields) if (field.question.isSecret) field.input.value = '';
        status.textContent = followUp ? '已作为新消息发送' : '已提交，正在继续任务';
      } catch (cause) {
        if (epoch !== generation || !entry.active) return;
        error.textContent = cause.message || '提交失败，请重试。';
        error.hidden = false;
        status.textContent = '';
      } finally {
        entry.submitting = false;
        if (epoch === generation && entry.active) {
          sync();
          if (!followUp) onAnswered(chatId);
        }
      }
    });
    sync();
    return entry;
  }

  function reset() {
    generation++;
    for (const [key, entry] of entries) forget(key, entry);
  }
  return { render, reset };
}
