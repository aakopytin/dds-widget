'use strict';

// Работа с почтовым ящиком: поиск писем в папке-метке, чтение вложений,
// перенос обработанных писем в отдельную папку.
//
// Ничего не пишем на диск: вложения держим в памяти, чтобы после деплоя
// не оставалось мусора и банковских данных.

const { ImapFlow } = require('imapflow');

// RFC 2047: =?UTF-8?B?...?= / =?windows-1251?Q?...?=
function decodeRfc2047(value) {
  if (!value) return '';
  return String(value).replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, function (all, charset, enc, text) {
    try {
      let buf;
      if (enc.toUpperCase() === 'B') {
        buf = Buffer.from(text, 'base64');
      } else {
        const bytes = [];
        const q = text.replace(/_/g, ' ');
        for (let i = 0; i < q.length; i++) {
          if (q[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(q.substr(i + 1, 2))) {
            bytes.push(parseInt(q.substr(i + 1, 2), 16));
            i += 2;
          } else {
            bytes.push(q.charCodeAt(i));
          }
        }
        buf = Buffer.from(bytes);
      }
      const cs = String(charset).toLowerCase();
      if (/^(utf-8|utf8)$/.test(cs)) return buf.toString('utf8');
      if (/^(koi8-r|koi8r)$/.test(cs)) return decodeKoi8r(buf);
      // cp1251 и всё остальное читаем как однобайтовую таблицу
      return buf.toString('latin1');
    } catch (e) {
      return all;
    }
  });
}

// RFC 2231: filename*=UTF-8''%D0%92%D1%8B...
function decodeRfc2231(value) {
  const m = /^([^']*)'[^']*'(.*)$/.exec(String(value));
  if (!m) return null;
  try {
    return decodeURIComponent(m[2]);
  } catch (e) {
    return m[2];
  }
}

function decodeKoi8r(buf) {
  // Для имён файлов достаточно: в выписках имена латиницей.
  return buf.toString('latin1');
}

function partName(node) {
  const params = node.dispositionParameters || {};
  const raw = params.filename || (node.parameters && node.parameters.name) || '';
  if (params['filename*']) {
    const decoded = decodeRfc2231(params['filename*']);
    if (decoded) return decoded;
  }
  return decodeRfc2047(raw);
}

// Обходит дерево MIME и возвращает листовые части с именами файлов.
function collectParts(node, path, out) {
  if (!node) return out;
  const children = node.childNodes || [];
  if (children.length) {
    children.forEach(function (child, index) {
      collectParts(child, path ? path + '.' + (index + 1) : String(index + 1), out);
    });
    return out;
  }
  const filename = partName(node);
  const disposition = String(node.disposition || '').toLowerCase();
  if (filename || disposition === 'attachment') {
    out.push({
      path: path || '1',
      filename: filename || 'file',
      size: Number(node.size) || 0,
      encoding: node.encoding || '',
      type: node.type || '',
    });
  }
  return out;
}

function normalizeFolder(name) {
  return String(name || '').trim();
}

async function connect(cfg) {
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
    // Выписки небольшие, но сеть может тормозить
    socketTimeout: 120000,
    greetingTimeout: 20000,
  });
  client.on('error', function (err) {
    console.error('[statements] imap error:', err && err.message);
  });
  await client.connect();
  return client;
}

async function ensureFolder(client, name) {
  const folders = await client.list();
  const found = folders.some(function (f) {
    return f.path === name || f.name === name;
  });
  if (!found) {
    await client.mailboxCreate(name);
    console.log('[statements] создана папка:', name);
  }
}

// Список писем-кандидатов за последние maxAgeDays.
// Если заданы from/subject — фильтруем на стороне IMAP, иначе забираем всю папку.
async function findMessages(client, cfg) {
  const since = new Date(Date.now() - cfg.maxAgeDays * 24 * 3600 * 1000);
  const senders = [].concat(cfg.from || [])
    .reduce(function (acc, item) { return acc.concat(String(item || '').split(',')); }, [])
    .map(function (s) { return s.trim(); })
    .filter(Boolean);

  // Несколько отправителей ищем отдельными запросами и объединяем:
  // это надёжнее, чем собирать OR-выражение в синтаксисе IMAP.
  if (senders.length) {
    const seen = new Set();
    for (const sender of senders) {
      const query = { since: since, from: sender };
      if (cfg.subject) query.subject = cfg.subject;
      const found = await client.search(query, { uid: true });
      (Array.isArray(found) ? found : []).forEach(function (uid) { seen.add(uid); });
    }
    return Array.from(seen);
  }

  const query = { since: since };
  if (cfg.subject) query.subject = cfg.subject;
  const uids = await client.search(query, { uid: true });
  return Array.isArray(uids) ? uids : [];
}

// Тексты письма (text/plain + text/html), декодированные из transfer-encoding.
// Нужны, когда выписка не вложением, а ссылкой в теле.
async function messageText(client, uid) {
  const msg = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
  if (!msg || !msg.bodyStructure) return '';

  const parts = [];
  (function walk(node, path) {
    if (!node) return;
    const children = node.childNodes || [];
    if (children.length) {
      children.forEach(function (child, index) {
        walk(child, path ? path + '.' + (index + 1) : String(index + 1));
      });
      return;
    }
    if (node.type === 'text/plain' || node.type === 'text/html') {
      parts.push({ path: path || '1', type: node.type, encoding: node.encoding, charset: node.charset });
    }
  })(msg.bodyStructure, '');

  if (!parts.length) return '';

  const fetched = await client.fetchOne(String(uid), {
    uid: true,
    bodyParts: parts.map(function (p) { return p.path; }),
  }, { uid: true });

  const texts = [];
  for (const part of parts) {
    const buf = fetched && fetched.bodyParts && fetched.bodyParts.get(part.path);
    if (!buf) continue;
    texts.push(decodeBody(buf, part.encoding, part.charset));
  }
  return texts.join('\n');
}

function decodeBody(buf, encoding, charset) {
  let raw = buf;
  const enc = String(encoding || '').toLowerCase();

  if (enc === 'base64') {
    raw = Buffer.from(buf.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  } else if (enc === 'quoted-printable') {
    raw = decodeQuotedPrintable(buf);
  }

  const cs = String(charset || 'utf-8').toLowerCase();
  if (/^(utf-8|utf8)$/.test(cs)) return raw.toString('utf8');
  if (/^(koi8-r|koi8r)$/.test(cs)) return raw.toString('latin1');
  if (/^(windows-1251|cp1251)$/.test(cs)) return decodeCp1251(raw);
  return raw.toString('utf8');
}

function decodeQuotedPrintable(buf) {
  const text = buf.toString('latin1').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(text.substr(i + 1, 2))) {
      bytes.push(parseInt(text.substr(i + 1, 2), 16));
      i += 2;
    } else {
      bytes.push(text.charCodeAt(i));
    }
  }
  return Buffer.from(bytes);
}

