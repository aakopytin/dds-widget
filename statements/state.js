'use strict';

// Учёт уже загруженных выписок. Gmail — основной источник истины
// (обработанные письма переносятся в другую папку), но хеши файлов
// храним ещё и здесь: они переживают деплой и защищают от повторной
// загрузки, если письмо вернули в папку вручную.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const s3 = require('../lib/s3.js');

const LOCAL_PATH = path.join(require('os').tmpdir(), 'statements-processed.json');
const MAX_ITEMS = 500;

function hash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function s3config(cfg) {
  if (!cfg.endpoint || !cfg.bucket || !cfg.accessKey || !cfg.secretKey) return null;
  return {
    endpoint: cfg.endpoint.replace(/\/+$/, ''),
    bucket: cfg.bucket,
    region: cfg.region,
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
  };
}

async function load(cfg) {
  const conf = s3config(cfg);
  if (conf) {
    try {
      const res = await s3.get(conf, cfg.stateKey);
      if (res.status === 200 && res.body) {
        const data = JSON.parse(res.body);
        if (data && Array.isArray(data.items)) return data;
      }
    } catch (e) {
      console.error('[statements] не удалось прочитать состояние из S3:', e.message);
    }
  }
  try {
    const raw = fs.readFileSync(LOCAL_PATH, 'utf8');
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.items)) return data;
  } catch (e) { /* файла нет — это нормально */ }
  return { items: [] };
}

async function save(cfg, state) {
  const items = state.items.slice(-MAX_ITEMS);
  const body = JSON.stringify({ items: items, updated_at: new Date().toISOString() });

  try {
    fs.writeFileSync(LOCAL_PATH, body, 'utf8');
  } catch (e) { /* /tmp может быть недоступен */ }

  const conf = s3config(cfg);
  if (!conf) return;
  try {
    const res = await s3.put(conf, cfg.stateKey, body, { 'content-type': 'application/json' });
    if (res.status >= 300) console.error('[statements] S3 вернул', res.status, 'при сохранении состояния');
  } catch (e) {
    console.error('[statements] не удалось сохранить состояние в S3:', e.message);
  }
}

function has(state, fileHash) {
  return state.items.some(function (item) { return item.h === fileHash; });
}

function add(state, fileHash, name, messageId) {
  state.items.push({
    h: fileHash,
    n: name,
    m: messageId || null,
    at: new Date().toISOString(),
  });
}

module.exports = { load: load, save: save, has: has, add: add, hash: hash };
