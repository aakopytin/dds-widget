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

// Apps Script на POST отвечает 302 на script.googleusercontent.com —
// результат нужно забрать GET-запросом по Location.
function request(url, method, payload, timeoutMs, depth) {
  return new Promise(function (resolve, reject) {
    const body = payload == null ? null : Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = { 'Accept': 'application/json' };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = body.length;
    }

    const req = https.request(url, { method: method, headers: headers }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if ((depth || 0) >= 3) return reject(new Error('слишком много редиректов шлюза'));
        return request(res.headers.location, 'GET', null, timeoutMs, (depth || 0) + 1).then(resolve, reject);
      }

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
    if (body) req.write(body);
    req.end();
  });
}

function post(url, payload, timeoutMs) {
  return request(url, 'POST', payload, timeoutMs, 0);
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
