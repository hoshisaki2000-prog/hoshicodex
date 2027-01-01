// Simulate a container policy denying bubblewrap without changing the host.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, ...args) => command === '/usr/bin/bwrap'
  ? { status: 1, stderr: 'private-container-policy' } : spawnSync(command, ...args);
syncBuiltinESMExports();

// No CLI may be spawned in fallback mode, including via a legacy CODEX_BIN.
childProcess.spawn = () => { throw new Error('Unexpected subprocess in text-only mode'); };

// Offline upstream fixture. Intercept HTTPS before providers imports its built-in
// binding; exercise the real authenticated loopback relay and protocol adapters.
const https = (await import('node:https')).default;
const { Writable, Readable } = await import('node:stream');
https.request = (options, callback) => {
  if (options.hostname !== '1.1.1.1') throw new Error('Unexpected network target');
  const chunks = [];
  const req = new Writable({
    write(chunk, encoding, next) { chunks.push(Buffer.from(chunk)); next(); },
    final(next) {
      const body = JSON.parse(Buffer.concat(chunks));
      let text = JSON.stringify({ model: body.model, input: body.input,
        tools: body.tools, tool_choice: body.tool_choice, instructions: body.instructions });
      const marker = body.instructions?.match(/\[\[HC-[a-f0-9]+:/)?.[0];
      if (marker && !body.tools.length && body.tool_choice === 'none' &&
          body.reasoning?.effort === 'xhigh' && body.service_tier === 'priority') {
        const history = JSON.stringify(body.input);
        const complete = history.includes('first part') && history.includes('offline-persistent-task') && history.includes('sample');
        text = complete ? 'second part\n' + marker + 'done]]' : 'first part\n' + marker + 'continue]]';
      }
      const item = { id: 'offline-message', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text }] };
      const response = Readable.from([
        'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: text }) + '\n\n',
        'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [item] } }) + '\n\n',
      ]);
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/event-stream' };
      callback(response);
      next();
    },
  });
  req.setTimeout = () => req;
  return req;
};
syncBuiltinESMExports();
