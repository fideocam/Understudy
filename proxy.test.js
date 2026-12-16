'use strict';
// End-to-end tests: a fake Anthropic API and a fake local model server, with the
// real proxy in between. Run with: node --test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'plugins', 'understudy', 'proxy', 'server.js');
const PORTS = { proxy: 18890, cloud: 18901, local: 18902 };
const PROXY = `http://127.0.0.1:${PORTS.proxy}`;

let cloudMode = 'ok';
let localMode = 'normal';
const cloudReqs = [];
const localReqs = [];
const servers = [];
let proxy;
let tmp;

// ---------- fakes ----------
function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [e, d] of events) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
  res.end();
}

function fakeCloud(req, res, j) {
  cloudReqs.push(j);
  const ok = () =>
    j.stream
      ? sse(res, [
          ['message_start', { type: 'message_start', message: { id: 'm', content: [] } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cloud!' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['message_stop', { type: 'message_stop' }],
        ])
      : (res.writeHead(200, { 'content-type': 'application/json' }),
        res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'cloud!' }] })));
  if (cloudMode === 'ok') return ok();
  if (cloudMode === '429') {
    res.writeHead(429, {
      'content-type': 'application/json',
      'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600),
    });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Usage limit reached. Resets 5pm' } }));
  }
  if (cloudMode === 'midstream') {
    return sse(res, [
      ['message_start', { type: 'message_start', message: { id: 'm', content: [] } }],
      ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
    ]);
  }
  if (cloudMode === 'thinking') {
    const ms = j.messages;
    const last = ms[ms.length - 1];
    const prev = ms[ms.length - 2];
    const hasTR = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
    if (j.thinking && hasTR && !(Array.isArray(prev.content) && prev.content[0].type === 'thinking')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages.1.content.0.type: Expected `thinking` or `redacted_thinking`, but found `tool_use`.' } }));
    }
    return ok();
  }
}

function fakeLocal(req, res, j, raw) {
  localReqs.push(j);
  const go = () => {
    if (localMode === 'imagereject' && raw.includes('image_url')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"no vision"}}');
    }
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const message =
        localMode === 'texttool'
          ? { content: 'Let me look.\n<tool_call>\n<function=Bash>\n<parameter=command>\nls -la\n</parameter>\n</function>\n</tool_call>' }
          : { content: 'ok', tool_calls: [{ id: 'c1', function: { name: 'Read', arguments: '```json\n{"file_path":"/a",}\n```' } }] };
      return res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunks =
      localMode === 'texttool'
        ? ['Sure. <tool', '_call>{"name": "Bash", "argu', 'ments": {"command": "pwd"}}</tool_', 'call> done'].map((t) => ({ choices: [{ delta: { content: t } }] }))
        : [
            { choices: [{ delta: { content: 'Hi' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'Bash', arguments: '{"command": "l' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'Read', arguments: '{"file_path":' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 's"' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"/x"}' } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ];
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  if (localMode === 'slow') setTimeout(go, 2500);
  else go();
}

function listen(port, handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => handler(req, res, JSON.parse(b || '{}'), b));
    });
    servers.push(s);
    s.listen(port, '127.0.0.1', resolve);
  });
}

// ---------- helpers ----------
async function call(body, { path: p = '/v1/messages', method = 'POST' } = {}) {
  const r = await fetch(PROXY + p, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json' } });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: () => JSON.parse(text) };
}

function events(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((blk) => {
      const e = blk.match(/^event: (.*)$/m);
      const d = blk.match(/^data: (.*)$/m);
      return { event: e && e[1], data: d && JSON.parse(d[1]) };
    });
}

const setMode = (m) => call(null, { path: `/_understudy/mode?m=${m}` });

function startProxy(config) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-test-'));
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config));
  proxy = spawn(process.execPath, [SERVER, '--config', cfgPath], {
    env: { ...process.env, HOME: tmp, XDG_STATE_HOME: tmp },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proxy.log = '';
  proxy.stdout.on('data', (c) => (proxy.log += c));
  proxy.stderr.on('data', (c) => (proxy.log += c));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('proxy did not start:\n' + proxy.log)), 5000);
    const poll = () =>
      fetch(PROXY + '/health').then(() => (clearTimeout(t), resolve())).catch(() => setTimeout(poll, 50));
    poll();
  });
}

const BASE = {
  model: 'claude-sonnet-5-5',
  max_tokens: 32000,
  thinking: { type: 'adaptive' },
  system: [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cch=abc123;' },
    { type: 'text', text: 'You are Claude Code.' },
  ],
  tools: [
    { name: 'Bash', input_schema: { type: 'object' } },
    { name: 'mcp__github__search', input_schema: { type: 'object' } },
  ],
  messages: [{ role: 'user', content: 'hi' }],
};

before(async () => {
  await listen(PORTS.cloud, fakeCloud);
  await listen(PORTS.local, fakeLocal);
  await startProxy({
    port: PORTS.proxy,
    upstream: `http://127.0.0.1:${PORTS.cloud}`,
    probeIntervalSeconds: 0,
    keepaliveSeconds: 1,
    local: { baseUrl: `http://127.0.0.1:${PORTS.local}/v1`, excludeTools: ['mcp__*'], contextWindow: 65536 },
  });
});

after(() => {
  proxy && proxy.kill();
  for (const s of servers) s.close();
});

// ---------- tests ----------
test('passes through to Claude normally', async () => {
  cloudMode = 'ok';
  const r = await call(BASE);
  assert.equal(r.json().content[0].text, 'cloud!');
});

