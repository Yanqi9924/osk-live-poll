/* Presenter (big screen) and phone remote. */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#7c4dff', '#ff4f9a', '#00c2a8', '#ffb020', '#2e9bff', '#ff6b3d', '#a0d911', '#9b59b6'];
const FACES = ['😟', '😕', '😐', '🙂', '🤩'];
const REMOTE = location.pathname.startsWith('/remote');
if (REMOTE) document.body.classList.add('remote');

let pin = localStorage.getItem('pin') || '';
let snap = null;
let join = null;
let grouping = false;
const seenNotes = new Set();
let lastRendered = '';
let lastGroupsAt = 0;
let lastMode = '';

const socket = io({ transports: ['websocket', 'polling'] });

// ---------- auth ----------
function askPin(msg = '') {
  openModal(`<div class="login"><h2>Presenter sign-in 🔐</h2><p class="small">Enter the presenter PIN.</p>
    <form id="pf"><input id="pin" type="password" inputmode="numeric" autocomplete="off" autofocus><button class="btn block">Start presenting</button></form>
    <div class="err">${esc(msg)}</div></div>`, false);
  $('#pf').onsubmit = (e) => { e.preventDefault(); pin = $('#pin').value.trim(); signIn(); };
  setTimeout(() => $('#pin')?.focus(), 50);
}
function signIn() {
  socket.emit('presenter', { pin }, (res) => {
    if (!res?.ok) { localStorage.removeItem('pin'); return askPin(pin ? 'Wrong PIN, try again.' : ''); }
    localStorage.setItem('pin', pin);
    closeModal();
    onSnapshot(res.snapshot);
    checkBackup(res.snapshot);
  });
}
socket.on('connect', () => (pin ? signIn() : askPin()));
socket.on('snapshot', onSnapshot);
socket.on('reaction', flyReaction);
socket.on('grouping', ({ on }) => { grouping = on; render(true); });

async function loadJoin() {
  join = await (await fetch('/api/join-info')).json();
  $('#host').textContent = join.host;
  $('#code').textContent = join.code;
  $('#qrsmall').src = join.qr;
}
loadJoin();

