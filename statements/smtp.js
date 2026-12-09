'use strict';

// Отправка выписки на технический адрес автозагрузки Аспро.
// Файл уходит вложением как есть (байты не перекодируем: 1С-формат обычно cp1251).

const net = require('net');
const nodemailer = require('nodemailer');

function makeTransport(cfg) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
  });
}

// Проверка доступности SMTP-порта. Нужна, потому что на некоторых площадках
// исходящие 25/465/587 закрыты — тогда нужен другой транспорт.
function probe(host, port, timeoutMs) {
  return new Promise(function (resolve) {
    const started = Date.now();
    const socket = net.connect({ host: host, port: port });
    let done = false;
    function finish(ok, error) {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ host: host, port: port, ok: ok, ms: Date.now() - started, error: error || null });
    }
    socket.setTimeout(timeoutMs || 8000);
    socket.on('connect', function () { finish(true); });
    socket.on('timeout', function () { finish(false, 'timeout'); });
    socket.on('error', function (err) { finish(false, err.code || err.message); });
  });
}

async function send(cfg, options) {
  const transport = makeTransport(cfg);
  try {
    return await transport.sendMail({
      from: cfg.from,
      to: options.to,
      subject: options.subject,
      text: options.text,
      attachments: options.attachments,
    });
  } finally {
    transport.close();
  }
}

module.exports = { send: send, probe: probe };
