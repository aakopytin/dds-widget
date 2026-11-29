'use strict';

// Снимки отчёта «Исполнение договоров» на конец месяца.
// Хранилище: S3 (Timeweb Cloud или любой S3-совместимый).
//
// GET  /api/snapshot?key=contracts:YYYY-MM-DD  → 200 снимок | 404 нет снимка | 503 хранилище не настроено
// POST /api/snapshot?key=contracts:YYYY-MM-DD  (тело — JSON снимка) → 200 сохранён | 409 уже зафиксирован
//
// Перезапись запрещена: объект создаётся один раз. В снимок добавляются:
//   schemaVersion — версия формата (пригодится, если структура изменится);
//   hash          — sha256 тела без поля hash, для проверки неизменности.
//
// Переменные окружения: S3_ENDPOINT, S3_BUCKET, S3_REGION, S3_ACCESS_KEY, S3_SECRET_KEY.

const s3 = require('../lib/s3.js');

const KEY_RE = /^contracts:(\d{4}-\d{2}-\d{2})$/;
const MAX_SIZE = 900 * 1024;
const SCHEMA_VERSION = 1;

function readBody(req) {
  return new Promise(function (resolve) {
    let d = '';
    req.on('data', function (c) {
      d += c.toString();
      if (d.length > MAX_SIZE + 1) req.destroy();
    });
    req.on('end', function () { resolve(d); });
    req.on('error', function () { resolve(''); });
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const send = function (code, obj) {
    res.statusCode = code;
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };

  const cfg = s3.config();
  if (!cfg) return send(503, { error: 'storage_not_configured' });

  const key = String((req.query && req.query.key) || '');
  const m = KEY_RE.exec(key);
  if (!m) return send(400, { error: 'bad_key' });
  const objectKey = 'contracts/' + m[1] + '.json';

  try {
    if (req.method === 'GET') {
      const r = await s3.get(cfg, objectKey);
      if (r.status === 404) return send(404, { error: 'not_found' });
      if (r.status !== 200) return send(502, { error: 's3_get_' + r.status });
      return send(200, r.body);
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (!body || body.length > MAX_SIZE) return send(413, { error: 'too_large_or_empty' });

      let parsed;
      try { parsed = JSON.parse(body); } catch (e) { return send(400, { error: 'bad_json' }); }
      if (!parsed || typeof parsed !== 'object') return send(400, { error: 'bad_json' });

      // Уже зафиксировано? Проверяем до записи, чтобы вернуть понятный 409.
      const existing = await s3.head(cfg, objectKey);
      if (existing.status === 200) return send(409, { error: 'already_fixed' });

      const stored = Object.assign({}, parsed, {
        schemaVersion: SCHEMA_VERSION,
        savedAt: parsed.savedAt || new Date().toISOString(),
      });
      const withoutHash = JSON.stringify(stored);
      const hash = s3.sha256hex(withoutHash);
      const payload = JSON.stringify(Object.assign({}, stored, { hash: hash }));

      // If-None-Match: * — атомарная защита от перезаписи там, где S3 её поддерживает.
      const put = await s3.put(cfg, objectKey, payload, {
        'content-type': 'application/json; charset=utf-8',
        'if-none-match': '*',
      });
      if (put.status === 412) return send(409, { error: 'already_fixed' });
      if (put.status !== 200 && put.status !== 204) return send(502, { error: 's3_put_' + put.status });

      return send(200, { ok: true, hash: hash, savedAt: stored.savedAt });
    }

    return send(405, { error: 'method_not_allowed' });
  } catch (e) {
    return send(502, { error: e.message });
  }
};
