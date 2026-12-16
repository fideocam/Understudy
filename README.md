# understudy

**When you run out of Claude usage, Claude Code keeps working on your local model, then switches back when your limit resets.**

```
Claude Code ──► understudy (localhost:8787) ──► Claude            (normal)
                       │
                       └── usage limit / 429 ──► your local model   (Ollama, LM Studio, llama.cpp, vLLM)
                                                 until the limit resets, then back to Claude
```

An understudy steps in when the lead can't go on. Your sessions keep moving instead of stopping at "usage limit reached".

- **Automatic switching.** Requests go to Claude with your normal login. When Anthropic returns a usage or rate limit, understudy reads the reset time and sends requests to your local model until then. While on local, it re-checks Claude every few minutes in case the limit lifts early.
- **Works with any local server.** It translates between Claude's API and the OpenAI-compatible API, including streaming, tool calls and images. It can also pass requests straight through to servers that speak Claude's API natively.
- **Built for Claude Code on local models.** It fits prompts to your model's context window, repairs broken tool calls, keeps slow models from timing out, and more (see [Common problems it handles](#common-problems-it-handles)).
- **No dependencies.** It runs as a single Node.js 18+ process, and requests to Claude only pass through it on your own machine.
- **Plugin included.** The Claude Code plugin adds a `/understudy` command and starts the proxy for you.

> understudy is an independent project. It is not affiliated with or endorsed by Anthropic.

## Install

1. Clone the repo somewhere permanent:
   ```
   git clone https://github.com/fideocam/Understudy ~/understudy
   ```
2. In Claude Code, add the plugin:
   ```
   /plugin marketplace add ~/understudy
   /plugin install understudy@understudy
   ```
3. Point Claude Code at the proxy. Choose **one** of these:
   - **Launcher (most reliable):** run `understudy` instead of `claude`. It starts the proxy, then runs Claude Code through it. Any arguments are passed on to `claude`.
     ```
     ln -s ~/understudy/plugins/understudy/bin/understudy ~/.local/bin/understudy
     ```
   - **Always on:** add this to `~/.claude/settings.json`:
     ```json
     { "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787" } }
     ```
     If you change the proxy's host or port, use those here. The plugin starts the proxy when a session starts. For the most reliable setup, run it as a [login service](#run-as-a-login-service-optional) too.
4. Configure your local model (next section).
5. Check it: in Claude Code, run `/understudy`.

### VS Code

The Claude Code extension for VS Code works the same way, because the proxy is just an address. If the extension ignores `ANTHROPIC_BASE_URL` in `~/.claude/settings.json`, try one of these:
- Launch VS Code from a terminal: `ANTHROPIC_BASE_URL=http://127.0.0.1:8787 code .`
- Set it as a system-wide environment variable.

Then run the proxy as a login service, so it's already up when VS Code starts.

## Configure your local model

Create `~/.config/understudy/config.json`. Start from `plugins/understudy/config.example.json`.

| Server | `api` | `baseUrl` |
|---|---|---|
| Ollama | `openai` | `http://127.0.0.1:11434/v1` |
| LM Studio | `openai` | `http://127.0.0.1:1234/v1` |
| llama.cpp `llama-server` | `openai` | `http://127.0.0.1:8080/v1` (start it with `--jinja` so tool calls work) |
| vLLM | `openai` | `http://127.0.0.1:8000/v1` (use `--enable-auto-tool-choice --tool-call-parser …`) |
| Any server with native `/v1/messages` | `anthropic` | its base URL |

Other settings:

| Setting | Default | What it does |
|---|---|---|
| `model` / `smallModel` | `qwen3-coder:30b` / same | Model used in place of Sonnet/Opus; optional separate model for Claude Code's Haiku background calls |
| `contextWindow` | `65536` | Your server's **real** context size. Requests are fitted to it, so nothing gets silently cut off |
| `overflow` | `trim` | When a request doesn't fit: `trim` drops the oldest turns (and adds a note); `error` returns "prompt is too long" |
| `maxTokens` | `16384` | Cap on output length (also limited to what's left of the context window) |
| `excludeTools` | `[]` | Tool names or globs to hide from the local model. `["mcp__*"]` hides all MCP tools |
| `stripAttribution` | `true` | Removes Claude Code's per-request header line so your server's prompt cache works |
| `parseTextToolCalls` | `true` | Turns `<tool_call>` text back into real tool calls |
| `vision` | `true` | `false` replaces images with a note. Even when `true`, a rejected image request is retried without images |
| `extraBody` | `null` | Extra fields added to every local request, e.g. `{"options": {"num_ctx": 65536}}` |
| `cooldownSeconds` | `900` | How long to stay on local when Anthropic doesn't send a reset time |
| `probeIntervalSeconds` | `300` | While on local, try Claude this often in case the limit lifted early. `0` turns it off |
| `keepaliveSeconds` | `10` | Ping interval while the local model loads or thinks, so Claude Code doesn't time out |
| `authToken` | `null` | If set, clients on other machines must send it (see below) |

## IPs and ports

There are two separate addresses you can set:

| What | Config file | Env var | Flag | Default |
|---|---|---|---|---|
| IP the proxy listens on | `host` | `UNDERSTUDY_HOST` | `--host` | `127.0.0.1` |
| Port the proxy listens on | `port` | `UNDERSTUDY_PORT` | `--port` | `8787` |
| Local model server IP/hostname | `local.host` | `UNDERSTUDY_LOCAL_HOST` | `--local-host` | from `baseUrl` |
| Local model server port | `local.port` | `UNDERSTUDY_LOCAL_PORT` | `--local-port` | from `baseUrl` |
| Full local server URL | `local.baseUrl` | `UNDERSTUDY_LOCAL_BASE_URL` | `--local-url` | `http://127.0.0.1:11434/v1` |

- **Precedence:** flags override environment variables, which override the config file, which overrides the defaults.
- **How `local.host` and `local.port` work:** they replace only the IP and the port inside `baseUrl` and keep the scheme and the `/v1` path. For example, a GPU box on your LAN running Ollama needs just `"local": { "host": "192.168.1.50" }`.
- **Full URL from a flag or env var:** a full URL passed with `--local-url` or `UNDERSTUDY_LOCAL_BASE_URL` replaces any host and port set in the config file.
- **Scripts and slash commands follow automatically.** `understudy`, the SessionStart hook and the slash commands all use whatever host and port you configure. Nothing else needs changing.
- **Listening on all interfaces:** `"host": "0.0.0.0"` makes the proxy listen on every interface, so other machines can use it. They point `ANTHROPIC_BASE_URL` at `http://<this-machine-ip>:<port>`. To require a password, set `"authToken": "something-long"`. Clients on other machines then add `"ANTHROPIC_CUSTOM_HEADERS": "x-understudy-token: something-long"` to their Claude Code `env`. Requests from the same machine don't need it.
- **Check the resolved settings:** run `node plugins/understudy/proxy/server.js --print-config`.
- **Per-run override:** for example, `UNDERSTUDY_PORT=9000 UNDERSTUDY_LOCAL_HOST=gpu-box understudy`.

The proxy also reads these environment variables: `UNDERSTUDY_MODE`, `UNDERSTUDY_UPSTREAM`, `UNDERSTUDY_LOCAL_MODEL`, `UNDERSTUDY_LOCAL_SMALL_MODEL`, `UNDERSTUDY_LOCAL_API`, `UNDERSTUDY_LOCAL_API_KEY`. Each has a matching `--flag`. `--config <path>` uses a different config file.

**Pick a model that can use tools and has a large context window.** Claude Code's system prompt and tool definitions alone take about 20k tokens. Use a coding model with tool calling, such as Qwen3-Coder, GLM, gpt-oss or Devstral, and give it at least 32k–64k of context. On Ollama, set `OLLAMA_CONTEXT_LENGTH=65536`, because the default context is too small and Ollama silently truncates prompts that don't fit.

## Commands and endpoints

- `/understudy`: shows whether requests are going to Claude or your local model, and when the limit resets.
- `/understudy local`: always use the local model, for example to save usage.
- `/understudy cloud`: never fall back.
- `/understudy auto`: the default. Claude first, local after a limit.
- `/understudy reset`: try Claude again right away.
- From any shell:
  - `curl localhost:8787/_understudy/status`
  - `curl -X POST 'localhost:8787/_understudy/mode?m=reset'`
- Log file: `~/.local/state/understudy/proxy.log`

## Run as a login service (optional)

**Linux (systemd user unit).** Save this as `~/.config/systemd/user/understudy.service`:
```ini
[Unit]
Description=understudy proxy
[Service]
ExecStart=/usr/bin/env node %h/understudy/plugins/understudy/proxy/server.js
Restart=on-failure
[Install]
WantedBy=default.target
```
Then run `systemctl --user enable --now understudy`.

**macOS.** Create a LaunchAgent plist that runs the same `node …/proxy/server.js` command with `RunAtLoad` and `KeepAlive` set to true.

## Common problems it handles

| Problem when running Claude Code on a local model | What understudy does |
|---|---|
| No fallback when a 429 or overload error arrives on a streamed request | Checks the status before streaming. Also catches errors *inside* a stream that arrive before any content, then switches to local |
| Local servers reject Claude's `thinking` setting ("model does not support thinking") | Removes thinking settings and thinking blocks before sending to the local model |
| Switching back to Claude fails with "Expected `thinking` … but found `tool_use`" | Rewrites the latest tool loop as plain text and retries once |
| Ollama silently cuts off long prompts, dropping the system prompt and tools | Fits each request to `contextWindow`, dropping the oldest turns first without splitting a tool call from its result |
| The model writes tool calls as text, or sends broken JSON arguments | Parses `<tool_call>` text (Hermes and Qwen3-Coder formats) and repairs arguments: code fences, trailing commas, missing brackets |
| Tool calls from several tools interleave and corrupt the stream | Collects tool calls and sends each one whole once it's complete |
| Hundreds of MCP tools overwhelm small models | `excludeTools` hides them from the local model only |
| Claude Code's attribution line makes local inference much slower | Removed by default, so the server's prompt cache keeps working |
| A slow CPU model makes Claude Code hang or time out | Starts the response and sends keep-alive pings while the model loads or thinks |
| The local server is down and you get a confusing error | Tries Claude again. If Claude is still limited, you see Claude's own "limit reached, resets at …" message |
| Stuck on local long after the limit lifted | Re-checks Claude every `probeIntervalSeconds` |
| An image breaks a text-only model | Retries automatically without the image |

## Notes and limits

- **Authentication.** Your Claude login or API key headers pass through to Anthropic unchanged. They are never sent to the local server.
- **Server-side tools.** Anthropic's server-side tools, such as web search, aren't available on the local model.
- **Token counts.** Counts are estimates while on local, so Claude Code's context meter will be approximate.
- **Failures after content starts.** If Claude's stream fails after it has started sending text, that reply ends with the error. The fallback applies from the next request.
- **Text streaming.** Text streams live, but tool calls appear at the end of each local response. That's what makes them reliable.

## Development

```
npm test        # end-to-end tests with a fake Claude API and a fake local model server
npm start       # run the proxy in the foreground
node plugins/understudy/proxy/server.js --print-config   # show the settings it resolved
```

The code has no dependencies. The proxy lives in `plugins/understudy/proxy/`:
- `server.js`: routing, fallback and the control endpoints.
- `translate.js`: translation between Claude's API and the OpenAI-compatible API.
- `prep.js`: request clean-up (context fitting, tool filtering and the thinking fixes).

## License

MIT
