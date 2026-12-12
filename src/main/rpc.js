'use strict';
/**
 * AI control surface.
 *
 *  Three transports, all backed by the same tool registry:
 *   1. TCP line-delimited JSON-RPC 2.0  (default 127.0.0.1:52717)  — harness-friendly
 *   2. HTTP REST + GET /tools + POST /rpc + GET /events (SSE)      — curl / browser / scripts
 *   3. stdio JSON-RPC (flag --stdio)                               — MCP-style child-process harness
 *
 *  No auth token by default (loopback only). Set YGCUT_RPC_TOKEN to require one.
 */

const net = require('net');
const http = require('http');
const url = require('url');
const { EventEmitter } = require('events');

const PROTOCOL_VERSION = 'YGCut-RPC/1.0';

function ok(id, result) { return { jsonrpc: '2.0', id: id == null ? null : id, result }; }
function fail(id, code, message, data) { return { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message, data } }; }

function readBody(req, send) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 16e6) { req.destroy(); resolve(null); } });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { send(400, { error: 'bad json body' }); resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}
/** accept {method,params}, {name,args}, or a bare jsonrpc envelope */
function normalizeRpcBody(payload) {
  const p = payload || {};
  if (p.jsonrpc && p.method) return p;
  if (p.name) return { jsonrpc: '2.0', id: p.id ?? 1, method: 'rpc.invoke', params: { name: p.name, args: p.args || {} } };
  if (p.tool) return { jsonrpc: '2.0', id: p.id ?? 1, method: 'rpc.invoke', params: { name: p.tool, args: p.args || p.params || {} } };
  return { jsonrpc: '2.0', id: p.id ?? 1, method: 'help', params: {} };
}

class RpcHub extends EventEmitter {
  constructor({ registry, store, port = 52717, host = '127.0.0.1', token = process.env.YGCUT_RPC_TOKEN || null }) {
    super();
    this.registry = registry;
    this.store = store;
    this.port = port;
    this.host = host;
    this.token = token;
    this.servers = [];
    this.clients = new Set();
    this.events = [];
    this.maxEvents = 600;
    this.callLog = [];
    this.maxLog = 300;
    this.bound = { tcp: null, http: null };

    // fan every state change out as a notification
    for (const ev of ['change', 'transport', 'selection', 'assets', 'view', 'export']) {
      store.on(ev, (payload) => this.broadcast({ jsonrpc: '2.0', method: 'notification', event: ev, params: payload }));
    }
  }

  transports() {
    return {
      tcp: this.bound.tcp ? `tcp://${this.host}:${this.bound.tcp}` : null,
      http: this.bound.http ? `http://${this.host}:${this.bound.http}` : null,
      stdio: this.stdioEnabled || false,
    };
  }

  log(rec) {
    this.callLog.push({ ...rec, ts: Date.now() });
    if (this.callLog.length > this.maxLog) this.callLog.shift();
  }

  pushEvent(evt) {
    this.events.push({ ...evt, ts: Date.now() });
    if (this.events.length > this.maxEvents) this.events.shift();
  }

  broadcast(obj) {
    this.pushEvent(obj);
    const line = `${JSON.stringify(obj)}\n`;
    for (const s of this.servers) {
      if (!s.clients || typeof s.clients[Symbol.iterator] !== 'function') continue; // TCP servers only
      for (const c of s.clients) { try { c.write(line); } catch (e) { /* ignore */ } }
    }
    for (const res of this.sseClients || []) { try { res.write(`data: ${JSON.stringify(obj.event ? obj : { event: 'note', params: obj })}\n\n`); } catch (e) { /* ignore */ } }
  }

