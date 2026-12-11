const { ImapFlow } = require('imapflow');
const mb = require('./statements/mailbox.js');
const {config} = require('./statements/config.js');
const zip = require('./statements/zip.js');
const fs = require('fs');
config.imap.user = process.env.STATEMENTS_IMAP_USER;
config.imap.pass = process.env.STATEMENTS_IMAP_PASS;

const https = require('https');
const tls = require('tls');
const ca = [fs.readFileSync('statements/certs/russian_trusted_root_ca.pem'), fs.readFileSync('statements/certs/russian_trusted_sub_ca.pem')];

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ca: tls.rootCertificates.concat(ca), headers: {'User-Agent':'Mozilla/5.0','Accept':'*/*'} }, res => {
      console.log('  HTTP', res.statusCode, res.headers['content-type'] || '-', 'len:', res.headers['content-length'] || '-');
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return get(new URL(res.headers.location, url).toString()).then(resolve, reject);
      }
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
    const url = (text.match(/https:\/\/sbi\.sberbank\.ru:9443\/[^\s"'<>\]]+/) || [])[0];
    console.log('Сбер URL:', url.slice(0,110)+'...');
    try {
      const r = await get(url);
      console.log('Сбер размер:', r.buf.length, 'магия:', r.buf.slice(0,4).toString('hex'));
      if (r.buf[0]===0x50 && r.buf[1]===0x4b) {
        const files = zip.unzip(r.buf);
        console.log('Сбер архив:', files.map(f=>f.name+' ('+f.data.length+', 1C:'+(f.data.indexOf('1CClientBankExchange')>=0)+')').join(', '));
        fs.writeFileSync('/tmp/sber_'+files[0].name.replace(/[^\w.\-]/g,'_'), files[0].data);
      } else {
        console.log('Сбер не архив, начало:', JSON.stringify(r.buf.toString('latin1').slice(0,80)));
      }
    } catch(e) { console.log('Сбер ОШИБКА:', e.message); }

    for (const uid of ['134896','134897']) {
      const atts = await mb.listAttachments(c, uid);
      for (const a of atts) {
        const buf = await mb.downloadPart(c, uid, a.path);
        console.log('РСХБ', uid, a.filename, 'bytes:', buf.length, 'magic:', buf.slice(0,4).toString('hex'));
        if (buf[0]===0x50 && buf[1]===0x4b) {
          const files = zip.unzip(buf);
          console.log('  внутри:', files.map(f=>f.name+' ('+f.data.length+', 1C:'+(f.data.indexOf('1CClientBankExchange')>=0)+')').join(', '));
          const t = files.find(f=>/\.txt$/i.test(f.name));
          if (t) fs.writeFileSync('/tmp/rshb_'+uid+'.txt', t.data);
        }
      }
    }
  } finally { lock.release(); await c.logout(); }
})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
