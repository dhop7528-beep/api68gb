'use strict';

/**
 * 68GB MD5 Pattern Analysis Server (Safe Filter Edition)
 * Endpoint: /68gb (dự đoán), /68gb/backtest (kiểm tra tỉ lệ thắng)
 * Deploy Render: Start Command `node server.js`
 */

const Fastify = require('fastify');
const fetch = require('node-fetch');

// ---------------------------------------------------------------- config
const HISTORY_URL = process.env.HISTORY_URL || 'http://103.249.117.229:17227/api/68gb/vhmd5';
const CACHE_TTL = Number(process.env.CACHE_TTL || 8) * 1000;
const ANALYZE_WINDOW = Number(process.env.ANALYZE_WINDOW || 20);
const REQUEST_TIMEOUT = Number(process.env.REQUEST_TIMEOUT || 10) * 1000;

const app = Fastify({ logger: true });
const cache = { ts: 0, list: null };

// ---------------------------------------------------------------- fetch & normalize
async function fetchHistory(force = false) {
  const now = Date.now();
  if (!force && cache.list && now - cache.ts < CACHE_TTL) {
    return { list: cache.list, cached: true };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
    const res = await fetch(HISTORY_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    
    const rawData = await res.json();
    if (!rawData.success || !rawData.data) {
      throw new Error('Invalid response format from 68GB API');
    }

    // API trả về mới nhất trước, đảo ngược thành cũ -> mới
    const list = rawData.data.slice().reverse().map(item => ({
      id: item.phien,
      result: item.result === 'Tài' ? 'TAI' : 'XIU',
      point: item.sum,
      dices: item.dice.split('-').map(Number),
      md5: item.md5
    }));

    cache.ts = now;
    cache.list = list;
    return { list, cached: false };
  } catch (err) {
    app.log.error({ err: String(err) }, 'fetch failed');
    if (cache.list) {
      app.log.warn('serving stale cache');
      return { list: cache.list, cached: true, stale: true };
    }
    throw err;
  }
}

// ---------------------------------------------------------------- pattern math
function getStreaks(results) {
  const out = [];
  let cur = null, len = 0;
  for (const v of results) {
    if (v === cur) len++;
    else {
      if (cur !== null) out.push([cur, len]);
      cur = v;
      len = 1;
    }
  }
  if (cur !== null) out.push([cur, len]);
  return out;
}

function currentStreak(results) {
  const s = getStreaks(results);
  return s.length ? s[s.length - 1] : ['', 0];
}

function alternateRatio(results) {
  if (results.length < 2) return 0;
  let alt = 0;
  for (let i = 1; i < results.length; i++) if (results[i] !== results[i - 1]) alt++;
  return alt / (results.length - 1);
}

function pairRatio(results) {
  if (results.length < 2) return 0;
  let matches = 0, total = 0;
  for (let i = 0; i < results.length - 1; i += 2) {
    total++;
    if (results[i] === results[i + 1]) matches++;
  }
  return total ? matches / total : 0;
}

function blockUniformRatio(results, size) {
  const blocks = [];
  for (let i = 0; i + size <= results.length; i += size) {
    blocks.push(results.slice(i, i + size));
  }
  if (!blocks.length) return 0;
  const uniform = blocks.filter(b => new Set(b).size === 1).length;
  return uniform / blocks.length;
}

function tripleRatio(results) {
  if (results.length < 3) return 0;
  let cnt = 0, total = 0;
  for (let i = 0; i + 2 < results.length; i++) {
    total++;
    if (results[i] === results[i + 1] && results[i + 1] === results[i + 2]) cnt++;
  }
  return total ? cnt / total : 0;
}

function zigzagDepth(results) {
  if (results.length < 4) return 0;
  let depth = 0;
  for (let i = 1; i < results.length; i++) if (results[i] !== results[i - 1]) depth++;
  return depth / (results.length - 1);
}

function standardDeviation(points) {
  if (points.length === 0) return 0;
  const avg = points.reduce((a, b) => a + b, 0) / points.length;
  const variance = points.reduce((a, b) => a + Math.pow(b - avg, 2), 0) / points.length;
  return Math.sqrt(variance);
}

// ---------------------------------------------------------------- detect & decide
function detectPatterns(results, points) {
  const labels = [];
  const m = {};

  const [sval, slen] = currentStreak(results);
  labels.push(`bệt_${sval.toLowerCase()}_${slen}`);
  m.streakVal = sval;
  m.streakLen = slen;

  const ar = alternateRatio(results);
  labels.push(`dao_1_1_${ar.toFixed(2)}`);
  m.altRatio = ar;

  const pr = pairRatio(results);
  labels.push(`cap_doi_${pr.toFixed(2)}`);
  m.pairRatio = pr;

  for (const size of [3, 4]) {
    const br = blockUniformRatio(results, size);
    labels.push(`khuon_${size}_${br.toFixed(2)}`);
    m[`block_${size}`] = br;
  }

  const tr = tripleRatio(results);
  labels.push(`kep_3_${tr.toFixed(2)}`);
  m.tripleRatio = tr;

  const zz = zigzagDepth(results);
  labels.push(`zigzag_${zz.toFixed(2)}`);
  m.zigzag = zz;

  const recent = points.slice(-10);
  const avg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
  const stdDev = standardDeviation(recent);
  labels.push(`avg_point_10_${avg.toFixed(1)}`);
  labels.push(`stddev_10_${stdDev.toFixed(2)}`);
  m.avgPoint = avg;
  m.stdDev = stdDev;

  let ft = 0, fx = 0;
  for (const v of results) {
    if (v === 'TAI') ft++;
    else if (v === 'XIU') fx++;
  }
  labels.push(`freq_${ft}T_${fx}X`);
  m.freqTai = ft;
  m.freqXiu = fx;
  m.total = results.length;

  return { labels, metrics: m };
}

function decide(m) {
  const { streakVal, streakLen, altRatio, pairRatio, freqTai, freqXiu, total, avgPoint, stdDev, tripleRatio, zigzag } = m;

  // --- SAFE FILTER CHO 68GB ---
  // Nếu 20 phiên đảo liên tục quá cao (bịp), hoặc độ lệch chuẩn điểm quá lớn (loạn cầu) -> bỏ qua
  if (altRatio >= 0.85) {
    return {
      pred: 'SKIP',
      conf: 'thấp',
      reason: `Bịp cầu! Tỉ lệ đảo 1-1 quá cao (${(altRatio * 100).toFixed(0)}%). Rủi ro đoán sai rất lớn, khuyên bỏ qua phiên này.`
    };
  }

  if (stdDev > 3.5 && altRatio < 0.6) {
    return {
      pred: 'SKIP',
      conf: 'thấp',
      reason: `Cầu nhiễu loạn (Độ lệch chuẩn điểm = ${stdDev.toFixed(1)}). Không có pattern an toàn, khuyên bỏ qua.`
    };
  }

  // --- LOGIC CẦU CHUẨN ---
  if (streakLen >= 4) {
    return {
      pred: streakVal,
      conf: streakLen === 4 ? 'vừa' : 'thấp',
      reason: `Bệt ${streakVal} ${streakLen} phiên. Bệt càng dài, rủi ro gãy càng cao.`
    };
  }
  if (altRatio >= 0.65 && altRatio < 0.85) {
    const pred = streakVal === 'TAI' ? 'XIU' : 'TAI';
    return {
      pred,
      conf: 'vừa',
      reason: `Đảo 1-1 ở mức an toàn (${(altRatio * 100).toFixed(0)}%) — đoán nhịp đảo tiếp theo.`
    };
  }
  if (pairRatio >= 0.6) {
    return {
      pred: streakVal,
      conf: 'vừa',
      reason: `Cầu đôi chiếm ${(pairRatio * 100).toFixed(0)}% — đoán giữ nhịp ${streakVal}.`
    };
  }
  if (tripleRatio >= 0.2) {
    const pred = streakVal === 'TAI' ? 'XIU' : 'TAI';
    return {
      pred,
      conf: 'thấp',
      reason: `Cầu kép 3 xuất hiện ${(tripleRatio * 100).toFixed(0)}% — nghiêng đảo sau kép.`
    };
  }
  if (zigzag >= 0.7) {
    const pred = streakVal === 'TAI' ? 'XIU' : 'TAI';
    return {
      pred,
      conf: 'vừa',
      reason: `Zigzag ${(zigzag * 100).toFixed(0)}% — chuỗi đảo mạnh, đoán ${pred}.`
    };
  }
  if (Math.max(freqTai, freqXiu) >= Math.floor(total * 0.65)) {
    const pred = freqTai > freqXiu ? 'XIU' : 'TAI';
    return {
      pred,
      conf: 'thấp',
      reason: `Thiên lệch ${freqTai}T/${freqXiu}X — kỳ vọng hồi quy, độ tin cậy thấp.`
    };
  }
  const pred = avgPoint > 10.5 ? 'TAI' : 'XIU';
  return {
    pred,
    conf: 'thấp',
    reason: `Không cầu rõ. Điểm TB = ${avgPoint.toFixed(1)}, nghiêng nhẹ ${pred}.`
  };
}

// ---------------------------------------------------------------- backtest
function runBacktest(rows, window) {
  const results = rows.map(r => r.result);
  const points = rows.map(r => r.point);
  const detail = [];
  let correct = 0, skipped = 0;

  for (let i = window; i < results.length; i++) {
    const pastRes = results.slice(i - window, i);
    const pastPts = points.slice(i - window, i);
    const { metrics } = detectPatterns(pastRes, pastPts);
    const { pred, conf } = decide(metrics);
    const actual = results[i];

    if (pred === 'SKIP') {
      skipped++;
      detail.push({
        phien: rows[i].id,
        du_doan: 'SKIP',
        thuc_te: actual,
        dung: null,
        do_tin_cay: conf
      });
      continue;
    }

    const ok = pred === actual;
    if (ok) correct++;
    detail.push({
      phien: rows[i].id,
      du_doan: pred,
      thuc_te: actual,
      dung: ok,
      do_tin_cay: conf
    });
  }

  const tested = detail.length - skipped;
  return {
    so_phien_test: detail.length,
    so_bo_qua: skipped,
    so_danh: tested,
    so_dung: correct,
    so_sai: tested - correct,
    ti_le_dung: tested ? Number((correct / tested).toFixed(4)) : 0,
    chi_tiet: detail.slice(-50)
  };
}

// ---------------------------------------------------------------- routes
app.get('/', async () => ({
  service: '68gb-md5-pattern',
  status: 'ok',
  endpoints: ['/68gb', '/68gb/backtest', '/health']
}));

app.get('/health', async () => ({
  status: 'ok',
  cache_age: Math.round((Date.now() - cache.ts) / 1000)
}));

app.get('/68gb', {
  schema: {
    querystring: {
      type: 'object',
      properties: {
        window: { type: 'integer', minimum: 10, maximum: 100, default: ANALYZE_WINDOW }
      }
    }
  }
}, async (req, reply) => {
  const window = req.query.window || ANALYZE_WINDOW;
  let data;
  try {
    data = await fetchHistory();
  } catch (e) {
    return reply.code(502).send({ error: `upstream error: ${String(e)}` });
  }
  const rows = data.list;
  if (rows.length < window) {
    return reply.code(400).send({ error: `cần ít nhất ${window} phiên, hiện có ${rows.length}` });
  }
  const recent = rows.slice(-window);
  const results = recent.map(r => r.result);
  const points = recent.map(r => r.point);
  const { labels, metrics } = detectPatterns(results, points);
  const { pred, conf, reason } = decide(metrics);
  const latestId = rows[rows.length - 1].id;

  return {
    game: '68GB_MD5',
    phien_du_doan: latestId + 1,
    du_doan: pred,
    do_tin_cay: conf,
    pattern: labels,
    ly_do: reason,
    canh_bao: 'Có bộ lọc an toàn. Nếu dự đoán là SKIP, khuyên bạn nên bỏ qua phiên này.'
  };
});

app.get('/68gb/backtest', {
  schema: {
    querystring: {
      type: 'object',
      properties: {
        window: { type: 'integer', minimum: 10, maximum: 50, default: 20 },
        limit: { type: 'integer', minimum: 20, maximum: 500, default: 200 }
      }
    }
  }
}, async (req, reply) => {
  const window = req.query.window || 20;
  const limit = req.query.limit || 200;
  let data;
  try {
    data = await fetchHistory();
  } catch (e) {
    return reply.code(502).send({ error: `upstream error: ${String(e)}` });
  }
  if (data.list.length < window + 5) {
    return reply.code(400).send({ error: 'không đủ dữ liệu để backtest' });
  }
  const sample = data.list.length > limit ? data.list.slice(-limit) : data.list;
  return runBacktest(sample, window);
});

// ---------------------------------------------------------------- start
const start = async () => {
  try {
    const port = Number(process.env.PORT || 3000);
    await app.listen({ port, host: '0.0.0.0' });
    app.log.info(`listening on ${port}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();

process.on('SIGTERM', async () => {
  await app.close();
  process.exit(0);
});
