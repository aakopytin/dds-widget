const { ImapFlow } = require('imapflow');
const mb = require('./statements/mailbox.js');
const {config} = require('./statements/config.js');
config.imap.user = process.env.STATEMENTS_IMAP_USER;
config.imap.pass = process.env.STATEMENTS_IMAP_PASS;
(async () => {
  const c = await mb.connect(config.imap);
  const lock = await c.getMailboxLock('[Gmail]/Вся почта');
  try {
    const text = await mb.messageText(c, '134890');
    const urls = (text.match(/https?:\/\/[^\s"'<>\]]+/g) || []);
    console.log('Сбер: ссылок в теле:', urls.length);
    urls.slice(0,5).forEach(u=>console.log('  ', u.slice(0,140)));
    console.log('--- фрагмент текста:');
    console.log(text.replace(/https?:\/\/[^\s"'<>\]]+/g,'<URL>').replace(/\n{2,}/g,'\n').slice(0,700));
  } finally { lock.release(); await c.logout(); }
})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
