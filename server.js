#!/usr/bin/env node
'use strict';
// understudy proxy
// Sits between Claude Code and api.anthropic.com. Normal requests pass straight
// through. When Anthropic says you're out of usage (429 / credit errors / optional
// 529 overload), requests go to your local inference server until the limit resets.
// No dependencies: plain Node 18+.

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const T = require('./translate');
const P = require('./prep');

// ---------- command-line flags ----------
// --host 0.0.0.0 --port 9000 --local-host 192.168.1.50 --local-port 11434
// --local-url http://gpu-box:8080/v1 --config /path/config.json
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}
const ARGS = parseArgs(process.argv.slice(2));

// ---------- config ----------
const CONFIG_PATH =
  ARGS.config ||
  process.env.UNDERSTUDY_CONFIG ||
  path.join(os.homedir(), '.config', 'understudy', 'config.json');
const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'understudy');

const DEFAULTS = {
  host: '127.0.0.1', // IP the proxy listens on. 0.0.0.0 = all interfaces (exposes it to your network)
  port: 8787, // port the proxy listens on
  upstream: 'https://api.anthropic.com',
  mode: 'auto', // auto | cloud | local
  cooldownSeconds: 900, // used when Anthropic doesn't say when the limit resets
  fallbackOnOverload: true, // also use local on 529/503 overloaded (short 60s window)
  fallbackOnNetworkError: true, // also use local when Anthropic is unreachable
  probeIntervalSeconds: 300, // while on local, retry Anthropic this often in case the limit lifted early (0 = never)
  keepaliveSeconds: 10, // ping interval while a local model is loading or thinking
  authToken: null, // if set, clients not on this machine must send header x-understudy-token
  local: {
    api: 'openai', // 'openai' (Chat Completions) or 'anthropic' (server speaks /v1/messages)
    baseUrl: 'http://127.0.0.1:11434/v1', // Ollama default. LM Studio: http://127.0.0.1:1234/v1
    host: null, // optional: overrides the IP/hostname in baseUrl
    port: null, // optional: overrides the port in baseUrl
    apiKey: 'local',
    model: 'qwen3-coder:30b',
    smallModel: null, // used for Claude Code's "haiku" background calls; defaults to model
    maxTokens: 16384, // cap on max_tokens sent to the local server
    contextWindow: 65536, // your server's real context size; requests are fitted to it (null = don't check)
    overflow: 'trim', // 'trim' oldest turns to fit, or 'error' (Claude Code then suggests /compact)
    excludeTools: [], // tool names/globs to hide from the local model, e.g. ["mcp__*"]
    stripAttribution: true, // drop Claude Code's per-request header line so the local prompt cache works
    parseTextToolCalls: true, // recover tool calls that the model wrote as <tool_call> text
    vision: true, // false = replace images with a note (auto-retries without images on error anyway)
    extraBody: null, // extra fields merged into every local request, e.g. {"options": {"num_ctx": 65536}}
    timeoutMs: 600000,
  },
  log: true,
};

