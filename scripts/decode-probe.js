'use strict';
/* Probe Chromium's decode ability + live preview layer state in the running YGCut. */
const http = require('http');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

function get(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => {
      let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
function rpc(method, params, port = 52717) {
  return new Promise((res, rej) => {
    const d = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
    const r = http.request({ host: '127.0.0.1', port, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) }, timeout: 600000 },
      (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { const o = JSON.parse(b); o.error ? rej(new Error(o.error.message)) : res(o.result); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(d);
  });
}

(async () => {
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  await send('Page.enable');
  const ev = async (e) => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text);
    return r.result.result.value;
  };

  console.log('== media support ==');
  console.log('avc1.42E01E :', await ev(`MediaSource.isTypeSupported('video/mp4;codecs="avc1.42E01E"')`));
  console.log('hvc1.1.6.L150.90 :', await ev(`MediaSource.isTypeSupported('video/mp4;codecs="hvc1.1.6.L150.90"')`));
  console.log('hevc1.6 :', await ev(`document.createElement('video').canPlayType('video/mp4;codecs="hvc1.1.6.L150.90"') || '(empty)'`));

  const targets = (process.argv.slice(2));
  for (const f of targets) {
    if (!fs.existsSync(f)) { console.log('missing', f); continue; }
    const u = pathToFileURL(f).href;
    const r = await ev(`(async()=>{
      const v=document.createElement('video'); v.muted=true; v.preload='auto';
      const log=[];
      const done=new Promise(res=>{
        v.addEventListener('loadedmetadata',()=>{log.push('META '+v.videoWidth+'x'+v.videoHeight+' dur='+v.duration.toFixed(2));});
        v.addEventListener('loadeddata',()=>log.push('DATA'));
        v.addEventListener('canplay',()=>{log.push('CANPLAY'); res(1);});
        v.addEventListener('error',()=>{log.push('ERR '+(v.error&&v.error.code)+' '+(v.error&&v.error.message)); res(1);});
        setTimeout(()=>res(0),7000);
      });
      v.src=${JSON.stringify(u)}; v.load();
      await done;
      try { v.currentTime=20; } catch(e) { log.push('SEEKTHROW'); }
      await new Promise(r=>setTimeout(r,2500));
      log.push('seek ct='+(v.currentTime||0).toFixed(2)+' ready='+v.readyState+' err='+(v.error?v.error.code:'-'));
      v.src=''; v.load();
      return log.join(' | ');
    })()`);
    console.log(path.basename(f), '=>', r);
  }

  console.log('== live app state ==');
  console.log('S.state? ', await ev(`!!S.state`));
  console.log('clips   :', await ev(`JSON.stringify((S.state&&S.state.tracks||[]).flatMap(t=>t.clips).map(c=>({name:(c.name||'').slice(0,14),kind:c.kind,src:(c.source||'').slice(-24),prev:(c.previewSource||'').split(/[\\\\/]/).pop(),start:c.start,dur:c.duration})))`));
  console.log('assets  :', await ev(`JSON.stringify((S.assets||[]).map(a=>({n:(a.name||'').slice(0,14),codec:a.videoCodec,need:a.needsProxy,st:a.proxyStatus,px:a.proxy?1:0})))`));
  console.log('layers  :', await ev(`JSON.stringify([...els.values()].map(r=>({tag:r.node.tagName,ready:r.node.readyState,w:r.node.videoWidth||0,cv:+(r.node.currentTime||0).toFixed(2),err:r.node.error?r.node.error.code:0,errmsg:r.node.error?String(r.node.error.message||'').slice(0,80):'',disp:r.node.style.display,src:(r.srcUsed||'').split(/[\\\\/]/).pop()})))`));
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
