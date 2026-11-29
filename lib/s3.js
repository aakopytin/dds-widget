'use strict';

// Минимальный клиент S3 (SigV4, path-style) — без внешних зависимостей.
// Достаточно для снимков: GET / PUT / HEAD одного объекта.
//
// Переменные окружения:
//   S3_ENDPOINT    — например https://s3.twcstorage.ru
//   S3_BUCKET      — имя бакета
//   S3_REGION      — регион подписи (по умолчанию ru-1)
//   S3_ACCESS_KEY  — ключ доступа
//   S3_SECRET_KEY  — секрет

const crypto = require('crypto');
const https = require('https');
const http = require('http');

const SERVICE = 's3';

function sha256hex(data) {
  return crypto.createHash('sha256').update(data || '').digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// Кодирование пути: каждый сегмент percent-encoded, слэши сохраняются.
function encodePath(pathname) {
  return pathname.split('/').map(function (seg) {
    return encodeURIComponent(seg).replace(/[!'()*]/g, function (c) {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }).join('/');
}

function amzDate(d) {
  const iso = d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return iso; // 20130524T000000Z
}

// Возвращает заголовки с подписью.
// opts: { method, path, query, payload, payloadHash, headers }
function sign(opts) {
  const accessKey = opts.accessKey;
  const secretKey = opts.secretKey;
  const region = opts.region || 'ru-1';
  const now = opts.now || new Date();
  const date = amzDate(now);
  const shortDate = date.slice(0, 8);

  const payloadHash = opts.payloadHash || sha256hex(opts.payload || '');
  const headers = Object.assign({}, opts.headers || {});
  headers['host'] = opts.host;
  headers['x-amz-content-sha256'] = payloadHash;
  headers['x-amz-date'] = date;

  const lower = {};
  Object.keys(headers).forEach(function (k) { lower[k.toLowerCase()] = String(headers[k]).trim(); });
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map(function (n) { return n + ':' + lower[n] + '\n'; }).join('');
  const signedHeaders = names.join(';');

  const canonicalQuery = opts.query || '';
  const canonicalRequest = [
    opts.method,
    encodePath(opts.path),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = shortDate + '/' + region + '/' + SERVICE + '/aws4_request';
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    date,
    scope,
    sha256hex(canonicalRequest),
  ].join('\n');

  let k = hmac('AWS4' + secretKey, shortDate);
  k = hmac(k, region);
  k = hmac(k, SERVICE);
  k = hmac(k, 'aws4_request');
  const signature = crypto.createHmac('sha256', k).update(stringToSign).digest('hex');

  const out = Object.assign({}, headers);
  out['authorization'] = 'AWS4-HMAC-SHA256 Credential=' + accessKey + '/' + scope
    + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
  return out;
}

function config() {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKey = process.env.S3_ACCESS_KEY;
  const secretKey = process.env.S3_SECRET_KEY;
  const region = process.env.S3_REGION || 'ru-1';
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  return { endpoint: endpoint.replace(/\/+$/, ''), bucket: bucket, accessKey: accessKey, secretKey: secretKey, region: region };
}

function request(cfg, method, key, body, extraHeaders) {
  return new Promise(function (resolve, reject) {
    const url = new URL(cfg.endpoint);
    const path = '/' + cfg.bucket + '/' + key.split('/').map(encodeURIComponent).join('/');
    const payload = body == null ? '' : body;
    const headers = sign({
      method: method,
      path: path,
      host: url.host,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
      region: cfg.region,
      payload: payload,
      headers: Object.assign({}, extraHeaders || {}),
    });
    if (body != null) headers['content-length'] = Buffer.byteLength(payload);

    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      method: method,
      path: path,
      headers: headers,
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.setTimeout(15000, function () { req.destroy(new Error('s3 timeout')); });
    req.on('error', reject);
    if (body != null) req.write(payload);
    req.end();
  });
}

module.exports = {
  sha256hex: sha256hex,
  sign: sign,
  encodePath: encodePath,
  config: config,
  get: function (cfg, key) { return request(cfg, 'GET', key, null); },
  head: function (cfg, key) { return request(cfg, 'HEAD', key, null); },
  put: function (cfg, key, body, extraHeaders) { return request(cfg, 'PUT', key, body, extraHeaders); },
};
