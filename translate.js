'use strict';
// Translation between the Anthropic Messages API and the OpenAI Chat Completions API.
// Used when the local server only speaks OpenAI format (most of them do).

const crypto = require('crypto');

function rid(prefix) {
  return prefix + crypto.randomBytes(12).toString('hex');
}

// Anthropic requires tool_use ids to match ^[a-zA-Z0-9_-]+$
function cleanId(id) {
  const s = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return s || rid('toolu_local_');
}

function blocksToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);
  return content
    .map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'image') return '[image]';
      if (b.type === 'document' && b.source && b.source.type === 'text') return b.source.data;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function imagePart(block) {
  const src = block.source || {};
  if (src.type === 'base64') {
    return { type: 'image_url', image_url: { url: `data:${src.media_type};base64,${src.data}` } };
  }
  if (src.type === 'url') return { type: 'image_url', image_url: { url: src.url } };
  return null;
}

function anthropicToOpenAI(body, model, opts = {}) {
  const messages = [];

  if (body.system) {
    const sys = typeof body.system === 'string' ? body.system : blocksToText(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const m of body.messages || []) {
    if (typeof m.content === 'string') {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];

    if (m.role === 'assistant') {
      let text = '';
      const toolCalls = [];
      for (const b of blocks) {
        if (b.type === 'text') text += b.text;
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: cleanId(b.id),
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
          });
        }
        // thinking / redacted_thinking / server tool blocks are dropped
      }
      const msg = { role: 'assistant', content: toolCalls.length ? text || null : text };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // user message: tool results must come first, as separate "tool" messages
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        let text = blocksToText(b.content);
        if (b.is_error) text = `[tool error]\n${text}`;
        messages.push({ role: 'tool', tool_call_id: cleanId(b.tool_use_id), content: text || '(no output)' });
        if (Array.isArray(b.content) && !opts.noImages) {
          for (const c of b.content) {
            if (c.type === 'image') {
              const p = imagePart(c);
              if (p) parts.push(p);
            }
          }
        }
      } else if (b.type === 'text') {
        if (b.text) parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        const p = opts.noImages ? { type: 'text', text: '[image omitted: the local model cannot read images]' } : imagePart(b);
        if (p) parts.push(p);
      } else if (b.type === 'document') {
        const t = blocksToText([b]);
        parts.push({ type: 'text', text: t || '[document omitted: not supported by local model]' });
      }
    }
    if (parts.length) {
      const allText = parts.every((p) => p.type === 'text');
      messages.push({
        role: 'user',
        content: allText ? parts.map((p) => p.text).join('\n\n') : parts,
      });
    }
  }

  const out = { model, messages, stream: !!body.stream };
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stop_sequences && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (body.stream) out.stream_options = { include_usage: true };

  const tools = (body.tools || []).filter((t) => t.input_schema); // skip Anthropic server tools
  if (tools.length) {
    out.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.input_schema },
    }));
    const tc = body.tool_choice;
    if (tc) {
      if (tc.type === 'auto') out.tool_choice = 'auto';
      else if (tc.type === 'any') out.tool_choice = 'required';
      else if (tc.type === 'none') out.tool_choice = 'none';
      else if (tc.type === 'tool') out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }
  if (opts.extraBody) Object.assign(out, opts.extraBody);
  return out;
}

function mapStop(finish, hadTools) {
  if (hadTools) return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  return 'end_turn';
}

// ---------- tool argument repair ----------
// Local models often produce almost-valid JSON: code fences, trailing commas,
// missing closing braces. Fix what we can; otherwise hand Claude Code something
// it will reject with a clear validation error the model can recover from.
function repairJson(s) {
  if (s == null || s === '') return {};
  if (typeof s === 'object') return s;
  let t = String(s).trim();
  const tryParse = (x) => {
    try {
      const v = JSON.parse(x);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  let v = tryParse(t);
  if (v) return v;
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  t = t.replace(/,\s*([}\]])/g, '$1');
  v = tryParse(t);
  if (v) return v;
  // close unbalanced braces/brackets/strings
  let inStr = false;
  let esc = false;
  const stack = [];
  for (const ch of t) {
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') inStr = !inStr;
    else if (!inStr && (ch === '{' || ch === '[')) stack.push(ch === '{' ? '}' : ']');
    else if (!inStr && (ch === '}' || ch === ']')) stack.pop();
  }
  let fixed = t + (inStr ? '"' : '') + stack.reverse().join('');
  v = tryParse(fixed.replace(/,\s*([}\]])/g, '$1'));
  if (v) return v;
  return { _invalid_json_arguments: String(s) };
}

