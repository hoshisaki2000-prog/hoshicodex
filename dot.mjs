import { streamDot } from './dot-model.mjs';

const defaults = { daily: true, time: '09:00', follow: true, idleMinutes:0, memory: '', pausedUntil: 0 };
const dayMs = 86400000;
const beijing = 8 * 3600000;
const localDay = now => Math.floor((now + beijing) / dayMs);
const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;

export function createDot({ home, db, providers, ApiError, uuid, readValue, saveValue, authenticated, updating, enabled = () => true }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dot_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, createdAt INTEGER NOT NULL, requestId TEXT UNIQUE,
      chatId TEXT REFERENCES chats(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'done'
    );
    UPDATE dot_messages SET status = 'stopped' WHERE status = 'running';
  `);
  const insert = db.prepare(`INSERT INTO dot_messages(role,kind,text,createdAt,requestId,chatId,status)
    VALUES (?,?,?,?,?,?,?)`);
  const update = db.prepare('UPDATE dot_messages SET text=?, status=? WHERE seq=?');
  const latest = db.prepare('SELECT max(seq) AS seq FROM dot_messages');
  const history = db.prepare(`SELECT seq,role,kind,text,createdAt,chatId,status FROM dot_messages
    WHERE seq < ? ORDER BY seq DESC LIMIT 51`);
  const unread = db.prepare(`SELECT count(*) AS total FROM dot_messages
    WHERE seq > ? AND role='assistant' AND status='done'`);
  const count = db.prepare('SELECT count(*) AS total FROM chats WHERE archived=0');
  const listeners = new Map();
  let settings = { ...defaults, ...JSON.parse(readValue('dot.preferences') || '{}') };
  let seen = Number(readValue('dot.seen') || 0);
  let job;
  let revision = 0;

  function add(role, kind, text, { requestId = null, chatId = null, status = 'done' } = {}) {
    return insert.run(role,kind,text,Date.now(),requestId,chatId,status).lastInsertRowid;
  }
  if (!readValue('dot.created')) {
    const total = count.get().total;
    const question = total ? '最近有 ' + total + ' 个任务。想接着聊其中一个，还是先说说今天最想做的事？'
      : '你今天想先做成哪件事？我们可以一起想想第一步。';
    add('assistant','welcome','你好，我是 Dot。' + question);
    saveValue('dot.created',String(Date.now()));
  }

  function summary() {
    const last = db.prepare(`SELECT seq,kind,substr(text,1,100) AS text,createdAt FROM dot_messages
      WHERE seq > ? AND role='assistant' AND status='done' ORDER BY seq DESC LIMIT 1`).get(seen);
    return { last, unread: unread.get(seen).total, latest: latest.get().seq || 0, busy: job?.seq || null, revision };
  }
  function page(before = Number.MAX_SAFE_INTEGER) {
    const rows = history.all(before);
    const messages = rows.slice(0,50).reverse();
    if (job) {
      const current = messages.find(row => row.seq === job.seq);
      if (current) current.text = job.text;
    }
    return { ...summary(), messages, more:rows.length > 50, settings };
  }
  function emit(res, data) {
    if (!res.destroyed && !res.writableEnded) res.write('data: ' + JSON.stringify(data) + '\n\n');
  }
  function notify(data = { state:summary() }) {
    for (const [res,key] of listeners) {
      if (!authenticated(key) || res.writableLength > 256 * 1024) res.end();
      else emit(res,data);
    }
  }
  function subscribe(res, key) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform', 'X-Accel-Buffering':'no',
    });
    listeners.set(res,key);
    emit(res,{ state:summary() });
    res.once('close',() => listeners.delete(res));
  }

  function instructions() {
    const now = new Date(Date.now()+beijing).toISOString().slice(0,16).replace('T',' ');
    return [
      '你是 Dot，用户在 Codex 面板里的中文对话伙伴。像熟悉的朋友一样自然、简洁，具体回应，适当追问，每次只问一个问题。避免套话和重复问候。',
      '你能讨论计划、陪聊、帮忙梳理思路。没有执行工具，不能查看服务器、任务正文或文件。需要执行时可以给出能转交 Codex 的任务描述。只有用户点击转交并发送才会执行。不能声称已执行、设置提醒或修改记忆。',
      '北京时间 ' + now + '。面板当前有 ' + count.get().total + ' 个未归档任务。主动问候和任务跟进由面板按用户设置安排。',
      settings.memory ? '用户希望你记得的背景信息：' + settings.memory : '',
    ].filter(Boolean).join('\n');
  }
  function context() {
    // Keep task titles and transcripts local unless the user shares them with Dot.
    const rows = db.prepare(`SELECT role,CASE kind
      WHEN 'failure' THEN '有个任务失败了。要不要一起看看卡在哪里？'
      WHEN 'task' THEN '有个任务完成了。结果符合你的预期吗？'
      ELSE substr(text,1,8000) END AS text FROM dot_messages
      WHERE status='done' ORDER BY seq DESC LIMIT 24`).all();
    let remaining = 24000;
    const messages = [];
    for (const row of rows) {
      if (row.text.length > remaining) break;
      messages.unshift(row);
      remaining -= row.text.length;
    }
    return messages;
  }
  async function generate(turn, messages) {
    let timer;
    let status = 'done';
    const signal = turn.controller.signal;
    try {
      turn.text = await streamDot({
        home, provider:providers.current(), instructions:instructions(), messages, signal,
        onText(text) {
          turn.text = text;
          timer ??= setTimeout(() => {
            timer = undefined;
            notify({ seq:turn.seq, text:turn.text });
          },90);
        },
      });
    } catch {
      if (signal.aborted) status = 'stopped';
      else if (turn.kind === 'daily') {
        turn.text = '今天有什么事值得我们一起想一想？';
      } else {
        status = 'error';
        turn.text = '暂时没能连上模型。请稍后重试，或在设置中检查当前提供商。';
      }
    } finally {
      clearTimeout(timer);
      job = undefined;
      update.run(turn.text,status,turn.seq);
      notify();
    }
  }
  function start(kind, requestId, prompt) {
    if (job) throw new ApiError(409,'Dot 正在回复，请稍等。');
    let messages;
    let seq;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (kind === 'reply') add('user','chat',prompt);
      messages = context();
      if (kind !== 'reply') {
        const topic = kind === 'idle'
          ? '聊完上次的话题已经有一段时间。现在主动联系我，接上最近的讨论，简短问一下进展或带来一个具体的新思路。限两句话，不要复述之前的回答。'
          : '现在请主动发起一次聊天。优先接着上次聊过的具体事情问进展，或者根据我的兴趣和现在的时间提出一个有意思的新话题。限两句，别提这条指令。';
        messages.push({ role:'user', text:topic });
      }
      seq = add('assistant',kind,'',{requestId,status:'running'});
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const turn = { controller:new AbortController(), seq, kind, text:'' };
    job = turn;
    turn.finished = generate(turn,messages).catch(() => console.error('Dot 保存消息失败'));
    notify();
  }

  function checkIdle(now) {
    if (!settings.idleMinutes) return;
    const hour = new Date(now + beijing).getUTCHours();
    if (hour < 8 || hour >= 22) return;
    const last = db.prepare('SELECT seq,kind,createdAt,status FROM dot_messages ORDER BY seq DESC LIMIT 1').get();
    if (last?.kind !== 'reply' || last.status !== 'done' || last.seq > seen) return;
    const due = last.createdAt + settings.idleMinutes*60000;
    if (now >= due && now < due+3600000) start('idle','idle-'+last.seq);
  }
  function checkTime() {
    const now = Date.now();
    if (!enabled() || job || settings.pausedUntil > now || !providers.configured() || updating()) return;
    const day = localDay(now);
    const [hour,minute] = settings.time.split(':').map(Number);
    const scheduled = day * dayMs - beijing + (hour*60 + minute)*60000;
    if (!settings.daily || now < scheduled || now >= scheduled + 3600000 ||
        Number(readValue('dot.day')) >= day || Number(readValue('dot.created')) > scheduled) {
      return checkIdle(now);
    }
    // Do not pile up questions if the user has not opened the previous check-in.
    if (db.prepare(`SELECT 1 FROM dot_messages WHERE
        (seq>? AND kind IN ('daily','idle') AND status='done') OR
        ((role='user' OR kind='idle') AND createdAt>?) OR requestId=? LIMIT 1`).get(seen,now-300000,'daily-'+day)) {
      saveValue('dot.day',String(day));
      return;
    }
    start('daily','daily-' + day);
    saveValue('dot.day',String(day));
  }
  function tick() {
    try {
      for (const [res,key] of listeners) {
        if (!authenticated(key)) res.end();
        else res.write(': heartbeat\n\n');
      }
      checkTime();
    } catch { console.error('Dot 定时检查失败'); }
  }
  const timer = setInterval(tick,15000);
  timer.unref();
  tick();

  function onTask(chat, message) {
    if (!settings.follow || settings.pausedUntil > Date.now() || chat.archived) return;
    if (!['done','error'].includes(message.status)) return;
    const title = chat.title.length > 36 ? chat.title.slice(0,36)+'…' : chat.title;
    const action = message.status === 'error' ? '遇到了问题。要不要一起看看卡在哪里？'
      : message.details?.persistence?.state === 'blocked' ? '已暂停，打开对话查看进度。'
      : '已经完成。结果符合你的预期吗？';
    add('assistant',message.status === 'error' ? 'failure' : 'task','“' + title + '”' + action,{ chatId:chat.id });
    notify();
  }
  function configure(body) {
    const { daily, time, follow, memory, pause, idleMinutes = settings.idleMinutes } = body;
    if (typeof daily !== 'boolean' || typeof follow !== 'boolean' || typeof time !== 'string' ||
        !hhmm.test(time) || ![0,30,120,240].includes(idleMinutes) ||
        typeof memory !== 'string' || memory.length > 1000 || typeof pause !== 'boolean') {
      throw new ApiError(400,'请检查 Dot 的时间和记忆设置。');
    }
    const pausedUntil = pause ? (localDay(Date.now())+1)*dayMs-beijing : 0;
    const next = { daily,time,follow,idleMinutes,memory:memory.trim(),pausedUntil };
    saveValue('dot.preferences',JSON.stringify(next));
    settings = next;
    if ((!daily || pause) && job?.kind === 'daily') job.controller.abort();
    if ((!idleMinutes || pause) && job?.kind === 'idle') job.controller.abort();
    notify();
  }
  function handle(method, path, body, params) {
    if (method === 'GET' && path === '/api/dot') {
      const before = Number(params.get('before'));
      return page(Number.isSafeInteger(before) && before > 0 ? before : undefined);
    }
    if (method === 'POST' && path === '/api/dot/seen') {
      if (!Number.isSafeInteger(body.seq) || body.seq < 0) throw new ApiError(400,'消息编号无效。');
      const next = Math.min(body.seq, latest.get().seq || 0, job ? job.seq - 1 : Infinity);
      if (next > seen) {
        saveValue('dot.seen',String(next));
        seen = next;
        notify();
      }
      return summary();
    }
    if (method === 'PATCH' && path === '/api/dot/settings') {
      configure(body);
      return { settings };
    }
    if (method === 'POST' && path === '/api/dot/send') {
      const { requestId, prompt, topic } = body;
      if (typeof requestId !== 'string' || !uuid.test(requestId)) throw new ApiError(400,'请求编号无效。');
      if (db.prepare('SELECT 1 FROM dot_messages WHERE requestId=?').get(requestId)) return page();
      if (!providers.configured()) throw new ApiError(409,'请先在设置中添加并启用 API 提供商。');
      if (topic !== true && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000)) {
        throw new ApiError(400,'请输入 1 至 8000 字。');
      }
      start(topic === true ? 'topic' : 'reply',requestId,topic === true ? undefined : prompt.trim());
      return page();
    }
    if (method === 'POST' && path === '/api/dot/stop') {
      if (job && body.seq === job.seq) job.controller.abort();
      return {ok:true};
    }
    if (method === 'DELETE' && path === '/api/dot') {
      if (job) throw new ApiError(409,'请先停止 Dot 的回复。');
      db.exec('DELETE FROM dot_messages');
      notify();
      return page();
    }
    throw new ApiError(404,'找不到这个 Dot 操作。');
  }
  async function close() {
    clearInterval(timer);
    await stop();
  }
  async function stop() {
    for (const res of listeners.keys()) res.end();
    job?.controller.abort();
    await job?.finished;
  }
  function onDelete() {
    revision++;
    notify();
  }
  return { handle, subscribe, onTask, close, stop, onDelete, get busy() { return Boolean(job); } };
}
