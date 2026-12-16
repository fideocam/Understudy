'use strict';
// Request clean-up applied before a request goes to the local model, plus the
// fix applied before a conversation goes back to Anthropic.

const CHARS_PER_TOKEN = 3.5; // conservative for code; overestimates slightly on purpose

function estimateTokens(x) {
  if (x == null) return 0;
  return Math.ceil((typeof x === 'string' ? x.length : JSON.stringify(x).length) / CHARS_PER_TOKEN);
}

// Claude Code puts an "x-anthropic-billing-header: ..." line in the system prompt
// that changes on every request. Local servers then can't reuse their prompt
// cache, which makes every turn reprocess the whole prompt (much slower).
const ATTRIBUTION_RE = /^x-anthropic-billing-header:.*$\n?/gim;

function stripAttribution(body) {
  if (typeof body.system === 'string') {
    body.system = body.system.replace(ATTRIBUTION_RE, '');
  } else if (Array.isArray(body.system)) {
    body.system = body.system
      .map((b) => (b.type === 'text' ? { ...b, text: b.text.replace(ATTRIBUTION_RE, '') } : b))
      .filter((b) => b.type !== 'text' || b.text.trim());
  }
}

// Local servers reject or misread Anthropic-only fields ("model does not support thinking").
function stripAnthropicOnly(body) {
  delete body.thinking;
  delete body.context_management;
  delete body.output_config;
  delete body.container;
  delete body.mcp_servers;
  for (const m of body.messages || []) {
    if (Array.isArray(m.content)) {
      m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
      if (!m.content.length) m.content = [{ type: 'text', text: '(no content)' }];
    }
  }
  if (Array.isArray(body.tools)) body.tools = body.tools.filter((t) => t.input_schema);
}

function globToRe(p) {
  return new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
}

// Claude Code sends every tool (built-ins plus all MCP tools) on every request.
// Hundreds of tool definitions swamp small local models and eat their context.
function filterTools(body, exclude) {
  if (!exclude || !exclude.length || !Array.isArray(body.tools)) return 0;
  const res = exclude.map(globToRe);
  const before = body.tools.length;
  body.tools = body.tools.filter((t) => !res.some((r) => r.test(t.name || '')));
  if (body.tool_choice && body.tool_choice.type === 'tool' && !body.tools.some((t) => t.name === body.tool_choice.name)) {
    delete body.tool_choice;
  }
  return before - body.tools.length;
}

function hasImages(body) {
  return JSON.stringify(body.messages || []).includes('"type":"image"');
}

function isToolResultOnly(m) {
  return m.role === 'user' && Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b.type === 'tool_result');
}

function hasToolResult(m) {
  return m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result');
}

// Make the request fit the local model's context window instead of letting the
// server silently cut off the start of the prompt (which drops the system prompt
// and tool definitions). Oldest turns are dropped first; tool calls and their
// results are kept together.
function fitContext(body, { contextWindow, maxTokens, overflow }) {
  const info = { trimmed: 0, inputTokens: 0 };
  if (!contextWindow) {
    if (maxTokens && body.max_tokens) body.max_tokens = Math.min(body.max_tokens, maxTokens);
    info.inputTokens = estimateTokens(body);
    return info;
  }
  let wantOut = Math.min(body.max_tokens || 4096, maxTokens || Infinity);
  const reserve = Math.min(wantOut, Math.floor(contextWindow / 4));
  const budget = contextWindow - reserve;
  const fixed = estimateTokens(body.system) + estimateTokens(body.tools) + 50;
  const msgs = body.messages || [];
  const sizes = msgs.map(estimateTokens);
  let total = fixed + sizes.reduce((a, b) => a + b, 0);

  if (total > budget) {
    if (overflow === 'error') {
      info.error = `prompt is too long: ${total} tokens > ${budget} maximum (local model context window ${contextWindow})`;
      return info;
    }
    // keep the newest messages that fit, starting at a user turn with no tool results
    let start = msgs.length - 1;
    let used = fixed + sizes[start];
    while (start > 0 && used + sizes[start - 1] <= budget) {
      start--;
      used += sizes[start];
    }
    while (start < msgs.length - 1 && (msgs[start].role !== 'user' || hasToolResult(msgs[start]))) {
      used -= sizes[start];
      start++;
    }
    if (msgs[start].role !== 'user' || hasToolResult(msgs[start]) || used > budget) {
      info.error = `prompt is too long: the latest turn alone (~${used} tokens) exceeds the local model's ${budget}-token budget (context window ${contextWindow}). Use /compact or /clear, or raise local.contextWindow if your server allows more.`;
      return info;
    }
    info.trimmed = start;
    const first = { ...msgs[start] };
    const note = `[Note: ${start} earlier messages were left out to fit the local model's context window.]`;
    first.content =
      typeof first.content === 'string'
        ? `${note}\n\n${first.content}`
        : [{ type: 'text', text: note }, ...first.content];
    body.messages = [first, ...msgs.slice(start + 1)];
    total = used;
  }
  info.inputTokens = total;
  body.max_tokens = Math.max(256, Math.min(wantOut, contextWindow - total));
  return info;
}

// Turns made by the local model have no Claude "thinking" blocks. If Anthropic
// then sees a tool loop with thinking enabled, it rejects the request
// ("Expected `thinking` or `redacted_thinking`, but found `tool_use`").
// Fix: rewrite the trailing tool loop as plain text so no signature is needed.
function closeToolLoopForThinking(body) {
  const msgs = (body.messages || []).map((m) => ({ ...m }));
  let L = msgs.length - 1;
  while (L >= 0 && !(msgs[L].role === 'user' && !hasToolResult(msgs[L]))) L--;
  const names = {};
  let changed = false;
  for (let i = Math.max(L + 1, 0); i < msgs.length; i++) {
    const m = msgs[i];
    if (!Array.isArray(m.content)) continue;
    const parts = [];
    for (const b of m.content) {
      if (b.type === 'thinking' || b.type === 'redacted_thinking') { changed = true; continue; }
      if (b.type === 'tool_use') {
        names[b.id] = b.name;
        parts.push(`[Called tool ${b.name} with input: ${JSON.stringify(b.input || {})}]`);
        changed = true;
      } else if (b.type === 'tool_result') {
        const t = typeof b.content === 'string' ? b.content : (b.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
        parts.push(`[Result of ${names[b.tool_use_id] || 'tool'}${b.is_error ? ' (error)' : ''}]:\n${t}`);
        changed = true;
      } else if (b.type === 'text') {
        if (b.text) parts.push(b.text);
      } else {
        parts.push(`[${b.type} omitted]`);
      }
    }
    m.content = [{ type: 'text', text: parts.join('\n\n') || '(no content)' }];
  }
  // merge any consecutive same-role messages created above
  const merged = [];
  for (const m of msgs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const a = typeof prev.content === 'string' ? [{ type: 'text', text: prev.content }] : prev.content;
      const b = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      prev.content = [...a, ...b];
    } else merged.push(m);
  }
  if (merged.length && merged[merged.length - 1].role === 'assistant') {
    merged.push({ role: 'user', content: 'Continue.' });
  }
  return changed ? { ...body, messages: merged } : null;
}

module.exports = {
  estimateTokens,
  stripAttribution,
  stripAnthropicOnly,
  filterTools,
  hasImages,
  fitContext,
  closeToolLoopForThinking,
  isToolResultOnly,
};