// Мини-таблица cp1251 → Unicode: нужна только кириллица и служебные символы.
const CP1251 = (function () {
  const map = new Array(256);
  for (let i = 0; i < 128; i++) map[i] = String.fromCharCode(i);
  const upper = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
  const lower = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя';
  for (let i = 0; i < 32; i++) {
    map[0xC0 + i] = upper[i];
    map[0xE0 + i] = lower[i];
  }
  const extra = { 0xA8: 'Ё', 0xB8: 'ё', 0x96: '–', 0x97: '—', 0xAB: '«', 0xBB: '»', 0x85: '…', 0xA0: ' ' };
  Object.keys(extra).forEach(function (code) { map[Number(code)] = extra[code]; });
  return map;
})();

function decodeCp1251(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i++) out += CP1251[buf[i]] || '';
  return out;
}

// Все вложения письма: [{path, filename, size}]
async function listAttachments(client, uid) {
  const msg = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
  if (!msg || !msg.bodyStructure) return [];
  return collectParts(msg.bodyStructure, '', []);
}

// Скачиваем часть письма как есть (Buffer).
// Важно: не через client.download — тот для текстовых частей перекодирует
// charset в UTF-8, а выписка 1С должна уйти байт-в-байт (cp1251).
async function downloadPart(client, uid, part) {
  const msg = await client.fetchOne(String(uid), { uid: true, bodyParts: [part] }, { uid: true });
  if (!msg) throw new Error('письмо не найдено');
  const buf = msg.bodyParts && msg.bodyParts.get(part);
  if (!buf) throw new Error('часть ' + part + ' не получена');
  if (buf.length > 60 * 1024 * 1024) throw new Error('вложение больше лимита');
  return buf;
}

async function markProcessed(client, uid, doneFolder) {
  try {
    await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
  } catch (e) {
    console.error('[statements] не удалось пометить письмо прочитанным:', e.message);
  }
  if (!doneFolder) return;
  try {
    await client.messageMove(String(uid), doneFolder, { uid: true });
  } catch (e) {
    console.error('[statements] не удалось перенести письмо в «' + doneFolder + '»:', e.message);
  }
}

// Снимаем transfer-encoding части письма. IMAP отдаёт содержимое как есть:
// если банк прислал вложение в base64, приходят именно base64-байты.
function decodeTransfer(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc === 'base64') {
    return Buffer.from(buf.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(buf);
  return buf;
}

// Gmail-метки письма. Нужны, чтобы не разбирать одно и то же письмо повторно,
// когда папку-источник нельзя менять (поиск по «Всей почте»).
async function getLabels(client, uid) {
  try {
    const msg = await client.fetchOne(String(uid), { uid: true, labels: true }, { uid: true });
    return (msg && msg.labels) || new Set();
  } catch (e) {
    return new Set();
  }
}

async function addLabel(client, uid, label) {
  await client.messageFlagsAdd(String(uid), [label], { uid: true, useLabels: true });
}

module.exports = {
  decodeTransfer: decodeTransfer,
  getLabels: getLabels,
  addLabel: addLabel,
  connect: connect,
  ensureFolder: ensureFolder,
  findMessages: findMessages,
  listAttachments: listAttachments,
  messageText: messageText,
  downloadPart: downloadPart,
  markProcessed: markProcessed,
  normalizeFolder: normalizeFolder,
  decodeRfc2047: decodeRfc2047,
};
