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
const { fork } = require('child_process');
const path = require('path');

const widget = require('./api/dds.js');
const dataProxy = require('./api/data.js');
const vatWidget = require('./widgets/vat.js');
const vatLegacy = require('./widgets/vat-legacy.js');
const budget1 = require('./widgets/budget1.js');
const budget2 = require('./widgets/budget2.js');
const contracts = require('./widgets/contracts.js');
const pls3144 = require('./api/pls3144.js');
const snapshot = require('./api/snapshot.js');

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

  // Состояние робота выписок
  if (url.pathname === '/api/statements') {
    if (!statementsAllowed(req, url)) { res.statusCode = 403; return res.end('forbidden'); }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.json({
      enabled: statements.status.enabled,
      childAlive: Boolean(statements.child),
      startedAt: statements.startedAt,
      restarts: statements.restarts,
      status: statements.status,
    });
  }

  // Ручной запуск проверки почты (для отладки)
  if (url.pathname === '/api/statements/run') {
    if (!statementsAllowed(req, url)) { res.statusCode = 403; return res.end('forbidden'); }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (!statements.child) return res.status(503).json({ error: 'робот не запущен' });
    statements.child.send({ type: 'run' });
    return res.json({ accepted: true });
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
  startStatementsWorker();
});

// --- Робот автозагрузки выписок ---------------------------------------------
// Живёт отдельным процессом: падение разбора архива не роняет виджеты,
// родитель перезапускает его и отдаёт состояние через /api/statements.

const statements = {
  child: null,
  status: { enabled: false, running: false, lastRunAt: null, lastResult: null, lastError: null },
  restarts: 0,
  startedAt: null,
};

function statementsAllowed(req, url) {
  const token = process.env.STATEMENTS_STATUS_TOKEN || '';
  if (!token) return true;
  const given = url.searchParams.get('token') || req.headers['x-statements-token'] || '';
  return given === token;
}

function startStatementsWorker() {
  // По умолчанию робот запускается: настройки он читает из S3, а не из
  // переменных окружения (те недоступны для чтения через API).
  if (String(process.env.STATEMENTS_ENABLED || '').toLowerCase() === 'false') {
    console.log('[statements] выключен (STATEMENTS_ENABLED=false)');
    return;
  }

  const script = path.join(__dirname, 'statements', 'worker.js');
  statements.startedAt = new Date().toISOString();

  const child = fork(script, [], {
    env: process.env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  statements.child = child;
  statements.status.enabled = true;

  child.on('message', function (msg) {
    if (msg && msg.type === 'statements-status') {
      statements.status = Object.assign({ enabled: true }, msg.status);
    }
  });

  child.on('exit', function (code, signal) {
    statements.child = null;
    statements.status.running = false;
    console.error('[statements] процесс завершился: code=' + code + ' signal=' + signal);
    statements.restarts++;
    // Перезапуск с паузой, чтобы не крутиться в цикле при постоянной ошибке
    const delay = Math.min(60000 * statements.restarts, 600000);
    setTimeout(startStatementsWorker, delay);
  });
}
