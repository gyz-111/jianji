'use strict';
const http = require('http'); const path = require('path');
const FILE = process.argv[2];
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }
(async () => {
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text) : r.result.result.value; };

  const raw = 'file:///' + FILE.replace(/\\/g, '/');
  const enc = require('url').pathToFileURL(FILE).href;
  console.log('RAW src:', raw.slice(0, 90), '...');
  console.log('ENC src:', enc.slice(0, 90), '...');

  for (const [tag, u] of [['raw', raw], ['enc', enc]]) {
    console.log(tag, await ev(`(async()=>{
      const v=document.createElement('video'); v.muted=true; v.preload='auto';
      const log=[];
      v.addEventListener('loadedmetadata',()=>log.push('META '+v.videoWidth+'x'+v.videoHeight+' dur='+v.duration));
      v.addEventListener('loadeddata',()=>log.push('DATA'));
      v.addEventListener('canplay',()=>log.push('CANPLAY'));
      v.addEventListener('error',()=>log.push('ERR code='+(v.error&&v.error.code)+' msg='+(v.error&&v.error.message)));
      v.src=${JSON.stringify(u)};
      await new Promise(r=>{ setTimeout(r,4000); });
      // now try seeking like the app does
      try{ v.currentTime=30; }catch(e){ log.push('SEEKTHROW '+e.message); }
      await new Promise(r=>setTimeout(r,3000));
      log.push('after-seek ct='+v.currentTime.toFixed(2)+' ready='+v.readyState+' err='+(v.error&&v.error.code));
      v.src=''; v.load();
      await new Promise(r=>setTimeout(r,600));
      log.push('after-clear err='+(v.error&&v.error.code));
      return log.join(' | ');
    })()`));
  }
  ws.close();
})();
