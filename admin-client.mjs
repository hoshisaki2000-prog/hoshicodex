import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';

// This process runs as the web account. Only the socket worker starts a root
// CLI, after checking this account session against its own read-only DB view.
export function proxyAdmin({ input = process.stdin, output = process.stdout,
  socketPath = process.env.HC_ADMIN_SOCKET, session = process.env.HC_ADMIN_SESSION,
  relayUrl = process.env.HC_ADMIN_RELAY_URL, relayToken = process.env.CODEX_PANEL_SESSION } = {}) {
  delete process.env.HC_ADMIN_SESSION;
  input.pause();
  const socket = createConnection({ path: socketPath });
  let ready = false;
  let failed = false;
  let header = Buffer.alloc(0);
  function fail() {
    if (failed) return;
    failed = true;
    output.write(JSON.stringify({ id: 1, error: { code: -32000,
      data: { codexErrorInfo: 'adminExecutionUnavailable' } } }) + '\n');
    input.unpipe(socket);
    input.destroy();
    socket.destroy();
    process.exitCode = 1;
  }
  socket.setTimeout(5000, fail);
  socket.on('error', fail);
  socket.once('connect', () => socket.write(JSON.stringify({ v: 1, session, relayUrl, relayToken }) + '\n'));
  function handshake(chunk) {
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf(10);
    if (end < 0) { if (header.length > 256) fail(); return; }
    let reply;
    try { reply = JSON.parse(header.subarray(0, end)); } catch { fail(); return; }
    if (end > 256 || reply.ok !== true) { fail(); return; }
    ready = true;
    socket.setTimeout(0);
    socket.removeListener('data', handshake);
    const remaining = header.subarray(end + 1);
    if (remaining.length) output.write(remaining);
    header = Buffer.alloc(0);
    socket.pipe(output, { end: false });
    input.pipe(socket);
  }
  socket.on('data', handshake);
  socket.once('close', () => {
    if (!ready && !failed) fail();
    input.unpipe(socket);
    input.destroy();
  });
  input.once('error', () => socket.destroy());
  return socket;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) proxyAdmin();
