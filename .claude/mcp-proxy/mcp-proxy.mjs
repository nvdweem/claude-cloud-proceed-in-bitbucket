#!/usr/bin/env node
// MCP aggregating proxy for claude-cloud-proceed-in-bitbucket.
//
// Claude Code reads its MCP server list once, when it starts. In a cloud session the
// environment's setup script and the SessionStart hook (which clones the Bitbucket repo) run
// at or after that moment, so servers they add are missed. This proxy is the one server the
// launcher declares (.mcp.json). It reads the real servers itself, keeps watching for more,
// and tells Claude when the tool list changes.
//
// Sources, highest precedence first (a name defined twice keeps the first):
//   1. MCP_PROXY_SERVERS         env var, JSON: {"mcpServers": {...}} or just {...}
//   2. $MCP_PROXY_CONFIG_DIR/*.json   drop-in files, same format; default ~/.config/mcp-proxy
//                                     (meant for setup scripts, see README)
//   3. workspace/*/.mcp.json     the cloned repositories' own project servers
//                                (skip with MCP_PROXY_WORKSPACE=0)
// Server entries use Claude Code's .mcp.json format: {"type":"http","url",...,"headers"},
// {"type":"sse",...} or {"command","args","env"}. ${VAR} and ${VAR:-default} are expanded
// from the environment at connect time, so config files never need to hold secrets.
//
// Tools are exposed as <server>__<tool>; the proxy adds one tool of its own, `status`.
// Log: workspace/.mcp-proxy.log (server names and hosts only; never URLs or headers).
// No dependencies: Node 18+ only.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.CLAUDE_PROJECT_DIR || path.resolve(SELF_DIR, '..', '..');
const WS = path.join(ROOT, 'workspace');
const DROPIN = process.env.MCP_PROXY_CONFIG_DIR || path.join(os.homedir(), '.config', 'mcp-proxy');
const DONE_MARK = path.join(WS, '.bootstrap.done');
const WAIT_MS = Number(process.env.MCP_PROXY_WAIT_MS || (process.env.CLAUDE_CODE_REMOTE === 'true' ? 20000 : 0));
const POLL_MS = Number(process.env.MCP_PROXY_POLL_MS || 3000);
const CALL_TIMEOUT_MS = Number(process.env.MCP_PROXY_CALL_TIMEOUT_MS || 600000);
const SEP = '__';
const PROTOCOL = '2025-06-18';

// ---------- logging ----------
let logStream = null;
function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  process.stderr.write(line);
  try {
    if (!logStream && fs.existsSync(WS)) logStream = fs.createWriteStream(path.join(WS, '.mcp-proxy.log'), { flags: 'a' });
    logStream?.write(line);
  } catch { /* logging must never break the proxy */ }
}
const hostOf = (u) => { try { return new URL(u).host; } catch { return '?'; } };

// ---------- config ----------
function expand(value, missing) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, def) => {
      const v = process.env[name];
      if (v !== undefined && v !== '') return v;
      if (def !== undefined) return def;
      missing.add(name);
      return '';
    });
  }
  if (Array.isArray(value)) return value.map((v) => expand(v, missing));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, missing)]));
  return value;
}

