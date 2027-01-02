import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../codex-bridge.mjs';
import { runPersistent } from '../persistent.mjs';

const marker = turn => turn.instructions.match(/\[\[HC-[a-f0-9]+:/)[0];

test('persistent mode resumes the installed CLI with Ultra and priority on the same thread', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'hoshi-persistent-'));
  mkdirSync(join(home, '.codex'));
  const requests = [];
  const events = [];
  let prefix;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const id = String(requests.length);
    const text = id === '1' ? 'first\n' + prefix + 'continue]]' : 'second\n' + prefix + 'done]]';
    const item = { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + id, status: 'completed', output: [item] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  const original = { CODEX_BIN: process.env.CODEX_BIN, NODE_ENV: process.env.NODE_ENV };
  process.env.CODEX_BIN = join(import.meta.dirname, '../node_modules/@openai/codex/bin/codex.js');
  process.env.NODE_ENV = 'test';
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const provider = {
    model: 'gpt-6.1-sol',
    async openRelay(signal, instructions) {
      prefix = marker({ instructions });
      return { url: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'offline', close() {} };
    },
  };
  await runPersistent(runTurn, { home, cwd: home, provider, readOnly: true, effort: 'ultra', fastMode: true,
    prompt: 'offline task', mode: 'persistent', instructions: '', images: [], messages: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.equal(body.reasoning.effort, 'xhigh');
    assert.equal(body.service_tier, 'priority');
  }
  const threads = events.filter(event => event.type === 'thread');
  assert.equal(threads.length, 2);
  assert.equal(threads[0].threadId, threads[1].threadId);
  assert.equal(events.findLast(event => event.type === 'delta').text, 'first\n\nsecond');
  assert.equal(events.at(-1).value.state, 'completed');
});

for (const scenario of ['repeating', 'blocked', 'config changed', 'unconfirmed']) {
  test('persistent mode pauses on ' + scenario, async t => {
    const events = [];
    let turns = 0;
    const run = async turn => {
      turns++;
      assert.ok(turns <= 2);
      assert.equal(turn.images.length, turns === 1 ? 1 : 0);
      turn.onEvent({ type: 'thread', threadId: 'offline' });
      turn.onEvent({ type: 'details', details: { activity: [{ seq: 1, text: 'tool ' + turns }] } });
      turn.onEvent({ type: 'delta', text: 'draft' });
      turn.onEvent({ type: 'delta', replace: true, text: 'result' });
      if (scenario === 'unconfirmed') return;
      const state = scenario === 'blocked' ? 'blocked' : 'continue';
      for (const text of '\n' + marker(turn) + state + ']]') turn.onEvent({ type: 'delta', text });
    };
    await runPersistent(run, { prompt: 'initial task', instructions: '', messages: [], images: ['image'],
      signal: t.signal, onEvent: event => events.push(event) }, () => scenario === 'config changed' ? 'paused' : '');
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.equal(turns, ['repeating', 'unconfirmed'].includes(scenario) ? 2 : 1);
    const activity = events.findLast(event => event.type === 'details').details.activity;
    assert.equal(activity.length, turns);
    assert.equal(activity.at(-1).seq, turns);
    assert.doesNotMatch(JSON.stringify(events), /\[\[HC|\[\[/);
    assert.equal(events.findLast(event => event.type === 'delta').text, Array(turns).fill('result').join('\n\n'));
  });
}

for (const control of ['missing', 'continue', 'done']) {
  test('persistent mode waits for an unanswered direction choice despite a ' + control + ' marker', async t => {
    const events = [];
    let turns = 0;
    const question = '这轮想优先推进哪个方向？\n\n' +
      '- 完成桌面版，修复问题并打包\n' +
      '- 扩充桌面版玩法，加入新关卡\n' +
      '- 打磨战斗手感、画面和操作引导\n' +
      '- 继续做手机版网页游戏';
    await runPersistent(async turn => {
      turns++;
      assert.equal(turns, 1, 'a question must never start an automatic continuation');
      turn.onEvent({ type: 'delta', text: question +
        (control === 'missing' ? '' : '\n' + marker(turn) + control + ']]') });
    }, { prompt: '继续优化项目', instructions: '', messages: [], images: [],
      signal: t.signal, onEvent: event => events.push(event) }, () => {});
    assert.equal(turns, 1);
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.match(events.at(-1).value.note, /等待你的选择/);
    assert.equal(events.findLast(event => event.type === 'delta').text, question);
    assert.equal(events.some(event => event.type === 'status' && event.text === '准备接续任务'), false);
  });
}

test('persistent mode continues after an ordinary implementation list', async t => {
  const events = [];
  let turns = 0;
  await runPersistent(async turn => {
    turns++;
    const result = turns === 1 ? '已完成本轮改进：\n\n- 修复桌面版布局\n- 优化移动端操作\n\n接下来验证发布包。' : '发布包验证完成。';
    turn.onEvent({ type: 'delta', text: result + '\n' + marker(turn) +
      (turns === 1 ? 'continue]]' : 'done]]') });
  }, { prompt: '持续优化项目', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(turns, 2);
  assert.equal(events.at(-1).value.state, 'completed');
});

for (const asksAgain of [false, true]) {
  test('persistent mode ' + (asksAgain ? 'waits for a new question after a prior answer' : 'completes after an answered question remains in the transcript'), async t => {
    const events = [];
    let turns = 0;
    const question = '你希望先优化哪个方向？';
    const options = '- 改善界面\n- 优化性能';
    await runPersistent(async turn => {
      turns++;
      assert.equal(turns, 1);
      turn.onEvent({ type: 'delta', text: question + '\n\n' + options });
      turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request',
        questions: [{ question, options: [{ label: '改善界面', description: '' },
          { label: '优化性能', description: '' }] }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
      turn.onEvent({ type: 'delta', text: '\n\n已按你的选择改善界面。' +
        (asksAgain ? '\n\n接下来你想先选择哪一项？\n\n- 优化导航\n- 改善配色' : '') +
        '\n' + marker(turn) + 'done]]' });
    }, { prompt: '持续优化项目', instructions: '', messages: [], images: [],
      signal: t.signal, onEvent: event => events.push(event) }, () => {});
    assert.equal(turns, 1);
    assert.equal(events.at(-1).value.state, asksAgain ? 'blocked' : 'completed');
  });
}

for (const control of ['continue', 'done']) {
  test('persistent mode waits when an answered question is asked again with ' + control, async t => {
    const events = [];
    let turns = 0;
    const question = '你希望先优化哪个方向？';
    const options = [{ label: '改善界面', description: '' }, { label: '优化性能', description: '' }];
    const text = question + '\n\n- 改善界面\n- 优化性能';
    await runPersistent(async turn => {
      turns++;
      assert.equal(turns, 1, 'a repeated question still needs a new explicit answer');
      turn.onEvent({ type: 'delta', text });
      turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{ question, options }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
      turn.onEvent({ type: 'delta', text: '\n\n已按选择完成第一步。\n\n' + text + '\n' + marker(turn) + control + ']]' });
    }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
      signal: t.signal, onEvent: event => events.push(event) }, () => {});
    assert.equal(turns, 1);
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.equal(events.at(-1).value.awaitingAnswer, true);
    assert.equal(events.some(event => event.type === 'status' && event.text === '准备接续任务'), false);
  });

  test('persistent mode waits when a previously answered question offers new options with ' + control, async t => {
    const events = [];
    let turns = 0;
    const question = '接下来选择哪个部署环境？';
    await runPersistent(async turn => {
      turns++;
      assert.equal(turns, 1, 'new options need a new explicit answer before continuation');
      turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{ question,
        options: [{ label: '测试环境', description: '' }, { label: '预发布环境', description: '' }],
      }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
      turn.onEvent({ type: 'delta', text: question + '\n\n- 预发布环境\n- 正式环境\n' + marker(turn) + control + ']]' });
    }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
      signal: t.signal, onEvent: event => events.push(event) }, () => {});
    assert.equal(turns, 1);
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.match(events.at(-1).value.note, /等待你的选择/);
    assert.equal(events.some(event => event.type === 'status' && event.text === '准备接续任务'), false);
  });
}

test('persistent mode waits when a replacement body asks an answered question again', async t => {
  const events = [];
  const question = '你希望先优化哪个方向？';
  const options = [{ label: '改善界面', description: '' }, { label: '优化性能', description: '' }];
  const text = question + '\n\n- 改善界面\n- 优化性能';
  await runPersistent(async turn => {
    turn.onEvent({ type: 'delta', text });
    turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{ question, options }] } });
    turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
    turn.onEvent({ type: 'delta', replace: true, text: '第一步已完成。接下来还需要你的选择。\n\n' + text + '\n' + marker(turn) + 'done]]' });
  }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(events.at(-1).value.state, 'blocked');
  assert.equal(events.at(-1).value.awaitingAnswer, true);
});

test('persistent mode waits for a fresh question after three answered questions remain visible', async t => {
  const events = [];
  const options = [{ label: '方案一', description: '' }, { label: '方案二', description: '' }];
  const questions = ['你希望先优化哪个方向？', '你希望先选择哪个环境？', '你希望先修复哪个页面？']
    .map(question => ({ question, options }));
  const render = question => question.question + '\n\n- 方案一\n- 方案二';
  await runPersistent(async turn => {
    turn.onEvent({ type: 'delta', text: questions.map(render).join('\n\n') });
    turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions } });
    turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
    turn.onEvent({ type: 'delta', text: '\n\n第一步已完成。\n\n' + render(questions[0]) + '\n' + marker(turn) + 'done]]' });
  }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(events.at(-1).value.state, 'blocked');
  assert.equal(events.at(-1).value.awaitingAnswer, true);
});

test('persistent mode completes when each repeated question received an explicit answer', async t => {
  const events = [];
  const question = '你希望先优化哪个方向？';
  const options = [{ label: '改善界面', description: '' }, { label: '优化性能', description: '' }];
  const text = question + '\n\n- 改善界面\n- 优化性能';
  await runPersistent(async turn => {
    for (let step = 1; step <= 2; step++) {
      turn.onEvent({ type: 'delta', text: (step === 1 ? '' : '\n\n第一步已完成。\n\n') + text });
      const requestId = 'answered-request-' + step;
      turn.onEvent({ type: 'userInput', request: { requestId, questions: [{ question, options }] } });
      turn.onEvent({ type: 'userInput', request: null, answeredRequestId: requestId });
    }
    turn.onEvent({ type: 'delta', text: '\n\n两次选择均已处理。\n' + marker(turn) + 'done]]' });
  }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(events.at(-1).value.state, 'completed');
});

test('persistent mode preserves an answered question when only the later result is replaced', async t => {
  const events = [];
  const question = '你希望先优化哪个方向？';
  const options = [{ label: '改善界面', description: '' }, { label: '优化性能', description: '' }];
  const text = question + '\n\n- 改善界面\n- 优化性能';
  await runPersistent(async turn => {
    turn.onEvent({ type: 'delta', text });
    turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{ question, options }] } });
    turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
    turn.onEvent({ type: 'delta', text: '\n\n正在处理。' });
    turn.onEvent({ type: 'delta', replace: true, text: text + '\n\n已按你的选择完成。\n' + marker(turn) + 'done]]' });
  }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(events.at(-1).value.state, 'completed');
});