// ---------- tool calls written as text ----------
// Many local setups return tool calls inside the text instead of a structured
// tool_calls field. Recognise the two common formats:
//   <tool_call>{"name": "Bash", "arguments": {"command": "ls"}}</tool_call>       (Hermes / Qwen2.5)
//   <tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>  (Qwen3-Coder)
const TC_OPEN = '<tool_call>';
const TC_CLOSE = '</tool_call>';

function parseToolCallBody(inner) {
  const s = inner.trim();
  const fn = s.match(/<function=([^>\s]+)>([\s\S]*?)(?:<\/function>|$)/);
  if (fn) {
    const input = {};
    const re = /<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/g;
    let m;
    while ((m = re.exec(fn[2]))) {
      let val = m[2].replace(/^\n/, '').replace(/\n$/, '');
      try {
        const j = JSON.parse(val);
        if (typeof j !== 'string') val = j;
      } catch {}
      input[m[1]] = val;
    }
    return { name: fn[1], input };
  }
  const obj = repairJson(s);
  if (obj && obj.name) {
    let args = obj.arguments != null ? obj.arguments : obj.parameters != null ? obj.parameters : obj.input;
    if (typeof args === 'string') args = repairJson(args);
    return { name: obj.name, input: args || {} };
  }
  return null;
}

function extractTextToolCalls(text) {
  const calls = [];
  let out = '';
  let rest = text;
  for (;;) {
    const i = rest.indexOf(TC_OPEN);
    if (i < 0) { out += rest; break; }
    out += rest.slice(0, i);
    const after = rest.slice(i + TC_OPEN.length);
    const j = after.indexOf(TC_CLOSE);
    const inner = j < 0 ? after : after.slice(0, j);
    const call = parseToolCallBody(inner);
    if (call) calls.push(call);
    else out += TC_OPEN + inner + (j < 0 ? '' : TC_CLOSE);
    if (j < 0) break;
    rest = after.slice(j + TC_CLOSE.length);
  }
  return { text: out.trim() ? out : '', calls };
}

