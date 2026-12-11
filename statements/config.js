'use strict';

// Настройки робота автозагрузки выписок — только из переменных окружения.
// Пароли в коде и в репозитории не хранятся.

function bool(value, def) {
  if (value === undefined || value === '') return def;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function num(value, def) {
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

const config = {
  enabled: bool(process.env.STATEMENTS_ENABLED, false),

  imap: {
    host: process.env.STATEMENTS_IMAP_HOST || 'imap.gmail.com',
    port: num(process.env.STATEMENTS_IMAP_PORT, 993),
    secure: bool(process.env.STATEMENTS_IMAP_SECURE, true),
    user: process.env.STATEMENTS_IMAP_USER || '',
    pass: process.env.STATEMENTS_IMAP_PASS || '',
    folder: process.env.STATEMENTS_IMAP_FOLDER || 'INBOX',
    // Куда переносим разобранные письма (в Gmail это метка-папка).
    doneFolder: process.env.STATEMENTS_IMAP_DONE_FOLDER || 'Выписки банков для Аспро/Обработано',
    // Необязательные фильтры поиска: подстрока в поле «От» и «Тема».
    from: process.env.STATEMENTS_IMAP_FROM || '',
    subject: process.env.STATEMENTS_IMAP_SUBJECT || '',
    // Переносить письмо после обработки. Для поиска по «Всей почте» выключаем:
    // там перенос означал бы удаление письма из архива, а от дублей защищает хеш.
    move: bool(process.env.STATEMENTS_IMAP_MOVE, true),
    // Метка, которой помечаем обработанные письма (режим без переноса).
    // Письма с этой меткой робот больше не трогает.
    label: process.env.STATEMENTS_IMAP_LABEL || 'Выписки банков для Аспро/Загружено в Аспро',
    // Письма старше стольких дней не разбираем: выписка за прошлые периоды
    // в Аспро всё равно не нужна и может создать дубли.
    maxAgeDays: num(process.env.STATEMENTS_MAX_AGE_DAYS, 3),
  },

  smtp: {
    host: process.env.STATEMENTS_SMTP_HOST || 'smtp.gmail.com',
    port: num(process.env.STATEMENTS_SMTP_PORT, 465),
    secure: bool(process.env.STATEMENTS_SMTP_SECURE, true),
    user: process.env.STATEMENTS_SMTP_USER || process.env.STATEMENTS_IMAP_USER || '',
    pass: process.env.STATEMENTS_SMTP_PASS || process.env.STATEMENTS_IMAP_PASS || '',
    from: process.env.STATEMENTS_SMTP_FROM || process.env.STATEMENTS_IMAP_USER || '',
  },

  // Домены, по которым робот ходит за выпиской по ссылке из письма.
  fetch: {
    allowedHosts: process.env.STATEMENTS_ALLOWED_HOSTS
      || 'tbank\\.ru|tinkoff\\.ru|sendsay\\.ru|sberbank\\.ru|rshb\\.ru',
  },

  // HTTPS-шлюз отправки (Apps Script). Если задан url — SMTP не используется.
  send: {
    url: process.env.STATEMENTS_SEND_URL || '',
    token: process.env.STATEMENTS_SEND_TOKEN || '',
  },

  aspro: {
    to: process.env.STATEMENTS_ASPRO_EMAIL || '',
  },

  // Часы запуска по московскому времени.
  hours: String(process.env.STATEMENTS_HOURS || '9,15')
    .split(',')
    .map(function (h) { return Number(String(h).trim()); })
    .filter(function (h) { return Number.isInteger(h) && h >= 0 && h <= 23; }),

  timezoneOffset: num(process.env.STATEMENTS_TZ_OFFSET, 3), // МСК = UTC+3

  statusToken: process.env.STATEMENTS_STATUS_TOKEN || '',

  s3: {
    endpoint: process.env.S3_ENDPOINT || '',
    bucket: process.env.S3_BUCKET || '',
    region: process.env.S3_REGION || 'ru-1',
    accessKey: process.env.S3_ACCESS_KEY || '',
    secretKey: process.env.S3_SECRET_KEY || '',
    stateKey: process.env.STATEMENTS_STATE_KEY || 'statements/processed.json',
  },
};

// Настройки можно держать не в переменных окружения, а объектом в S3:
// переменные приложения через API недоступны для чтения, а значения секретов
// не должны попадать в репозиторий. Ключ: STATEMENTS_CONFIG_KEY.
function merge(target, source) {
  if (!source) return target;
  Object.keys(source).forEach(function (key) {
    const value = source[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object') target[key] = {};
      merge(target[key], value);
    } else if (value !== undefined && value !== null) {
      target[key] = value;
    }
  });
  return target;
}

async function loadOverrides() {
  if (!config.s3.endpoint || !config.s3.bucket || !config.s3.accessKey || !config.s3.secretKey) return false;
  const s3 = require('../lib/s3.js');
  const key = process.env.STATEMENTS_CONFIG_KEY || 'statements/config.json';
  try {
    const res = await s3.get({
      endpoint: config.s3.endpoint.replace(/\/+$/, ''),
      bucket: config.s3.bucket,
      region: config.s3.region,
      accessKey: config.s3.accessKey,
      secretKey: config.s3.secretKey,
    }, key);
    if (res.status !== 200 || !res.body) return false;
    const data = JSON.parse(res.body);
    merge(config, data);
    // SMTP по умолчанию ходит тем же ящиком и паролем, что и IMAP
    if (!config.smtp.user) config.smtp.user = config.imap.user;
    if (!config.smtp.pass) config.smtp.pass = config.imap.pass;
    if (!config.smtp.from) config.smtp.from = config.imap.user;
    // Часы приводим к числовому массиву, если пришли строками
    if (Array.isArray(config.hours)) {
      config.hours = config.hours.map(Number).filter(function (h) {
        return Number.isInteger(h) && h >= 0 && h <= 23;
      });
    }
    return true;
  } catch (e) {
    console.error('[statements] конфиг из S3 не прочитан:', e.message);
    return false;
  }
}

function missing() {
  const list = [];
  if (!config.imap.user) list.push('STATEMENTS_IMAP_USER');
  if (!config.imap.pass) list.push('STATEMENTS_IMAP_PASS');
  if (!config.aspro.to) list.push('STATEMENTS_ASPRO_EMAIL');
  return list;
}

module.exports = { config: config, missing: missing, loadOverrides: loadOverrides };
