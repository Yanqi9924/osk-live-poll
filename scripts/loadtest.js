// Simulates N phones joining and answering every question, while one presenter
// moves through the slides. Usage: node scripts/loadtest.js <url> <code> <pin> [n]
const { io } = require('socket.io-client');
const [url = 'http://localhost:3000', code = '1234', pin = '2030', nArg = '150'] = process.argv.slice(2);
const N = +nArg;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IDEAS = ['Invest more in digital transformation and AI', 'Better collaboration across business units', 'Focus on talent development and leadership pipeline',
  'Strengthen sustainability and ESG initiatives', 'Expand into new regional markets', 'Clearer communication of the 2030 strategy to all staff',
  'Cross-division projects to unlock group synergies', 'Keep a strong balance sheet while growing', 'Faster decision making and less bureaucracy',
  'Customer experience should be at the centre', 'Upskill our people on technology', 'Celebrate wins together more often'];

(async () => {
  const lat = [];
  let ok = 0, fail = 0, slideMsgs = 0;
  const clients = [];
  const t0 = Date.now();
  for (let i = 0; i < N; i++) {
    const s = io(url, { transports: ['websocket'], forceNew: true, reconnection: true });
    const c = { s, pid: 'load-' + i + '-' + Math.random(), slide: null };
    s.on('connect', () => s.emit('join', { code }, (r) => { if (r?.ok) c.slide = r.slide; }));
    s.on('slide', (sl) => { slideMsgs++; c.slide = sl; answer(c); });
    clients.push(c);
    if (i % 25 === 24) await sleep(200);
  }
  await sleep(3000);
  console.log(`connected ${clients.filter((c) => c.s.connected).length}/${N} in ${Date.now() - t0}ms`);

  function answer(c) {
    const sl = c.slide; if (!sl || sl.type === 'title') return;
    let value;
    if (sl.type === 'scale') value = 1 + Math.floor(Math.random() * 5);
    if (sl.type === 'multi') value = [...new Set([0, 1, 2].map(() => Math.floor(Math.random() * sl.options.length)))];
    if (sl.type === 'open') value = IDEAS[Math.floor(Math.random() * IDEAS.length)] + (Math.random() < .3 ? ' for the long term' : '');
    setTimeout(() => {
      const st = Date.now();
      c.s.timeout(10000).emit('answer', { pid: c.pid, slideId: sl.id, value }, (err, r) => {
        if (err || !r?.ok) { fail++; return; }
        ok++; lat.push(Date.now() - st);
      });
    }, Math.random() * 4000);
  }

  const p = io(url, { transports: ['websocket'] });
  let snaps = 0;
  p.on('snapshot', () => snaps++);
  await new Promise((r) => p.emit('presenter', { pin }, (x) => { if (!x?.ok) { console.log('bad pin'); process.exit(1); } r(); }));
  const { slides } = await new Promise((r) => p.emit('presenter', { pin }, (x) => r(x.snapshot)));
  for (let i = 0; i < slides.length; i++) {
    await new Promise((r) => p.emit('goto', { index: i }, r));
    await sleep(slides[i].type === 'title' ? 500 : 6000);
  }
  lat.sort((a, b) => a - b);
  const q = (x) => lat[Math.floor(lat.length * x)] || 0;
  console.log(`answers ok=${ok} failed=${fail} slide pushes=${slideMsgs} presenter snapshots=${snaps}`);
  console.log(`answer latency ms p50=${q(.5)} p95=${q(.95)} p99=${q(.99)} max=${lat[lat.length - 1]}`);
  // put the presenter back on the first slide
  p.emit('goto', { index: 0 });
  await sleep(300);
  process.exit(0);
})();