function serversOf(json) {
  if (!json || typeof json !== 'object') return {};
  return json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : json;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readSettings(repoDir) {
  const s = {};
  for (const f of ['settings.json', 'settings.local.json']) {
    try { Object.assign(s, readJson(path.join(repoDir, '.claude', f))); } catch { /* none */ }
  }
  return s;
}

// Returns { defs: Map<name, {source, cwd, spec}>, problems: string[] }
function loadConfig() {
  const defs = new Map();
  const problems = [];
  const add = (name, spec, source, cwd) => {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) { problems.push(`${source}: server name "${name}" must match [A-Za-z0-9_-]`); return; }
    if (defs.has(name)) { problems.push(`${source}: "${name}" already defined by ${defs.get(name).source}, ignored`); return; }
    defs.set(name, { source, cwd, spec });
  };

  if (process.env.MCP_PROXY_SERVERS) {
    try {
      for (const [n, s] of Object.entries(serversOf(JSON.parse(process.env.MCP_PROXY_SERVERS)))) add(n, s, 'env MCP_PROXY_SERVERS', ROOT);
    } catch (e) { problems.push(`env MCP_PROXY_SERVERS: invalid JSON (${e.message})`); }
  }

  let files = [];
  try { files = fs.readdirSync(DROPIN).filter((f) => f.endsWith('.json')).sort(); } catch { /* no dir */ }
  for (const f of files) {
    const file = path.join(DROPIN, f);
    try { for (const [n, s] of Object.entries(serversOf(readJson(file)))) add(n, s, file, ROOT); }
    catch (e) { problems.push(`${file}: ${e.message}`); }
  }

  if (process.env.MCP_PROXY_WORKSPACE !== '0') {
    let repos = [];
    try { repos = fs.readdirSync(WS, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort(); } catch { /* no workspace yet */ }
    for (const r of repos) {
      const dir = path.join(WS, r);
      const file = path.join(dir, '.mcp.json');
      if (!fs.existsSync(file)) continue;
      const st = readSettings(dir);
      const enabled = Array.isArray(st.enabledMcpjsonServers) ? new Set(st.enabledMcpjsonServers) : null;
      const disabled = new Set(Array.isArray(st.disabledMcpjsonServers) ? st.disabledMcpjsonServers : []);
      try {
        for (const [n, s] of Object.entries(serversOf(readJson(file)))) {
          if (disabled.has(n)) continue;
          if (enabled && !st.enableAllProjectMcpServers && !enabled.has(n)) continue;
          add(n, s, file, dir);
        }
      } catch (e) { problems.push(`${file}: ${e.message}`); }
    }
  }
  return { defs, problems };
}

// ---------- upstream clients ----------
class Upstream {
  constructor(name, def) {
    this.name = name;
    this.source = def.source;
    this.cwd = def.cwd;
    this.key = JSON.stringify(def.spec) + '|' + def.cwd; // raw (unexpanded) spec: secrets are not part of it
    this.tools = [];
    this.state = 'starting';
    this.error = null;
    this.nextId = 1;
    this.pending = new Map();
    this.onToolsChanged = () => {};
    const missing = new Set();
    this.spec = expand(def.spec, missing);
    this.missing = [...missing];
    this.type = this.spec.type || (this.spec.command ? 'stdio' : this.spec.url ? 'http' : 'unknown');
    if (this.type === 'streamable-http') this.type = 'http';
    this.where = this.type === 'stdio' ? `command ${path.basename(String(this.spec.command))}` : `${this.type} ${hostOf(this.spec.url)}`;
  }

  async start() {
    try {
      if (this.missing.length) throw new Error(`environment variable(s) not set: ${this.missing.join(', ')}`);
      if (this.type === 'stdio') this.startStdio();
      else if (this.type === 'sse') await this.startSse();
      else if (this.type !== 'http') throw new Error(`unsupported server type "${this.type}"`);
      const init = await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mcp-proxy', version: '1.0.0' } }, 60000);
      this.protocol = init?.protocolVersion || PROTOCOL;
      await this.notify('notifications/initialized');
      await this.refreshTools();
      this.state = 'connected';
      log(`[${this.name}] connected (${this.where}, ${this.tools.length} tools, from ${this.source})`);
    } catch (e) {
      this.state = 'error';
      this.error = e.message;
      log(`[${this.name}] failed (${this.where}): ${e.message}`);
      this.stop();
    }
  }

  async refreshTools() {
    const all = [];
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, 60000);
      all.push(...(r?.tools || []));
      cursor = r?.nextCursor;
    } while (cursor);
    this.tools = all;
  }

  // incoming message from upstream
  handle(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method === 'notifications/tools/list_changed') {
      this.refreshTools().then(() => this.onToolsChanged(), (e) => log(`[${this.name}] tools refresh failed: ${e.message}`));
    } else if (msg.id !== undefined) {
      // server-to-client request (roots, sampling, elicitation): not supported through the proxy
      const reply = msg.method === 'ping' ? { jsonrpc: '2.0', id: msg.id, result: {} } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by mcp-proxy' } };
      this.send(reply).catch(() => {});
    }
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params }).catch((e) => {
        if (this.pending.delete(id)) { clearTimeout(timer); reject(e); }
      });
    });
  }

  notify(method, params) { return this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }

  async send(msg) {
    if (this.type === 'stdio') {
      if (!this.proc || this.proc.exitCode !== null) throw new Error('process not running');
      this.proc.stdin.write(JSON.stringify(msg) + '\n');
    } else if (this.type === 'sse') {
      if (!this.postUrl) throw new Error('SSE endpoint not ready');
      const res = await fetch(this.postUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.headers() }, body: JSON.stringify(msg) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.body?.cancel();
    } else {
      await this.sendHttp(msg, true);
    }
  }

  headers() { return { ...(this.spec.headers || {}) }; }

  async sendHttp(msg, mayRetry) {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...this.headers() };
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    if (this.protocol) h['MCP-Protocol-Version'] = this.protocol;
    const res = await fetch(this.spec.url, { method: 'POST', headers: h, body: JSON.stringify(msg) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 404 && this.sessionId && mayRetry && msg.method !== 'initialize') {
      // session expired on the server: start a new one, then resend
      await res.body?.cancel();
      this.sessionId = null;
      this.protocol = null;
      const id = this.nextId++;
      await this.sendHttp({ jsonrpc: '2.0', id: `re${id}`, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mcp-proxy', version: '1.0.0' } } }, false);
      this.protocol = PROTOCOL;
      await this.sendHttp({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
      return this.sendHttp(msg, false);
    }
    if (!res.ok && res.status !== 202) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      for await (const ev of sseEvents(res.body)) if (ev.data) this.handleText(ev.data);
    } else if (ct.includes('application/json')) {
      this.handleText(await res.text());
    } else {
      await res.body?.cancel();
    }
  }

  handleText(text) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return; }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) this.handle(m);
  }

  startStdio() {
    const env = { ...process.env, ...(this.spec.env || {}) };
    this.proc = spawn(this.spec.command, this.spec.args || [], { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.on('error', (e) => this.fail(`could not start: ${e.message}`));
    this.proc.on('exit', (code, sig) => this.fail(`process exited (${sig || code})`));
    readline.createInterface({ input: this.proc.stdout }).on('line', (l) => { if (l.trim()) this.handleText(l); });
    readline.createInterface({ input: this.proc.stderr }).on('line', (l) => log(`[${this.name}] stderr: ${l.slice(0, 500)}`));
  }

  async startSse() {
    this.sseAbort = new AbortController();
    const res = await fetch(this.spec.url, { headers: { Accept: 'text/event-stream', ...this.headers() }, signal: this.sseAbort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const events = sseEvents(res.body);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no endpoint event')), 30000);
      (async () => {
        try {
          for await (const ev of events) {
            if (ev.event === 'endpoint') { this.postUrl = new URL(ev.data.trim(), this.spec.url).toString(); clearTimeout(timer); resolve(); }
            else if (ev.data) this.handleText(ev.data);
          }
          this.fail('SSE stream closed');
        } catch (e) { if (!this.stopped) this.fail(`SSE stream: ${e.message}`); }
      })();
    });
  }

  fail(reason) {
    if (this.stopped) return;
    if (this.state === 'connected') log(`[${this.name}] ${reason}`);
    this.state = 'error';
    this.error = reason;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
    this.tools = [];
    this.onToolsChanged();
  }

  stop() {
    this.stopped = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('server removed')); }
    this.pending.clear();
    try { this.proc?.kill(); } catch { /* gone */ }
    try { this.sseAbort?.abort(); } catch { /* gone */ }
    if (this.type === 'http' && this.sessionId) {
      fetch(this.spec.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': this.sessionId, ...this.headers() } }).catch(() => {});
    }
  }
}

