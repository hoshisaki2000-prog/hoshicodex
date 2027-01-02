import { streamDot } from './dot-model.mjs';
import { dotPreview } from './dot-preview.mjs';
import { dotFailure } from './dot-errors.mjs';
import { upstreamDiagnostics, upstreamReply } from './upstream-errors.mjs';
import { openSse, sendSse, endSse } from './sse.mjs';

const defaults = {
  daily: true, time: '09:00', weekdays: false, follow: true, issuesOnly: false,
  idleMinutes: 0, memory: '', pausedUntil: 0,
  name: 'Dot', color: 'blue', tone: 'natural', instructions: '', taskContext: false,
};
const tones = {
  natural: '像熟悉的朋友一样温和、直接，跟随用户的语气。',
  brief: '开门见山，先说结论，优先使用一两句短句。',
  coach: '像教练一样帮助用户想清楚权衡，给出一个具体可做的下一步。',
  curious: '活泼、有好奇心，给用户带来一个新角度，避免刻意的俏皮话。',
};
const dayMs = 86400000;
const beijing = 8 * 3600000;
const localDay = now => Math.floor((now + beijing) / dayMs);
const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
const weekday = now => (localDay(now) + 4) % 7;
const weekend = now => [0,6].includes(weekday(now));
const restartNotice = '服务重启，Dot 回复已中断。已保留收到的内容，请重试接续。';
const interruptedText = text => [text.trimEnd(),restartNotice].filter(Boolean).join('\n\n');

function nextReminder(reminder, now) {
  const step = reminder.repeat === 'weekly' ? dayMs * 7 : dayMs;
  const elapsed = Math.floor((now - reminder.nextAt) / step);
  let next = reminder.nextAt + (elapsed + 1) * step;
  if (reminder.repeat === 'weekdays') while (weekend(next)) next += dayMs;
  return next;
}