test('persistent mode waits when identical option labels have changed descriptions', async t => {
  const events = [];
  let turns = 0;
  const question = '接下来选择哪个部署方案？';
  await runPersistent(async turn => {
    turns++;
    assert.equal(turns, 1, 'changed descriptions can change the action being authorized');
    turn.onEvent({ type: 'userInput', request: { requestId: 'answered-request', questions: [{ question,
      options: [{ label: '方案一', description: '仅部署到测试环境' }, { label: '方案二', description: '部署到预发布环境' }],
    }] } });
    turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'answered-request' });
    turn.onEvent({ type: 'delta', text: question + '\n\n- 方案一\n  部署到预发布环境\n- 方案二\n  部署到正式环境\n' + marker(turn) + 'continue]]' });
  }, { prompt: '持续改进产品', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(turns, 1);
  assert.equal(events.at(-1).value.state, 'blocked');
  assert.equal(events.at(-1).value.awaitingAnswer, true);
});

for (const resolution of ['cleared', 'replaced', 'wrong answer id']) {
  for (const control of ['continue', 'done']) {
    test('persistent mode keeps an unanswered question blocked after ' + resolution + ' with a ' + control + ' marker', async t => {
      const events = [];
      let turns = 0;
      const question = '你希望先优化哪个方向？';
      await runPersistent(async turn => {
        turns++;
        assert.equal(turns, 1, 'request cleanup must not authorize a continuation');
        turn.onEvent({ type: 'delta', text: question + '\n\n- 改善界面\n- 优化性能' });
        turn.onEvent({ type: 'userInput', request: { requestId: 'unanswered-request',
          questions: [{ question }] } });
        turn.onEvent({ type: 'userInput', request: resolution === 'replaced' ? {
          requestId: 'different-request', questions: [{ question: '需要补充什么信息？' }],
        } : null, ...(resolution === 'wrong answer id' ? { answeredRequestId: 'different-request' } : {}) });
        turn.onEvent({ type: 'delta', text: '\n' + marker(turn) + control + ']]' });
      }, { prompt: '持续优化项目', instructions: '', messages: [], images: [],
        signal: t.signal, onEvent: event => events.push(event) }, () => {});
      assert.equal(turns, 1);
      assert.equal(events.at(-1).value.state, 'blocked');
      assert.match(events.at(-1).value.note, /等待你的选择/);
      assert.equal(events.some(event => event.type === 'status' && event.text === '准备接续任务'), false);
    });
  }
}

