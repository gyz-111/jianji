'use strict';
/* Isolate the proxy module: does needsProxy + ensureProxy actually work? */
const path = require('path');
const fs = require('fs');
const ff = require('../src/core/ffmpeg');
const proxy = require('../src/core/proxy');

(async () => {
  const FILE = process.argv[2];
  console.log('file exists:', fs.existsSync(FILE));
  const info = await ff.probe(FILE);
  console.log('probe:', info.kind, info.videoCodec, info.width + 'x' + info.height, 'bitrate', info.bitrate);
  console.log('needsProxy:', proxy.needsProxy(info));
  console.log('proxyPath:', proxy.proxyPathFor(FILE, { height: 720 }));
  console.log('encoders:', JSON.stringify(ff.encoders()));
  console.log('bestH264:', ff.bestH264Profile());

  const t0 = Date.now();
  const r = await proxy.ensureProxy(FILE, ff, { sourceDuration: info.duration, height: 720, fps: 25 });
  console.log('ensureProxy ->', JSON.stringify(r), 'in', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  if (r.exists) {
    console.log('proxy size MB:', (fs.statSync(r.path).size / 1048576).toFixed(1));
    const pi = await ff.probe(r.path);
    console.log('proxy probe:', pi.videoCodec, pi.width + 'x' + pi.height, 'fps', pi.fps, 'dur', pi.duration);
    console.log('proxyInfo:', JSON.stringify(proxy.proxyInfo(FILE)));
  }
  console.log('listProxies:', JSON.stringify(proxy.listProxies()));
})();
