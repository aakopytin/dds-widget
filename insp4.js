const mb = require('./statements/mailbox.js');
const {config} = require('./statements/config.js');
const zip = require('./statements/zip.js');
const fs = require('fs');
const https = require('https');
const tls = require('tls');
config.imap.user = process.env.STATEMENTS_IMAP_USER;
config.imap.pass = process.env.STATEMENTS_IMAP_PASS;

const ca = [fs.readFileSync('statements/certs/russian_trusted_root_ca.pem'), fs.readFileSync('statements/certs/russian_trusted_sub_ca.pem')];
function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ca: tls.rootCertificates.concat(ca), headers: {'User-Agent':'Mozilla/5.0','Accept':'*/*'} }, res => {
      console.log('  HTTP', res.statusCode, res.headers['content-type'] || '-', 'len:', res.headers['content-length'] || '-', 'disp:', (res.headers['content-disposition']||'-').slice(0,80));
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return get(new URL(res.headers.location, url).toString()).then(resolve, reject); }
      const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>resolve({buf:Buffer.concat(chunks), headers:res.headers, status:res.statusCode}));
    });
    req.on('error', reject);
    req.setTimeout(30000, ()=>req.destroy(new Error('timeout')));
  });
}

(async () => {
  const c = await mb.connect(config.imap);
  const lock = await c.getMailboxLock('[Gmail]/Вся почта');
  try {
    const text = await mb.messageText(c, '134890');
    const url = (text.match(/https:\/\/sbi\.sberbank\.ru:9443\/ic\/ufs\/scheduled-statements\/[^\s"'<>\]]+/) || [])[0];
    console.log('Сбер ссылка на отчёт:', url ? url.slice(0,120)+'...' : 'НЕ НАЙДЕНА');
    if (url) {
      try {
        const r = await get(url);
        console.log('Сбер ответ:', r.buf.length, 'байт, магия:', r.buf.slice(0,4).toString('hex'));
        if (r.buf[0]===0x50 && r.buf[1]===0x4b) {
          const files = zip.unzip(r.buf);
          console.log('Сбер архив:', files.map(f=>f.name+' ('+f.data.length+', 1C:'+(f.data.indexOf('1CClientBankExchange')>=0)+')').join(', '));
        } else {
          console.log('Сбер тело:', JSON.stringify(r.buf.toString('utf8').slice(0,120)));
        }
      } catch(e) { console.log('Сбер ОШИБКА:', e.message); }
    }

    for (const uid of ['134896','134897']) {
      const atts = await mb.listAttachments(c, uid);
      for (const a of atts) {
        const raw = await mb.downloadPart(c, uid, a.path);
        const buf = Buffer.from(raw.toString('ascii').replace(/[^A-Za-z0-9+/=]/g,''), 'base64');
        console.log('РСХБ', uid, 'raw:', raw.length, 'decoded:', buf.length, 'magic:', buf.slice(0,4).toString('hex'));
        const files = zip.unzip(buf);
        console.log('  внутри:', files.map(f=>f.name+' ('+f.data.length+', 1C:'+(f.data.indexOf('1CClientBankExchange')>=0)+')').join(', '));
      }
    }
  } finally { lock.release(); await c.logout(); }
})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
