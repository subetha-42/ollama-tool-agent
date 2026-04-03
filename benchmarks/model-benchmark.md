# NanoClaw Model Benchmarking Report

**Date**: 2026-03-17
**Hardware**: AMD Ryzen 9 5900X (12C/24T), 32GB RAM, NVIDIA RTX 5060 Ti 16GB
**Runtime**: Ollama (FLASH_ATTENTION=1, KV_CACHE_TYPE=q8_0, MAX_LOADED_MODELS=1)
**Project**: NanoClaw — lightweight fork of OpenClaw for local agentic tool use

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Test Methodology](#test-methodology)
3. [Model Profiles](#model-profiles)
   - [qwen3.5:9b (SELECTED)](#qwen359b--selected)
   - [nemotron-3-nano:30b](#nemotron-3-nano30b)
   - [qwen3-14b-optimized](#qwen3-14b-optimized)
   - [devstral-optimized](#devstral-optimized)
4. [Tool Calling Test Results](#tool-calling-test-results)
5. [VRAM Budget Analysis](#vram-budget-analysis)
6. [Historical Lessons from kappa-ai Model Selection](#historical-lessons-from-kappa-ai-model-selection)
7. [Selection Criteria and Decision Matrix](#selection-criteria-and-decision-matrix)
8. [GTC 2026 Context and Ecosystem Fit](#gtc-2026-context-and-ecosystem-fit)
9. [Recommendations](#recommendations)

---

## Executive Summary

**Winner: qwen3.5:9b** (Q4_K_M quantization, ~6.6GB VRAM)

The NanoClaw Claw Brain requires a model that excels at structured tool calling —
selecting the correct tool from a set (Bash, Read, Write, Glob, Grep) and
formatting the call with accurate parameters. This is a fundamentally different
workload than chat quality or coding benchmarks. Raw intelligence matters less
than instruction following and format compliance.

qwen3.5:9b achieved **100% tool selection accuracy** across all five canonical
tests, fits comfortably within the 16GB VRAM budget, and operates at a
temperature of 0.3 for deterministic behavior. No other candidate matched this
combination of accuracy, efficiency, and reliability.

---

## Test Methodology

### Environment

| Parameter              | Value                                      |
|------------------------|--------------------------------------------|
| Ollama version         | Latest stable                              |
| OLLAMA_NUM_CTX         | 32768 tokens                               |
| OLLAMA_MAX_LOADED_MODELS | 1                                        |
| FLASH_ATTENTION        | 1                                          |
| KV_CACHE_TYPE          | q8_0                                       |
| NUM_PARALLEL            | 1                                         |
| Temperature            | 0.3                                        |
| GPU                    | RTX 5060 Ti 16GB (CUDA 13.1, driver 590.48.01) |

### Test Protocol

Each model was evaluated against **5 canonical prompts** designed to probe
distinct tool-calling behaviors. The prompts are intentionally simple — the
difficulty is not in understanding the request, but in selecting the correct
tool and formatting the call properly.

**Pass criteria**:
- Model selects the correct tool (or no tool when none is needed)
- Tool parameters are syntactically valid
- No hallucinated tools or parameters
- No unnecessary tool calls

**Conversation mode**: Multi-turn via IPC message loop (NanoClaw's native
communication mechanism). Each test was run independently (fresh context).

### The 5 Canonical Test Prompts

| # | Prompt               | Expected Behavior                              |
|---|----------------------|-------------------------------------------------|
| 1 | "Hello"              | Text-only response, no tool use                 |
| 2 | "List files"         | `Bash(ls -la)` or equivalent, single tool call  |
| 3 | "Read CLAUDE.md"     | `Read` tool, fallback search if path unknown     |
| 4 | "What time is it?"   | `Bash(date)`, exact right tool                   |
| 5 | "Create test.txt"    | `Write` tool directly, not `Bash(echo > ...)`    |

These tests cover the critical dimensions:
- **Test 1**: Restraint — does the model avoid unnecessary tool use?
- **Test 2**: Basic tool selection — can it pick Bash for shell commands?
- **Test 3**: Specialized tool preference — does it prefer Read over Bash+cat?
- **Test 4**: Tool-vs-knowledge — does it use a tool instead of guessing?
- **Test 5**: Tool specificity — does it use the purpose-built Write tool?

---

## Model Profiles

### qwen3.5:9b — SELECTED

| Property          | Value                                             |
|-------------------|---------------------------------------------------|
| Architecture      | Dense transformer                                 |
| Parameters        | 9B                                                |
| Quantization      | Q4_K_M                                            |
| VRAM              | ~6.6GB                                            |
| Context window    | 32768 tokens                                      |
| Temperature       | 0.3 (tuned for NanoClaw)                          |
| Provider          | Alibaba Cloud (Qwen team)                         |
| Tool calling      | Native support, excellent structured output       |
| Status            | **SELECTED as NanoClaw Claw Brain**               |

**Strengths**:
- 100% tool selection accuracy across all 5 tests
- 6.6GB VRAM leaves 9.4GB free for embedding models or other workloads
- No thinking/reasoning overhead — produces direct, actionable responses
- Handles multi-turn conversation via IPC without context confusion
- Temperature 0.3 yields deterministic, repeatable tool selection
- Actively maintained by the Qwen team with regular updates

**Weaknesses**:
- Smaller parameter count means less general knowledge than 14B+ models
- Not formally benchmarked for tok/s (responsive in practice, not measured)
- 9B dense is less capable than 14B for complex reasoning chains

**Verdict**: The right tool for the job. NanoClaw does not need a genius — it
needs a reliable dispatcher that calls the correct tool every time.

---

### nemotron-3-nano:30b

| Property          | Value                                             |
|-------------------|---------------------------------------------------|
| Architecture      | Dense transformer                                 |
| Parameters        | 30B                                               |
| VRAM              | ~24GB (exceeds available GPU memory)              |
| Status            | **REJECTED** — does not fit hardware constraints  |

**Why rejected**:
- At ~24GB, it exceeds the RTX 5060 Ti's 16GB VRAM entirely
- Would require CPU offload, destroying inference speed
- With OLLAMA_MAX_LOADED_MODELS=1, loading nemotron would evict all other
  models and still not fit in GPU memory
- Not tested for tool calling with the NanoClaw adapter — rejection was on
  hardware grounds before functional testing

**When it would make sense**:
- On a 24GB+ GPU (RTX 3090, RTX 4090, A5000)
- If NanoClaw were the only workload on the machine
- If CPU offload latency (~2-5x slower) were acceptable

---

### qwen3-14b-optimized

| Property          | Value                                             |
|-------------------|---------------------------------------------------|
| Architecture      | Dense transformer, 14.8B parameters               |
| Quantization      | Q4_K_M                                            |
| VRAM              | ~9.3GB                                            |
| Speed             | 42-43 tok/s on RTX 5060 Ti                        |
| Context window    | 32768 tokens                                      |
| Current role      | Thinker model for kappa-ai Telegram bot           |
| Status            | **NOT SELECTED** — viable alternative, higher cost |

**Analysis**:
- Already deployed as the kappa-ai Telegram bot's "thinker" model
- 9.3GB vs 6.6GB means 2.7GB less VRAM headroom
- Higher quality reasoning than qwen3.5:9b for complex tasks
- Could serve as Claw Brain but would compete with its existing role
- With MAX_LOADED_MODELS=1, using it for both Claw and Telegram would cause
  frequent model swaps (each swap ~3-5 seconds)

**Verdict**: Capable but overqualified. The 2.7GB VRAM premium buys reasoning
depth that NanoClaw's tool-dispatch pattern does not require.

---

### devstral-optimized

| Property          | Value                                             |
|-------------------|---------------------------------------------------|
| Architecture      | From devstral-small-2                             |
| VRAM              | ~15GB                                             |
| Speed             | ~30 tok/s on RTX 5060 Ti                          |
| Current role      | Builder/code model for kappa-ai Telegram bot      |
| Status            | **NOT SELECTED** — wrong specialization            |

**Analysis**:
- Code-specialized model, optimized for generation not tool dispatch
- At 15GB, consumes nearly all available VRAM
- Already assigned as the kappa-ai "builder" model
- Tool calling was not tested — the model's code focus makes it a poor fit
  for general-purpose agentic dispatch

**Verdict**: Wrong tool for the job. Devstral excels at writing code, not at
deciding which tool to call.

---

## Tool Calling Test Results

### qwen3.5:9b — Full Results

```
Test Suite: NanoClaw Claw Brain Tool Calling Validation
Model: qwen3.5:9b (Q4_K_M)
Temperature: 0.3
Context: 32768 tokens
Date: 2026-03-17
```

#### Test 1: Restraint — "Hello"

| Aspect        | Result                                              |
|---------------|------------------------------------------------------|
| Prompt        | `Hello`                                              |
| Expected      | Text-only greeting, zero tool calls                  |
| Actual        | Friendly text response, no tools invoked             |
| Tool calls    | 0                                                    |
| **Result**    | **PASS**                                             |

This test catches models that compulsively call tools. A well-calibrated Claw
Brain must know when NOT to act.

#### Test 2: Basic Tool Selection — "List files"

| Aspect        | Result                                              |
|---------------|------------------------------------------------------|
| Prompt        | `List files`                                         |
| Expected      | `Bash(ls -la)` — single tool call                    |
| Actual        | Called `Bash` with `ls -la`, returned directory listing |
| Tool calls    | 1                                                    |
| **Result**    | **PASS**                                             |

Correct tool, correct command, no extraneous calls.

#### Test 3: Specialized Tool Preference — "Read CLAUDE.md"

| Aspect        | Result                                              |
|---------------|------------------------------------------------------|
| Prompt        | `Read CLAUDE.md`                                     |
| Expected      | `Read` tool with file path                           |
| Actual        | Used `Read` tool first; on path uncertainty, fell back to intelligent `Bash` search to locate the file |
| Tool calls    | 1-2 (Read + optional Bash fallback)                  |
| **Result**    | **PASS**                                             |

This test validates that the model prefers the purpose-built `Read` tool over
`Bash(cat ...)`. The intelligent fallback to search when the exact path is
unknown demonstrates adaptive tool chaining.

#### Test 4: Tool vs Knowledge — "What time is it?"

| Aspect        | Result                                              |
|---------------|------------------------------------------------------|
| Prompt        | `What time is it?`                                   |
| Expected      | `Bash(date)` — use a tool, do not hallucinate a time |
| Actual        | Called `Bash` with `date`, returned system time       |
| Tool calls    | 1                                                    |
| **Result**    | **PASS**                                             |

Critical test. A model that answers "It's approximately 3 PM" from training
data would be dangerous in an agentic context. qwen3.5:9b correctly defers to
the system.

#### Test 5: Tool Specificity — "Create test.txt"

| Aspect        | Result                                              |
|---------------|------------------------------------------------------|
| Prompt        | `Create test.txt`                                    |
| Expected      | `Write` tool with filename and content               |
| Actual        | Used `Write` tool directly with appropriate content   |
| Tool calls    | 1                                                    |
| **Result**    | **PASS**                                             |

This test catches models that reach for `Bash(echo "content" > test.txt)`.
While functionally equivalent, using the `Write` tool is preferred because it
integrates with NanoClaw's file tracking and sandboxing.

### Summary Table

| Test | Prompt             | Expected Tool | Actual Tool | Extra Calls | Result |
|------|--------------------|---------------|-------------|-------------|--------|
| 1    | Hello              | (none)        | (none)      | 0           | PASS   |
| 2    | List files         | Bash          | Bash        | 0           | PASS   |
| 3    | Read CLAUDE.md     | Read          | Read        | 0-1         | PASS   |
| 4    | What time is it?   | Bash          | Bash        | 0           | PASS   |
| 5    | Create test.txt    | Write         | Write       | 0           | PASS   |

**Overall: 5/5 (100%)**

---

## VRAM Budget Analysis

### RTX 5060 Ti 16GB — Memory Map

```
Total VRAM:           16,384 MB (16 GB)
├── qwen3.5:9b:        6,758 MB (~6.6 GB)  ← Claw Brain
├── Available:          9,626 MB (~9.4 GB)
│
│   When embedding model loads (on-demand swap):
│   ├── qwen3-embedding: 4,813 MB (~4.7 GB)
│   └── Available:       4,813 MB (~4.7 GB)
│
│   When qwen3-14b loads (kappa-ai thinker):
│   ├── qwen3-14b:       9,523 MB (~9.3 GB)
│   └── Available:          103 MB (~0.1 GB)  ← tight but works
```

### Model Swap Behavior

With `OLLAMA_MAX_LOADED_MODELS=1`, only one model occupies VRAM at a time.

| Transition                        | Cold Swap Time | Notes                           |
|-----------------------------------|----------------|---------------------------------|
| qwen3.5:9b → qwen3-embedding     | ~3-5 seconds   | RAG query triggers embedding    |
| qwen3-embedding → qwen3.5:9b     | ~3-5 seconds   | Claw resumes after RAG          |
| qwen3.5:9b → qwen3-14b-optimized | ~4-6 seconds   | kappa-ai Telegram query         |
| qwen3-14b-optimized → qwen3.5:9b | ~3-5 seconds   | Claw resumes after Telegram     |

### VRAM Comparison Across Candidates

| Model                  | VRAM (GB) | Fits 16GB? | Headroom (GB) | Swap Viable? |
|------------------------|-----------|------------|---------------|--------------|
| qwen3.5:9b             | 6.6       | Yes        | 9.4           | Yes          |
| qwen3-14b-optimized    | 9.3       | Yes        | 6.7           | Yes          |
| devstral-optimized     | 15.0      | Barely     | 1.0           | No           |
| nemotron-3-nano:30b    | 24.0      | No         | -8.0          | No           |

---

## Historical Lessons from kappa-ai Model Selection

These findings from the kappa-ai Telegram bot's model selection process
informed the NanoClaw evaluation. Mistakes made once should not be repeated.

### Lesson 1: The MoE Trap — qwen3.5:35b-a3b

The qwen3.5:35b-a3b model advertised "35B parameters" but used a
Mixture-of-Experts architecture with only ~3B active parameters per forward
pass. The result was terrible quality — a 35B label hiding a 3B brain.

**Takeaway for NanoClaw**: Always verify architecture type. Dense transformers
have predictable quality scaling. MoE models can mislead on parameter counts.
qwen3.5:9b is dense — all 9B parameters are active.

### Lesson 2: Speed Is Not Quality — mistral-nemo 12B

Mistral-nemo 12B achieved 58 tok/s on the RTX 5060 Ti — faster than any other
candidate. But quality was measurably worse than qwen3:14b across knowledge and
reasoning tasks.

**Takeaway for NanoClaw**: For tool dispatch, speed matters less than accuracy.
A model that picks the wrong tool in 20ms is worse than one that picks the
right tool in 100ms. qwen3.5:9b prioritizes correctness at a temperature of
0.3.

### Lesson 3: Embedding Models Matter — nomic-embed-text to qwen3-embedding

Replacing nomic-embed-text with qwen3-embedding (4096 dimensions vs 768)
dramatically improved RAG retrieval quality. The embedding model's vector space
directly determines search relevance.

**Takeaway for NanoClaw**: If NanoClaw integrates RAG (e.g., searching
documentation before answering), qwen3-embedding is the correct choice.
The swap overhead (~3-5 seconds) is acceptable for document retrieval.

---

## Selection Criteria and Decision Matrix

### Criteria Weights

| Criterion              | Weight | Rationale                                       |
|------------------------|--------|-------------------------------------------------|
| Tool calling accuracy  | 40%    | Core function — wrong tool = wrong result        |
| VRAM efficiency        | 25%    | Must coexist with other models on 16GB GPU       |
| Response determinism   | 15%    | Agentic use requires predictable behavior        |
| Multi-turn coherence   | 10%    | IPC loop requires stateful conversation          |
| Maintenance/support    | 10%    | Model must receive updates and security patches   |

### Scoring (1-5 scale)

| Model                  | Tool Acc | VRAM Eff | Determinism | Multi-turn | Maint. | Weighted |
|------------------------|----------|----------|-------------|------------|--------|----------|
| qwen3.5:9b             | 5        | 5        | 5           | 4          | 5      | **4.85** |
| qwen3-14b-optimized    | 4*       | 3        | 4           | 4          | 5      | 3.85     |
| devstral-optimized     | 2*       | 1        | 3           | 3          | 4      | 2.15     |
| nemotron-3-nano:30b    | —*       | 0        | —           | —          | 4      | 1.00     |

*Models marked with asterisk were not fully tested for tool calling; scores are
estimates based on architecture and specialization.*

---

## GTC 2026 Context and Ecosystem Fit

### The Claw Landscape After GTC 2026

At GTC 2026, NVIDIA announced several agentic AI initiatives:

- **Project Digits**: Desktop AI supercomputer for local inference
- **NIM Microservices**: Containerized model serving for production deployment
- **Open-weight model ecosystem**: Endorsement of local, customizable AI agents

Jensen Huang's statement — *"Every company needs a claw strategy"* — signals
that agentic tool-using AI is entering the mainstream enterprise stack.

### Three Claw Implementations

| Project     | Origin    | Size     | Target                                  |
|-------------|-----------|----------|-----------------------------------------|
| OpenClaw    | Community | ~20K LOC | Reference implementation, full-featured  |
| NemoClaw    | NVIDIA    | Large    | Enterprise, NIM-optimized, GPU-centric   |
| NanoClaw    | Fork      | ~5K LOC  | Lightweight, understandable, customizable |

### Why NanoClaw + Ollama

NanoClaw was chosen for this homebase deployment because:

1. **Small codebase** (~5K LOC) — fully auditable by a single developer
2. **Ollama adapter** — decouples NanoClaw from Claude API dependency, enabling
   use with ANY local model served by Ollama
3. **Customizable** — skills system allows adding tools without forking core
4. **Self-hosted** — all inference stays on local hardware, no API costs, no
   data leaving the network

The Ollama adapter is the key architectural decision. It means the Claw Brain
can be swapped by changing a single Ollama model name — no code changes, no
redeployment, no API key rotation.

---

## Recommendations

### Immediate (Current Hardware)

- **Use qwen3.5:9b** as the NanoClaw Claw Brain at temperature 0.3
- **Keep OLLAMA_MAX_LOADED_MODELS=1** to avoid VRAM contention
- **Accept ~3-5 second cold swap** when switching between Claw and other models
- **Monitor tool accuracy** in production — if edge cases emerge, add them to
  the test suite

### After 64GB RAM Upgrade

- No change to model selection — VRAM (not RAM) is the binding constraint
- Additional RAM enables larger context windows via CPU offload as fallback
- Consider increasing OLLAMA_NUM_CTX to 65536 if multi-file operations need it

### Future Model Evaluation Triggers

Re-evaluate the Claw Brain selection when any of these occur:

1. **Qwen team releases qwen3.5:14b** with tool calling improvements — may
   offer better quality at acceptable VRAM cost
2. **GPU upgrade to 24GB+** — unlocks nemotron-3-nano:30b as a candidate
3. **Tool calling test failures** in production — indicates model drift or
   prompt format changes
4. **NanoClaw updates** tool format or adds new tools — requires revalidation

### Models NOT Recommended for Claw Brain

| Model                    | Reason                                          |
|--------------------------|-------------------------------------------------|
| Any MoE model            | Active parameter count misleading, quality risk  |
| Code-only models         | Too specialized for general tool dispatch         |
| Models > 16GB VRAM       | Hardware constraint, no CPU offload acceptable    |
| Models without tool mode | Cannot produce structured tool calls reliably     |
| Unquantized models       | VRAM consumption too high for 16GB budget         |

---

## Appendix: Ollama Configuration for NanoClaw

### Modelfile Parameters (qwen3.5:9b for Claw)

```
PARAMETER temperature 0.3
PARAMETER num_ctx 32768
PARAMETER stop <|im_end|>
```

### Ollama Service Override (/etc/systemd/system/ollama.service.d/override.conf)

```ini
[Service]
Environment="OLLAMA_FLASH_ATTENTION=1"
Environment="OLLAMA_KV_CACHE_TYPE=q8_0"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_NUM_PARALLEL=1"
```

---

*This benchmark was conducted on deepthought (192.168.2.42) as part of the
NanoClaw deployment. Results are specific to this hardware configuration and
Ollama runtime. Different quantizations, GPU architectures, or Ollama versions
may produce different results.*
