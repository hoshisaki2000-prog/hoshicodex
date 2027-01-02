// Public, bounded copies of the app-server's structured clarification protocol.
// Keep RPC identifiers and response functions out of persisted question data.
const validText = (value, max) => typeof value === 'string' && value.length <= max &&
  Boolean(value.trim()) && !value.includes('\0');

// A later question may reuse the same wording with different choices. Only
// retire the exact choice the user answered, not every question with that title.
export function userInputQuestionKey(question) {
  const clean = text => text.trim().replace(/\s+/g, ' ');
  const choice = text => clean(text.replace(/\s*[：:]\s*/g, ' '));
  return JSON.stringify([clean(question.question), (question.options || []).map(option =>
    choice(option.label + '\n' + (option.description || '')))]);
}

export function normalizeUserInputQuestions(questions) {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 3) return null;
  const ids = new Set();
  const result = [];
  for (const question of questions) {
    if (!validText(question?.id, 128) || ids.has(question.id) ||
        !validText(question.question, 4000) ||
        (question.header != null && (typeof question.header !== 'string' || question.header.length > 256 || question.header.includes('\0')))) return null;
    ids.add(question.id);
    let options = null;
    if (question.options != null) {
      if (!Array.isArray(question.options) || question.options.length > 8) return null;
      const labels = new Set();
      options = [];
      for (const option of question.options) {
        if (!validText(option?.label, 512) || labels.has(option.label) ||
            typeof option.description !== 'string' || option.description.length > 2000 || option.description.includes('\0')) return null;
        labels.add(option.label);
        options.push({ label: option.label, description: option.description });
      }
    }
    result.push({ id: question.id, header: question.header || '', question: question.question,
      isOther: question.isOther === true, isSecret: question.isSecret === true, options });
  }
  return result;
}

export function validateUserInputAnswers(questions, answers) {
  const normalized = normalizeUserInputQuestions(questions);
  if (!normalized || !answers || typeof answers !== 'object' || Array.isArray(answers) ||
      Object.keys(answers).length !== normalized.length) return null;
  const entries = [];
  for (const question of normalized) {
    if (!Object.hasOwn(answers, question.id)) return null;
    const answer = answers[question.id];
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) ||
        Object.keys(answer).length !== 1 || !Array.isArray(answer.answers) || answer.answers.length !== 1) return null;
    const text = answer.answers[0];
    // Hosts always offer a free-text answer, including older prompts that omit
    // isOther. A valid explicit reply need not repeat one of the option labels.
    if (!validText(text, 8000)) return null;
    entries.push([question.id, { answers: [text] }]);
  }
  return Object.fromEntries(entries);
}