  async handle(req) {
    // batch support
    if (Array.isArray(req)) {
      const out = [];
      for (const r of req) out.push(await this.handle(r));
      return out.filter(Boolean);
    }
    if (!req || typeof req !== 'object') return fail(null, -32600, 'invalid request');
    const id = req.id;
    if (req.jsonrpc !== '2.0' && !req.method) return fail(id, -32600, 'need jsonrpc 2.0 + method');
    if (this.token && req.token !== this.token && req.params?.token !== this.token) {
      return fail(id, -32001, 'unauthorized: wrong YGCUT_RPC_TOKEN');
    }
    const method = req.method;
    const params = req.params || {};
    const t0 = Date.now();
    try {
      let result;
      switch (method) {
        case 'rpc.hello':
          result = {
            app: 'YGCut', version: params.version || '1.0.0', protocol: PROTOCOL_VERSION,
            tools: this.registry.count(), transports: this.transports(),
            project: this.store.stateSummary(),
            usage: 'call rpc.tools to list, then tool(name,args) or rpc.invoke{name,args}',
          };
          break;
        case 'rpc.tools':
        case 'tools/list':
          result = { count: this.registry.count(), tools: this.registry.names().map((n) => ({ name: n, ...this.registry.tools[n].description ? { description: this.registry.tools[n].description } : {}, params: this.registry.tools[n].params })) };
          break;
        case 'rpc.describe':
          result = this.registry.tools[params.name] ? { name: params.name, ...this.registry.tools[params.name] } : { error: 'unknown tool' };
          break;
        case 'rpc.invoke':
          result = await this.registry.invoke(params.name, params.args || {});
          break;
        case 'rpc.events':
          result = { events: this.events.slice(-(params.limit || 60)) };
          break;
        case 'rpc.log':
          result = { calls: this.callLog.slice(-(params.limit || 50)) };
          break;
        case 'rpc.state':
          result = this.store.stateSummary();
          break;
        case 'rpc.shutdown':
          result = { bye: true };
          setTimeout(() => { try { this.closeAll(); } catch (e) { /* ignore */ } }, 50);
          break;
        case 'ping':
          result = { pong: Date.now() };
          break;
        case 'help':
          result = this.helpText();
          break;
        default: {
          // direct tool name as method — the ergonomic path for agents
          if (Object.prototype.hasOwnProperty.call(this.registry.tools, method)) {
            result = await this.registry.invoke(method, params);
            break;
          }
          return fail(id, -32601, `method not found: ${method}`, { hint: 'use rpc.invoke {name,args} or a tool name; rpc.tools lists all' });
        }
      }
      this.log({ method, params, ok: true, ms: Date.now() - t0 });
      return ok(id, result);
    } catch (e) {
      this.log({ method, params, ok: false, ms: Date.now() - t0, error: String(e.message || e) });
      return fail(id, -32000, String(e.message || e));
    }
  }

  helpText() {
    return [
      'YGCut AI control — you drive a real video editor through these JSON-RPC methods:',
      '',
      'Core:',
      '  rpc.hello{}            → app info + current project',
      '  rpc.tools{}            → every tool name + params',
      '  rpc.invoke{name,args}  → generic call',
      '  <toolName>{...args}    → shortcut, e.g. media.import{files:[...]}'
      ,
      'Recommended agent loop:',
      '  1. project.info / state.get  → see the timeline',
      '  2. media.import              → bring footage in',
      '  3. clip.add / clip.split / edit.removeSilence → cut',
      '  4. effect.apply / transition.add / text.subtitles → dress it up',
      '  5. export.start → export.wait → done',
      '',
      'All times are seconds. clip ids come from state.get.',
      `Transport endpoints: ${JSON.stringify(this.transports())}`,
    ].join('\n');
  }