async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buf = '';
  let ev = { event: 'message', data: '' };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line === '') { if (ev.data) yield ev; ev = { event: 'message', data: '' }; continue; }
      if (line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      const val = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
      if (field === 'event') ev.event = val;
      else if (field === 'data') ev.data += (ev.data ? '\n' : '') + val;
    }
  }
  if (ev.data) yield ev;
}

// ---------- the proxy (towards Claude, stdio) ----------
const upstreams = new Map(); // name -> Upstream
let problems = [];
let initialized = false;
let lastToolSig = null; // set once Claude has fetched the list; notify only after that

function out(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

const STATUS_TOOL = {
  name: 'status',
  description: 'Show which MCP servers this proxy serves, where each was configured, and why any of them failed to connect. Use it when an expected tool is missing.',
  inputSchema: { type: 'object', properties: {} },
};

function toolList() {
  const tools = [STATUS_TOOL];
  for (const u of upstreams.values()) {
    for (const t of u.tools) tools.push({ ...t, name: `${u.name}${SEP}${t.name}`, description: `[${u.name}] ${t.description || ''}`.trim() });
  }
  return tools;
}

function statusText() {
  const lines = [`Sources: env MCP_PROXY_SERVERS${process.env.MCP_PROXY_SERVERS ? '' : ' (not set)'}; drop-in dir ${DROPIN}; ${process.env.MCP_PROXY_WORKSPACE === '0' ? 'workspace disabled' : `${WS}/*/.mcp.json`}`];
  lines.push(`Bootstrap finished: ${fs.existsSync(DONE_MARK) ? 'yes' : 'no'}`);
  if (!upstreams.size) lines.push('No servers configured.');
  for (const u of upstreams.values()) {
    lines.push(`- ${u.name}: ${u.state}${u.state === 'connected' ? `, ${u.tools.length} tools` : ''}${u.error ? ` (${u.error})` : ''}; ${u.where}; from ${u.source}`);
  }
  for (const p of problems) lines.push(`! ${p}`);
  return lines.join('\n');
}

function toolsChanged() {
  const sig = toolList().map((t) => t.name).join(',');
  if (lastToolSig === null || sig === lastToolSig) return;
  lastToolSig = sig;
  if (initialized) out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
}

let reconciling = Promise.resolve();
function reconcile() {
  reconciling = reconciling.then(async () => {
    const cfg = loadConfig();
    const newProblems = cfg.problems;
    if (newProblems.join('\n') !== problems.join('\n')) newProblems.forEach((p) => log(`config: ${p}`));
    problems = newProblems;
    const starts = [];
    for (const [name, u] of upstreams) {
      const def = cfg.defs.get(name);
      const key = def && JSON.stringify(def.spec) + '|' + def.cwd;
      if (!def || key !== u.key) { u.stop(); upstreams.delete(name); log(`[${name}] ${def ? 'changed, restarting' : 'removed'}`); }
    }
    for (const [name, def] of cfg.defs) {
      if (upstreams.has(name)) continue;
      const u = new Upstream(name, def);
      u.onToolsChanged = toolsChanged;
      upstreams.set(name, u);
      starts.push(u.start());
    }
    await Promise.all(starts);
    toolsChanged();
  }).catch((e) => log(`reconcile failed: ${e.stack || e.message}`));
  return reconciling;
}

// Only re-read config when one of its inputs changed.
function fingerprint() {
  const parts = [];
  const stat = (f) => { try { const s = fs.statSync(f); parts.push(`${f}:${s.mtimeMs}:${s.size}`); } catch { /* absent */ } };
  stat(DROPIN);
  try { for (const f of fs.readdirSync(DROPIN)) stat(path.join(DROPIN, f)); } catch { /* none */ }
  stat(WS);
  try {
    for (const d of fs.readdirSync(WS)) {
      for (const f of ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json']) stat(path.join(WS, d, f));
    }
  } catch { /* none */ }
  return parts.join('|');
}

const firstLoad = (async () => {
  // Give the SessionStart hook (clone) and the setup script a moment, so the first tool
  // list is complete when possible. Later changes still arrive via list_changed.
  const until = Date.now() + WAIT_MS;
  while (!fs.existsSync(DONE_MARK) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  await reconcile();
  let fp = fingerprint();
  setInterval(() => { const n = fingerprint(); if (n !== fp) { fp = n; reconcile(); } }, POLL_MS).unref();
})();

async function handleClient(msg) {
  const { id, method, params } = msg;
  if (id === undefined) {
    if (method === 'notifications/initialized') initialized = true;
    return;
  }
  try {
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'mcp-proxy', version: '1.0.0' } };
    } else if (method === 'ping') {
      result = {};
    } else if (method === 'tools/list') {
      await firstLoad;
      await reconciling;
      const tools = toolList();
      lastToolSig = tools.map((t) => t.name).join(',');
      result = { tools };
    } else if (method === 'tools/call') {
      const name = params?.name || '';
      if (name === STATUS_TOOL.name) {
        await firstLoad;
        result = { content: [{ type: 'text', text: statusText() }] };
      } else {
        const i = name.indexOf(SEP);
        const u = i > 0 ? upstreams.get(name.slice(0, i)) : undefined;
        if (!u || u.state !== 'connected') {
          result = { isError: true, content: [{ type: 'text', text: `Server for "${name}" is not connected.\n${statusText()}` }] };
        } else {
          result = await u.request('tools/call', { ...params, name: name.slice(i + SEP.length) });
        }
      }
    } else {
      out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    out({ jsonrpc: '2.0', id, result });
  } catch (e) {
    out({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  for (const m of Array.isArray(msg) ? msg : [msg]) handleClient(m);
});
process.stdin.on('end', () => { for (const u of upstreams.values()) u.stop(); process.exit(0); });
log(`started (root ${ROOT})`);
