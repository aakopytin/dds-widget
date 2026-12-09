'use strict';

// Отправка выписки через HTTPS-шлюз (Google Apps Script Web App).
//
// Зачем: на App Platform Timeweb исходящие 25/465/587/2525 закрыты, поэтому
// SMTP из контейнера не работает. Шлюз — маленький скрипт в аккаунте Google,
// который отправляет письмо через GmailApp: письмо уходит из того же ящика,
// подпись DKIM/SPF настоящая, порты не нужны.
//
// Протокол: POST <url> JSON { token, to, subject, text, attachments:[{name, content(base64)}] }

const https = require('https');

function post(url, payload, timeoutMs) {
  return new Promise(function (resolve, reject) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'Accept': 'application/json',
      },
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch (e) { /* вернём как есть */ }
        resolve({ status: res.statusCode, data: data, text: text });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 60000, function () { req.destroy(new Error('таймаут шлюза')); });
    req.write(body);
    req.end();
  });
}

async function send(cfg, options) {
  const res = await post(cfg.url, {
    token: cfg.token || '',
    to: options.to,
    subject: options.subject,
    text: options.text,
    attachments: options.attachments.map(function (a) {
      return { name: a.filename, content: a.content.toString('base64') };
    }),
  });

  if (res.status !== 200 || !res.data || !res.data.ok) {
    const reason = (res.data && res.data.error) || ('HTTP ' + res.status);
    throw new Error('шлюз не отправил: ' + reason);
  }
  return { messageId: res.data.id || null, relayed: true };
}

module.exports = { send: send };
