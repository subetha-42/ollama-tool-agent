# Ollama Tool Agent

**A working local AI agent with reliable tool calling via Ollama. No cloud APIs required.**

Built March 17, 2026 — two weeks before the Claude Code leak drama. This is original work, not a derivative of leaked code.

## The Problem

Every open-source AI agent framework (OpenClaw, Claw Code, etc.) has the same issue with local models: **Ollama's streaming breaks tool calls**. Agents can chat but can't act — no file operations, no shell commands, no real work.

This adapter solves that.

## What It Does

Replaces the Claude Agent SDK's opaque `query()` with an explicit tool-calling loop against Ollama's `/api/chat` endpoint:

1. Send messages + tool definitions to Ollama (`stream: false`)
2. If response contains `tool_calls`, execute each tool locally
3. Append tool results to message history
4. Repeat until model responds with plain text
5. Return the final answer

**Result: 100% tool selection accuracy** across all test scenarios with `qwen3.5:9b` at temperature 0.3.

## Tools Included

| Tool | Description |
|------|-------------|
| `Bash` | Execute shell commands (1MB buffer, configurable timeout) |
| `Read` | Read file with line numbers (100KB cap) |
| `Write` | Create or overwrite file (creates parent dirs) |
| `Edit` | Find-and-replace in file (old_string must be unique) |
| `Glob` | Find files by pattern (max 200 results) |
| `Grep` | Regex search in files (50KB output cap) |

Plus IPC tools for multi-agent messaging and task scheduling.

## Benchmark Results

Tested on AMD Ryzen 9 5900X, NVIDIA RTX 5060 Ti 16GB, Ollama with `qwen3.5:9b` (Q4_K_M, 6.6GB VRAM):

| Test | Prompt | Expected Tool | Result |
|------|--------|---------------|--------|
| Restraint | "Hello" | (none) | PASS |
| Basic selection | "List files" | Bash | PASS |
| Specialized tool | "Read CLAUDE.md" | Read | PASS |
| Tool vs knowledge | "What time is it?" | Bash(date) | PASS |
| Tool specificity | "Create test.txt" | Write | PASS |

**5/5 (100%)** — Full benchmark details in [benchmarks/model-benchmark.md](benchmarks/model-benchmark.md)

## Key Design Decisions

- **`stream: false`** — Ollama's streaming drops `tool_calls` delta chunks. Non-streaming mode returns complete tool call objects reliably.
- **Temperature 0.3** — Low temperature for deterministic tool dispatch. The agent needs to be a reliable dispatcher, not a creative writer.
- **Explicit loop** — No magic. The tool-calling loop is visible, debuggable, and modifiable. You can see exactly what the agent is doing at each step.
- **3-retry with linear backoff** — Ollama calls retry 3 times (1s, 2s, 3s) before failing.
- **Max iterations** — Configurable limit (default 10) prevents infinite tool-calling loops.

## Quick Start

### Prerequisites

- [Ollama](https://ollama.ai) installed and running
- A tool-calling capable model: `ollama pull qwen3.5:9b`
- Node.js 18+

### Install

```bash
git clone https://github.com/subetha-42/ollama-tool-agent.git
cd ollama-tool-agent
npm install
```

### Usage

The adapter can be used standalone or integrated into any agent framework:

```typescript
import { OllamaAgent } from './src/ollama-adapter';

const agent = new OllamaAgent({
  model: 'qwen3.5:9b',
  baseUrl: 'http://127.0.0.1:11434',
  cwd: process.cwd(),
  maxIterations: 10,
  toolTimeoutMs: 30000,
  numCtx: 32768,
  temperature: 0.3,
});

const result = await agent.query('List all TypeScript files in the project');
console.log(result);
```

### Configuration

| Option | Default | Description |
|--------|---------|-------------|
| `model` | (required) | Ollama model name |
| `baseUrl` | (required) | Ollama API URL |
| `cwd` | (required) | Working directory for tool execution |
| `maxIterations` | `10` | Max tool-calling rounds |
| `toolTimeoutMs` | `30000` | Timeout per tool execution |
| `numCtx` | `32768` | Context window tokens |
| `temperature` | `0.3` | Sampling temperature |
| `systemPrompt` | (auto) | Override default system prompt |
| `onToolCall` | - | Callback before each tool execution |
| `onToolResult` | - | Callback after each tool execution |

## Recommended Models

| Model | VRAM | Tool Accuracy | Notes |
|-------|------|---------------|-------|
| **qwen3.5:9b** | 6.6GB | 100% | Best balance of accuracy and efficiency |
| qwen3-14b | 9.3GB | ~95%* | Overkill for dispatch, better for reasoning |
| devstral-24b | 15GB | Not tested | Code-focused, wrong specialization for dispatch |

*Estimated, not fully benchmarked for tool calling.

## Architecture

```
User Prompt
    │
    ▼
┌──────────────┐
│ OllamaAgent  │
│  .query()    │
└──────┬───────┘
       │
       ▼
┌──────────────┐     ┌─────────────┐
│ Ollama API   │◄───►│ Local Model  │
│ /api/chat    │     │ (qwen3.5:9b) │
└──────┬───────┘     └─────────────┘
       │
       │ tool_calls?
       │
   ┌───┴────┐
   │Yes     │No
   ▼        ▼
┌──────┐  Return
│Execute│  text
│ tool  │
└──┬───┘
   │
   │ Append result
   │ to messages
   │
   └──► Loop back to Ollama
```

Full architecture: [docs/architecture.md](docs/architecture.md)

## Origin

This adapter was built for [NanoClaw](https://github.com/qwibitai/nanoclaw) (MIT license), a lightweight AI agent framework. The original NanoClaw used the Claude Agent SDK for tool execution. This adapter replaces that dependency entirely, enabling fully local operation with zero cloud API costs.

Built by [Sub-Etha](https://subetha.nl) — sovereign AI solutions for European businesses.

## Contributing

PRs welcome. The adapter is framework-agnostic by design — if you're integrating it into Claw Code, OpenClaw, or your own agent framework, we'd love to see it.

Key areas for contribution:
- Porting to Rust (for Claw Code integration)
- Additional tool implementations
- Support for more Ollama models
- Streaming mode fix (when Ollama fixes tool_calls in streaming)

## License

MIT — see [LICENSE](LICENSE). Based on NanoClaw by Gavriel Cohen (MIT).