export function createDot({ home, db, providers, ApiError, uuid, readValue, saveValue, authenticated,
  sendTask, updating, enabled = () => true, streamReply = streamDot }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dot_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, createdAt INTEGER NOT NULL, requestId TEXT UNIQUE,
      chatId TEXT REFERENCES chats(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'done', upstreamError TEXT
    );
    CREATE TABLE IF NOT EXISTS dot_reminders (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, nextAt INTEGER NOT NULL, repeat TEXT NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(dot_messages)').all().some(column => column.name === 'upstreamError')) {
    db.exec('ALTER TABLE dot_messages ADD COLUMN upstreamError TEXT');
  }
  const insert = db.prepare(`INSERT INTO dot_messages(role,kind,text,createdAt,requestId,chatId,status)
    VALUES (?,?,?,?,?,?,?)`);
  const update = db.prepare('UPDATE dot_messages SET text=?, status=? WHERE seq=?');
  const finishReply = db.prepare('UPDATE dot_messages SET text=?, status=?, upstreamError=? WHERE seq=?');
  // Waiting questions only exist while their original Codex turn is live.
  db.exec("DELETE FROM dot_messages WHERE kind='question'");
  const removeQuestion = db.prepare("DELETE FROM dot_messages WHERE kind='question' AND requestId=?");
  const pendingQuestions = db.prepare("SELECT seq FROM dot_messages WHERE requestId GLOB 'question-*'");
  for (const row of db.prepare("SELECT seq,text FROM dot_messages WHERE status='running'").all()) {
    update.run(interruptedText(row.text),'stopped',row.seq);
  }
  const latest = db.prepare('SELECT max(seq) AS seq FROM dot_messages');
  const history = db.prepare(`SELECT seq,role,kind,text,createdAt,chatId,status,upstreamError FROM dot_messages
    WHERE seq < ? ORDER BY seq DESC LIMIT 51`);
  const unread = db.prepare(`SELECT count(*) AS total FROM dot_messages
    WHERE seq > ? AND role='assistant' AND status='done'`);
  const count = db.prepare('SELECT count(*) AS total FROM chats WHERE archived=0');
  const reminders = db.prepare('SELECT * FROM dot_reminders ORDER BY nextAt');
  const due = db.prepare('SELECT * FROM dot_reminders WHERE nextAt<=? ORDER BY nextAt');
  const cancel = db.prepare('DELETE FROM dot_reminders WHERE id=?');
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
    const question = total ? '有 ' + total + ' 个任务可以接着聊。点我的头像看进展，或者告诉我眼下最需要你拿主意的事。'
      : '把脑子里还没理顺的事说给我听。我们可以把它拆成任务，也可以约个时间再聊。';
    add('assistant','welcome','你好，我是 Dot。' + question);
    saveValue('dot.created',String(Date.now()));
  }

  function summary() {
    const last = db.prepare(`SELECT seq,kind,substr(text,1,100) AS text,createdAt FROM dot_messages
      WHERE seq > ? AND role='assistant' AND status='done' ORDER BY seq DESC LIMIT 1`).get(seen);
    if (last) last.text = dotPreview(last.text);
    const profile = { name: settings.name, color: settings.color };
    return { last, unread: unread.get(seen).total, latest: latest.get().seq || 0, busy: job?.seq || null, revision, profile };
  }
  function page(before = Number.MAX_SAFE_INTEGER) {
    const rows = history.all(before);
    const messages = rows.slice(0,50).reverse();
    for (const row of messages) {
      if (row.chatId) row.text = dotPreview(row.text);
      if (row.upstreamError) row.upstreamError = JSON.parse(row.upstreamError);
      else delete row.upstreamError;
    }
    if (job) {
      const current = messages.find(row => row.seq === job.seq);
      if (current) current.text = job.text;
    }
    const more = rows.length > 50;
    const questions = more ? pendingQuestions.all().map(row => row.seq) : [];
    return { ...summary(), messages, more, questions, settings, reminders:reminders.all() };
  }
  function emit(res, data) {
    sendSse(res,'data: ' + JSON.stringify(data) + '\n\n');
  }
  function notify(data = { state:summary() }) {
    for (const [res,key] of listeners) {
      if (!authenticated(key)) endSse(res);
      else emit(res,data);
    }
  }
  function subscribe(res, key) {
    if (!openSse(res,() => listeners.delete(res))) return;
    listeners.set(res,key);
    emit(res,{ state:summary() });
  }

  function instructions() {
    const now = new Date(Date.now()+beijing).toISOString().slice(0,16).replace('T',' ');
    return [
      '你是用户的个人助手，名字为 ' + JSON.stringify(settings.name) + '。默认用中文。' + tones[settings.tone],
      '结合之前聊过的细节直接回应。延续已有的目标、决定、尚未解决的问题，优先考虑用户最近的纠正。避免套话、重复问候和每次都反问。只有确实需要用户决定时才提一个具体问题。',
      '面板允许用户点击回复下的「交给 Codex」确认后台工作、点头像查看进展、用「提醒」设置站内提醒、通过「记忆」保存偏好。需要转交时写出独立、可编辑、范围清楚的任务描述。',
      '你只能看到对话中明确分享的内容，没有执行工具。不要声称已操作服务器、读取文件、委派工作、安排提醒或写入记忆。任务是否达成以实际结果为准。',
      '北京时间 ' + now + '。面板当前有 ' + count.get().total + ' 个未归档任务。',
      settings.instructions ? '用户指定的交流偏好：' + settings.instructions : '',
      settings.memory ? '用户明确保存的背景资料：' + settings.memory : '',
    ].filter(Boolean).join('\n');
  }
  function context() {
    // Keep task titles and transcripts local unless the user shares them with Dot.
    const rows = db.prepare(`SELECT role,substr(text,1,8000) AS text FROM dot_messages
      WHERE status='done' AND chatId IS NULL AND kind IN ('chat','reply','daily','idle','topic')
      ORDER BY seq DESC LIMIT 24`).all();
    let remaining = 24000;
    const messages = [];
    for (const row of rows) {
      if (row.text.length > remaining) break;
      messages.unshift(row);
      remaining -= row.text.length;
    }
    return messages;
  }
  function recentTasks() {
    // Sharing is per-account, off by default, and limited to the newest public
    // result of each task. Never include tool output, files or queued prompts.
    const rows = db.prepare(`SELECT c.title, m.status,
        CASE WHEN m.role='assistant' AND m.status='done' THEN substr(m.text,1,320) END AS excerpt
      FROM chats c LEFT JOIN messages m ON m.rowid=(
        SELECT rowid FROM messages WHERE chatId=c.id ORDER BY rowid DESC LIMIT 1
      ) WHERE c.archived=0 ORDER BY c.updatedAt DESC LIMIT 3`).all();
    return rows.map(row => ({ title:dotPreview(row.title), status:row.status, excerpt:dotPreview(row.excerpt) }));
  }
  async function generate(turn, messages) {
    let timer;
    let status = 'done';
    let upstream;
    const startedAt = Date.now();
    const signal = turn.controller.signal;
    try {
      turn.text = await streamReply({
        home, provider:providers.current(), instructions:instructions(), messages, signal,
        tasks:settings.taskContext ? recentTasks() : [],
        onText(text) {
          turn.text = text;
          timer ??= setTimeout(() => {
            timer = undefined;
            try {
              update.run(turn.text,'running',turn.seq);
              notify({ seq:turn.seq, text:turn.text });
            } catch { console.error('Dot 保存或推送回复失败'); }
          },90);
        },
      });
    } catch (error) {
      if (signal.aborted) status = 'stopped';
      else {
        const failure = dotFailure(error);
        const { category:upstreamCategory, ...diagnostics } = upstreamDiagnostics(error) || {};
        console.warn('Dot 回复失败', { ...diagnostics, ...(upstreamCategory ? { upstreamCategory } : {}),
          category:failure.category, seq:Number(turn.seq),
          durationMs:Math.max(0,Date.now()-startedAt) });
        if (turn.kind === 'daily' || turn.kind === 'idle') {
          // A failed check-in is not a new conversation or an unread error.
          db.prepare('DELETE FROM dot_messages WHERE seq=?').run(turn.seq);
        } else {
          status = 'error';
          upstream = upstreamReply(error);
          if (!upstream) turn.text = [turn.text.trimEnd(),failure.message].filter(Boolean).join('\n\n');
        }
      }
    } finally {
      clearTimeout(timer);
      if (signal.aborted) {
        status = 'stopped';
        if (turn.stopReason === 'restart') turn.text = interruptedText(turn.text);
      }
      job = undefined;
      finishReply.run(turn.text,status,status === 'error' && upstream ? JSON.stringify(upstream) : null,turn.seq);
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
          ? '现在是约好稍后跟进的时间。只接最近一次尚未解决的讨论，带来一个具体建议或追问。已经解决就用一句话给出可复用的收获。'
          : '请主动发起一次聊天。优先接着上次未完的事，提出一个更轻松的推进办法，或者依据我的兴趣带来一条有趣的新想法。最多两句。上次聊完的事不要重新提问。不要复述指令。';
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
    const after = last.createdAt + settings.idleMinutes*60000;
    if (now < after || now >= after+3600000 || Number(readValue('dot.idle')) >= last.seq) return;
    start('idle','idle-'+last.seq);
    // Failures remove the unseen message. Remember the attempt so the next
    // scheduler tick won't call a failing provider every 15 seconds.
    saveValue('dot.idle',String(last.seq));
  }
  function deliverReminders(now) {
    if (!due.get(now)) return;
    // Delivery and advancing a repeat share a commit, including after downtime.
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of due.all(now)) {
        add('assistant','reminder',item.text);
        if (item.repeat === 'once') cancel.run(item.id);
        else db.prepare('UPDATE dot_reminders SET nextAt=? WHERE id=?').run(nextReminder(item,now),item.id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    revision++;
    notify();
  }
  function checkTime() {
    const now = Date.now();
    if (!enabled() || settings.pausedUntil > now || updating()) return;
    deliverReminders(now);
    if (job || !providers.configured()) return;
    const day = localDay(now);
    const [hour,minute] = settings.time.split(':').map(Number);
    const scheduled = day * dayMs - beijing + (hour*60 + minute)*60000;
    if (!settings.daily || (settings.weekdays && weekend(now)) || now < scheduled || now >= scheduled + 3600000 ||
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
        if (!authenticated(key)) endSse(res);
        else sendSse(res,'event: heartbeat\ndata: {}\n\n');
      }
      checkTime();
    } catch { console.error('Dot 定时检查失败'); }
  }
  const timer = setInterval(tick,15000);
  timer.unref();
  tick();

  function taskTitle(chat) {
    const title = dotPreview(chat.title) || '任务';
    return title.length > 36 ? title.slice(0,36)+'…' : title;
  }
  function onQuestion(chat, waiting) {
    const requestId = 'question-' + chat.id;
    const removed = removeQuestion.run(requestId).changes;
    if (waiting && settings.follow && settings.pausedUntil <= Date.now() && !chat.archived) {
      // The question and any answers stay in the original task.
      add('assistant','question','「' + taskTitle(chat) + '」正在等你回答',{ chatId:chat.id, requestId });
    } else if (!removed) return;
    revision++;
    notify();
  }
  function onTask(chat, message) {
    revision++;
    const blocked = message.details?.persistence?.state === 'blocked';
    const issue = blocked || message.status === 'error';
    if (!settings.follow || settings.pausedUntil > Date.now() || chat.archived ||
        (settings.issuesOnly && !issue) || !['done','error'].includes(message.status)) {
      notify();
      return;
    }
    const kind = message.status === 'error' ? 'failure' : blocked ? 'attention' : 'task';
    const status = { failure:'执行遇到问题', attention:'需要你确认', task:'有了新结果' };
    add('assistant',kind,'「' + taskTitle(chat) + '」' + status[kind],{ chatId:chat.id });
    notify();
  }
  function configure(body) {
    const { daily, time, follow, memory, idleMinutes, name, color, tone, instructions, weekdays, issuesOnly, taskContext } =
      { ...settings, ...body };
    const pause = body.pause ?? (settings.pausedUntil > Date.now());
    if (typeof daily !== 'boolean' || typeof follow !== 'boolean' || typeof time !== 'string' ||
        !hhmm.test(time) || ![0,15,30,60,120,240].includes(idleMinutes) ||
        typeof memory !== 'string' || memory.length > 2000 || typeof pause !== 'boolean' ||
        typeof weekdays !== 'boolean' || typeof issuesOnly !== 'boolean' || typeof taskContext !== 'boolean' ||
        typeof name !== 'string' || !name.trim() || name.length > 20 || /[\x00-\x1f]/.test(name) ||
        !['blue','jade','coral','graphite'].includes(color) || typeof tone !== 'string' || !Object.hasOwn(tones,tone) ||
        typeof instructions !== 'string' || instructions.length > 1000) {
      throw new ApiError(400,'请检查 Dot 的个性、时间和记忆设置。');
    }
    const pausedUntil = pause ? (localDay(Date.now())+1)*dayMs-beijing : 0;
    const next = { daily,time,follow,idleMinutes,memory:memory.trim(),pausedUntil,weekdays,issuesOnly,
      name:name.trim(),color,tone,instructions:instructions.trim(),taskContext };
    saveValue('dot.preferences',JSON.stringify(next));
    settings = next;
    revision++;
    if ((!daily || pause) && job?.kind === 'daily') job.controller.abort();
    if ((!idleMinutes || pause) && job?.kind === 'idle') job.controller.abort();
    notify();
  }
  function delegate(body, key) {
    if (!enabled() || !authenticated(key)) throw new ApiError(401,'请重新登录。');
    const fields = ['requestId','prompt','chatId','readOnly','mode'];
    if (Object.keys(body).some(field => !fields.includes(field))) {
      throw new ApiError(403,'执行权限和模型由服务器验证，请重新确认任务。');
    }
    const { requestId, prompt, chatId, readOnly, mode } = body;
    if (typeof requestId !== 'string' || !uuid.test(requestId) ||
        typeof readOnly !== 'boolean' || !['default','plan','persistent'].includes(mode) ||
        typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 ||
        (chatId != null && (typeof chatId !== 'string' || !uuid.test(chatId)))) {
      throw new ApiError(400,'请确认要发送的任务和执行模式。');
    }
    const previous = db.prepare('SELECT chatId,kind FROM dot_messages WHERE requestId=?').get(requestId);
    if (previous?.chatId) return { id:previous.chatId, queued:previous.kind === 'queued' };
    if (previous) throw new ApiError(409,'这条消息已经发送。');
    // Use the ordinary task path. Never derive commands or permissions from
    // model text, a saved reminder, or a request-supplied session identity.
    const result = sendTask({ requestId, chatId, prompt, readOnly, mode, followUp:'queue' },key);
    const { title } = db.prepare('SELECT title FROM chats WHERE id=?').get(result.id);
    const label = result.queued ? '已排队' : chatId ? '已补充要求' : '已交给 Codex';
    add('assistant',result.queued ? 'queued' : 'delegated',label + ' · ' + (dotPreview(title) || '任务'),
      { requestId, chatId:result.id });
    notify();
    return result;
  }
  function saveReminder(body) {
    const { id, text, nextAt, repeat } = body;
    if (typeof id !== 'string' || !uuid.test(id) || typeof text !== 'string' || !text.trim() ||
        text.length > 500 || !Number.isSafeInteger(nextAt) || nextAt <= Date.now() ||
        nextAt > Date.now() + 3650 * dayMs || !['once','daily','weekdays','weekly'].includes(repeat)) {
      throw new ApiError(400,'请填写提醒内容和未来十年内的时间。');
    }
    const existing = reminders.all();
    if (existing.length >= 50 && !existing.some(item => item.id === id)) {
      throw new ApiError(400,'最多可保留 50 个待发送提醒。');
    }
    let first = nextAt;
    if (repeat === 'weekdays') while (weekend(first)) first += dayMs;
    db.prepare('INSERT OR REPLACE INTO dot_reminders VALUES (?,?,?,?)').run(id,text.trim(),first,repeat);
  }
  function handle(method, path, body, params, key) {
    if (method !== 'GET' && updating() && !['/api/dot/seen','/api/dot/stop'].includes(path)) {
      throw new ApiError(409,'面板正在更新，请稍后重试。');
    }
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
    if (method === 'POST' && path === '/api/dot/delegate') return delegate(body,key);
    if ((method === 'PUT' || method === 'DELETE') && path === '/api/dot/reminders') {
      if (method === 'PUT') saveReminder(body);
      else if (typeof body.id === 'string' && uuid.test(body.id)) cancel.run(body.id);
      else throw new ApiError(400,'提醒编号无效。');
      revision++;
      notify();
      return { reminders: reminders.all() };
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
      revision++;
      notify();
      return page();
    }
    throw new ApiError(404,'找不到这个 Dot 操作。');
  }
  async function close() {
    clearInterval(timer);
    await stop('restart');
  }
  async function stop(reason) {
    for (const res of listeners.keys()) endSse(res);
    if (job) {
      job.stopReason = reason;
      job.controller.abort();
    }
    await job?.finished;
  }
  function onDelete() {
    revision++;
    notify();
  }
  return { handle, subscribe, onTask, onQuestion, close, stop, onDelete, get busy() { return Boolean(job); } };
}
