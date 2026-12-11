'use strict';

// Скачивание выписки по ссылке из письма банка.
//
// Схема Т-Банка: письмо → http://link.sendsay.ru/... (страница с meta-refresh)
// → https://business.tbank.ru/sme/statements/api/v1/.../download?token=... → ZIP.
// Сайт банка подписан сертификатом Минцифры, поэтому в запрос подкладываем
// корневой и промежуточный CA (лежат в statements/certs).
//
// Безопасность: ходим только по разрешённым доменам, иначе письмо со ссылкой
// на произвольный хост превратило бы робота в SSRF-прокси.

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const tls = require('tls');

// Список разрешённых доменов берём из конфига: банков может быть несколько.
function allowedPattern() {
  const conf = require('./config.js').config;
  const list = (conf.fetch && conf.fetch.allowedHosts) || 'tbank\\.ru|tinkoff\\.ru|sendsay\\.ru';
  return new RegExp('(^|\\.)(' + list + ')$', 'i');
}
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_HOPS = 6;
const MAX_HTML_HOPS = 3;

const CERT_DIR = path.join(__dirname, 'certs');

function caList() {
  if (process.env.STATEMENTS_TLS_EXTRA_CA) {
    try {
      return [fs.readFileSync(process.env.STATEMENTS_TLS_EXTRA_CA)];
    } catch (e) {
      console.error('[statements] не прочитан STATEMENTS_TLS_EXTRA_CA:', e.message);
    }
  }
  const files = [];
  try {
    fs.readdirSync(CERT_DIR).forEach(function (name) {
      if (/\.(pem|crt)$/i.test(name)) files.push(fs.readFileSync(path.join(CERT_DIR, name)));
    });
  } catch (e) { /* каталога может не быть — работаем на системных CA */ }
  return files;
}

let CA = null;
function ca() {
  if (CA === null) CA = caList();
  return CA;
}

function hostAllowed(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return allowedPattern().test(u.hostname);
  } catch (e) {
    return false;
  }
}

function request(url, depth) {
  return new Promise(function (resolve, reject) {
    if (!hostAllowed(url)) return reject(new Error('домен не разрешён: ' + url));
    const lib = String(url).indexOf('https:') === 0 ? https : http;
    const options = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; dds-widget statements bot)',
        'Accept': '*/*',
      },
    };
    if (String(url).indexOf('https:') === 0 && ca().length) {
      // Свои CA добавляем к системным: опция ca заменяет стандартный набор,
      // а нам нужны и обычные сайты, и сертификаты Минцифры.
      options.ca = tls.rootCertificates.concat(ca());
    }

    const req = lib.get(url, options, function (res) {
      const status = res.statusCode;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (depth >= MAX_HOPS) return reject(new Error('слишком много редиректов'));
        const next = /^https?:/.test(res.headers.location)
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        return request(next, depth + 1).then(resolve, reject);
      }

      const chunks = [];
      let size = 0;
      res.on('data', function (chunk) {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error('файл больше лимита'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', function () {
        resolve({ status: status, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(45000, function () { req.destroy(new Error('таймаут скачивания')); });
  });
}

// Страница-прокладка Sendsay: ищем адрес в meta refresh, location.href или <a href>.
function htmlTarget(html) {
  const patterns = [
    /http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'\s>]+)/i,
    /location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
    /<a[^>]+href=["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m && m[1]) return m[1].replace(/&amp;/g, '&');
  }
  return null;
}

function looksBinary(buf, headers) {
  const type = String(headers['content-type'] || '').toLowerCase();
  if (/text\/html/.test(type)) return false;
  if (/zip|octet-stream|text\/plain|application\/txt/.test(type)) return true;
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
}

function filenameFrom(headers) {
  const disp = String(headers['content-disposition'] || '');
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disp);
  if (star) {
    try { return decodeURIComponent(star[1]); } catch (e) { /* ignore */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disp);
  if (plain) return plain[1];
  return '';
}

// Возвращает { buf, filename, finalUrl } либо null, если по ссылке не выписка.
async function download(url) {
  let current = url;
  let htmlHops = 0;

  for (let i = 0; i < MAX_HOPS; i++) {
    const res = await request(current, 0);
    if (res.status !== 200) throw new Error('HTTP ' + res.status + ' по ссылке');

    if (!looksBinary(res.body, res.headers)) {
      if (++htmlHops > MAX_HTML_HOPS) throw new Error('слишком много страниц-прокладок');
      const html = res.body.toString('utf8');
      const next = htmlTarget(html);
      if (!next) throw new Error('в странице нет ссылки на файл');
      current = /^https?:/.test(next) ? next : new URL(next, current).toString();
      continue;
    }

    return {
      buf: res.body,
      filename: filenameFrom(res.headers),
      finalUrl: current,
      contentType: String(res.headers['content-type'] || ''),
    };
  }
  throw new Error('не удалось дойти до файла');
}

module.exports = { download: download, hostAllowed: hostAllowed };