function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v;
  }
  return out;
}

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[understudy] bad config ${CONFIG_PATH}: ${e.message}`);
  }
  const c = merge(DEFAULTS, file);
  // precedence: flags > env vars > config file > defaults
  const env = process.env;
  const pick = (flag, envName) => (ARGS[flag] != null && ARGS[flag] !== true ? ARGS[flag] : env[envName]);
  const set = (flag, envName, fn) => {
    const v = pick(flag, envName);
    if (v != null && v !== '') fn(v);
  };
  set('host', 'UNDERSTUDY_HOST', (v) => (c.host = v));
  set('port', 'UNDERSTUDY_PORT', (v) => (c.port = Number(v)));
  set('mode', 'UNDERSTUDY_MODE', (v) => (c.mode = v));
  set('upstream', 'UNDERSTUDY_UPSTREAM', (v) => (c.upstream = v));
  set('local-api', 'UNDERSTUDY_LOCAL_API', (v) => (c.local.api = v));
  set('local-url', 'UNDERSTUDY_LOCAL_BASE_URL', (v) => {
    // a full URL from flag/env replaces host/port from the config file
    c.local.baseUrl = v;
    c.local.host = null;
    c.local.port = null;
  });
  set('local-host', 'UNDERSTUDY_LOCAL_HOST', (v) => (c.local.host = v));
  set('local-port', 'UNDERSTUDY_LOCAL_PORT', (v) => (c.local.port = Number(v)));
  set('local-model', 'UNDERSTUDY_LOCAL_MODEL', (v) => (c.local.model = v));
  set('local-small-model', 'UNDERSTUDY_LOCAL_SMALL_MODEL', (v) => (c.local.smallModel = v));
  set('local-api-key', 'UNDERSTUDY_LOCAL_API_KEY', (v) => (c.local.apiKey = v));
  set('local-context', 'UNDERSTUDY_LOCAL_CONTEXT', (v) => (c.local.contextWindow = Number(v) || null));
  set('auth-token', 'UNDERSTUDY_AUTH_TOKEN', (v) => (c.authToken = v));

  // apply local.host / local.port on top of baseUrl, keeping scheme and path
  if (c.local.host || c.local.port) {
    const u = new URL(c.local.baseUrl);
    if (c.local.host) u.hostname = c.local.host;
    if (c.local.port) u.port = String(c.local.port);
    c.local.baseUrl = u.toString().replace(/\/+$/, '');
  }

  try {
    new URL(c.local.baseUrl);
  } catch {
    console.error(`[understudy] invalid local server URL: ${c.local.baseUrl} (expected e.g. http://192.168.1.50:11434/v1)`);
    process.exit(1);
  }
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) {
    console.error(`[understudy] invalid port: ${c.port}`);
    process.exit(1);
  }
  return c;
}

const cfg = loadConfig();

// Address clients should use to reach the proxy (0.0.0.0 / :: are listen-only addresses)
function clientUrl() {
  let h = cfg.host;
  if (h === '0.0.0.0' || h === '' ) h = '127.0.0.1';
  if (h === '::') h = '::1';
  if (h.includes(':')) h = `[${h}]`;
  return `http://${h}:${cfg.port}`;
}

if (ARGS['print-url']) {
  process.stdout.write(clientUrl());
  process.exit(0);
}
if (ARGS['print-port']) {
  process.stdout.write(String(cfg.port));
  process.exit(0);
}
if (ARGS['print-config']) {
  process.stdout.write(JSON.stringify({ configFile: CONFIG_PATH, ...cfg, authToken: cfg.authToken ? '***' : null, local: { ...cfg.local, apiKey: cfg.local.apiKey ? '***' : null } }, null, 2) + '\n');
  process.exit(0);
}

// ---------- state ----------
const state = {
  mode: cfg.mode,
  cloudBlockedUntil: 0,
  lastProbe: 0,
  lastReason: null,
  started: new Date().toISOString(),
  counts: { cloud: 0, local: 0, fallbacks: 0, localErrors: 0, probes: 0, trimmed: 0, thinkingFixes: 0 },
};

function log(...a) {
  if (cfg.log) console.log(new Date().toISOString(), '[understudy]', ...a);
}

function blocked() {
  return Date.now() < state.cloudBlockedUntil;
}

function blockCloud(ms, reason) {
  const until = Date.now() + ms;
  if (until > state.cloudBlockedUntil) state.cloudBlockedUntil = until;
  state.lastReason = reason;
  state.lastProbe = Date.now();
  state.counts.fallbacks++;
  log(`switching to LOCAL until ${new Date(state.cloudBlockedUntil).toLocaleString()} (${reason})`);
}

function unblockCloud(why) {
  if (state.cloudBlockedUntil) log(`back to CLOUD (${why})`);
  state.cloudBlockedUntil = 0;
  state.lastReason = null;
}

function statusJson() {
  const toLocal = state.mode === 'local' || (state.mode === 'auto' && blocked());
  return {
    mode: state.mode,
    routingTo: toLocal ? 'local' : 'cloud',
    cloudBlockedUntil: blocked() ? new Date(state.cloudBlockedUntil).toISOString() : null,
    lastReason: state.lastReason,
    localServer: cfg.local.baseUrl,
    localModel: cfg.local.model,
    localContextWindow: cfg.local.contextWindow,
    counts: state.counts,
    since: state.started,
  };
}

