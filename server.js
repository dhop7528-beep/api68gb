// language: JavaScript (Node.js, CommonJS), file: server.js
// target: Render, Node 18+, fastify 4
'use strict';

const Fastify = require('fastify');
const fetch = require('node-fetch');

// ---------------------------------------------------------------- config
const HISTORY_URL   = process.env.HISTORY_URL   || 'http://103.249.117.229:17227/api/68gb/vhmd5';
const CACHE_TTL     = Number(process.env.CACHE_TTL     || 6)  * 1000;
const REQUEST_TTL   = Number(process.env.REQUEST_TIMEOUT || 10) * 1000;
const DEFAULT_WIN   = Number(process.env.ANALYZE_WINDOW  || 30);

const app = Fastify({ logger: true });
const cache = { ts: 0, list: null };

// ---------------------------------------------------------------- fetch
async function fetchHistory(force = false) {
  const now = Date.now();
  if (!force && cache.list && now - cache.ts < CACHE_TTL)
    return { list: cache.list, cached: true };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TTL);
  try {
    const res = await fetch(HISTORY_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    const raw = await res.json();
    if (!raw.success || !Array.isArray(raw.data))
      throw new Error('bad upstream shape');

    const list = raw.data.slice().reverse().map(it => ({
      id:     it.phien,
      result: it.result === 'Tài' ? 'TAI' : 'XIU',
      point:  it.sum,
      dices:  String(it.dice).split('-').map(Number),
      md5:    it.md5
    }));

    cache.ts = now;
    cache.list = list;
    return { list, cached: false };
  } catch (err) {
    app.log.error({ err: String(err) }, 'fetch failed');
    if (cache.list) return { list: cache.list, cached: true, stale: true };
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- primitives
const OTHER = v => (v === 'TAI' ? 'XIU' : 'TAI');

function streaks(results) {
  const out = [];
  let cur = null, len = 0;
  for (const v of results) {
    if (v === cur) len++;
    else { if (cur) out.push([cur, len]); cur = v; len = 1; }
  }
  if (cur) out.push([cur, len]);
  return out;
}
const curStreak = r => { const s = streaks(r); return s.length ? s[s.length - 1] : ['', 0]; };

const altRatio = r => {
  if (r.length < 2) return 0;
  let n = 0;
  for (let i = 1; i < r.length; i++) if (r[i] !== r[i - 1]) n++;
  return n / (r.length - 1);
};

const pairRatio = r => {
  if (r.length < 2) return 0;
  let m = 0, t = 0;
  for (let i = 0; i + 1 < r.length; i += 2) { t++; if (r[i] === r[i + 1]) m++; }
  return t ? m / t : 0;
};

const tripleRatio = r => {
  if (r.length < 3) return 0;
  let c = 0, t = 0;
  for (let i = 0; i + 2 < r.length; i++) {
    t++;
    if (r[i] === r[i + 1] && r[i + 1] === r[i + 2]) c++;
  }
  return t ? c / t : 0;
};

const zigzag = r => {
  if (r.length < 4) return 0;
  let d = 0;
  for (let i = 1; i < r.length; i++) if (r[i] !== r[i - 1]) d++;
  return d / (r.length - 1);
};

const stddev = arr => {
  if (!arr.length) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
};

// ---------------------------------------------------------------- markov
// đếm chuyển trạng thái trên cửa sổ trượt ngắn để bắt nhịp cục bộ
function markovPredict(results, order = 2) {
  if (results.length < order + 1) return { pred: null, p: 0 };
  const key = results.slice(-order).join('');
  let t = 0, x = 0;
  for (let i = order; i < results.length; i++) {
    const k = results.slice(i - order, i).join('');
    if (k !== key) continue;
    if (results[i] === 'TAI') t++; else x++;
  }
  const total = t + x;
  if (!total) return { pred: null, p: 0 };
  const pT = t / total, pX = x / total;
  return pT >= pX
    ? { pred: 'TAI', p: pT, sample: total }
    : { pred: 'XIU', p: pX, sample: total };
}

// ---------------------------------------------------------------- scoring ensemble
// trả về điểm cho TAI và XIU, cộng dồn weight từ nhiều tín hiệu
function scoreSignals(results, points) {
  const s = { TAI: 0, XIU: 0 };
  const notes = [];
  const add = (side, w, note) => { if (!side) return; s[side] += w; notes.push(`${note} (+${w.toFixed(2)} ${side})`); };

  const [sv, sl] = curStreak(results);
  // bệt: 2-3 phiên → giữ nhịp; 4+ → đảo (mean reversion mạnh)
  if (sl === 2) add(sv, 0.8, `bệt ${sl}`);
  else if (sl === 3) add(sv, 1.0, `bệt ${sl}`);
  else if (sl >= 4) add(OTHER(sv), 1.4 + (sl - 4) * 0.3, `bệt dài ${sl} → đảo`);

  const ar = altRatio(results);
  if (ar >= 0.75) add(OTHER(sv), 1.3, `đảo ${(ar*100).toFixed(0)}%`);
  else if (ar >= 0.55) add(OTHER(sv), 0.9, `đảo nhẹ ${(ar*100).toFixed(0)}%`);
  else if (ar <= 0.3)  add(sv, 0.7, `bám nhịp ${(ar*100).toFixed(0)}%`);

  const pr = pairRatio(results);
  if (pr >= 0.65) add(sv, 1.0, `cầu đôi ${(pr*100).toFixed(0)}%`);

  const tr = tripleRatio(results);
  if (tr >= 0.15) add(OTHER(sv), 0.8, `kép 3 ${(tr*100).toFixed(0)}%`);

  const zz = zigzag(results);
  if (zz >= 0.72) add(OTHER(sv), 0.9, `zigzag ${(zz*100).toFixed(0)}%`);

  // markov order-2 và order-3
  for (const ord of [2, 3]) {
    const mk = markovPredict(results, ord);
    if (mk.pred && mk.sample >= 5) {
      // weight tỉ lệ với độ lệch khỏi 0.5 và sample size
      const w = (mk.p - 0.5) * 4 * Math.min(1, mk.sample / 20);
      if (w > 0) add(mk.pred, w, `markov${ord} p=${mk.p.toFixed(2)}`);
    }
  }

  // điểm trung bình gần → thiên lệch nhẹ
  const recentPts = points.slice(-10);
  if (recentPts.length >= 5) {
    const avg = recentPts.reduce((a, b) => a + b, 0) / recentPts.length;
    const sd  = stddev(recentPts);
    if (sd > 2.2) {
      // điểm phân tán → nghiêng theo avg: >10.5 tài, <10.5 xỉu
      add(avg > 10.5 ? 'TAI' : 'XIU', 0.4, `avg ${avg.toFixed(1)} sd ${sd.toFixed(1)}`);
    }
  }

  // tần suất dài hạn nhẹ — chỉ để cân bằng khi lệch quá đà
  const t = results.filter(v => v === 'TAI').length;
  const x = results.length - t;
  const dom = Math.max(t, x), min = Math.min(t, x);
  if (dom / results.length >= 0.68) add(t > x ? 'XIU' : 'TAI', 0.5, `hồi quy ${t}T/${x}X`);

  return { s, notes };
}

// ---------------------------------------------------------------- decide
function decide(results, points) {
  const { s, notes } = scoreSignals(results, points);
  const total = s.TAI + s.XIU;
  if (total < 0.4)
    return { pred: 'SKIP', conf: 'thấp', reason: 'không đủ tín hiệu, bỏ qua', score: s };

  const winner = s.TAI >= s.XIU ? 'TAI' : 'XIU';
  const loser  = OTHER(winner);
  const margin = s[winner] - s[loser];
  const ratio  = s[winner] / total;

  // safe-skip: chỉ khi hai bên gần như hòa hoàn toàn
  if (margin < 0.25) return { pred: 'SKIP', conf: 'thấp', reason: `hòa tín hiệu (Δ=${margin.toFixed(2)})`, score: s };

  const conf = ratio >= 0.75 ? 'cao' : ratio >= 0.6 ? 'vừa' : 'thấp';
  return {
    pred: winner,
    conf,
    reason: notes.join(' · '),
    score: s,
    ratio: Number(ratio.toFixed(3))
  };
}

// ---------------------------------------------------------------- backtest
function backtest(rows, win) {
  const results = rows.map(r => r.result);
  const points  = rows.map(r => r.point);
  const detail  = [];
  let correct = 0, skipped = 0;

  for (let i = win; i < results.length; i++) {
    const pr = results.slice(i - win, i);
    const pp = points.slice(i - win, i);
    const d  = decide(pr, pp);
    const actual = results[i];

    if (d.pred === 'SKIP') {
      skipped++;
      detail.push({ phien: rows[i].id, du_doan: 'SKIP', thuc_te: actual, dung: null, conf: d.conf });
      continue;
    }
    const ok = d.pred === actual;
    if (ok) correct++;
    detail.push({ phien: rows[i].id, du_doan: d.pred, thuc_te: actual, dung: ok, conf: d.conf, ratio: d.ratio });
  }

  const tested = detail.length - skipped;
  return {
    window: win,
    so_phien_test: detail.length,
    so_bo_qua: skipped,
    so_danh: tested,
    so_dung: correct,
    so_sai: tested - correct,
    ti_le_dung: tested ? Number((correct / tested).toFixed(4)) : 0,
    chi_tiet: detail.slice(-50)
  };
}

// rolling accuracy cho 10 phiên gần nhất (dùng cho /data)
function recentAccuracy(rows, win, lookback = 10) {
  const res = rows.map(r => r.result);
  const pts = rows.map(r => r.point);
  const hits = [];
  for (let i = Math.max(win, res.length - lookback); i < res.length; i++) {
    const d = decide(res.slice(i - win, i), pts.slice(i - win, i));
    if (d.pred === 'SKIP') continue;
    hits.push(d.pred === res[i] ? 1 : 0);
  }
  return hits.length ? Number((hits.reduce((a,b)=>a+b,0) / hits.length).toFixed(4)) : null;
}

// ---------------------------------------------------------------- routes
app.get('/', async () => ({
  service: '68gb-md5-predictor-v2',
  endpoints: ['/vanhoa', '/data', '/health']
}));

app.get('/health', async () => ({
  status: 'ok',
  cache_age: Math.round((Date.now() - cache.ts) / 1000),
  cached_rows: cache.list ? cache.list.length : 0
}));

// ---- /vanhoa  → dự đoán phiên tiếp theo (JSON gọn để bot tiêu thụ)
app.get('/vanhoa', {
  schema: { querystring: { type: 'object', properties: {
    window: { type: 'integer', minimum: 15, maximum: 60, default: DEFAULT_WIN }
  }}}
}, async (req, reply) => {
  const win = req.query.window || DEFAULT_WIN;
  let data;
  try { data = await fetchHistory(); }
  catch (e) { return reply.code(502).send({ error: String(e) }); }

  const rows = data.list;
  if (rows.length < win)
    return reply.code(400).send({ error: `cần ≥ ${win} phiên, có ${rows.length}` });

  const recent = rows.slice(-win);
  const results = recent.map(r => r.result);
  const points  = recent.map(r => r.point);
  const d = decide(results, points);
  const latest = rows[rows.length - 1];

  return {
    game: '68GB_MD5',
    phien_hien_tai: latest.id,
    phien_du_doan: latest.id + 1,
    du_doan: d.pred,
    do_tin_cay: d.conf,
    ti_le_tin_hieu: d.ratio ?? null,
    diem_so: d.score,
    ly_do: d.reason,
    gan_day: {
      streak: curStreak(results),
      alt_ratio: Number(altRatio(results).toFixed(3)),
      pair_ratio: Number(pairRatio(results).toFixed(3)),
      triple_ratio: Number(tripleRatio(results).toFixed(3)),
      zigzag: Number(zigzag(results).toFixed(3))
    },
    acc_10_phien: recentAccuracy(rows, win, 10),
    cached: !!data.cached
  };
});

// ---- /data  → trả toàn bộ phiên đã có + đối chiếu dự đoán vs thực tế
// dùng để verify: mỗi dòng có du_doan (dựa trên win phiên trước) và thuc_te
app.get('/data', {
  schema: { querystring: { type: 'object', properties: {
    window: { type: 'integer', minimum: 15, maximum: 60, default: DEFAULT_WIN },
    limit:  { type: 'integer', minimum: 10, maximum: 500, default: 100 }
  }}}
}, async (req, reply) => {
  const win   = req.query.window || DEFAULT_WIN;
  const limit = req.query.limit  || 100;
  let data;
  try { data = await fetchHistory(); }
  catch (e) { return reply.code(502).send({ error: String(e) }); }

  if (data.list.length < win + 2)
    return reply.code(400).send({ error: 'không đủ dữ liệu' });

  const bt = backtest(data.list, win);
  const rows = data.list.length > limit ? data.list.slice(-limit) : data.list;

  return {
    window: win,
    ti_le_dung: bt.ti_le_dung,
    so_danh: bt.so_danh,
    so_dung: bt.so_dung,
    so_bo_qua: bt.so_bo_qua,
    acc_10_phien: recentAccuracy(data.list, win, 10),
    chi_tiet_50: bt.chi_tiet,
    du_lieu_gan_nhat: rows.map(r => ({
      phien: r.id, ket_qua: r.result, diem: r.point, md5: r.md5
    }))
  };
});

// ---------------------------------------------------------------- start
const start = async () => {
  try {
    await app.listen({ port: Number(process.env.PORT || 3000), host: '0.0.0.0' });
    app.log.info('listening');
  } catch (err) { app.log.error(err); process.exit(1); }
};
start();
process.on('SIGTERM', async () => { await app.close(); process.exit(0); });
