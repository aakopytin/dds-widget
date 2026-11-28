'use strict';

// Адаптер: те же serverless-функции, что на Vercel, но на обычном Node-сервере
// (Timeweb App Platform / Docker / любой VPS). Логика api/*.js не меняется.
//
// Маршруты повторяют vercel.json:
//   /api/data        -> api/data.js
//   /api/dds         -> api/vat-dds.js
//   /api/index       -> api/vat-dds.js
//   всё остальное    -> api/vat-dds.js  (страница виджета)

const http = require('http');
const { URL } = require('url');

const widget = require('./api/dds.js');
const dataProxy = require('./api/data.js');
const vatWidget = require('./widgets/vat.js');
const vatLegacy = require('./widgets/vat-legacy.js');
const budget1 = require('./widgets/budget1.js');
const budget2 = require('./widgets/budget2.js');
const contracts = require('./widgets/contracts.js');
const pls3144 = require('./api/pls3144.js');
const snapshot = require('./sources/budget-widget/api/snapshot.js');

const ROUTES = {
  '/api/data': dataProxy,
  '/api/pls3144': pls3144,
  '/api/snapshot': snapshot,
  '/api/dds': widget,
  '/api/index': widget,
  '/': widget,
  '/dds': widget,
  '/vat': vatWidget,
  '/vat-old': vatLegacy,
  '/budget': budget1,
  '/budget2': budget2,
  '/contracts': contracts,
};

function handlerFor(pathname) {
  return ROUTES[pathname.toLowerCase()] || null;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// /VAT, /vat/, /vat// → /vat
function normalize(pathname) {
  const p = String(pathname || '/').toLowerCase().replace(/\/+$/, '');
  return p === '' ? '/' : p;
}

// Приводим запрос/ответ к виду, который ожидает код Vercel-функций.
function compat(req, res, url) {
  // За прокси Timeweb в host приходит внутренний адрес: публичный берём из X-Forwarded-Host.
  const forwarded = (req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  if (forwarded) req.headers['host'] = forwarded;

  // req.query как в Vercel
  req.query = {};
  url.searchParams.forEach(function (value, key) { req.query[key] = value; });

  // res.status(...).send(...) как в Vercel
  res.status = function (code) { res.statusCode = code; return res; };
  res.send = function (body) { res.end(body); return res; };
  res.json = function (obj) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
}

const server = http.createServer(async function (req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    res.statusCode = 400;
    return res.end('bad request');
  }

  compat(req, res, url);

  // Проверка состояния для платформы
  if (url.pathname === '/health') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('ok');
  }

  try {
    const path = normalize(url.pathname);
    console.log('[dds] ' + req.method + ' ' + url.pathname + ' host=' + (req.headers['host'] || '-'));

    // Страницы не кешируем: после деплоя должна отдаваться свежая версия
    if (path.indexOf('/api/') !== 0) res.setHeader('Cache-Control', 'no-store');

    const route = handlerFor(path);
    if (!route) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end('<!doctype html><meta charset="utf-8"><h3>404 — такого виджета нет</h3><p>Запрошен путь: '
        + escapeHtml(url.pathname) + '</p><p>Доступно: /dds, /vat, /api/data, /health</p>');
    }

    await route(req, res);
  } catch (err) {
    const message = String((err && err.message) || err);
    console.error('[dds] handler error:', message);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    if (!res.writableEnded) res.end(JSON.stringify({ error: message }));
  }
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', function () {
  console.log('[dds] listening on 0.0.0.0:' + port);
});
