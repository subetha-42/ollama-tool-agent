# NanoClaw Fork Architecture

Technical reference for the NanoClaw deployment on deepthought. Forked from
[qwibitai/nanoclaw](https://github.com/qwibitai/nanoclaw) (MIT license).
This document covers the complete message path from Telegram input through
container-isolated agent execution and back.

---

## Overview

NanoClaw is a single Node.js process orchestrator that connects messaging
channels to AI agents running inside Docker containers. Each agent gets an
isolated Linux sandbox with its own filesystem, IPC namespace, and tool set.

Key design properties:

- **Single process** — one `src/index.ts` orchestrator handles all state,
  message routing, and container lifecycle.
- **Channel plugins** — channels self-register at startup via barrel import
  (`src/channels/index.ts`). Currently only Telegram is active.
- **Container isolation** — every agent invocation runs inside a fresh Docker
  container (`nanoclaw-agent:latest`). Containers never see API keys directly.
- **Dual backend** — supports both Claude Agent SDK (cloud) and Ollama (local)
  as the LLM backend, selected by the `AGENT_BACKEND` environment variable.
- **Per-group concurrency** — a `GroupQueue` ensures one container per chat
  group at a time, with retry and backoff on failures.

### Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Main entrypoint, message loop, state management |
| `src/config.ts` | Constants, env parsing, trigger regex |
| `src/container-runner.ts` | Spawns Docker containers, parses output |
| `src/container-runtime.ts` | Docker abstraction (binary, gateway, cleanup) |
| `src/db.ts` | SQLite (better-sqlite3) storage |
| `src/group-queue.ts` | Per-group concurrency with retry/backoff |
| `src/ipc.ts` | IPC watcher (messages, tasks, group ops) |
| `src/credential-proxy.ts` | API key proxy on port 3001 |
| `src/channels/telegram.ts` | grammY long-poll channel |
| `container/agent-runner/src/index.ts` | Container entrypoint, query loop |
| `container/agent-runner/src/ollama-adapter.ts` | Ollama tool-calling agent (605 lines) |

---

## Message Flow

```
Telegram long-poll → onMessage → allowlist check → SQLite store →
poll loop (2s) → group by JID → trigger check → pipe to active container
OR spawn new one → stdin JSON → agent tool loop → OUTPUT_MARKER protocol →
host parses → Telegram reply → container stays alive (30min idle timeout)
```

### Message Formatting

Messages are formatted as XML before being sent to the agent:

```xml
<message sender="Kappa" time="14:32">Hello, can you check the logs?</message>
```

The `formatMessages()` function in `src/router.ts` handles this conversion,
using the configured timezone for timestamps.

### Trigger Pattern

Non-main groups require a trigger to activate the agent. The pattern is:

```
^@AssistantName\b   (case-insensitive)
```

Where `AssistantName` defaults to `"Andy"` (configurable via `ASSISTANT_NAME`
in `.env`). Main groups respond to all messages without a trigger.

---

## Ollama Adapter

**File:** `container/agent-runner/src/ollama-adapter.ts` (605 lines)

The Ollama adapter replaces the Claude Agent SDK's opaque `query()` with an
explicit tool-calling loop against Ollama's `/api/chat` endpoint. This is the
core of local LLM support.

### Agent Loop

```
1. Build messages array: [system prompt, user message]
2. POST to /api/chat with messages + tool definitions (stream: false)
3. If response has tool_calls:
   a. Execute each tool locally
   b. Append assistant message (with tool_calls) to history
   c. Append tool results (role: "tool", name: tool_name) to history
   d. Go to step 2
4. If response has no tool_calls → return final text content
5. If max iterations reached → return warning message
```

### OllamaAgent Constructor Options

| Option | Default | Description |
|--------|---------|-------------|
| `model` | (required) | Ollama model name |
| `baseUrl` | (required) | Ollama API URL |
| `cwd` | (required) | Working directory for tool execution |
| `maxIterations` | `10` | Max tool-calling rounds before forced stop |
| `toolTimeoutMs` | `30000` | Timeout per tool execution (30s) |
| `numCtx` | `32768` | Context window size passed to Ollama |
| `temperature` | `0.3` | Sampling temperature |
| `systemPrompt` | (auto) | Override default system prompt |
| `onToolCall` | - | Callback fired before each tool execution |
| `onToolResult` | - | Callback fired after each tool execution |
| `onLog` | - | Logging callback |

### Retry Logic

API calls to Ollama use 3-attempt retry with linear backoff (1s, 2s, 3s).
On all 3 failures, the agent throws with the last error message.

### System Prompt Assembly

Concatenates global `CLAUDE.md` (`/workspace/global/CLAUDE.md`, read-only) +
per-group `CLAUDE.md` (`/workspace/group/CLAUDE.md`), falling back to a
built-in default if neither exists.

---

## Tool System

The Ollama adapter exposes 8 built-in tools, matching the Claude Code tool
interface:

### File and Code Tools

| Tool | Description | Key Limits |
|------|-------------|------------|
| `Bash` | Execute shell commands | 1MB max buffer, configurable timeout |
| `Read` | Read file with line numbers | 100KB output cap |
| `Write` | Create or overwrite file | Creates parent directories |
| `Edit` | Find-and-replace in file | old_string must be unique |
| `Glob` | Find files by pattern | Uses `find`, max 200 results |
| `Grep` | Regex search in files | Uses `grep -rn`, 50KB output cap |

### IPC Tools

| Tool | Description | Mechanism |
|------|-------------|-----------|
| `send_message` | Send message to a chat group | Writes JSON to `/workspace/ipc/messages/` |
| `schedule_task` | Create a scheduled task | Writes JSON to `/workspace/ipc/tasks/` |

IPC tools write timestamped JSON files that the host's IPC watcher
(`src/ipc.ts`) picks up and processes. This is a one-way file-based protocol
from container to host.

All tools resolve relative paths against `/workspace/group`. Bash uses
`execSync`. Output truncated: 50KB (Bash/Grep), 100KB (Read).

---

## Container Lifecycle

### Image

- **Base:** `node:22-slim` (~740MB built)
- **Name:** `nanoclaw-agent:latest`
- **Installed globally:** `chromium`, `agent-browser`, `@anthropic-ai/claude-code`
- **Runtime user:** `node` (non-root, UID 1000)

### Entrypoint

The entrypoint `/app/entrypoint.sh` recompiles TypeScript from `/app/src/`
to `/tmp/dist/` on every start, then runs the compiled code. This allows
per-group agent customization: each group gets its own copy of the agent-runner
source at `data/sessions/{group}/agent-runner-src/`, mounted as `/app/src/`.

### Container Input (stdin JSON)

Fields: `prompt`, `sessionId`, `groupFolder`, `chatJid`, `isMain`,
`assistantName`. Example: `{"prompt":"<message sender=\"Kappa\" ...>","chatJid":"telegram:12345","isMain":true}`.
Containers are named `nanoclaw-{sanitized-group}-{timestamp}`.

### Volume Mounts

| Container Path | Host Path | Mode | Purpose |
|----------------|-----------|------|---------|
| `/workspace/group` | `groups/{folder}` | rw | Group working directory |
| `/workspace/global` | `groups/global` | ro | Shared memory (non-main only) |
| `/workspace/project` | project root | ro | Full project (main only) |
| `/workspace/project/.env` | `/dev/null` | ro | Shadow secrets file |
| `/workspace/ipc` | `data/ipc/{folder}` | rw | IPC namespace |
| `/home/node/.claude` | `data/sessions/{folder}/.claude` | rw | Claude sessions |
| `/app/src` | `data/sessions/{folder}/agent-runner-src` | rw | Customizable agent code |
| `/workspace/extra/*` | (configurable) | varies | Additional mounts |

Additional mounts are validated against an external allowlist at
`~/.config/nanoclaw/mount-allowlist.json`, which containers cannot modify.

### Timeout and Cleanup

- **Hard timeout:** max of `CONTAINER_TIMEOUT` (default 30min) and
  `IDLE_TIMEOUT + 30s`, whichever is larger. Resets on each streamed output.
- **Idle timeout:** 30min (default) after last agent output, host writes
  `_close` sentinel to trigger graceful shutdown.
- **Orphan cleanup:** on startup, all containers matching `nanoclaw-*` are
  stopped.
- **Max concurrent:** 5 containers (configurable via `MAX_CONCURRENT_CONTAINERS`).

---

## IPC Protocol

Communication between container and host uses two mechanisms:

### Stdout Output Protocol

Agent results are wrapped in sentinel markers:

```
---NANOCLAW_OUTPUT_START---
{"status":"success","result":"Done.","newSessionId":"abc123"}
---NANOCLAW_OUTPUT_END---
```

Multiple marker pairs can be emitted per container run (streaming mode).
The host parses these as they arrive on stdout, calling `onOutput` for each.

### File-Based IPC (Container to Host)

Containers write JSON files to mounted IPC directories:

- `/workspace/ipc/messages/{timestamp}.json` — outbound messages
- `/workspace/ipc/tasks/{timestamp}.json` — task creation requests

The host's IPC watcher (`src/ipc.ts`) polls these directories every 1000ms.

### File-Based IPC (Host to Container)

Follow-up messages from users are written as JSON files to:

- `/workspace/ipc/input/{timestamp}.json` — format: `{"type":"message","text":"..."}`

The container polls this directory every 500ms via `drainIpcInput()`.

### Close Sentinel

The file `/workspace/ipc/input/_close` signals the container to shut down
gracefully. The container checks for this file during its IPC polling loop.

---

## Backend Selection

The `AGENT_BACKEND` environment variable controls which LLM backend is used:

| Value | Backend | Description |
|-------|---------|-------------|
| `claude` (default) | Claude Agent SDK | Cloud API via Anthropic, full SDK features |
| `ollama` | OllamaAgent | Local Ollama instance, manual tool loop |

### Environment Variables (Ollama)

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_BACKEND` | `claude` | Set to `ollama` for local mode |
| `OLLAMA_MODEL` | `qwen3.5:9b` | Model name on Ollama |
| `OLLAMA_URL` | `http://172.17.0.1:11434` | Ollama API (Docker bridge IP) |
| `OLLAMA_MAX_ITERATIONS` | `10` | Max tool-call rounds |
| `OLLAMA_NUM_CTX` | `32768` | Context window tokens |
| `OLLAMA_TEMPERATURE` | `0.3` | Sampling temperature |

### Fallback Behavior

If `AGENT_BACKEND=claude` but the Claude Agent SDK fails to import (e.g., not
installed), the container falls back to Ollama with a stderr warning.

### Claude-Only Features (Not Available in Ollama Mode)

Session persistence, agent teams/subagents, MCP server integration,
pre-compact hooks (conversation archiving), WebSearch/WebFetch/Task tools,
and the permission system. Ollama runs all tools unconditionally.

---

## Security Model

### Container Isolation

- Containers run as `node` user (non-root, UID 1000)
- Only explicitly mounted directories are accessible
- The host's `.env` file is shadowed with `/dev/null` to prevent secret leakage
- Agent-runner source is copied per-group so modifications cannot affect other
  groups or the host

### Credential Proxy

API keys never enter containers. The host runs a credential proxy on port 3001
(bound to docker0 bridge IP on Linux). Containers get
`ANTHROPIC_BASE_URL=http://host.docker.internal:3001` and send requests with
a placeholder key. The proxy replaces it with real credentials before
forwarding. Supports both API key and OAuth mode (auto-detected).

### Mount Security

- Additional mounts require entries in `~/.config/nanoclaw/mount-allowlist.json`
- This file lives outside the project root, so containers cannot modify it
- The `validateAdditionalMounts()` function in `src/mount-security.ts` enforces
  the allowlist

### Sender Allowlist

Per-group filtering via `~/.config/nanoclaw/sender-allowlist.json`. Two modes:
filter (only allowed senders trigger agent) and drop (discard before storage).

### IPC Namespace Isolation

Each group gets its own IPC directory (`data/ipc/{folder}/`), preventing
cross-group privilege escalation.

---

## Configuration

### Core Config (`src/config.ts`)

| Constant | Value | Description |
|----------|-------|-------------|
| `ASSISTANT_NAME` | `"Andy"` (env override) | Bot display name, trigger word |
| `POLL_INTERVAL` | `2000` ms | Message polling frequency |
| `SCHEDULER_POLL_INTERVAL` | `60000` ms | Task scheduler check frequency |
| `IPC_POLL_INTERVAL` | `1000` ms | Host IPC directory polling |
| `CONTAINER_IMAGE` | `nanoclaw-agent:latest` | Docker image name |
| `CONTAINER_TIMEOUT` | `1800000` ms (30min) | Hard container timeout |
| `CONTAINER_MAX_OUTPUT_SIZE` | `10485760` (10MB) | Max stdout/stderr buffer |
| `CREDENTIAL_PROXY_PORT` | `3001` | Credential proxy listen port |
| `IDLE_TIMEOUT` | `1800000` ms (30min) | Container idle before close |
| `MAX_CONCURRENT_CONTAINERS` | `5` | Concurrent container limit |

### Container Internal Constants

| Constant | Value | Location |
|----------|-------|----------|
| `IPC_POLL_MS` | `500` ms | `container/agent-runner/src/index.ts` |
| `IPC_DIR` | `/workspace/ipc` | `ollama-adapter.ts` |
| `OUTPUT_START_MARKER` | `---NANOCLAW_OUTPUT_START---` | Both host and container |
| `OUTPUT_END_MARKER` | `---NANOCLAW_OUTPUT_END---` | Both host and container |

### GroupQueue Retry

| Constant | Value | Description |
|----------|-------|-------------|
| `MAX_RETRIES` | `5` | Max retry attempts per group |
| `BASE_RETRY_MS` | `5000` ms | Base retry delay (multiplied by attempt) |

---

## Database

SQLite via `better-sqlite3`, stored in `store/`. Tables: chats, messages,
sessions, router_state, tasks, task_run_log.

---

## Telegram Channel

**File:** `src/channels/telegram.ts` -- uses grammY (long-polling, no webhooks).
JID format: `telegram:{chatId}`. Bot: `@nanoclaw_dt_bot`. Requires
`TELEGRAM_BOT_TOKEN` in `.env`. Supports typing indicators and both private
and group chats.

Channels self-register via barrel import in `src/channels/index.ts`. Only
Telegram is active; discord, gmail, slack, whatsapp are available but
commented out. A channel factory returns `null` when credentials are missing.

---

## Troubleshooting

| Symptom | Diagnosis | Fix |
|---------|-----------|-----|
| Container won't start | Docker not running or image missing | `docker info`, then `~/nanoclaw/container/build.sh` |
| Ollama unreachable from container | Ollama binds 127.0.0.1 only | Set `OLLAMA_HOST=0.0.0.0` in Ollama systemd override |
| Agent stops mid-task | Hit 10-iteration limit | Increase `OLLAMA_MAX_ITERATIONS` in `.env` |
| Container timeout | Slow model load or OOM | Check VRAM usage, adjust `CONTAINER_TIMEOUT` |
| Orphaned containers | Crash without cleanup | `docker ps --filter name=nanoclaw- --format '{{.Names}}' \| xargs -r docker stop` |
| Messages not delivered | Stale IPC files | Check `~/nanoclaw/data/ipc/*/messages/`, restart NanoClaw |

Verify Ollama connectivity from inside a container:
```bash
docker run --rm --add-host=host.docker.internal:host-gateway \
  curlimages/curl curl -s http://host.docker.internal:11434/api/tags
```

---

## Deployment on deepthought

Ollama backend with devstral-optimized / qwen3-14b-optimized on RTX 5060 Ti
16GB. Ollama URL: `http://172.17.0.1:11434` (Docker bridge). Service: systemd
user unit (`nanoclaw`). Bot: `@nanoclaw_dt_bot`. Runs fully local -- no cloud
API dependency.
