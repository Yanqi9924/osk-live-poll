// OSK Live Poll: a small Mentimeter-style live polling server.
// One Node process holds the state in memory, saves it to disk, and pushes
// updates over Socket.IO. Participants are anonymous (random id per device).

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const ExcelJS = require('exceljs');
const { groupAnswers } = require('./ai');

const PORT = process.env.PORT || 3000;
const PIN = String(process.env.PRESENTER_PIN || '8888');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const REACTIONS = ['👏', '❤️', '🔥', '😂', '💡', '👍'];

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- state ----------
function freshState() {
  return {
    code: String(process.env.JOIN_CODE || Math.floor(1000 + Math.random() * 9000)),
    slides: JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8')),
    current: 0,
    locked: {},      // slideId -> true when voting is closed
    hidden: {},      // slideId -> true when results are hidden on the big screen
    responses: {},   // slideId -> { pid: { v, t } }
    groups: {},      // slideId -> { categories:[{name,emoji,summary,ids:[pid]}], at, method }
    reactions: {},   // slideId -> { emoji: count }
    modes: {},       // slideId -> 'wall' | 'cloud' | 'themes' (big-screen view for open questions)
    updatedAt: Date.now(),
  };
}

let state;
try {
  state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  console.log('Loaded saved state from', STATE_FILE);
} catch {
  state = freshState();
}
if (process.env.JOIN_CODE) state.code = String(process.env.JOIN_CODE);

let saveTimer = null;
function save() {
  state.updatedAt = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state), (err) => {
      if (err) return console.error('save failed', err);
      fs.rename(tmp, STATE_FILE, () => {});
    });
  }, 400);
}

const slideById = (id) => state.slides.find((s) => s.id === id);
const currentSlide = () => state.slides[state.current] || state.slides[0];

// What phones see: never results.
function publicSlide() {
  const s = currentSlide();
  if (!s) return null;
  const { id, type, title, subtitle, options, maxChoices, min, max, minLabel, maxLabel, maxLength } = s;
  return {
    id, type, title, subtitle, options, maxChoices, min, max, minLabel, maxLabel, maxLength,
    locked: !!state.locked[id],
    index: state.current, total: state.slides.length,
  };
}

function results(slide) {
  const resp = state.responses[slide.id] || {};
  const entries = Object.entries(resp);
  const out = { id: slide.id, n: entries.length };
  if (slide.type === 'scale') {
    const counts = {};
    for (let i = slide.min; i <= slide.max; i++) counts[i] = 0;
    let sum = 0;
    for (const [, r] of entries) { counts[r.v] = (counts[r.v] || 0) + 1; sum += r.v; }
    out.counts = counts;
    out.avg = entries.length ? sum / entries.length : null;
  } else if (slide.type === 'multi') {
    const counts = slide.options.map(() => 0);
    for (const [, r] of entries) for (const i of r.v) counts[i]++;
    out.counts = counts;
  } else if (slide.type === 'open') {
    out.answers = entries
      .map(([pid, r]) => ({ id: pid, text: r.v, t: r.t }))
      .sort((a, b) => a.t - b.t);
    out.groups = state.groups[slide.id] || null;
  }
  return out;
}

function presenterSnapshot() {
  return {
    code: state.code,
    slides: state.slides,
    current: state.current,
    locked: state.locked,
    hidden: state.hidden,
    modes: state.modes || {},
    results: results(currentSlide()),
    counts: Object.fromEntries(state.slides.map((s) => [s.id, Object.keys(state.responses[s.id] || {}).length])),
    online: participantsOnline(),
    updatedAt: state.updatedAt,
  };
}

// ---------- app ----------
const app = express();
app.use(compression());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));

const baseUrl = (req) => process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
const auth = (req, res, next) => {
  const pin = req.get('x-pin') || req.query.pin;
  if (String(pin) !== PIN) return res.status(401).json({ error: 'Wrong presenter PIN' });
  next();
};

app.get('/present', (req, res) => res.sendFile(path.join(__dirname, 'public', 'present.html')));
app.get('/remote', (req, res) => res.sendFile(path.join(__dirname, 'public', 'present.html')));
app.get('/healthz', (req, res) => res.json({ ok: true, online: participantsOnline() }));