// ---------- helpers ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra });
  res.end(body);
}

function anthropicError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

const HOP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'accept-encoding',
  'proxy-connection', 'x-understudy-token',
]);

function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (!HOP.has(k)) out[k] = v;
  return out;
}

// Starts a request. Resolves with the response; `onConnect` fires once the TCP
// (or TLS) connection is up, before the server has answered.
function doRequest(urlStr, { method, headers, body, timeoutMs, onConnect }) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request(
      {
        method,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        headers: { ...headers, ...(body ? { 'content-length': body.length } : {}) },
        timeout: timeoutMs,
      },
      resolve
    );
    if (onConnect) {
      req.on('socket', (s) => {
        if (!s.connecting) onConnect();
        else s.once(isHttps ? 'secureConnect' : 'connect', onConnect);
      });
    }
    req.on('timeout', () => req.destroy(new Error(`no response after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function pipeResponse(up, res, extraHeaders = {}) {
  const headers = cleanHeaders(up.headers);
  if (up.headers['content-length']) headers['content-length'] = up.headers['content-length'];
  res.writeHead(up.statusCode, { ...headers, ...extraHeaders });
  up.pipe(res);
}

function extractMsg(bodyText) {
  try {
    return JSON.parse(bodyText).error.message;
  } catch {
    return (bodyText || '').slice(0, 200);
  }
}

// Decide whether an Anthropic error means "out of tokens" and for how long.
function fallbackDecision(status, headers, bodyText) {
  const text = (bodyText || '').toLowerCase();
  if (status === 429) {
    let ms = cfg.cooldownSeconds * 1000;
    const reset = Number(headers['anthropic-ratelimit-unified-reset']);
    const retry = Number(headers['retry-after']);
    if (reset > 0) ms = reset * 1000 - Date.now();
    else if (retry > 0) ms = retry * 1000;
    return { ms: Math.max(ms, 30000), reason: `429 rate/usage limit: ${extractMsg(bodyText)}` };
  }
  if ((status === 400 || status === 402 || status === 403) && /credit balance|billing|usage limit|quota/.test(text)) {
    return { ms: cfg.cooldownSeconds * 1000, reason: `${status} ${extractMsg(bodyText)}` };
  }
  if ((status === 529 || status === 503) && cfg.fallbackOnOverload) {
    return { ms: 60000, reason: `${status} overloaded` };
  }
  return null;
}

function isLoopback(addr) {
  return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// ---------- local serving ----------
function pickModel(reqModel) {
  if (/haiku/i.test(reqModel || '') && cfg.local.smallModel) return cfg.local.smallModel;
  return cfg.local.model;
}

// Returns true once a response has been sent to the client. Returns
// { failed: message } if the local server couldn't be reached at all, so the
// caller can send something more useful (such as Anthropic's own error).
async function serveLocal(req, res, pathname, original) {
  const body = JSON.parse(JSON.stringify(original)); // never mutate what the cloud path may reuse
  const L = cfg.local;

  P.stripAnthropicOnly(body);
  if (L.stripAttribution) P.stripAttribution(body);
  const dropped = P.filterTools(body, L.excludeTools);

  if (pathname.endsWith('/count_tokens')) {
    return sendJson(res, 200, { input_tokens: P.estimateTokens(body) });
  }

  const fit = P.fitContext(body, { contextWindow: L.contextWindow, maxTokens: L.maxTokens, overflow: L.overflow });
  if (fit.error) {
    log(`context: ${fit.error}`);
    return anthropicError(res, 400, 'invalid_request_error', fit.error);
  }
  if (fit.trimmed) {
    state.counts.trimmed++;
    log(`context: dropped ${fit.trimmed} oldest messages to fit ${L.contextWindow} tokens`);
  }
  if (dropped && dropped !== state.lastDropped) log(`tools: hiding ${dropped} tools matching ${JSON.stringify(L.excludeTools)} from the local model`);
  state.lastDropped = dropped;

  const model = pickModel(body.model);
  const shownModel = original.model || model;
  const base = L.baseUrl.replace(/\/+$/, '');
  const auth = L.apiKey ? { authorization: `Bearer ${L.apiKey}`, 'x-api-key': L.apiKey } : {};
  state.counts.local++;

  // ---- local server speaks Anthropic Messages natively ----
  if (L.api === 'anthropic') {
    const out = { ...body, model, ...(L.extraBody || {}) };
    const url = /\/v1$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
    try {
      const up = await doRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...auth },
        body: Buffer.from(JSON.stringify(out)),
        timeoutMs: L.timeoutMs,
      });
      pipeResponse(up, res, { 'x-understudy': 'local' });
      return true;
    } catch (e) {
      state.counts.localErrors++;
      return { failed: e.message };
    }
  }

  // ---- OpenAI-compatible local server ----
  const withImages = P.hasImages(body);
  const mkBody = (noImages) =>
    Buffer.from(
      JSON.stringify(
        T.anthropicToOpenAI(body, model, { noImages: noImages || L.vision === false, extraBody: L.extraBody })
      )
    );
  const headers = {
    'content-type': 'application/json',
    accept: body.stream ? 'text/event-stream' : 'application/json',
    ...auth,
  };
  const url = `${base}/chat/completions`;

  if (!body.stream) {
    let up;
    try {
      up = await doRequest(url, { method: 'POST', headers, body: mkBody(false), timeoutMs: L.timeoutMs });
      if (up.statusCode >= 400 && withImages && L.vision !== false) {
        await collect(up);
        log('local server rejected the request with images; retrying without them');
        up = await doRequest(url, { method: 'POST', headers, body: mkBody(true), timeoutMs: L.timeoutMs });
      }
    } catch (e) {
      state.counts.localErrors++;
      return { failed: e.message };
    }
    const text = await collect(up);
    if (up.statusCode >= 400) {
      state.counts.localErrors++;
      log(`local server error ${up.statusCode}: ${text.slice(0, 300)}`);
      return anthropicError(res, 502, 'api_error', `Local model (${model}) returned ${up.statusCode}: ${extractMsg(text)}`);
    }
    try {
      const out = T.openAIToAnthropic(JSON.parse(text), shownModel, { parseTextToolCalls: L.parseTextToolCalls });
      return sendJson(res, 200, out, { 'x-understudy': 'local' });
    } catch (e) {
      return anthropicError(res, 502, 'api_error', `Local model returned an unreadable response: ${e.message}`);
    }
  }

  // Streaming: as soon as the local server accepts the connection, start the
  // Anthropic stream and send keep-alive pings, so Claude Code doesn't give up
  // while the model loads or works through a long prompt.
  let st = null;
  const commit = () => {
    if (st) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-understudy': 'local',
    });
    st = new T.StreamTranslator(res, shownModel, {
      inputTokens: fit.inputTokens,
      parseTextToolCalls: L.parseTextToolCalls,
      keepaliveSeconds: cfg.keepaliveSeconds,
    });
  };
  res.on('close', () => st && clearInterval(st.pinger));

  const attempt = async (noImages) => {
    const up = await doRequest(url, { method: 'POST', headers, body: mkBody(noImages), timeoutMs: L.timeoutMs, onConnect: commit });
    commit();
    if (up.statusCode >= 400) {
      const t = await collect(up);
      if (!noImages && withImages && L.vision !== false) {
        log('local server rejected the request with images; retrying without them');
        return attempt(true);
      }
      state.counts.localErrors++;
      log(`local server error ${up.statusCode}: ${t.slice(0, 300)}`);
      return st.error(`${model} returned ${up.statusCode}: ${extractMsg(t)}`);
    }
    up.setEncoding('utf8');
    up.on('data', (c) => st.feed(c));
    up.on('end', () => st.end());
    up.on('error', (e) => st.error(e.message));
  };

  try {
    await attempt(false);
    return true;
  } catch (e) {
    state.counts.localErrors++;
    if (st) {
      st.error(e.message);
      return true;
    }
    return { failed: e.message };
  }
}

// Local failed before anything was sent. Prefer Anthropic's own error (so Claude
// Code shows its usual "limit reached, resets at …" message) over a generic one.
function localUnavailable(res, failure, cloudErr) {
  log(`local server unavailable: ${failure}`);
  if (cloudErr) {
    res.writeHead(cloudErr.status, { ...cleanHeaders(cloudErr.headers), 'content-length': Buffer.byteLength(cloudErr.text) });
    return res.end(cloudErr.text);
  }
  return anthropicError(
    res,
    503,
    'overloaded_error',
    `Out of Anthropic usage and the local model server at ${cfg.local.baseUrl} is unreachable (${failure}). Start it, or wait for the limit to reset.`
  );
}

// ---------- cloud ----------
// Forwards to Anthropic. In auto mode, falls back to local when Anthropic says
// you're out of usage — including when that error arrives inside a stream that
// has already started (before any content was sent).
async function serveCloud(req, res, pathname, rawBody, body, opts = {}) {
  const headers = cleanHeaders(req.headers);
  headers['accept-encoding'] = 'identity';
  const target = cfg.upstream.replace(/\/+$/, '') + req.url;
  const auto = state.mode === 'auto';

  const goLocal = async (cloudErr) => {
    const r = await serveLocal(req, res, pathname, body);
    if (r && r.failed) localUnavailable(res, r.failed, cloudErr);
  };

  let up;
  try {
    up = await doRequest(target, { method: req.method, headers, body: rawBody.length ? rawBody : null, timeoutMs: 600000 });
  } catch (e) {
    log(`Anthropic unreachable: ${e.message}`);
    if (body && auto && cfg.fallbackOnNetworkError) {
      blockCloud(60000, `network error: ${e.message}`);
      return goLocal(null);
    }
    return anthropicError(res, 502, 'api_error', `Could not reach ${cfg.upstream}: ${e.message}`);
  }

  if (!body) return pipeResponse(up, res); // not a messages call

  if (up.statusCode >= 400) {
    const text = await collect(up);
    // a conversation that went through the local model can't continue a tool
    // loop with thinking on: rewrite it once and retry
    if (up.statusCode === 400 && /redacted_thinking|thinking.{0,40}(block|signature)|Expected `thinking`/i.test(text) && !opts.thinkingFixed) {
      const fixed = P.closeToolLoopForThinking(body);
      if (fixed) {
        state.counts.thinkingFixes++;
        log('rewrote the latest tool loop as text so Claude accepts it with thinking on');
        const raw = Buffer.from(JSON.stringify(fixed));
        return serveCloud(req, res, pathname, raw, fixed, { ...opts, thinkingFixed: true });
      }
    }
    const d = auto ? fallbackDecision(up.statusCode, up.headers, text) : null;
    if (d) {
      blockCloud(d.ms, d.reason);
      return goLocal({ status: up.statusCode, headers: up.headers, text });
    }
    res.writeHead(up.statusCode, { ...cleanHeaders(up.headers), 'content-length': Buffer.byteLength(text) });
    return res.end(text);
  }

  // success
  state.counts.cloud++;
  if (opts.probe) unblockCloud('probe succeeded');
  const ctype = String(up.headers['content-type'] || '');
  if (!auto || !ctype.includes('text/event-stream')) return pipeResponse(up, res);

  // Hold the start of the stream until content begins. If an error event shows
  // up first (overloaded / rate limit), nothing has reached the client yet and
  // we can still switch to local.
  let held = '';
  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    pipeHeaders(up, res);
    if (held) res.write(held);
    held = '';
  };
  up.setEncoding('utf8');
  up.on('data', (c) => {
    if (committed) return res.write(c);
    held += c;
    if (/event:\s*content_block_start/.test(held)) return commit();
    const m = held.match(/event:\s*error\s*\ndata:\s*(\{.*\})/);
    if (m) {
      let err = {};
      try { err = JSON.parse(m[1]).error || {}; } catch {}
      const status = err.type === 'overloaded_error' ? 529 : err.type === 'rate_limit_error' ? 429 : 0;
      const d = status ? fallbackDecision(status, up.headers, JSON.stringify({ error: err })) : null;
      if (d) {
        up.removeAllListeners('data');
        up.removeAllListeners('end');
        up.destroy();
        state.counts.cloud--;
        log(`error inside the Anthropic stream before any content: ${err.type}`);
        blockCloud(d.ms, `${d.reason} (mid-stream)`);
        return goLocal(null);
      }
      commit();
    }
  });
  up.on('end', () => {
    commit();
    res.end();
  });
  up.on('error', () => res.end());
}

function pipeHeaders(up, res) {
  res.writeHead(up.statusCode, cleanHeaders(up.headers));
}

// ---------- main handler ----------
async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  const pathname = u.pathname;

  // optional shared secret for clients that aren't on this machine
  if (cfg.authToken && !isLoopback(req.socket.remoteAddress)) {
    const tok = req.headers['x-understudy-token'];
    if (tok !== cfg.authToken) return anthropicError(res, 401, 'authentication_error', 'understudy: missing or wrong x-understudy-token');
  }

  // control endpoints
  if (pathname === '/health') return sendJson(res, 200, { ok: true });
  if (pathname === '/_understudy/status') return sendJson(res, 200, statusJson());
  if (pathname === '/_understudy/mode' && req.method === 'POST') {
    let m = u.searchParams.get('m');
    if (!m) {
      try {
        m = JSON.parse((await readBody(req)).toString()).mode;
      } catch {}
    }
    m = String(m || '').trim().toLowerCase();
    if (!['auto', 'cloud', 'local', 'reset'].includes(m)) return sendJson(res, 400, { error: 'mode must be auto, cloud, local or reset' });
    if (m === 'reset') unblockCloud('manual reset');
    else state.mode = m;
    log(`mode set to ${state.mode}`);
    return sendJson(res, 200, statusJson());
  }

  const rawBody = await readBody(req);
  const isMessages = req.method === 'POST' && /\/v1\/messages(\/count_tokens)?$/.test(pathname);
  let body = null;
  if (isMessages) {
    try {
      body = JSON.parse(rawBody.toString('utf8') || '{}');
    } catch {
      body = null; // let Anthropic report the bad JSON
    }
  }

  if (!body) return serveCloud(req, res, pathname, rawBody, null);

  if (state.mode === 'local') {
    const r = await serveLocal(req, res, pathname, body);
    return r && r.failed ? localUnavailable(res, r.failed, null) : undefined;
  }

  if (state.mode === 'auto' && blocked()) {
    // every probeIntervalSeconds, try Anthropic first in case the limit lifted
    // early (credits added, a shorter window than reported, a transient 429)
    const due = cfg.probeIntervalSeconds > 0 && Date.now() - state.lastProbe >= cfg.probeIntervalSeconds * 1000;
    if (due && !pathname.endsWith('/count_tokens')) {
      state.lastProbe = Date.now();
      state.counts.probes++;
      return serveCloud(req, res, pathname, rawBody, body, { probe: true });
    }
    const r = await serveLocal(req, res, pathname, body);
    if (r && r.failed) {
      // local is down: Anthropic may have recovered, so try it rather than fail
      log(`local unavailable (${r.failed}); trying Anthropic anyway`);
      state.cloudBlockedUntil = 0;
      return serveCloud(req, res, pathname, rawBody, body, { probe: true });
    }
    return;
  }

  return serveCloud(req, res, pathname, rawBody, body);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log('unhandled error', e);
    if (!res.headersSent) anthropicError(res, 500, 'api_error', e.message);
    else res.end();
  });
});
server.requestTimeout = 0;
server.headersTimeout = 0;

server.on('error', (e) => {
  console.error(`[understudy] cannot listen on ${cfg.host}:${cfg.port}: ${e.message}`);
  process.exit(1);
});

server.listen(cfg.port, cfg.host, () => {
  log(`listening on ${cfg.host}:${cfg.port} → ${cfg.upstream} (fallback: ${cfg.local.baseUrl}, model ${cfg.local.model}, api ${cfg.local.api}, context ${cfg.local.contextWindow || 'unlimited'})`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    log(
      `WARNING: listening on ${cfg.host} makes the proxy reachable from other machines` +
        (cfg.authToken ? ' (token required for non-local clients)' : '. Set "authToken" to require a token.')
    );
  }
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(STATE_DIR, 'url'), clientUrl());
  } catch {}
});
