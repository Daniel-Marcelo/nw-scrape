const crypto = require('crypto');
const {
  TICKERS,
  DEFAULT_BUDGET_MS,
  MAX_BUDGET_MS,
  initFirebase,
  readCursor,
  writeCursor,
  runSlice,
} = require('../fetch-prices');

// GET or POST /api/fetch
// An external cron calls this. Each request fetches tickers until the time
// budget runs out, then saves the next index in Firestore (_sync/priceFetch)
// so the following call continues through the list.
//
// Auth (any one of these must match CRON_SECRET):
//   Authorization: Bearer <secret>
//   x-cron-secret: <secret>
//   ?secret=<secret>   (shows up in access logs — prefer a header)

function headerValue(value) {
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

function safeEqual(candidate, secret) {
  if (typeof candidate !== 'string' || typeof secret !== 'string') return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(secret);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const authorization = headerValue(req.headers.authorization);
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  const headerSecret = headerValue(req.headers['x-cron-secret']);
  const querySecret = headerValue(req.query?.secret);

  return [bearer, headerSecret, querySecret].some((candidate) => safeEqual(candidate, secret));
}

function budgetFromQuery(query) {
  const raw = headerValue(query?.budgetMs);
  if (!raw) return DEFAULT_BUDGET_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_BUDGET_MS;
  return Math.min(Math.max(Math.round(parsed), 1000), MAX_BUDGET_MS);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'method not allowed' });
  }

  if (!authorized(req)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  try {
    initFirebase();
    const startIndex = await readCursor();
    const result = await runSlice({ startIndex, budgetMs: budgetFromQuery(req.query) });
    await writeCursor(result.nextIndex, {
      lastProcessed: result.processed,
      lastElapsedMs: result.elapsedMs,
    });

    const passesToFinish = Math.ceil(TICKERS.length / Math.max(result.processed, 1));
    return res.status(200).json({ ok: true, ...result, passesToFinish });
  } catch (err) {
    console.error(`[api] fetch failed — ${err.message}`);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