function openAIToAnthropic(resp, model, opts = {}) {
  const choice = (resp.choices && resp.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  let text = msg.content || '';
  let calls = (msg.tool_calls || []).map((tc) => ({
    id: cleanId(tc.id),
    name: tc.function && tc.function.name,
    input: repairJson(tc.function && tc.function.arguments),
  }));
  if (!calls.length && opts.parseTextToolCalls && text.includes(TC_OPEN)) {
    const r = extractTextToolCalls(text);
    text = r.text;
    calls = r.calls.map((c) => ({ id: rid('toolu_local_'), name: c.name, input: c.input }));
  }
  if (text) content.push({ type: 'text', text });
  for (const c of calls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
  const usage = resp.usage || {};
  return {
    id: rid('msg_local_'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: mapStop(choice.finish_reason, calls.length > 0),
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
  };
}

// Turns an OpenAI SSE stream into Anthropic SSE events, written to `res`.
// Text streams live. Tool calls are collected, repaired and sent whole at the
// end, so a model's malformed or interleaved argument chunks can't break the stream.
class StreamTranslator {
  constructor(res, model, opts = {}) {
    this.res = res;
    this.model = model;
    this.opts = opts;
    this.inputTokens = opts.inputTokens || 0;
    this.outputTokens = 0;
    this.index = -1;
    this.textOpen = false;
    this.tools = new Map(); // openai index -> {id, name, args}
    this.textCalls = []; // tool calls parsed out of text
    this.finish = null;
    this.buf = '';
    this.pending = ''; // text held back while looking for <tool_call>
    this.inToolCall = false;
    this.done = false;
    this.gotData = false;
    this.send('message_start', {
      type: 'message_start',
      message: {
        id: rid('msg_local_'),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: this.inputTokens, output_tokens: 0 },
      },
    });
    // keep the connection alive while the local model loads or thinks
    const every = (opts.keepaliveSeconds || 10) * 1000;
    this.pinger = setInterval(() => this.send('ping', { type: 'ping' }), every);
  }

  send(event, data) {
    if (this.res.writableEnded) return;
    this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  emitText(t) {
    if (!t) return;
    if (!this.textOpen) {
      this.index++;
      this.textOpen = true;
      this.send('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'text', text: '' } });
    }
    this.send('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'text_delta', text: t } });
  }

  closeText() {
    if (this.textOpen) {
      this.send('content_block_stop', { type: 'content_block_stop', index: this.index });
      this.textOpen = false;
    }
  }

  onText(t) {
    if (!this.opts.parseTextToolCalls) return this.emitText(t);
    this.pending += t;
    for (;;) {
      if (this.inToolCall) {
        const j = this.pending.indexOf(TC_CLOSE);
        if (j < 0) return;
        const call = parseToolCallBody(this.pending.slice(0, j));
        if (call) this.textCalls.push(call);
        else this.emitText(TC_OPEN + this.pending.slice(0, j + TC_CLOSE.length));
        this.pending = this.pending.slice(j + TC_CLOSE.length);
        this.inToolCall = false;
        continue;
      }
      const i = this.pending.indexOf(TC_OPEN);
      if (i >= 0) {
        this.emitText(this.pending.slice(0, i));
        this.pending = this.pending.slice(i + TC_OPEN.length);
        this.inToolCall = true;
        continue;
      }
      // hold back a possible partial "<tool_call" at the end
      let keep = 0;
      for (let k = Math.min(TC_OPEN.length - 1, this.pending.length); k > 0; k--) {
        if (TC_OPEN.startsWith(this.pending.slice(-k))) { keep = k; break; }
      }
      this.emitText(this.pending.slice(0, this.pending.length - keep));
      this.pending = this.pending.slice(this.pending.length - keep);
      return;
    }
  }

  feed(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        this.end();
        return;
      }
      try {
        this.handle(JSON.parse(data));
      } catch {
        /* ignore malformed line */
      }
    }
  }

  handle(obj) {
    if (obj.error) {
      this.error(obj.error.message || JSON.stringify(obj.error));
      return;
    }
    if (obj.usage) {
      if (obj.usage.prompt_tokens) this.inputTokens = obj.usage.prompt_tokens;
      if (obj.usage.completion_tokens) this.outputTokens = obj.usage.completion_tokens;
    }
    const choice = obj.choices && obj.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (delta.content) {
      this.gotData = true;
      this.onText(delta.content);
    }
    for (const tc of delta.tool_calls || []) {
      this.gotData = true;
      const key = tc.index != null ? tc.index : this.tools.size;
      let t = this.tools.get(key);
      if (!t) {
        t = { id: tc.id, name: '', args: '' };
        this.tools.set(key, t);
      }
      if (tc.id && !t.id) t.id = tc.id;
      if (tc.function && tc.function.name) t.name += tc.function.name;
      const a = tc.function && tc.function.arguments;
      if (a) t.args += typeof a === 'string' ? a : JSON.stringify(a);
    }
    if (choice.finish_reason) this.finish = choice.finish_reason;
  }

  error(message) {
    if (this.done) return;
    this.done = true;
    clearInterval(this.pinger);
    this.closeText();
    this.send('error', { type: 'error', error: { type: 'api_error', message: `Local model error: ${message}` } });
    this.res.end();
  }

  end() {
    if (this.done) return;
    this.done = true;
    clearInterval(this.pinger);
    // flush held-back text / unterminated text tool call
    if (this.pending) {
      if (this.inToolCall) {
        const call = parseToolCallBody(this.pending);
        if (call) this.textCalls.push(call);
        else this.emitText(TC_OPEN + this.pending);
      } else this.emitText(this.pending);
      this.pending = '';
    }
    this.closeText();
    const calls = [
      ...[...this.tools.values()].map((t) => ({ id: cleanId(t.id), name: t.name, input: repairJson(t.args) })),
      ...this.textCalls.map((c) => ({ id: rid('toolu_local_'), name: c.name, input: c.input })),
    ].filter((c) => c.name);
    for (const c of calls) {
      this.index++;
      this.send('content_block_start', {
        type: 'content_block_start',
        index: this.index,
        content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} },
      });
      this.send('content_block_delta', {
        type: 'content_block_delta',
        index: this.index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) },
      });
      this.send('content_block_stop', { type: 'content_block_stop', index: this.index });
    }
    this.send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: mapStop(this.finish, calls.length > 0), stop_sequence: null },
      usage: { input_tokens: this.inputTokens, output_tokens: this.outputTokens },
    });
    this.send('message_stop', { type: 'message_stop' });
    this.res.end();
  }
}

module.exports = { anthropicToOpenAI, openAIToAnthropic, StreamTranslator, cleanId, repairJson, extractTextToolCalls };