test('falls back to local on a 429 and cleans the request for the local model', async () => {
  cloudMode = '429';
  localMode = 'normal';
  const r = await call(BASE);
  assert.equal(r.headers.get('x-understudy'), 'local');
  const out = r.json();
  assert.deepEqual(out.content[1], { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/a' } }, 'broken JSON args repaired');
  assert.equal(out.stop_reason, 'tool_use');
  const sent = localReqs.at(-1);
  assert.equal(sent.messages[0].content, 'You are Claude Code.', 'attribution line removed');
  assert.deepEqual(sent.tools.map((t) => t.function.name), ['Bash'], 'MCP tools hidden');
  assert.equal(sent.thinking, undefined, 'thinking setting removed');
  const status = (await call(null, { path: '/_understudy/status', method: 'GET' })).json();
  assert.equal(status.routingTo, 'local');
});

test('streams parallel tool calls as whole, valid blocks', async () => {
  localMode = 'normal';
  const r = await call({ ...BASE, stream: true });
  const ev = events(r.text).filter((e) => e.event !== 'ping');
  const tools = ev.filter((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
  const args = ev.filter((e) => e.data && e.data.delta && e.data.delta.type === 'input_json_delta').map((e) => JSON.parse(e.data.delta.partial_json));
  assert.deepEqual(tools.map((t) => t.data.content_block.name), ['Bash', 'Read']);
  assert.deepEqual(args, [{ command: 'ls' }, { file_path: '/x' }]);
  assert.equal(ev.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  assert.equal(ev.at(-1).event, 'message_stop');
});

test('turns tool calls written as text into real tool calls', async () => {
  localMode = 'texttool';
  const s = events((await call({ ...BASE, stream: true })).text);
  const text = s.filter((e) => e.data && e.data.delta && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('');
  assert.ok(!text.includes('tool_call'), 'no tool_call markup leaks into text');
  const tool = s.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
  assert.equal(tool.data.content_block.name, 'Bash');
  const n = (await call(BASE)).json();
  assert.deepEqual(n.content.at(-1).input, { command: 'ls -la' }, 'Qwen3-Coder XML format parsed');
});

test('falls back when an error arrives inside the Claude stream', async () => {
  await setMode('reset');
  cloudMode = 'midstream';
  localMode = 'normal';
  const r = await call({ ...BASE, stream: true });
  assert.equal(r.headers.get('x-understudy'), 'local');
  assert.ok(r.text.includes('"text":"Hi"'));
});

test('rewrites a local-made tool loop so Claude accepts it with thinking on', async () => {
  await setMode('reset');
  cloudMode = 'thinking';
  const body = {
    ...BASE,
    messages: [
      { role: 'user', content: 'list files' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt' }] },
    ],
  };
  const r = await call(body);
  assert.equal(r.status, 200);
  assert.equal(r.json().content[0].text, 'cloud!');
  assert.ok(JSON.stringify(cloudReqs.at(-1).messages).includes('[Called tool Bash'));
});

test('trims old turns to fit the local context window without orphaning tool results', async () => {
  await setMode('local');
  const msgs = [];
  for (let i = 0; i < 400; i++) {
    msgs.push({ role: 'user', content: `question ${i} ` + 'x'.repeat(800) });
    msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'ls' } }] });
    msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'y'.repeat(300) }] });
  }
  msgs.push({ role: 'user', content: 'final question' });
  localMode = 'normal';
  const r = await call({ ...BASE, messages: msgs });
  assert.equal(r.status, 200);
  const sent = localReqs.at(-1);
  assert.ok(sent.messages.length < msgs.length, 'history was trimmed');
  assert.ok(JSON.stringify(sent.messages).includes('earlier messages were left out'));
  const ids = new Set(sent.messages.flatMap((m) => (m.tool_calls || []).map((t) => t.id)));
  for (const m of sent.messages.filter((m) => m.role === 'tool')) assert.ok(ids.has(m.tool_call_id), 'tool result has its call');
  assert.ok(sent.max_tokens >= 256 && sent.max_tokens <= 16384);
});

test('a single turn too big for the window gets a clear error', async () => {
  const r = await call({ ...BASE, messages: [{ role: 'user', content: 'z'.repeat(400000) }] });
  assert.equal(r.status, 400);
  assert.match(r.json().error.message, /prompt is too long/);
});

test('sends keep-alive pings while a slow local model starts', async () => {
  localMode = 'slow';
  const r = await call({ ...BASE, stream: true });
  const ev = events(r.text);
  assert.equal(ev[0].event, 'message_start');
  assert.ok(ev.filter((e) => e.event === 'ping').length >= 2);
  assert.equal(ev.at(-1).event, 'message_stop');
});

test('retries without images when the local model rejects them', async () => {
  localMode = 'imagereject';
  const r = await call({
    ...BASE,
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }, { type: 'text', text: 'what is this' }] }],
  });
  assert.equal(r.status, 200);
  assert.match(JSON.stringify(localReqs.at(-1).messages), /image omitted/);
});

test('shows Claude\'s own limit message when the local server is down', async () => {
  await setMode('auto');
  await setMode('reset');
  cloudMode = '429';
  servers[1].close();
  await new Promise((r) => setTimeout(r, 100));
  const r = await call(BASE);
  assert.equal(r.status, 429);
  assert.match(r.json().error.message, /Usage limit reached/);
});
