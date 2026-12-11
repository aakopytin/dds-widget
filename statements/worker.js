'use strict';

// Робот автозагрузки банковских выписок.
//
// Схема:
//   Gmail (папка-метка) → письмо банка → вложения .zip → .txt в формате 1С
//   → письмо на технический адрес автозагрузки Аспро → перенос письма в «Обработано».
//
// Запускается как отдельный процесс (fork из server.js), поэтому сбой разбора
// архива не влияет на виджеты. Состояние хранится в Gmail и в S3, а не на диске.

const { config, missing, loadOverrides } = require('./config.js');
const mailbox = require('./mailbox.js');
const smtp = require('./smtp.js');
const relay = require('./send-relay.js');
const store = require('./state.js');
const zip = require('./zip.js');
const fetcher = require('./fetch.js');

const MARKER = '1CClientBankExchange';

const status = {
  enabled: config.enabled,
  startedAt: new Date().toISOString(),
  running: false,
  lastRunAt: null,
  lastResult: null,
  lastError: null,
  nextRunAt: null,
  folders: null,
  counters: { messages: 0, files: 0, sent: 0, skipped: 0, failed: 0 },
};

function report() {
  if (process.send) {
    try { process.send({ type: 'statements-status', status: status }); } catch (e) { /* родитель уже умер */ }
  }
}

function log(msg) {
  console.log('[statements] ' + msg);
}

// «1CClientBankExchange» — ASCII, поэтому проверка не зависит от кодировки.
function looksLikeStatement(buf) {
  return buf.indexOf(MARKER) !== -1;
}

function isZip(buf) {
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
}

// Из письма достаём только .txt в формате 1С; zip распаковываем в память.
function extractStatements(filename, buf) {
  const lower = String(filename || '').toLowerCase();
  const result = [];

  if (isZip(buf)) {
    let files;
    try {
      files = zip.unzip(buf);
    } catch (e) {
      return { error: 'архив не разобран: ' + e.message };
    }
    for (const file of files) {
      if (!/\.txt$/.test(file.nameLower)) continue;
      if (!looksLikeStatement(file.data)) continue;
      result.push({ name: withPeriod(baseName(file.name), file.data), data: file.data });
    }
    return { files: result, archiveEntries: files.length };
  }

  if (/\.txt$/.test(lower)) {
    if (!looksLikeStatement(buf)) return { files: [], notStatement: true };
    result.push({ name: withPeriod(baseName(filename), buf), data: buf });
    return { files: result };
  }

  return { files: [], ignored: true };
}

function baseName(name) {
  return String(name || 'statement.txt').split(/[\\/]/).pop();
}

// Сбер присылает файл с именем kl_to_1c.txt без даты — добавляем период из
// самого файла, чтобы в Аспро не было одинаковых имён за разные дни.
function withPeriod(name, buf) {
  if (/\d{2}[.\-]\d{2}[.\-]\d{4}/.test(name)) return name;
  let period = '';
  try {
    const text = new TextDecoder('windows-1251').decode(buf);
    const m = /ДатаНачала=(\d{2}\.\d{2}\.\d{4})/.exec(text)
      || /ДатаКонца=(\d{2}\.\d{2}\.\d{4})/.exec(text);
    if (m) period = m[1].split('.').reverse().join('-');
  } catch (e) { /* кодировка не распозналась — оставляем имя как есть */ }
  if (!period) return name;
  return name.replace(/(\.txt)$/i, '_' + period + '$1');
}

