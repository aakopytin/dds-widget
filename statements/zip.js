'use strict';

// Минимальный разбор ZIP без внешних зависимостей.
// Нужен только для выписок: хранимые (method 0) и deflate (method 8) записи,
// без шифрования, ZIP64 и многотомных архивов.
//
// Защита от zip-бомб: лимит на число файлов, на размер одного файла и на сумму.

const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

const LIMITS = {
  entries: 200,
  entrySize: 20 * 1024 * 1024,
  totalSize: 50 * 1024 * 1024,
};

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

// Возвращает [{ name, method, compSize, size, offset }] из центрального каталога.
function readCentralDirectory(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('ZIP: не найден конец центрального каталога');

  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP: ZIP64 не поддерживается');
  if (count > LIMITS.entries) throw new Error('ZIP: слишком много файлов (' + count + ')');
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP: каталог выходит за границы файла');

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) {
      throw new Error('ZIP: повреждён центральный каталог');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');

    if (flags & 0x1) throw new Error('ZIP: архив зашифрован паролем');
    if (size > LIMITS.entrySize) throw new Error('ZIP: файл больше лимита — ' + name);
    if (method !== 0 && method !== 8) throw new Error('ZIP: неподдерживаемый метод сжатия ' + method + ' — ' + name);

    entries.push({ name: name, method: method, compSize: compSize, size: size, offset: offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractEntry(buf, entry) {
  const p = entry.offset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LOC_SIG) {
    throw new Error('ZIP: повреждён локальный заголовок — ' + entry.name);
  }
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const end = start + entry.compSize;
  if (end > buf.length) throw new Error('ZIP: данные выходят за границы файла — ' + entry.name);

  const data = buf.slice(start, end);
  if (entry.method === 0) return data;

  const out = zlib.inflateRawSync(data, { maxOutputLength: LIMITS.entrySize });
  if (entry.size && out.length !== entry.size) {
    throw new Error('ZIP: размер после распаковки не совпал — ' + entry.name);
  }
  return out;
}

// Возвращает [{ name, nameLower, data }] для всех файлов архива.
function unzip(buf) {
  const entries = readCentralDirectory(buf);
  const files = [];
  let total = 0;

  for (const entry of entries) {
    if (/\/$/.test(entry.name)) continue; // каталог
    const data = extractEntry(buf, entry);
    total += data.length;
    if (total > LIMITS.totalSize) throw new Error('ZIP: распакованный объём больше лимита');
    files.push({ name: entry.name, nameLower: entry.name.toLowerCase(), data: data });
  }
  return files;
}

module.exports = { unzip: unzip };