for (const control of ['continue', 'done', 'no body']) {
  test('persistent mode waits for a native question absent from the final body with ' + control, async t => {
    const events = [];
    let turns = 0;
    const question = '先处理哪个方向？';
    await runPersistent(async turn => {
      turns++;
      assert.equal(turns, 1);
      turn.onEvent({ type: 'userInput', request: { requestId: 'tool-only-question', questions: [{
        question, options: [{ label: '改善界面', description: '优化常用页面' },
          { label: '优化性能', description: '缩短等待时间' }],
      }] } });
      turn.onEvent({ type: 'userInput', request: null });
      if (control !== 'no body') {
        turn.onEvent({ type: 'delta', text: '稍后继续处理。\n' + marker(turn) + control + ']]' });
      }
    }, { prompt: '持续优化项目', instructions: '', messages: [], images: [],
      signal: t.signal, onEvent: event => events.push(event) }, () => {});
    assert.equal(turns, 1);
    assert.equal(events.at(-1).value.state, 'blocked');
    assert.match(events.at(-1).value.note, /等待你的选择/);
    const body = events.findLast(event => event.type === 'delta').text;
    if (control === 'no body') {
      assert.match(body, /先处理哪个方向/);
      assert.match(body, /改善界面：优化常用页面/);
      assert.match(body, /优化性能：缩短等待时间/);
    } else {
      assert.match(body, /^稍后继续处理。/);
      assert.match(body, /先处理哪个方向/);
    }
    assert.equal(events.some(event => event.type === 'status' && event.text === '准备接续任务'), false);
  });
}

