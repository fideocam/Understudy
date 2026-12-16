---
description: Show whether Claude Code is using Claude or your local model, or switch modes (auto, local, cloud, reset)
argument-hint: "[auto | local | cloud | reset]"
allowed-tools: Bash(curl:*), Bash(cat:*)
---
The understudy proxy's address is in `~/.local/state/understudy/url` (default `http://127.0.0.1:8787`).

Arguments: "$ARGUMENTS"

If there are no arguments, run `curl -s "$(cat ~/.local/state/understudy/url 2>/dev/null || echo http://127.0.0.1:8787)/_understudy/status"` and report in 1–3 short lines: whether requests are going to Claude (cloud) or the local model, the local server and model, and if Claude is blocked, when it resets (in my local time) and why.

If the argument is one of auto, local, cloud or reset, run `curl -s -X POST "$(cat ~/.local/state/understudy/url 2>/dev/null || echo http://127.0.0.1:8787)/_understudy/mode?m=$ARGUMENTS"` and confirm the new mode in one line. The modes are:
- auto: Claude normally, the local model after a usage or rate limit until it resets (default)
- local: always use the local model
- cloud: never fall back
- reset: forget the current limit and try Claude again now

For any other argument, list the modes above. If curl fails, say the proxy isn't running and suggest launching with `understudy` or restarting the session.
