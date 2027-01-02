import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createProviders } from '../providers.mjs';
import { streamDot } from '../dot-model.mjs';
import { ApiError } from '../http.mjs';
import { runTextTurn } from '../text-runner.mjs';

function events(text) {
  const item = { id:'offline-message', type:'message', role:'assistant', status:'completed',
    content:[{ type:'output_text', text, annotations:[] }] };
  return [
    { type:'response.created', response:{ id:'offline-response', status:'in_progress', output:[] } },
    { type:'response.output_item.done', output_index:0, item },
    { type:'response.completed', response:{ id:'offline-response', status:'completed', output:[item] } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n');
}

async function fixture(t, protocol = 'responses', namedEvents = false) {
  const home = mkdtempSync(join(tmpdir(),'hoshi-dot-model-'));
  const saved = Object.fromEntries(['NODE_ENV','CODEX_BIN','PANEL_MASTER_FILE'].map(k => [k,process.env[k]]));
  const db = new DatabaseSync(':memory:');
  const requests = [];
  process.env.NODE_ENV = 'test';
  process.env.CODEX_BIN = join(import.meta.dirname,'../node_modules/@openai/codex/bin/codex.js');
  process.env.PANEL_MASTER_FILE = join(home,'master');
  writeFileSync(process.env.PANEL_MASTER_FILE,randomBytes(32));
  t.mock.method(https,'request',(options,callback) => {
    const req = new Writable({ write(bytes,encoding,next) {
      const body = JSON.parse(bytes);
      requests.push({body,headers:options.headers});
      // Reproduce the gateway: input-level definitions remain active even
      // when body.tools is empty. Return a tool call if they leak through.
      const hasTools = body.tools?.length || body.input?.some(item => item.type === 'additional_tools');
      const chunks = protocol === 'chat'
        ? [JSON.stringify({ choices:[{ message:{content:'Offline Dot reply.'},finish_reason:'stop' }] })]
        : hasTools || body.tool_choice !== 'none'
          ? [
            'data: {"type":"response.output_item.added","item":{"type":"custom_tool_call","name":"exec_command","input":"never execute"}}\n\n',
            'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
          ]
          : events('Offline Dot reply.');
      const response = Readable.from(chunks.map(chunk => {
        if (namedEvents) {
          const event = JSON.parse(chunk.slice(6));
          const { type, ...data } = event;
          chunk = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
        }
        return Buffer.from(chunk);
      }));
      response.statusCode = 200;
      response.headers = { 'content-type':protocol === 'chat' ? 'application/json' : 'text/event-stream' };
      callback(response); next();
    } });
    req.setTimeout = () => req;
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    for (const [key,value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    db.close(); rmSync(home,{recursive:true,force:true});
  });
  const providers = createProviders(db,ApiError);
  await providers.handle('POST','/api/providers',{name:'offline',protocol,model:'admin-selected-model',
    apiKey:'offline-test-key',baseUrl:'https://1.1.1.1/v1'});
  return {home,requests,providers};
}

for (const mode of ['dot', 'text']) {
  test(mode + ' accepts a Responses gateway that supplies types only through SSE event fields', { timeout: 20_000 }, async t => {
    const f = await fixture(t, 'responses', true);
    let visible = '';
    if (mode === 'dot') {
      const answer = await streamDot({ home: f.home, provider: f.providers.current(), signal: t.signal,
        messages: [{ role: 'user', text: 'Reply briefly.' }], onText: text => { visible = text; } });
      assert.equal(answer, 'Offline Dot reply.');
    } else {
      await runTextTurn({ provider: f.providers.current(), prompt: 'Reply briefly.', signal: t.signal,
        onEvent(event) { if (event.type === 'delta') visible = event.replace ? event.text : visible + event.text; } });
    }
    assert.equal(visible, 'Offline Dot reply.');
    assert.equal(f.requests.length, 1, 'a valid response must not be retried');
  });
}

for (const protocol of ['responses','chat']) {
  test(protocol + ' Dot uses the installed CLI with no executable tool definitions and retains conversation history',
    {timeout:20000}, async t => {
      const f = await fixture(t,protocol);
      let visible = '';
      const answer = await streamDot({home:f.home,provider:f.providers.current(),signal:t.signal,
        instructions:'Reply as Dot. No tools or external actions.',
        messages:[{role:'user',text:'Previously shared task scope.'},{role:'assistant',text:'Recorded context.'},
          {role:'user',text:'Draft a task for Codex to inspect the server.'}],
        onText:text => { visible = text; },
      });
      assert.equal(answer,'Offline Dot reply.');
      assert.equal(visible,answer);
      assert.equal(f.requests.length,1,'no rejected-tool response or CLI replay');
      const {body,headers} = f.requests[0];
      assert.equal(body.model,'admin-selected-model');
      assert.equal(headers.originator,'codex_cli_rs');
      assert.match(headers['user-agent'],/^codex_cli_rs\//);
      assert.match(JSON.stringify(body),/Previously shared task scope/);
      assert.match(JSON.stringify(body),/Draft a task for Codex/);
      assert.ok(!JSON.stringify(body).includes('additional_tools'));
      if (protocol === 'responses') {
        assert.deepEqual(body.tools,[]);
        assert.equal(body.tool_choice,'none');
        assert.equal(body.parallel_tool_calls,undefined);
      } else assert.equal(body.tools,undefined);
      assert.deepEqual(readdirSync(join(f.home,'checks')),[],'ephemeral CLI data removed');
    });
}

for (const withInstructions of [false,true]) {
  test('text relays discard input-level tool definitions ' + (withInstructions ? 'with' : 'without') + ' instructions',async t => {
    const f = await fixture(t);
    const relay = await f.providers.current().openTextRelay(t.signal,withInstructions ? 'Only text.' : undefined);
    t.after(() => relay.close());
    const response = await fetch(relay.url + '/responses',{method:'POST',signal:t.signal,
      headers:{authorization:'Bearer ' + relay.token},body:JSON.stringify({stream:true,model:'forbidden-model',
        tools:[{type:'function',name:'exec_command'}],tool_choice:{type:'function',name:'exec_command'},parallel_tool_calls:true,
        input:[{type:'additional_tools',tools:[{type:'custom',name:'exec_command'}]},
          {type:'message',role:'user',content:[{type:'input_text',text:'Draft a task.'}]}],
      })});
    assert.match(await response.text(),/Offline Dot reply/);
    const body = f.requests[0].body;
    assert.deepEqual(body.tools,[]);
    assert.equal(body.tool_choice,'none');
    assert.equal(body.parallel_tool_calls,undefined);
    assert.equal(body.input.length,1);
    assert.equal(body.input[0].role,'user');
    assert.equal(body.model,'admin-selected-model');
    assert.equal(relay.error,undefined);
  });
}

test('ordinary Codex task relays preserve both tool definitions and tool policy',async t => {
  const f = await fixture(t);
  const relay = await f.providers.current().openRelay(t.signal);
  t.after(() => relay.close());
  const input = [{type:'additional_tools',tools:[{type:'custom',name:'exec_command'}]},
    {type:'message',role:'user',content:[{type:'input_text',text:'Continue the task.'}]}];
  const tools = [{type:'function',name:'read_file'}];
  const response = await fetch(relay.url + '/responses',{method:'POST',signal:t.signal,
    headers:{authorization:'Bearer ' + relay.token},body:JSON.stringify({stream:true,
      tools,tool_choice:'auto',parallel_tool_calls:true,input,
    })});
  assert.match(await response.text(),/custom_tool_call/);
  const body = f.requests[0].body;
  assert.deepEqual(body.tools,tools);
  assert.deepEqual(body.input,input);
  assert.equal(body.tool_choice,'auto');
  assert.equal(body.parallel_tool_calls,true);
  assert.equal(relay.error,undefined);
});
