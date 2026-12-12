'use strict';
/* Does Chromium/Electron decode this file natively? */
const http = require('http'); const fs = require('fs'); const path = require('path');
const FILE = process.argv[2];
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }
const { pathToFileURL } = require('url');
const U = pathToFileURL(FILE).href;
console.log('url:', U);

(async () => {
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  if (!page) { console.log('NO PAGE — start electron with --remote-debugging-port=9333'); return; }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text) : r.result.result.value; };

  console.log('mime h264 :', await ev(`MediaSource.isTypeSupported('video/mp4;codecs="avc1.42E01E"')`));
  console.log('mime hevc :', await ev(`MediaSource.isTypeSupported('video/mp4;codecs="hvc1.1.6.L150.90"')`));
  console.log('canPlayType hevc:', await ev(`document.createElement('video').canPlayType('video/mp4;codecs="hvc1.1.6.L150.90"') || "(empty)"`));

  const probe = await ev(`(async()=>{
    const v=document.createElement('video');
    v.muted=true; v.preload='auto';
    const res=new Promise(r=>{
      v.onloadedmetadata=()=>r('META w='+v.videoWidth+' h='+v.videoHeight+' dur='+v.duration);
      v.onerror=()=>r('ERR code='+(v.error?v.error.code:'?')+' msg='+(v.error?v.error.message:''));
      setTimeout(()=>r('TIMEOUT ready='+v.readyState),6000);
    });
    v.src=${JSON.stringify(U)}; v.load();
    return res;
  })()`);
  console.log('native decode test:', probe);
  ws.close();
})();
