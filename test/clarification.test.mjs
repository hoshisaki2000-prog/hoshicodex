import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClarificationCall, findUserInputTool, parseClarificationQuestions } from '../clarification.mjs';

const question = '这轮想优先推进哪个方向？\n\n' +
  '- 完成 0.7.0 桌面版，实测新玩法、修复问题并打包 Windows 和 Linux 版\n' +
  '- 继续扩充桌面版玩法，加入新关卡和首领\n' +
  '- 打磨桌面版战斗手感、画面和操作引导\n' +
  '- 继续做手机版网页游戏';

test('the reported direction prompt becomes bounded explicit choices without selecting a default', () => {
  const questions = parseClarificationQuestions(question);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].question, '这轮想优先推进哪个方向？');
  assert.equal(questions[0].options.length, 4);
  assert.equal(questions[0].options[0].label, '完成 0.7.0 桌面版，实测新玩法、修复问题并打包 Windows 和 Linux 版');
  assert.equal(questions[0].isOther, true);
  assert.equal(questions[0].default, undefined);
});

test('numbered, lettered, English and wrapped choices retain the user-facing wording', () => {
  for (const prompt of ['你希望先处理哪一项？', '接下来你想先做什么？', '你希望先从哪里开始？', '接下来你想怎么推进？', '请选择一个方向：', 'Which direction would you like to take?', 'Please choose one option:']) {
    const questions = parseClarificationQuestions(prompt + '\n\n1. 修复问题\n   保留已有进度\n2. 优化界面');
    assert.equal(questions?.[0].options[0].description, '保留已有进度', prompt);
  }
  assert.equal(parseClarificationQuestions('你想选择哪项？\nA. 修复问题\nB. 优化界面')[0].options.length, 2);
  for (const list of ['1、修复问题\n2、优化界面', 'A、修复问题\nB、优化界面']) {
    const options = parseClarificationQuestions('你想选择哪项？\n' + list)[0].options;
    assert.deepEqual(options.map(option => option.label), ['修复问题', '优化界面']);
  }
  assert.equal(parseClarificationQuestions('你想选择哪项？\n\n可选方向：\n- 修复问题\n- 优化界面')[0].options.length, 2);
});

test('completed work, implementation plans, quotes, code and examples are never questions', () => {
  for (const text of [
    '已完成本轮改进：\n- 修复问题\n- 优化界面',
    '接下来实施：\n1. 修复问题\n2. 优化界面',
    '我决定先做以下两项：\n1. 修复问题\n2. 优化界面',
    '你想选择哪项？\n1.0 修复问题\n2.0 优化界面',
    '> 你希望先处理哪一项？\n> - 修复问题\n> - 优化界面',
    '```text\n' + question + '\n```',
    '~~~text\n' + question + '\n~~~',
    '以下是示例：\n' + question,
    '用户问：\n' + question,
    '常见问答\n\n' + question,
    '刚才我问过：\n\n' + question + '\n\n现在已经按你的选择完成。',
    '你已经选择了交互优化。\n' + question,
    '列表有哪些？\n- 修复问题\n- 优化界面',
    '你希望先处理哪一项？\n- 只有一个方向',
    '你希望先处理哪一项？\n' + Array.from({ length: 9 }, (_, i) => '- 方向' + i).join('\n'),
    '你希望先处理哪一项？\n- 重复\n- 重复',
    '你希望先处理哪一项？\n- ' + '长'.repeat(513) + '\n- 优化界面',
  ]) assert.equal(parseClarificationQuestions(text), null, text);
});

test('fallback only calls an advertised native tool and preserves its namespace', () => {
  const tool = { type: 'function', name: 'request_user_input', parameters: {} };
  for (const body of [
    { tools: [{ type: 'namespace', name: 'message_user', tools: [tool] }] },
    { tools: [{ ...tool, namespace: 'message_user' }] },
    { input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'message_user', tools: [tool] }] }] },
  ]) {
    assert.deepEqual(findUserInputTool(body), { name: 'request_user_input', namespace: 'message_user' });
    const call = createClarificationCall(body, question);
    assert.equal(call.type, 'function_call');
    assert.equal(call.namespace, 'message_user');
    assert.deepEqual(JSON.parse(call.arguments).questions, parseClarificationQuestions(question));
  }
  for (const body of [{}, { tools: [] }, { tools: [tool], tool_choice: 'none' }, { tools: [{ type: 'custom', name: 'request_user_input' }] }]) {
    assert.equal(createClarificationCall(body, question), null);
  }
});
