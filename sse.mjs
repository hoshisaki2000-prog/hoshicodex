// A browser connection is only an observer. Broken sockets must never escape
// a timer/model callback or cancel the work that other observers are watching.
const streams = new WeakMap();
const maxBuffered = 256 * 1024;

export function openSse(res, onClose = () => {}) {
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    onClose();
  };
  const fail = () => {
    close();
    try { res.destroy(); } catch { /* Already disconnected. */ }
  };
  streams.set(res, { get closed() { return closed; }, close, fail });
  // Keep the error listener for late socket errors after end/close as well.
  res.on('error', fail);
  res.once('close', close);
  if (res.destroyed || res.writableEnded) { close(); return false; }
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    return true;
  } catch { fail(); return false; }
}

function usable(res) {
  const stream = streams.get(res);
  if (!stream || stream.closed) return;
  if (res.destroyed || res.writableEnded || res.writableLength > maxBuffered) {
    stream.fail();
    return;
  }
  return stream;
}

export function sendSse(res, packet) {
  const stream = usable(res);
  if (!stream) return false;
  try {
    res.write(packet);
    return true;
  }
  catch { stream.fail(); return false; }
}

export function endSse(res, packet) {
  const stream = usable(res);
  if (!stream) return;
  stream.close();
  try { res.end(packet); }
  catch { stream.fail(); }
}
