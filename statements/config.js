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

function missing() {
  const list = [];
  if (!config.imap.user) list.push('STATEMENTS_IMAP_USER');
  if (!config.imap.pass) list.push('STATEMENTS_IMAP_PASS');
  if (!config.aspro.to) list.push('STATEMENTS_ASPRO_EMAIL');
  return list;
}

module.exports = { config: config, missing: missing };