test('persistent mode completes after an explicit answer to a tool-only question', async t => {
  const events = [];
  let turns = 0;
  await runPersistent(async turn => {
    turns++;
    assert.equal(turns, 1);
    turn.onEvent({ type: 'userInput', request: { requestId: 'tool-only-question', questions: [{
      question: '先处理哪个方向？',
    }] } });
    turn.onEvent({ type: 'userInput', request: null, answeredRequestId: 'tool-only-question' });
    turn.onEvent({ type: 'delta', text: '已按你的选择完成界面改进。\n' + marker(turn) + 'done]]' });
  }, { prompt: '持续优化项目', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  assert.equal(turns, 1);
  assert.equal(events.at(-1).value.state, 'completed');
});

test('persistent compaction clears the previous round usage from saved details and later continuations', async t => {
  const events = [];
  let rounds = 0;
  const run = async turn => {
    rounds++;
    turn.onEvent({ type: 'thread', threadId: 'same-context' });
    if (rounds === 1) {
      assert.equal(turn.contextUsage, undefined);
      turn.onEvent({ type: 'details', details: { usage: { used: 90_000, limit: 100_000 },
        activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
    } else if (rounds === 2) {
      assert.deepEqual(turn.contextUsage, { used: 90_000, limit: 100_000 });
      // A completed compaction intentionally has no usage until a new response
      // reports it. The public snapshot is also the workspace's saved snapshot.
      turn.onEvent({ type: 'details', details: {
        activity: [{ seq: 1, kind: 'compact', status: 'completed' }] } });
    } else {
      assert.equal(rounds, 3);
      assert.equal(turn.contextUsage, undefined);
      turn.onEvent({ type: 'details', details: { usage: { used: 1000, limit: 100_000 },
        activity: [{ seq: 1, kind: 'command', status: 'completed' }] } });
    }
    turn.onEvent({ type: 'delta', text: 'Finished step ' + rounds + '\n' + marker(turn) +
      (rounds === 3 ? 'done]]' : 'continue]]') });
  };
  await runPersistent(run, { prompt: 'continue work', instructions: '', messages: [], images: [],
    signal: t.signal, onEvent: event => events.push(event) }, () => {});
  const snapshots = events.filter(event => event.type === 'details').map(event => event.details);
  assert.equal(snapshots[1].usage, undefined, 'completed compaction must not retain a stale nearly full window');
  assert.deepEqual(snapshots[2].usage, { used: 1000, limit: 100_000 });
  assert.equal(snapshots[2].activity.length, 3, 'completed operations remain visible');
});