app.get('/api/join-info', async (req, res) => {
  const url = baseUrl(req);
  const joinUrl = `${url}/?c=${state.code}`;
  const qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 600, color: { dark: '#1b1036', light: '#ffffff' } });
  res.json({ code: state.code, host: url.replace(/^https?:\/\//, ''), joinUrl, qr });
});

app.get('/api/check-code', (req, res) => res.json({ ok: String(req.query.c || '').trim() === state.code }));

// Full backup (JSON) and restore, for the presenter.
app.get('/api/backup', auth, (req, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="osk-poll-backup-${stamp()}.json"`);
  res.json(state);
});
app.post('/api/restore', auth, (req, res) => {
  const s = req.body;
  if (!s || !Array.isArray(s.slides) || typeof s.responses !== 'object') return res.status(400).json({ error: 'Not a valid backup' });
  state = { ...freshState(), ...s };
  if (process.env.JOIN_CODE) state.code = String(process.env.JOIN_CODE);
  save();
  broadcastSlide();
  pushPresenter(true);
  res.json({ ok: true });
});

app.get('/api/export.xlsx', auth, async (req, res) => {
  const wb = await buildWorkbook();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="OSK-Offsite-2026-Poll-Results-${stamp()}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

function stamp() {
  return new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
}

async function buildWorkbook() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OSK Live Poll';
  const head = { bold: true, color: { argb: 'FFFFFFFF' } };
  const fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF5B2BD9' } };
  const styleHeader = (row) => row.eachCell((c) => { c.font = head; c.fill = fill; });

  const sum = wb.addWorksheet('Summary');
  sum.columns = [{ width: 14 }, { width: 70 }, { width: 18 }, { width: 14 }, { width: 14 }];
  const qs = state.slides.filter((s) => s.type !== 'title');
  qs.forEach((s, qi) => {
    const r = results(s);
    const t = sum.addRow([`Q${qi + 1}`, s.title, labelType(s.type), `Responses: ${r.n}`]);
    t.font = { bold: true, size: 12 };
    if (s.type === 'scale') {
      styleHeader(sum.addRow(['', 'Rating', 'Count', '%']));
      for (let i = s.min; i <= s.max; i++) {
        const lbl = i === s.min ? `${i} (${s.minLabel})` : i === s.max ? `${i} (${s.maxLabel})` : String(i);
        sum.addRow(['', lbl, r.counts[i], pct(r.counts[i], r.n)]);
      }
      sum.addRow(['', 'Average', r.avg == null ? '' : Number(r.avg.toFixed(2))]).font = { bold: true };
    } else if (s.type === 'multi') {
      styleHeader(sum.addRow(['', 'Option', 'Votes', '% of respondents']));
      s.options
        .map((o, i) => [o, r.counts[i]])
        .sort((a, b) => b[1] - a[1])
        .forEach(([o, c]) => sum.addRow(['', o, c, pct(c, r.n)]));
    } else if (s.type === 'open') {
      const g = state.groups[s.id];
      if (g) {
        styleHeader(sum.addRow(['', 'AI category', 'Answers', '%', 'Summary']));
        for (const c of g.categories) sum.addRow(['', `${c.emoji || ''} ${c.name}`.trim(), c.ids.length, pct(c.ids.length, r.n), c.summary || '']);
      } else {
        sum.addRow(['', '(Not grouped yet: press "Group with AI" on this question to add categories)']);
      }
    }
    sum.addRow([]);
  });

  qs.forEach((s, qi) => {
    const ws = wb.addWorksheet(`Q${qi + 1} ${labelType(s.type)}`.slice(0, 31));
    ws.addRow([s.title]).font = { bold: true, size: 12 };
    ws.addRow([]);
    const resp = Object.entries(state.responses[s.id] || {}).sort((a, b) => a[1].t - b[1].t);
    const respondentNo = respondentNumbers();
    if (s.type === 'open') {
      const catOf = {};
      for (const c of state.groups[s.id]?.categories || []) for (const id of c.ids) catOf[id] = c.name;
      ws.columns = [{ width: 12 }, { width: 22 }, { width: 90 }, { width: 30 }];
      styleHeader(ws.addRow(['Respondent', 'Time', 'Answer', 'AI category']));
      for (const [pid, r] of resp) ws.addRow([respondentNo[pid], new Date(r.t), r.v, catOf[pid] || '']).getCell(3).alignment = { wrapText: true };
    } else {
      ws.columns = [{ width: 12 }, { width: 22 }, { width: 80 }];
      styleHeader(ws.addRow(['Respondent', 'Time', 'Answer']));
      for (const [pid, r] of resp) {
        const v = s.type === 'multi' ? r.v.map((i) => s.options[i]).join('; ') : r.v;
        ws.addRow([respondentNo[pid], new Date(r.t), v]);
      }
    }
    ws.getColumn(2).numFmt = 'yyyy-mm-dd hh:mm:ss';
  });
  return wb;
}
const pct = (c, n) => (n ? `${Math.round((c / n) * 100)}%` : '0%');
const labelType = (t) => ({ scale: 'Scale', multi: 'Multiple choice', open: 'Open ended' }[t] || t);
function respondentNumbers() {
  // Stable anonymous numbers (R1, R2...) by first answer time, same across sheets.
  const first = {};
  for (const resp of Object.values(state.responses)) for (const [pid, r] of Object.entries(resp)) first[pid] = Math.min(first[pid] ?? Infinity, r.t);
  const out = {};
  Object.entries(first).sort((a, b) => a[1] - b[1]).forEach(([pid], i) => (out[pid] = `R${i + 1}`));
  return out;
}

// ---------- realtime ----------
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 25000, perMessageDeflate: false });

const participantsOnline = () => io.of('/').adapter.rooms.get('participants')?.size || 0;
const broadcastSlide = () => io.to('participants').emit('slide', publicSlide());

let presenterTimer = null;
function pushPresenter(now) {
  if (now) {
    clearTimeout(presenterTimer); presenterTimer = null;
    io.to('presenters').emit('snapshot', presenterSnapshot());
    return;
  }
  if (presenterTimer) return;
  presenterTimer = setTimeout(() => { presenterTimer = null; io.to('presenters').emit('snapshot', presenterSnapshot()); }, 250);
}

io.on('connection', (socket) => {
  let lastReact = 0;
  let lastAnswer = 0;

  socket.on('join', ({ code } = {}, ack) => {
    if (String(code || '').trim() !== state.code) return ack?.({ ok: false });
    socket.join('participants');
    ack?.({ ok: true, slide: publicSlide(), reactions: REACTIONS });
    pushPresenter();
  });

  socket.on('answer', ({ pid, slideId, value } = {}, ack) => {
    const now = Date.now();
    if (now - lastAnswer < 300) return ack?.({ ok: false, error: 'Too fast' });
    lastAnswer = now;
    if (!socket.rooms.has('participants')) return ack?.({ ok: false, error: 'Please re-join' });
    const s = slideById(slideId);
    if (!s || typeof pid !== 'string' || pid.length > 64) return ack?.({ ok: false, error: 'Unknown question' });
    if (s.id !== currentSlide().id) return ack?.({ ok: false, error: 'This question has closed' });
    if (state.locked[s.id]) return ack?.({ ok: false, error: 'Voting is closed' });
    let v;
    if (s.type === 'scale') {
      v = Number(value);
      if (!Number.isInteger(v) || v < s.min || v > s.max) return ack?.({ ok: false, error: 'Pick a rating' });
    } else if (s.type === 'multi') {
      if (!Array.isArray(value)) return ack?.({ ok: false });
      v = [...new Set(value.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < s.options.length);
      if (!v.length || v.length > (s.maxChoices || s.options.length)) return ack?.({ ok: false, error: `Choose 1 to ${s.maxChoices}` });
    } else if (s.type === 'open') {
      v = String(value || '').replace(/\s+/g, ' ').trim().slice(0, s.maxLength || 300);
      if (!v) return ack?.({ ok: false, error: 'Type an answer first' });
    } else return ack?.({ ok: false });
    const id = crypto.createHash('sha1').update(pid).digest('hex').slice(0, 12); // never store the raw device id
    (state.responses[s.id] ||= {})[id] = { v, t: Date.now() };
    save();
    ack?.({ ok: true });
    pushPresenter();
  });

  socket.on('react', ({ emoji } = {}) => {
    const now = Date.now();
    if (now - lastReact < 400 || !REACTIONS.includes(emoji)) return;
    lastReact = now;
    const s = currentSlide();
    const r = (state.reactions[s.id] ||= {});
    r[emoji] = (r[emoji] || 0) + 1;
    io.to('presenters').emit('reaction', emoji);
  });

  // ----- presenter -----
  socket.on('presenter', ({ pin } = {}, ack) => {
    if (String(pin) !== PIN) return ack?.({ ok: false });
    socket.join('presenters');
    socket.data.presenter = true;
    ack?.({ ok: true, snapshot: presenterSnapshot() });
  });

  const guard = (fn) => (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    if (!socket.data.presenter) return ack?.({ ok: false, error: 'Not signed in as presenter' });
    try { fn(...args); } catch (e) { console.error(e); ack?.({ ok: false, error: e.message }); }
  };

  socket.on('goto', guard(({ index } = {}, ack) => {
    const i = Math.max(0, Math.min(state.slides.length - 1, Number(index) || 0));
    state.current = i;
    save();
    broadcastSlide();
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  socket.on('toggle', guard(({ what, slideId } = {}, ack) => {
    const map = what === 'lock' ? state.locked : what === 'hide' ? state.hidden : null;
    if (!map || !slideById(slideId)) return ack?.({ ok: false });
    map[slideId] = !map[slideId];
    save();
    if (what === 'lock') broadcastSlide();
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  socket.on('setMode', guard(({ slideId, mode } = {}, ack) => {
    if (!slideById(slideId) || !['wall', 'cloud', 'themes'].includes(mode)) return ack?.({ ok: false });
    (state.modes ||= {})[slideId] = mode;
    save();
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  socket.on('clear', guard(({ slideId } = {}, ack) => {
    if (!slideById(slideId)) return ack?.({ ok: false });
    delete state.responses[slideId];
    delete state.groups[slideId];
    delete state.reactions[slideId];
    save();
    io.to('participants').emit('cleared', slideId);
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  socket.on('saveSlides', guard(({ slides } = {}, ack) => {
    const err = validateSlides(slides);
    if (err) return ack?.({ ok: false, error: err });
    state.slides = slides;
    state.current = Math.min(state.current, slides.length - 1);
    save();
    broadcastSlide();
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  socket.on('resetAll', guard((_, ack) => {
    const slides = state.slides;
    state = { ...freshState(), slides, code: state.code };
    save();
    broadcastSlide();
    io.to('participants').emit('cleared', '*');
    pushPresenter(true);
    ack?.({ ok: true });
  }));

  let grouping = false;
  socket.on('group', guard(async ({ slideId } = {}, ack) => {
    const s = slideById(slideId);
    if (!s || s.type !== 'open') return ack?.({ ok: false, error: 'Not an open-ended question' });
    if (grouping) return ack?.({ ok: false, error: 'Already grouping' });
    const answers = Object.entries(state.responses[s.id] || {}).map(([id, r]) => ({ id, text: r.v }));
    if (answers.length < 2) return ack?.({ ok: false, error: 'Need at least 2 answers to group' });
    grouping = true;
    io.to('presenters').emit('grouping', { slideId, on: true });
    try {
      const g = await groupAnswers(s.title, answers);
      state.groups[s.id] = { ...g, at: Date.now(), n: answers.length };
      (state.modes ||= {})[s.id] = 'themes';
      save();
      pushPresenter(true);
      ack?.({ ok: true, method: g.method, note: g.note });
    } catch (e) {
      console.error('grouping failed', e);
      ack?.({ ok: false, error: e.message });
    } finally {
      grouping = false;
      io.to('presenters').emit('grouping', { slideId, on: false });
    }
  }));

  socket.on('disconnect', () => pushPresenter());
});

function validateSlides(slides) {
  if (!Array.isArray(slides) || !slides.length) return 'No slides';
  const ids = new Set();
  for (const s of slides) {
    if (!s || typeof s.id !== 'string' || ids.has(s.id)) return 'Each slide needs a unique id';
    ids.add(s.id);
    if (!['title', 'scale', 'multi', 'open'].includes(s.type)) return `Unknown type ${s.type}`;
    if (typeof s.title !== 'string' || !s.title.trim()) return 'Every slide needs a title';
    if (s.type === 'multi' && (!Array.isArray(s.options) || s.options.length < 2)) return 'Multiple choice needs at least 2 options';
    if (s.type === 'scale') { s.min = Number(s.min) || 1; s.max = Number(s.max) || 5; }
  }
  return null;
}

// Keep the presenter's participant counter fresh.
setInterval(() => pushPresenter(), 5000);

server.listen(PORT, () => {
  console.log(`OSK Live Poll on :${PORT}  join code ${state.code}  presenter PIN ${PIN === '8888' ? '8888 (default, set PRESENTER_PIN!)' : '(set)'}`);
  console.log(`AI grouping: ${process.env.ANTHROPIC_API_KEY ? 'Claude' : 'keyword fallback (no ANTHROPIC_API_KEY)'}`);
});