// ---------- local backup safety net ----------
// Free hosting can restart and lose memory. Every 20 s this laptop keeps a copy
// of everything; if the server comes back empty we offer to put it back.
async function takeBackup() {
  if (!pin || REMOTE) return;
  try {
    const r = await fetch('/api/backup', { headers: { 'x-pin': pin } });
    if (!r.ok) return;
    const data = await r.json();
    const total = Object.values(data.responses || {}).reduce((a, x) => a + Object.keys(x).length, 0);
    if (total > 0) localStorage.setItem('backup', JSON.stringify(data));
  } catch {}
}
setInterval(takeBackup, 20000);
function checkBackup(s) {
  if (REMOTE) return;
  const serverTotal = Object.values(s.counts).reduce((a, b) => a + b, 0);
  const raw = localStorage.getItem('backup');
  if (!raw || serverTotal > 0) return;
  const b = JSON.parse(raw);
  const total = Object.values(b.responses || {}).reduce((a, x) => a + Object.keys(x).length, 0);
  if (!total) return;
  const div = document.createElement('div');
  div.className = 'banner';
  div.innerHTML = `<span>The server has no answers, but this laptop has a backup with <b>${total}</b> answers from ${new Date(b.updatedAt).toLocaleString()}. Restore it?</span><button id="dorestore">Restore</button><button class="ghost" id="norestore">Ignore</button>`;
  document.body.appendChild(div);
  $('#dorestore').onclick = async () => { await restore(b); div.remove(); };
  $('#norestore').onclick = () => div.remove();
}
async function restore(data) {
  const r = await fetch('/api/restore', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pin': pin }, body: JSON.stringify(data) });
  toast(r.ok ? 'Restored ✔' : 'Restore failed');
  loadJoin();
}

// ---------- rendering ----------
function onSnapshot(s) {
  snap = s;
  $('#online').textContent = s.online;
  const slide = s.slides[s.current];
  $('#nresp').textContent = s.counts[slide.id] ?? 0;
  const jump = $('#jump');
  const opts = s.slides.map((sl, i) => `<option value="${i}">${i + 1}. ${esc(sl.title.slice(0, 50))}</option>`).join('');
  if (jump.dataset.sig !== opts) { jump.innerHTML = opts; jump.dataset.sig = opts; }
  jump.value = s.current;
  const isQ = slide.type !== 'title';
  $('#lock').disabled = !isQ; $('#hide').disabled = !isQ;
  $('#lock').textContent = s.locked[slide.id] ? '🔒 Voting closed' : '🔓 Voting open';
  $('#lock').classList.toggle('on', !!s.locked[slide.id]);
  $('#hide').textContent = s.hidden[slide.id] ? '🙈 Results hidden' : '👁 Results shown';
  $('#hide').classList.toggle('on', !!s.hidden[slide.id]);
  $('#opentools').style.display = slide.type === 'open' ? '' : 'none';
  const mode = currentMode();
  document.querySelectorAll('#opentools [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('#group').disabled = grouping;
  $('#group').textContent = grouping ? '⏳ Grouping…' : s.results.groups ? '✨ Re-group with AI' : '✨ Group with AI';
  render();
}

function currentMode() {
  const slide = snap.slides[snap.current];
  return snap.modes?.[slide.id] || (snap.results.groups ? 'themes' : 'wall');
}
function setMode(m) {
  snap.modes = { ...(snap.modes || {}), [snap.slides[snap.current].id]: m };
  onSnapshot(snap);
  cmd('setMode', { slideId: snap.slides[snap.current].id, mode: m });
}

function render(force) {
  if (!snap) return;
  const s = snap.slides[snap.current];
  const r = snap.results;
  const sig = JSON.stringify([s, r, snap.hidden[s.id], currentMode(), grouping, snap.online, join?.code, snap.locked[s.id]]);
  if (!force && sig === lastRendered) return;
  const slideChanged = !lastRendered || JSON.parse(lastRendered)[0].id !== s.id;
  lastRendered = sig;
  const stage = $('#stage');
  const groupsAt = r.groups?.at || 0;
  const enter = slideChanged || groupsAt !== lastGroupsAt || currentMode() !== lastMode;
  lastGroupsAt = groupsAt; lastMode = currentMode();
  stage.classList.toggle('enter', enter);
  const oldFills = [...stage.querySelectorAll('.fill')].map((f) => [f.style.height, f.style.width]);
  const remoteInfo = `<div class="remoteinfo">Slide ${snap.current + 1} of ${snap.slides.length} · 👥 ${snap.online} online · 🗳️ ${r.n ?? 0} answers${snap.locked[s.id] ? ' · 🔒 closed' : ''}${snap.slides[snap.current + 1] ? `<br><span class="small" style="color:#ddd">Next: ${esc(snap.slides[snap.current + 1].title)}</span>` : ''}</div>`;

  if (s.type === 'title') {
    const showJoin = s.showJoin && join;
    stage.innerHTML = `<div class="titleslide"><div><h1>${esc(s.title)}</h1><p>${esc(s.subtitle || '')}</p>
      ${showJoin ? `<div class="online-big">👥 <b>${snap.online}</b> joined</div>` : ''}${remoteInfo}</div>
      ${showJoin ? `<div class="bigjoin"><img src="${join.qr}" alt="QR code"><div class="how">Scan, or go to <b>${esc(join.host)}</b></div><div class="how">and enter code</div><div class="c">${esc(join.code)}</div></div>` : ''}</div>`;
    document.body.classList.toggle('noqr', !!showJoin || document.body.dataset.qr === 'off');
    return;
  }
  document.body.classList.toggle('noqr', document.body.dataset.qr === 'off');
  let body;
  if (snap.hidden[s.id]) {
    body = `<div class="hiddenres"><div><span class="ico">🙈</span>Results are hidden<br><span style="font-size:.7em;opacity:.8">${r.n} answers so far · answer on your phone</span></div></div>`;
  } else if (s.type === 'scale') body = scaleChart(s, r);
  else if (s.type === 'multi') body = multiChart(s, r);
  else body = openView(s, r, slideChanged);
  stage.innerHTML = `<h2 class="qtitle">${esc(s.title)}</h2>${s.subtitle ? `<p class="qsub">${esc(s.subtitle)}</p>` : ''}${remoteInfo}<div class="chart">${body}</div>`;
  stage.querySelectorAll('.theme').forEach((el) => (el.onclick = () => showTheme(+el.dataset.i)));
  // Grow bars smoothly from their previous size instead of jumping.
  if (!enter) {
    const fills = [...stage.querySelectorAll('.fill')];
    fills.forEach((f, i) => {
      if (!oldFills[i]) return;
      const target = [f.style.height, f.style.width];
      f.style.transition = 'none';
      if (target[0]) f.style.height = oldFills[i][0];
      if (target[1]) f.style.width = oldFills[i][1];
      void f.offsetWidth;
      f.style.transition = '';
      if (target[0]) f.style.height = target[0];
      if (target[1]) f.style.width = target[1];
    });
  } else {
    stage.querySelectorAll('.fill').forEach((f) => {
      const t = [f.style.height, f.style.width];
      f.style.transition = 'none'; if (t[0]) f.style.height = '0%'; if (t[1]) f.style.width = '0%';
      void f.offsetWidth; f.style.transition = '';
      requestAnimationFrame(() => { if (t[0]) f.style.height = t[0]; if (t[1]) f.style.width = t[1]; });
    });
  }
}

function scaleChart(s, r) {
  const nums = []; for (let i = s.min; i <= s.max; i++) nums.push(i);
  const max = Math.max(1, ...nums.map((n) => r.counts[n] || 0));
  const avg = r.avg;
  const face = avg == null ? '🤔' : FACES[Math.max(0, Math.min(4, Math.round(((avg - s.min) / (s.max - s.min)) * 4)))];
  const palette = ['#ff6b3d', '#ffb020', '#ffd84d', '#7bd389', '#00c2a8'];
  return `<div class="scalewrap">
    <div class="avgbox"><div class="lbl">Average</div><div class="val">${avg == null ? '–' : avg.toFixed(1)}</div><div class="of">out of ${s.max}</div><div class="face">${face}</div><div class="of" style="margin-top:1vh">${r.n} ${r.n === 1 ? 'response' : 'responses'}</div></div>
    <div style="flex:1;display:flex;flex-direction:column"><div class="bars">${nums.map((n, k) => {
      const c = r.counts[n] || 0;
      return `<div class="bar"><div class="cnt">${c}</div><div class="pct">${r.n ? Math.round((c / r.n) * 100) : 0}%</div><div class="fill" style="height:${(c / max) * 78}%;background:linear-gradient(180deg, ${palette[Math.round(k * 4 / (nums.length - 1))]}, ${palette[Math.round(k * 4 / (nums.length - 1))]}aa)"></div>
      <div class="x"><span class="e">${FACES[Math.round(k * 4 / (nums.length - 1))]}</span>${n}</div></div>`;
    }).join('')}</div>
    <div class="scalelbls"><span>${s.min} = ${esc(s.minLabel)}</span><span>${s.max} = ${esc(s.maxLabel)}</span></div></div></div>`;
}

function multiChart(s, r) {
  const max = Math.max(1, ...r.counts);
  const topVal = Math.max(...r.counts);
  return `<div class="hbars">${s.options.map((o, i) => {
    const c = r.counts[i];
    const p = r.n ? Math.round((c / r.n) * 100) : 0;
    return `<div class="hrow ${c && c === topVal ? 'winner' : ''}"><div class="name">${esc(o)}</div><div class="track"><div class="fill" style="width:${(c / max) * 100}%;background:linear-gradient(90deg, ${COLORS[i % 8]}, ${COLORS[(i + 1) % 8]})"></div><div class="val">${c} · ${p}%</div></div></div>`;
  }).join('')}<div class="more">${r.n} ${r.n === 1 ? 'person has' : 'people have'} voted · % of voters who picked each</div></div>`;
}

function openView(s, r, slideChanged) {
  if (slideChanged) seenNotes.clear();
  const mode = currentMode();
  if (!r.answers.length) return `<div class="empty"><div><span class="ico">✍️</span>Waiting for answers…<br><span style="font-size:.7em">Type yours on your phone</span></div></div>`;
  if (mode === 'themes') {
    if (grouping) return `<div class="grouping"><div><div class="spinner"></div>AI is reading ${r.answers.length} answers and finding themes…</div></div>`;
    const g = r.groups;
    if (!g) return `<div class="empty"><div><span class="ico">🧩</span>${r.answers.length} answers in<br><span style="font-size:.7em">Press “✨ Group with AI” to sort them into themes</span></div></div>`;
    const byId = Object.fromEntries(r.answers.map((a) => [a.id, a.text]));
    const newer = r.answers.length - g.n;
    const many = g.categories.length > 6;
    return `<div style="flex:1;display:flex;flex-direction:column;min-height:0"><div class="themes ${many ? 'many' : ''}">${g.categories.map((c, i) => {
      const peek = c.ids.map((id) => byId[id]).filter(Boolean)[0] || '';
      const p = Math.round((c.ids.length / g.n) * 100);
      return `<button class="theme" data-i="${i}" style="border-top-color:${COLORS[i % 8]};animation-delay:${i * 90}ms">
        <div class="h"><span class="em">${esc(c.emoji || '💬')}</span><span>${esc(c.name)}</span><span class="n">${c.ids.length}</span></div>
        <div class="s">${esc(c.summary || '')}</div>
        <div class="meter"><div style="width:${p}%;background:${COLORS[i % 8]}"></div></div>
        ${peek && !many ? `<div class="peek">“${esc(peek.length > 110 ? peek.slice(0, 110) + '…' : peek)}”</div>` : ''}
        <div class="open">${p}% · tap to see all ${c.ids.length} answers →</div></button>`;
    }).join('')}</div><div class="stamp">${g.method === 'ai' ? 'Grouped by AI' : 'Grouped by keywords'} from ${g.n} answers at ${new Date(g.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${newer > 0 ? ` · ${newer} new answers since, press Re-group to include them` : ''}</div></div>`;
  }
  if (mode === 'cloud') return cloud(r.answers);
  const list = r.answers.slice().reverse();
  const shown = list.slice(0, 40);
  const html = shown.map((a, i) => {
    const isNew = !seenNotes.has(a.id + a.t);
    seenNotes.add(a.id + a.t);
    return `<div class="note ${isNew ? 'new' : ''}" style="border-left-color:${COLORS[(r.answers.length - i) % 8]}">${esc(a.text)}</div>`;
  }).join('');
  return `<div style="flex:1;display:flex;flex-direction:column;min-height:0"><div class="wall">${html}</div>${list.length > shown.length ? `<div class="more">+ ${list.length - shown.length} more answers · see them all in Themes or the Excel export</div>` : ''}</div>`;
}

const STOP = new Set(('a an the and or but if of to in on for with at by from as is are was were be been it its this that these those we our us you your i me my they them their not no do does did have has had can could should would will may must more most very so too also just than then there what which who when where why how all any each every some such only own same into over about after before between through both few other osk group one two days past ahead towards toward think thing things lot get make need want like really important need').split(/\s+/));
function cloud(answers) {
  const f = new Map();
  for (const a of answers) {
    const seen = new Set();
    for (let w of a.text.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/)) {
      w = w.replace(/^['-]+|['-]+$/g, '');
      if (w.length < 3 || STOP.has(w) || seen.has(w)) continue;
      seen.add(w); f.set(w, (f.get(w) || 0) + 1);
    }
  }
  const top = [...f.entries()].sort((a, b) => b[1] - a[1]).slice(0, 45);
  if (!top.length) return '<div class="empty">Not enough words yet</div>';
  const max = top[0][1];
  // put the big words in the middle
  const ordered = [];
  top.forEach((t, i) => (i % 2 ? ordered.push(t) : ordered.unshift(t)));
  return `<div class="cloud">${ordered.map(([w, c], i) => `<span style="font-size:${1.1 + (c / max) * 4.2}vw;color:${COLORS[i % 8] === '#7c4dff' ? '#fff' : COLORS[i % 8]}">${esc(w)}</span>`).join('')}</div>`;
}

function showTheme(i) {
  const r = snap.results;
  const c = r.groups.categories[i];
  const byId = Object.fromEntries(r.answers.map((a) => [a.id, a.text]));
  openModal(`<h2>${esc(c.emoji || '')} ${esc(c.name)} <span class="small">· ${c.ids.length} answers</span></h2><p class="small" style="font-size:16px">${esc(c.summary || '')}</p>
    <div class="alist">${c.ids.map((id) => byId[id]).filter(Boolean).map((t) => `<div>${esc(t)}</div>`).join('')}</div>`);
}

// ---------- reactions ----------
let rxOnScreen = 0;
function flyReaction(e) {
  if (REMOTE || rxOnScreen > 40) return;
  rxOnScreen++;
  const d = document.createElement('div');
  d.className = 'rx'; d.textContent = e;
  d.style.left = 5 + Math.random() * 90 + 'vw';
  d.style.setProperty('--dx', (Math.random() * 120 - 60) + 'px');
  d.style.animationDuration = 3 + Math.random() * 2 + 's';
  $('#flyzone').appendChild(d);
  setTimeout(() => { d.remove(); rxOnScreen--; }, 5200);
}

// ---------- controls ----------
const cmd = (ev, data = {}) => new Promise((res) => socket.emit(ev, data, (r) => { if (r && !r.ok && r.error) toast(r.error); res(r); }));
const go = (d) => snap && cmd('goto', { index: snap.current + d });
const cur = () => snap.slides[snap.current];
$('#prev').onclick = () => go(-1);
$('#next').onclick = () => go(1);
$('#jump').onchange = (e) => cmd('goto', { index: +e.target.value });
$('#lock').onclick = () => cmd('toggle', { what: 'lock', slideId: cur().id });
$('#hide').onclick = () => cmd('toggle', { what: 'hide', slideId: cur().id });
document.querySelectorAll('#opentools [data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
$('#group').onclick = doGroup;
async function doGroup() {
  if (cur().type !== 'open' || grouping) return;
  setMode('themes');
  const r = await cmd('group', { slideId: cur().id });
  if (r?.ok && r.note) toast(r.note);
}
$('#fs').onclick = toggleFs;
function toggleFs() { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}); }
$('#more').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
document.addEventListener('click', (e) => { if (!$('#menu').contains(e.target)) $('#menu').hidden = true; });
$('#export').onclick = () => download('/api/export.xlsx');
$('#backup').onclick = () => download('/api/backup');
async function download(url) {
  const r = await fetch(url, { headers: { 'x-pin': pin } });
  if (!r.ok) return toast('Download failed');
  const blob = await r.blob();
  const name = (r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'download';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('#restore').onclick = () => $('#restorefile').click();
$('#restorefile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { const data = JSON.parse(await f.text()); if (confirmBox('Replace everything on the server with this backup?')) await restore(data); } catch { toast('That file is not a valid backup'); }
  e.target.value = '';
};
$('#clear').onclick = () => { if (confirmBox(`Delete all answers for “${cur().title.slice(0, 60)}”?`)) cmd('clear', { slideId: cur().id }); };
$('#resetall').onclick = () => { if (confirmBox('Delete ALL answers on ALL slides? Download the Excel first if you need it.')) cmd('resetAll'); };
$('#toggleqr').onclick = () => { document.body.dataset.qr = document.body.dataset.qr === 'off' ? 'on' : 'off'; render(true); };
$('#openremote').onclick = () => openModal(`<h2>📱 Phone remote</h2><p>Open this on a phone to move slides, close voting and run AI grouping from anywhere in the room. It uses the same presenter PIN.</p><p style="font-size:22px;font-weight:800">${esc(location.origin)}/remote</p>`);
$('#edit').onclick = openEditor;

// The browser's confirm() is fine here: it's the presenter's own laptop.
function confirmBox(msg) { return window.confirm(msg); }

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || !$('#modal').hidden && e.key !== 'Escape') return;
  const k = e.key;
  if (['ArrowRight', 'PageDown', ' ', 'ArrowDown'].includes(k)) { e.preventDefault(); go(1); }
  else if (['ArrowLeft', 'PageUp', 'ArrowUp'].includes(k)) { e.preventDefault(); go(-1); }
  else if (k === 'Escape') closeModal();
  else if (k === 'f' || k === 'F') toggleFs();
  else if (k === 'l' || k === 'L') $('#lock').click();
  else if (k === 'h' || k === 'H') $('#hide').click();
  else if ((k === 'g' || k === 'G') && cur().type === 'open') doGroup();
  else if ((k === 'w' || k === 'W') && cur().type === 'open') setMode('wall');
  else if ((k === 'c' || k === 'C') && cur().type === 'open') setMode('cloud');
  else if ((k === 't' || k === 'T') && cur().type === 'open') setMode('themes');
  else if (k === 'q' || k === 'Q') $('#toggleqr').click();
});

