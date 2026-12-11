const { ImapFlow } = require('imapflow');
(async () => {
  const c = new ImapFlow({host:'imap.gmail.com',port:993,secure:true,auth:{user:process.env.STATEMENTS_IMAP_USER,pass:process.env.STATEMENTS_IMAP_PASS},logger:false});
  await c.connect();
  const lock = await c.getMailboxLock('[Gmail]/Вся почта');
  try {
    const since = new Date(Date.now()-3*24*3600*1000);
    const uids = await c.search({since}, {uid:true});
    console.log('писем за 3 дня:', uids.length);
    for (const uid of uids) {
      const m = await c.fetchOne(String(uid), {uid:true, envelope:true, bodyStructure:true, internalDate:true}, {uid:true});
      if (!m) continue;
      const from = ((m.envelope.from&&m.envelope.from[0]&&m.envelope.from[0].address)||'').toLowerCase();
      if (!/sber|rshb|rosselhoz|rshb\.ru/.test(from)) continue;
      const names=[]; const walk=(n)=>{ if(!n) return; const k=n.childNodes||[]; if(k.length){k.forEach(walk);return;} const nm=(n.dispositionParameters&&n.dispositionParameters.filename)||(n.parameters&&n.parameters.name)||''; if(nm) names.push(nm+' ('+n.type+','+n.size+')'); };
      walk(m.bodyStructure);
      console.log('---', uid, m.internalDate.toISOString().slice(0,16), '|', from, '|', (m.envelope.subject||'').slice(0,60));
      console.log('    вложения:', names.length? names.join('; ') : 'нет');
    }
  } finally { lock.release(); await c.logout(); }
})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