  /* ---------------- TCP ---------------- */
  startTcp(port = this.port) {
    return new Promise((resolve) => {
      const srv = net.createServer((sock) => {
        srv.clients.add(sock);
        this.clients.add(sock);
        sock.setEncoding('utf8');
        let buf = '';
        sock.on('data', async (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            let req = null;
            try { req = JSON.parse(line); } catch (e) { sock.write(`${JSON.stringify(fail(null, -32700, 'parse error'))}\n`); continue; }
            const res = await this.handle(req);
            try { sock.write(`${JSON.stringify(res)}\n`); } catch (e) { /* ignore */ }
          }
        });
        const bye = () => { srv.clients.delete(sock); this.clients.delete(sock); };
        sock.on('close', bye); sock.on('error', bye);
        try { sock.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'hello', params: { app: 'YGCut', protocol: PROTOCOL_VERSION, tools: this.registry.count() } })}\n`); } catch (e) { /* ignore */ }
      });
      srv.clients = new Set();
      srv.on('error', (e) => { this.emit('error', { transport: 'tcp', error: String(e.message) }); resolve(null); });
      srv.listen(port, this.host, () => {
        this.bound.tcp = srv.address().port;
        this.servers.push(srv);
        this.emit('listening', { transport: 'tcp', port: this.bound.tcp, host: this.host });
        resolve(srv);
      });
    });
  }

  /* ---------------- HTTP ---------------- */
  startHttp(port = this.port + 1) {
    return new Promise((resolve) => {
      const sse = new Set(); this.sseClients = sse;
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url, `http://${this.host}:${this.bound.http || port}`);
        const pathname = decodeURIComponent(u.pathname);
        const query = Object.fromEntries(u.searchParams.entries());
        const send = (code, obj) => {
          const body = JSON.stringify(obj, null, 2);
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-ygcut-token', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
          res.end(body);
        };
        const fail5 = (e) => send(500, { jsonrpc: '2.0', id: null, error: { code: -32000, message: String((e && e.message) || e) } });
        if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-ygcut-token', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }
        if (this.token && req.headers['x-ygcut-token'] !== this.token && query.token !== this.token) return send(401, { error: 'unauthorized' });

        try {
          if (pathname === '/' || pathname === '/health') return send(200, { app: 'YGCut', protocol: PROTOCOL_VERSION, tools: this.registry.count(), transports: this.transports(), duration: this.store.project.duration });
          if (pathname === '/tools') return send(200, { count: this.registry.count(), tools: this.registry.names().map((n) => ({ name: n, description: this.registry.tools[n].description, params: this.registry.tools[n].params })) });
          if (pathname === '/state') return send(200, this.store.stateSummary());
          if (pathname === '/help') return send(200, { help: this.helpText() });
          if (pathname === '/events') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
            sse.add(res);
            req.on('close', () => sse.delete(res));
            return res.write(`data: ${JSON.stringify({ event: 'open', params: { tools: this.registry.count() } })}\n\n`);
          }
          if (pathname === '/rpc' || pathname === '/call') {
            const payload = await readBody(req, send);
            if (payload === null) return undefined;
            const out = await this.handle(normalizeRpcBody(payload));
            return send(out && out.error ? 500 : 200, out);
          }
          if (pathname.startsWith('/call/')) {
            const name = pathname.slice(6);
            const payload = await readBody(req, send);
            if (payload === null) return undefined;
            if (!this.registry.tools[name]) return send(404, { error: `unknown tool ${name}` });
            const result = await this.registry.invoke(name, payload && payload.args ? payload.args : (payload || {}));
            return send(200, { ok: true, tool: name, result });
          }
          if (pathname.startsWith('/tool/')) {
            const name = pathname.slice(6);
            if (!this.registry.tools[name]) return send(404, { error: `unknown tool ${name}` });
            const result = await this.registry.invoke(name, query);
            return send(200, { ok: true, tool: name, result });
          }
          return send(404, { error: 'not found', routes: ['/', '/health', '/tools', '/state', '/help', '/events', '/rpc', '/call/{toolName}', '/tool/{name}?k=v'] });
        } catch (e) { return fail5(e); }
      });
      srv.on('error', () => resolve(null));
      srv.listen(port, this.host, () => {
        this.bound.http = srv.address().port;
        this.servers.push(srv);
        this.emit('listening', { transport: 'http', port: this.bound.http, host: this.host });
        resolve(srv);
      });
    });
  }

  /* ---------------- stdio ---------------- */
  startStdio() {
    this.stdioEnabled = true;
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', async (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let req; try { req = JSON.parse(line); } catch (e) { process.stdout.write(`${JSON.stringify(fail(null, -32700, 'parse error'))}\n`); continue; }
        const res = await this.handle(req);
        process.stdout.write(`${JSON.stringify(res)}\n`);
      }
    });
    process.stdin.resume();
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'hello', params: { app: 'YGCut', protocol: PROTOCOL_VERSION, tools: this.registry.count() } })}\n`);
  }

  closeAll() {
    for (const s of this.servers) { try { if (s.close) s.close(); } catch (e) { /* ignore */ } }
    for (const c of this.clients) { try { c.end(); } catch (e) { /* ignore */ } }
    this.servers = [];
    this.clients.clear();
    this.emit('closed', {});
  }
}

module.exports = { RpcHub, PROTOCOL_VERSION };