// Hide the control bar when the mouse is still, so the audience sees a clean screen.
let idleT;
const wake = () => { document.body.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => { if ($('#menu').hidden && $('#modal').hidden) document.body.classList.add('idle'); }, 2500); };
if (!REMOTE) { ['mousemove', 'mousedown', 'touchstart', 'keydown'].forEach((ev) => document.addEventListener(ev, wake)); wake(); }

// ---------- modal / toast ----------
function openModal(html, closable = true) {
  $('#modalcard').innerHTML = (closable ? '<button class="x" id="mx">✕</button>' : '') + html;
  $('#modal').hidden = false;
  if (closable) $('#mx').onclick = closeModal;
  $('#modal').onclick = (e) => { if (closable && e.target.id === 'modal') closeModal(); };
}
function closeModal() { $('#modal').hidden = true; }
function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), 3500); }

// ---------- question editor ----------
function openEditor() {
  let slides = JSON.parse(JSON.stringify(snap.slides));
  const draw = () => {
    openModal(`<h2>✏️ Edit questions</h2><p class="small">Changes go live as soon as you press Save. Editing a question’s wording keeps its answers.</p>
      <div id="edlist">${slides.map((s, i) => `<div class="ed-row" data-i="${i}">
        <div class="num">${i + 1}</div>
        <select data-k="type">${['title', 'scale', 'multi', 'open'].map((t) => `<option value="${t}" ${s.type === t ? 'selected' : ''}>${{ title: 'Title slide', scale: 'Scale 1–5', multi: 'Multiple choice', open: 'Open ended' }[t]}</option>`).join('')}</select>
        <div class="fields">
          <input data-k="title" placeholder="Title / question" value="${esc(s.title)}">
          <input data-k="subtitle" placeholder="Subtitle (optional)" value="${esc(s.subtitle || '')}">
          ${s.type === 'multi' ? `<textarea data-k="options" placeholder="One option per line">${esc((s.options || []).join('\n'))}</textarea><label>Max choices <input data-k="maxChoices" type="number" min="1" style="width:80px" value="${s.maxChoices || 3}"></label>` : ''}
          ${s.type === 'scale' ? `<div style="display:flex;gap:8px"><input data-k="minLabel" placeholder="Label for 1" value="${esc(s.minLabel || '')}"><input data-k="maxLabel" placeholder="Label for 5" value="${esc(s.maxLabel || '')}"></div>` : ''}
          ${s.type === 'title' ? `<label><input data-k="showJoin" type="checkbox" ${s.showJoin ? 'checked' : ''}> Show the big QR code and join code</label>` : ''}
        </div>
        <div class="acts"><button data-a="up" title="Move up">↑</button><button data-a="down" title="Move down">↓</button><button data-a="del" class="del" title="Delete">🗑</button></div>
      </div>`).join('')}</div>
      <div class="ed-foot"><span><button class="btn ghost" id="addq">＋ Add slide</button></span><span><button class="btn ghost" id="edcancel">Cancel</button> <button class="btn" id="edsave">Save</button></span></div>`);
    $('#edlist').querySelectorAll('.ed-row').forEach((row) => {
      const i = +row.dataset.i;
      row.querySelectorAll('[data-k]').forEach((el) => {
        const k = el.dataset.k;
        el.oninput = el.onchange = () => {
          const s = slides[i];
          if (k === 'options') s.options = el.value.split('\n').map((x) => x.trim()).filter(Boolean);
          else if (k === 'maxChoices') s.maxChoices = Math.max(1, +el.value || 1);
          else if (k === 'showJoin') s.showJoin = el.checked;
          else s[k] = el.value;
          if (k === 'type') {
            if (s.type === 'multi' && !s.options) { s.options = ['Option A', 'Option B']; s.maxChoices = 1; }
            if (s.type === 'scale') { s.min = 1; s.max = 5; s.minLabel ||= 'Not at all'; s.maxLabel ||= 'Very much'; }
            if (s.type === 'open') s.maxLength = 300;
            draw();
          }
        };
      });
      row.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => {
        const a = b.dataset.a;
        if (a === 'del') { if (slides.length > 1 && confirmBox('Delete this slide? Its answers will no longer show.')) slides.splice(i, 1); }
        else { const j = a === 'up' ? i - 1 : i + 1; if (j >= 0 && j < slides.length) [slides[i], slides[j]] = [slides[j], slides[i]]; }
        draw();
      }));
    });
    $('#addq').onclick = () => { slides.push({ id: 's' + Date.now().toString(36), type: 'open', title: 'New question', maxLength: 300 }); draw(); };
    $('#edcancel').onclick = closeModal;
    $('#edsave').onclick = async () => { const r = await cmd('saveSlides', { slides }); if (r?.ok) { toast('Saved ✔'); closeModal(); } };
  };
  draw();
}