// Выписка не вложением, а ссылкой в теле письма (Т-Банк).
// Берём только ссылки с разрешённых доменов и останавливаемся на первой,
// которая действительно отдаёт zip или 1С-текст.
async function statementsFromLinks(client, uid, state) {
  let skipped = 0;
  let text = '';
  try {
    text = await mailbox.messageText(client, uid);
  } catch (e) {
    log('письмо ' + uid + ': не удалось прочитать текст — ' + e.message);
    return { files: [], skipped: 1 };
  }

  const all = (text.match(/https?:\/\/[^\s"'<>\]]+/g) || []);
  const links = [];
  for (const link of all) {
    const clean = link.replace(/[).,;]+$/, '');
    if (!fetcher.hostAllowed(clean)) continue;
    if (links.indexOf(clean) === -1) links.push(clean);
  }

  if (!links.length) {
    log('письмо ' + uid + ': ни вложений, ни ссылок на выписку');
    return { files: [], skipped: 1 };
  }

  for (const link of links.slice(0, 5)) {
    let res;
    try {
      res = await fetcher.download(link);
    } catch (e) {
      log('письмо ' + uid + ': ссылка не скачалась — ' + e.message);
      skipped++;
      continue;
    }

    const name = res.filename || 'statement.zip';
    const parsed = extractStatements(name, res.buf);
    if (parsed.error) {
      log('письмо ' + uid + ': ' + parsed.error);
      skipped++;
      continue;
    }
    if (!parsed.files || !parsed.files.length) {
      // По ссылке может быть просто сайт банка — это не ошибка, идём дальше.
      continue;
    }

    const files = [];
    for (const file of parsed.files) {
      const h = store.hash(file.data);
      if (store.has(state, h)) {
        log('письмо ' + uid + ': файл уже загружался раньше, пропускаю (' + file.name + ')');
        skipped++;
        continue;
      }
      files.push({ name: file.name, data: file.data, hash: h });
    }
    log('письмо ' + uid + ': выписка получена по ссылке (' + files.length + ' файл(ов))');
    return { files: files, skipped: skipped };
  }

  log('письмо ' + uid + ': по ссылкам выписка не найдена');
  return { files: [], skipped: skipped + 1 };
}

function today() {
  const now = new Date(Date.now() + config.timezoneOffset * 3600 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

async function processMessage(client, uid, state) {
  const attachments = await mailbox.listAttachments(client, uid);
  const candidates = attachments.filter(function (a) {
    return /\.(zip|txt)$/i.test(a.filename || '');
  });

  const toSend = [];
  let skipped = 0;

  for (const attachment of candidates) {
    if (attachment.size > 60 * 1024 * 1024) {
      log('письмо ' + uid + ': вложение больше лимита, пропускаю — ' + attachment.filename);
      skipped++;
      continue;
    }
    // IMAP отдаёт часть как есть: base64 надо раскодировать до разбора архива
    const raw = await mailbox.downloadPart(client, uid, attachment.path);
    const buf = mailbox.decodeTransfer(raw, attachment.encoding);
    const parsed = extractStatements(attachment.filename, buf);

    if (parsed.error) {
      log('письмо ' + uid + ': ' + parsed.error);
      skipped++;
      continue;
    }
    if (parsed.notStatement || parsed.ignored) {
      log('письмо ' + uid + ': файл не похож на выписку 1С — ' + attachment.filename);
      skipped++;
      continue;
    }
    if (!parsed.files.length) {
      log('письмо ' + uid + ': в архиве нет .txt формата 1С — ' + attachment.filename
        + ' (файлов: ' + (parsed.archiveEntries || 0) + ')');
      skipped++;
      continue;
    }

    for (const file of parsed.files) {
      const h = store.hash(file.data);
      if (store.has(state, h)) {
        log('письмо ' + uid + ': файл уже загружался раньше, пропускаю (' + file.name + ')');
        skipped++;
        continue;
      }
      toSend.push({ name: file.name, data: file.data, hash: h });
    }
  }

  // Выписки нет вложением — пробуем ссылку в теле письма (так делает Т-Банк).
  if (!toSend.length && !candidates.length) {
    const fromLinks = await statementsFromLinks(client, uid, state);
    skipped += fromLinks.skipped;
    fromLinks.files.forEach(function (f) { toSend.push(f); });
  }

  if (!toSend.length) return { files: 0, sent: 0, skipped: skipped };

  if (process.env.STATEMENTS_DRY_RUN === 'true') {
    log('DRY RUN: отправил бы ' + toSend.length + ' файл(ов): '
      + toSend.map(function (f) { return f.name + ' (' + f.data.length + ' б)'; }).join(', '));
    return { files: toSend.length, sent: 0, skipped: skipped, dryRun: true };
  }

  const subject = 'Выписка ' + today();
  const text = 'Автоматическая загрузка банковской выписки.';
  const files = toSend.map(function (f) {
    return { filename: f.name, content: f.data, contentType: 'text/plain; charset=windows-1251' };
  });

  // Если настроен HTTPS-шлюз — отправляем через него: SMTP на площадке закрыт.
  let result;
  try {
    result = config.send.url
      ? await relay.send(config.send, { to: config.aspro.to, subject: subject, text: text, attachments: files })
      : await smtp.send(config.smtp, { to: config.aspro.to, subject: subject, text: text, attachments: files });
  } catch (err) {
    const message = String(err && err.message || err);
    if (!config.send.url && /timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET/i.test(message)) {
      throw new Error('отправка недоступна: SMTP закрыт площадкой — настройте шлюз send.url (' + message + ')');
    }
    throw err;
  }

  for (const f of toSend) {
    store.add(state, f.hash, f.name, result.messageId || null);
  }

  log('письмо ' + uid + ': отправлено файлов — ' + toSend.length
    + ' (' + toSend.map(function (f) { return f.name; }).join(', ') + ')');

  return { files: toSend.length, sent: toSend.length, skipped: skipped };
}

async function runOnce() {
  // Настройки перечитываем перед каждым запуском: их можно менять в S3
  // без передеплоя приложения.
  await loadOverrides();

  if (status.running) {
    log('предыдущий запуск ещё идёт, пропускаю');
    return;
  }
  status.enabled = config.enabled;
  status.running = true;
  status.lastRunAt = new Date().toISOString();
  status.lastError = null;
  report();

  const started = Date.now();
  const counters = { messages: 0, files: 0, sent: 0, skipped: 0, failed: 0 };
  let client = null;

  try {
    const state = await store.load(config.s3);
    client = await mailbox.connect(config.imap);
    await client.mailboxOpen(config.imap.folder);

    const doneFolder = config.imap.doneFolder
      || (config.imap.folder.replace(/\/+$/, '') + '/Обработано');
    try {
      await mailbox.ensureFolder(client, doneFolder);
    } catch (e) {
      log('папку «' + doneFolder + '» создать не удалось: ' + e.message);
    }
    status.folders = { inbox: config.imap.folder, done: doneFolder };

    const uids = await mailbox.findMessages(client, config.imap);
    log('папка «' + config.imap.folder + '»: писем за период — ' + uids.length);

    for (const uid of uids) {
      counters.messages++;

      if (!config.imap.move && config.imap.label) {
        const labels = await mailbox.getLabels(client, uid);
        if (labels.has(config.imap.label)) {
          counters.skipped++;
          continue; // уже загружено раньше
        }
      }

      try {
        const res = await processMessage(client, uid, state);
        counters.files += res.files;
        counters.sent += res.sent;
        counters.skipped += res.skipped;
        if (!res.dryRun && config.imap.move) {
          // Если источник и «Обработано» — одна и та же папка, переносить некуда:
          // от повторной загрузки защищает хеш файла.
          const moveTo = doneFolder === config.imap.folder ? null : doneFolder;
          await mailbox.markProcessed(client, uid, moveTo);
        } else if (!res.dryRun && config.imap.label && res.sent > 0) {
          await mailbox.addLabel(client, uid, config.imap.label);
        }
      } catch (err) {
        counters.failed++;
        status.lastError = String(err && err.message || err);
        log('письмо ' + uid + ': ошибка — ' + status.lastError);
      }
    }

    await store.save(config.s3, state);

    status.lastResult = {
      ok: counters.failed === 0,
      durationMs: Date.now() - started,
      counters: counters,
    };
  } catch (err) {
    status.lastError = String(err && err.message || err);
    status.lastResult = { ok: false, durationMs: Date.now() - started, counters: counters };
    log('запуск не удался: ' + status.lastError);
  } finally {
    if (client) {
      try { await client.logout(); } catch (e) { /* уже закрыт */ }
    }
    status.counters = counters;
    status.running = false;
    report();
  }
}

// Ближайший запуск по часам из настроек (время московское).
function nextRunAt(from) {
  const offset = config.timezoneOffset * 3600 * 1000;
  const local = new Date(from.getTime() + offset);
  const candidates = [];

  for (let dayShift = 0; dayShift <= 2; dayShift++) {
    for (const hour of config.hours) {
      const candidate = Date.UTC(
        local.getUTCFullYear(),
        local.getUTCMonth(),
        local.getUTCDate() + dayShift,
        hour, 0, 0, 0
      ) - offset;
      if (candidate > from.getTime() + 1000) candidates.push(candidate);
    }
  }
  if (!candidates.length) return null;
  return new Date(Math.min.apply(null, candidates));
}

function schedule() {
  const next = nextRunAt(new Date());
  if (!next) {
    log('расписание не задано (STATEMENTS_HOURS)');
    return;
  }
  status.nextRunAt = next.toISOString();
  report();
  const delay = Math.max(1000, next.getTime() - Date.now());
  log('следующий запуск: ' + next.toISOString());
  setTimeout(async function () {
    await runOnce();
    schedule();
  }, delay);
}

async function main() {
  await loadOverrides();

  const miss = missing();
  if (!config.enabled || miss.length) {
    status.lastError = config.enabled
      ? 'не заданы настройки: ' + miss.join(', ')
      : 'автозагрузка выписок не настроена';
    log(status.lastError + ' — проверю снова через 10 минут');
    report();
    // Конфиг может появиться в S3 позже — не выходим, а ждём
    setTimeout(main, 10 * 60 * 1000);
    return;
  }

  log('запуск: папка «' + config.imap.folder + '», получатель ' + config.aspro.to);

  // Диагностика: видно в логах приложения, нужна для проверки блокировок портов.
  const probes = await Promise.all([
    smtp.probe('imap.gmail.com', 993, 8000),
    smtp.probe('smtp.gmail.com', 465, 8000),
    smtp.probe('smtp.gmail.com', 587, 8000),
  ]);
  probes.forEach(function (p) {
    log('порт ' + p.host + ':' + p.port + ' — ' + (p.ok ? 'доступен' : 'НЕДОСТУПЕН (' + p.error + ')')
      + ', ' + p.ms + ' мс');
  });
  status.probes = probes;

  // Догоняющий запуск: контейнер мог перезапуститься в момент по расписанию.
  await runOnce();
  schedule();
}

if (require.main === module) {
  process.on('uncaughtException', function (err) {
    log('необработанная ошибка: ' + (err && err.stack || err));
    process.exit(1);
  });
  process.on('SIGTERM', function () { process.exit(0); });
  // Ручной запуск из /api/statements/run
  process.on('message', function (msg) {
    if (msg && msg.type === 'run') {
      log('ручной запуск по запросу');
      runOnce().then(report).catch(function (err) {
        status.lastError = String(err && err.message || err);
        report();
      });
    }
  });
  main().catch(function (err) {
    log('фатально: ' + (err && err.stack || err));
    process.exit(1);
  });
}

module.exports = { runOnce: runOnce, status: status, extractStatements: extractStatements };
