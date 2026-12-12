'use strict';
/* Screenshot the running YGCut window via CDP using Node's built-in WebSocket. */
const http = require('http'); const fs = require('fs'); const path = require('path');

function get(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => {
      let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(new Error('bad json ' + b.slice(0, 120))); } });
    }).on('error', rej);
  });
}

(async () => {
  const list = await get('/json/list');
  console.log('targets:\n  ' + list.map((t) => `${t.type} | ${(t.url || '').slice(0, 70)} | ${t.title}`).join('\n  '));
  const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || '')) || list.find((t) => t.type === 'page');
  if (!page) { console.log('NO PAGE TARGET'); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (method, params) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });

  await send('Page.enable');
  await send('Runtime.enable');
  const errs = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; }
    if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception || {}).description || '');
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errs.push('console: ' + m.params.args.map((a) => a.value || a.description).join(' '));
  };

  const info = await send('Browser.getWindowForTarget', { targetId: page.id });
  console.log('window', JSON.stringify(info.result));
  if (info.result && info.result.windowId) {
    await send('Browser.setWindowBounds', { windowId: info.result.windowId, bounds: { width: 1560, height: 960, windowState: 'normal' } });
    await send('Browser.setWindowBounds', { windowId: info.result.windowId, bounds: { left: 20, top: 20, windowState: 'normal' } });
  }
  await new Promise((r) => setTimeout(r, 1200));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(__dirname, '..', '.cache', 'gui-shot.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('saved', out, fs.statSync(out).size, 'bytes');

  const st = await send('Runtime.evaluate', { expression: 'JSON.stringify({w:innerWidth,h:innerHeight,heads:document.querySelectorAll(".tk-head").length,assets:document.querySelectorAll(".asset").length,canvas:!!document.querySelector("#tlCanvas"),status:(document.querySelector("#stStatus")||{}).textContent,tools:(document.querySelector("#toolCount")||{}).textContent})', returnByValue: true });
  console.log('page state:', st.result && st.result.result && st.result.result.value);
  console.log('renderer errors:', errs.length ? errs.slice(0, 8).join('\n  ') : 'NONE');
  ws.close();
})().catch((e) => { console.error('SHOT FAIL', e.message); process.exit(1); });
