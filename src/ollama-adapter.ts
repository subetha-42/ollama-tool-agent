/**
 * Ollama Adapter for NanoClaw
 *
 * Replaces the Claude Agent SDK's query() with a manual tool-calling loop
 * against Ollama's /api/chat endpoint. Implements tool executors for
 * Bash, Read, Write, Edit, Glob, Grep + NanoClaw MCP tools via IPC.
 *
 * Design: The Claude SDK is a black box — prompt in, tool calls auto-executed,
 * final text out. This adapter makes that loop explicit:
 *   1. Send messages + tool definitions to Ollama
 *   2. If response contains tool_calls, execute each tool
 *   3. Append tool results to messages
 *   4. Repeat until model responds with plain text (no tool_calls)
 */

import { execSync, ExecSyncOptions } from 'child_process';
import fs from 'fs';
import path from 'path';

// ─── Types ───────────────────────────────────────────────────────────────────

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_calls?: OllamaToolCall[];
}

interface OllamaToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  tools?: OllamaToolDef[];
  stream: false;
  options?: {
    num_ctx?: number;
    temperature?: number;
  };
}

interface OllamaChatResponse {
  message: OllamaMessage;
  done: boolean;
  done_reason?: string;
}

interface OllamaToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

interface ToolResult {
  success: boolean;
  output: string;
}

interface OllamaAgentOptions {
  model: string;
  baseUrl: string;
  systemPrompt?: string;
  cwd: string;
  maxIterations: number;
  toolTimeoutMs: number;
  numCtx?: number;
  temperature?: number;
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  onToolResult?: (name: string, result: ToolResult) => void;
  onLog?: (message: string) => void;
}

interface QueryResult {
  content: string;
  toolCallCount: number;
  iterations: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

// ─── Confidence Scoring ───────────────────────────────────────────────────────

const LOW_CONFIDENCE_PATTERNS = [
  /\bi(?:'m| am) not sure\b/i,
  /\bi don'?t know\b/i,
  /\bi'?m uncertain\b/i,
  /\bi cannot (?:confirm|verify)\b/i,
  /\bI couldn'?t find\b/i,
  /\bnot entirely clear\b/i,
  /\bthis may not be (?:accurate|correct)\b/i,
  /\btake this with a grain of salt\b/i,
  /\bmy knowledge .* limited\b/i,
  /\bbeyond my (?:knowledge|ability)\b/i,
];

interface ConfidenceContext {
  ragScores: number[];
  usedTools: boolean;
  usedRag: boolean;
}

const ESCALATION_LOG_PATH = path.join(
  process.env.ESCALATION_LOG_DIR || '/workspace/logs',
  'escalation-candidates.log',
);

function scoreConfidence(
  responseText: string,
  ctx: ConfidenceContext,
): 'HIGH' | 'MEDIUM' | 'LOW' {
  // LOW: hedging language detected
  for (const pattern of LOW_CONFIDENCE_PATTERNS) {
    if (pattern.test(responseText)) return 'LOW';
  }

  // If RAG was used, score by best result
  if (ctx.usedRag && ctx.ragScores.length > 0) {
    const bestScore = Math.max(...ctx.ragScores);
    if (bestScore < 0.5) return 'LOW';
    if (bestScore < 0.75) return 'MEDIUM';
    return 'HIGH';
  }

  // Tool execution results are HIGH confidence
  if (ctx.usedTools) return 'HIGH';

  // Plain model response without tools or RAG = MEDIUM
  return 'MEDIUM';
}

function logEscalationCandidate(
  query: string,
  response: string,
  ragScores: number[],
): void {
  try {
    const dir = path.dirname(ESCALATION_LOG_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const ts = new Date().toISOString();
    const bestRag = ragScores.length > 0 ? Math.max(...ragScores).toFixed(4) : 'none';
    const entry = `[${ts}] best_rag=${bestRag}\n  QUERY: ${query.slice(0, 300)}\n  RESPONSE: ${response.slice(0, 500)}\n\n`;
    fs.appendFileSync(ESCALATION_LOG_PATH, entry);
  } catch {
    // Non-critical — don't crash on log failure
  }
}

// ─── Confidence Stats (in-memory, resets on container restart) ─────────────

interface ConfidenceStats {
  total: number;
  high: number;
  medium: number;
  low: number;
  since: string;
}

const confidenceStats: ConfidenceStats = {
  total: 0,
  high: 0,
  medium: 0,
  low: 0,
  since: new Date().toISOString(),
};

function recordConfidence(level: 'HIGH' | 'MEDIUM' | 'LOW'): void {
  confidenceStats.total++;
  if (level === 'HIGH') confidenceStats.high++;
  else if (level === 'MEDIUM') confidenceStats.medium++;
  else confidenceStats.low++;
}

function formatConfidenceStats(): string {
  const s = confidenceStats;
  if (s.total === 0) return 'No queries recorded since last restart.';
  const pct = (n: number) => ((n / s.total) * 100).toFixed(1);
  return [
    `Confidence Stats (since ${s.since})`,
    `Total queries: ${s.total}`,
    `  HIGH:   ${s.high} (${pct(s.high)}%)`,
    `  MEDIUM: ${s.medium} (${pct(s.medium)}%)`,
    `  LOW:    ${s.low} (${pct(s.low)}%)`,
  ].join('\n');
}

// ─── Tool Definitions (Ollama format) ────────────────────────────────────────

const TOOL_DEFINITIONS: OllamaToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Execute a bash command and return its output. Use for system commands, git, npm, etc.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The bash command to execute' },
          timeout: { type: 'number', description: 'Timeout in milliseconds (default: 30000)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Read a file and return its contents with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file to read' },
          offset: { type: 'number', description: 'Line number to start reading from (1-based)' },
          limit: { type: 'number', description: 'Maximum number of lines to read' },
        },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Write',
      description: 'Write content to a file, creating it if it does not exist.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file to write' },
          content: { type: 'string', description: 'The content to write to the file' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Edit',
      description: 'Replace an exact string in a file with a new string. The old_string must be unique in the file.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file to edit' },
          old_string: { type: 'string', description: 'The exact text to find and replace' },
          new_string: { type: 'string', description: 'The replacement text' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Glob',
      description: 'Find files matching a glob pattern. Returns matching file paths.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern (e.g. "**/*.ts", "src/**/*.js")' },
          path: { type: 'string', description: 'Directory to search in (default: cwd)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Grep',
      description: 'Search file contents using a regex pattern. Returns matching lines with file paths and line numbers.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern to search for' },
          path: { type: 'string', description: 'File or directory to search in (default: cwd)' },
          glob: { type: 'string', description: 'Glob pattern to filter files (e.g. "*.ts")' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_message',
      description: 'Send a text message to a chat group via NanoClaw IPC.',
      parameters: {
        type: 'object',
        properties: {
          chat_jid: { type: 'string', description: 'Target chat JID (omit to reply in current group)' },
          text: { type: 'string', description: 'Message text to send' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'schedule_task',
      description: 'Create a scheduled task that runs a prompt on a schedule.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The prompt to execute when the task runs' },
          schedule_type: { type: 'string', description: 'Schedule type: "cron", "interval", or "once"' },
          schedule_value: { type: 'string', description: 'Schedule value (cron expression, ms interval, or ISO datetime)' },
          context_mode: { type: 'string', description: '"group" (with chat history) or "isolated" (fresh session)' },
        },
        required: ['prompt', 'schedule_type', 'schedule_value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description: 'Search the FortyTwo knowledge base for information about infrastructure, services, AI models, business strategy, clients, and technical documentation. Use this when the user asks about anything related to the system, FortyTwo, DeepThought, or technical topics.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
          collection: { type: 'string', description: 'Qdrant collection to search (default: "homebase"). Available: homebase, manuals, notion' },
        },
        required: ['query'],
      },
    },
  },
];

// ─── Tool Executors ──────────────────────────────────────────────────────────

function executeBash(
  args: Record<string, unknown>,
  cwd: string,
  timeoutMs: number,
): ToolResult {
  const command = args.command as string;
  const timeout = (args.timeout as number) || timeoutMs;

  if (!command) {
    return { success: false, output: 'Error: command is required' };
  }

  try {
    const opts: ExecSyncOptions = {
      cwd,
      timeout,
      maxBuffer: 1024 * 1024, // 1MB
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    const result = execSync(command, opts);
    return { success: true, output: (result || '').toString().slice(0, 50000) };
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; status?: number; message?: string };
    const stdout = execErr.stdout?.toString() || '';
    const stderr = execErr.stderr?.toString() || '';
    const code = execErr.status ?? 1;
    return {
      success: false,
      output: `Exit code ${code}\n${stdout}\n${stderr}`.trim().slice(0, 50000),
    };
  }
}

function executeRead(args: Record<string, unknown>, cwd: string): ToolResult {
  const filePath = args.file_path as string;
  if (!filePath) {
    return { success: false, output: 'Error: file_path is required' };
  }

  const resolved = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);

  try {
    const content = fs.readFileSync(resolved, 'utf-8');
    const lines = content.split('\n');
    const offset = Math.max(0, ((args.offset as number) || 1) - 1);
    const limit = (args.limit as number) || lines.length;
    const slice = lines.slice(offset, offset + limit);

    const numbered = slice
      .map((line, i) => `${(offset + i + 1).toString().padStart(6)}\t${line}`)
      .join('\n');
    return { success: true, output: numbered.slice(0, 100000) };
  } catch (err: unknown) {
    return { success: false, output: `Error reading file: ${(err as Error).message}` };
  }
}

function executeWrite(args: Record<string, unknown>, cwd: string): ToolResult {
  const filePath = args.file_path as string;
  const content = args.content as string;
  if (!filePath || content === undefined) {
    return { success: false, output: 'Error: file_path and content are required' };
  }

  const resolved = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);

  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content);
    return { success: true, output: `Wrote ${content.length} bytes to ${resolved}` };
  } catch (err: unknown) {
    return { success: false, output: `Error writing file: ${(err as Error).message}` };
  }
}

function executeEdit(args: Record<string, unknown>, cwd: string): ToolResult {
  const filePath = args.file_path as string;
  const oldString = args.old_string as string;
  const newString = args.new_string as string;

  if (!filePath || oldString === undefined || newString === undefined) {
    return { success: false, output: 'Error: file_path, old_string, and new_string are required' };
  }

  const resolved = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);

  try {
    const content = fs.readFileSync(resolved, 'utf-8');
    const occurrences = content.split(oldString).length - 1;

    if (occurrences === 0) {
      return { success: false, output: 'Error: old_string not found in file' };
    }
    if (occurrences > 1) {
      return { success: false, output: `Error: old_string found ${occurrences} times (must be unique)` };
    }

    const updated = content.replace(oldString, newString);
    fs.writeFileSync(resolved, updated);
    return { success: true, output: `Edited ${resolved}` };
  } catch (err: unknown) {
    return { success: false, output: `Error editing file: ${(err as Error).message}` };
  }
}

function executeGlob(args: Record<string, unknown>, cwd: string, timeoutMs: number): ToolResult {
  const pattern = args.pattern as string;
  if (!pattern) {
    return { success: false, output: 'Error: pattern is required' };
  }

  const searchPath = (args.path as string) || cwd;

  // Use find + shell glob expansion since 'glob' npm package isn't available
  // Convert common glob patterns to find expressions
  try {
    const cmd = `find ${JSON.stringify(searchPath)} -path ${JSON.stringify(searchPath + '/' + pattern)} -type f 2>/dev/null | head -200`;
    const result = execSync(cmd, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf-8',
    });
    const output = (result || '').toString().trim();
    if (!output) {
      return { success: true, output: 'No files matched' };
    }
    return { success: true, output };
  } catch (err: unknown) {
    return { success: false, output: `Error: ${(err as Error).message}` };
  }
}

function executeGrep(args: Record<string, unknown>, cwd: string, timeoutMs: number): ToolResult {
  const pattern = args.pattern as string;
  if (!pattern) {
    return { success: false, output: 'Error: pattern is required' };
  }

  const searchPath = (args.path as string) || cwd;
  const fileGlob = args.glob as string | undefined;

  // Use grep -rn (available in container) as fallback since rg may not be installed
  let cmd = `grep -rn --include='*' -E ${JSON.stringify(pattern)} ${JSON.stringify(searchPath)}`;
  if (fileGlob) {
    cmd = `grep -rn --include=${JSON.stringify(fileGlob)} -E ${JSON.stringify(pattern)} ${JSON.stringify(searchPath)}`;
  }

  try {
    const result = execSync(cmd, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true, output: (result || 'No matches').toString().slice(0, 50000) };
  } catch (err: unknown) {
    const execErr = err as { status?: number; stdout?: string };
    // grep exits 1 when no matches found — that's not an error
    if (execErr.status === 1) {
      return { success: true, output: 'No matches found' };
    }
    return { success: false, output: `Error: ${(err as Error).message}` };
  }
}

// ─── IPC Tool Executors (send_message, schedule_task) ────────────────────────

const IPC_DIR = '/workspace/ipc';

function executeIpcTool(
  name: string,
  args: Record<string, unknown>,
  chatJid: string,
): ToolResult {
  try {
    const timestamp = Date.now();

    if (name === 'send_message') {
      const targetJid = (args.chat_jid as string) || chatJid;
      const text = args.text as string;
      if (!text) return { success: false, output: 'Error: text is required' };

      const ipcFile = path.join(IPC_DIR, 'messages', `${timestamp}.json`);
      fs.writeFileSync(ipcFile, JSON.stringify({
        type: 'send_message',
        chat_jid: targetJid,
        text,
      }));
      return { success: true, output: `Message queued for ${targetJid}` };
    }

    if (name === 'schedule_task') {
      const ipcFile = path.join(IPC_DIR, 'tasks', `${timestamp}.json`);
      fs.writeFileSync(ipcFile, JSON.stringify({
        type: 'create_task',
        ...args,
      }));
      return { success: true, output: 'Task scheduled' };
    }

    return { success: false, output: `Unknown IPC tool: ${name}` };
  } catch (err: unknown) {
    return { success: false, output: `IPC error: ${(err as Error).message}` };
  }
}

// ─── RAG Search Executor ─────────────────────────────────────────────────────

const QDRANT_URL = process.env.QDRANT_URL || 'http://172.17.0.1:6333';
const EMBED_MODEL = process.env.EMBED_MODEL || 'qwen3-embedding';

interface SearchKnowledgeResult extends ToolResult {
  ragScores: number[];
}

async function executeSearchKnowledge(
  args: Record<string, unknown>,
  ollamaBaseUrl: string,
): Promise<SearchKnowledgeResult> {
  const query = args.query as string;
  const collection = (args.collection as string) || 'homebase';

  if (!query) {
    return { success: false, output: 'Error: query is required', ragScores: [] };
  }

  try {
    // Step 1: Embed the query via Ollama
    const embedResp = await fetch(`${ollamaBaseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: query }),
    });

    if (!embedResp.ok) {
      const errText = await embedResp.text();
      return { success: false, output: `Embedding error ${embedResp.status}: ${errText}`, ragScores: [] };
    }

    const embedData = await embedResp.json() as { embedding: number[] };
    const vector = embedData.embedding;

    if (!vector || vector.length === 0) {
      return { success: false, output: 'Error: empty embedding returned', ragScores: [] };
    }

    // Step 2: Search Qdrant
    const searchResp = await fetch(`${QDRANT_URL}/collections/${encodeURIComponent(collection)}/points/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vector,
        limit: 5,
        with_payload: true,
      }),
    });

    if (!searchResp.ok) {
      const errText = await searchResp.text();
      return { success: false, output: `Qdrant search error ${searchResp.status}: ${errText}`, ragScores: [] };
    }

    const searchData = await searchResp.json() as {
      result: Array<{ score: number; payload?: { text?: string; source?: string } }>;
    };

    if (!searchData.result || searchData.result.length === 0) {
      return { success: true, output: `No results found in collection "${collection}" for: ${query}`, ragScores: [0] };
    }

    // Step 3: Format results
    const formatted = searchData.result
      .map((hit, i) => {
        const source = hit.payload?.source || 'unknown';
        const text = hit.payload?.text || '';
        const score = hit.score.toFixed(4);
        return `--- Result ${i + 1} [score: ${score}, source: ${source}] ---\n${text}`;
      })
      .join('\n\n');

    const scores = searchData.result.map(hit => hit.score);

    return {
      success: true,
      output: `Found ${searchData.result.length} results in "${collection}" for "${query}":\n\n${formatted}`,
      ragScores: scores,
    };
  } catch (err: unknown) {
    return { success: false, output: `Search error: ${(err as Error).message}`, ragScores: [] };
  }
}

// ─── Ollama Agent ────────────────────────────────────────────────────────────

export class OllamaAgent {
  private model: string;
  private baseUrl: string;
  private systemPrompt: string;
  private cwd: string;
  private maxIterations: number;
  private toolTimeoutMs: number;
  private numCtx: number;
  private temperature: number;
  private chatJid: string = '';
  private onToolCall?: (name: string, args: Record<string, unknown>) => void;
  private onToolResult?: (name: string, result: ToolResult) => void;
  private log: (message: string) => void;

  constructor(options: OllamaAgentOptions) {
    this.model = options.model;
    this.baseUrl = options.baseUrl;
    this.systemPrompt = options.systemPrompt || this.defaultSystemPrompt();
    this.cwd = options.cwd;
    this.maxIterations = options.maxIterations;
    this.toolTimeoutMs = options.toolTimeoutMs;
    this.numCtx = options.numCtx || 32768;
    this.temperature = options.temperature ?? 0.3;
    this.onToolCall = options.onToolCall;
    this.onToolResult = options.onToolResult;
    this.log = options.onLog || (() => {});
  }

  setChatJid(jid: string): void {
    this.chatJid = jid;
  }

  private defaultSystemPrompt(): string {
    return `You are a helpful AI assistant running inside a sandboxed container. You have access to tools for reading, writing, and editing files, running bash commands, searching code, searching the knowledge base, and sending messages.

When given a task:
1. Think about what needs to be done
2. Use the available tools to accomplish it
3. Respond with a clear summary of what you did

IMPORTANT — tool discipline:
- Use at most 3-4 tool calls before responding with a summary. Do NOT keep exploring endlessly.
- For status checks or system overviews: run 1-2 commands that cover the essentials, then summarize. Do not check every service individually.
- For knowledge questions: use search_knowledge first, then respond based on the results.
- When you have enough information to answer, STOP calling tools and reply with text.
- Prefer combined commands (e.g. one bash command with && or ;) over many separate tool calls.

Always use absolute paths when working with files. Your working directory is ${this.cwd}.
Be concise in your responses. Focus on getting the task done.`;
  }

  /**
   * The core agent loop:
   *   1. Send messages + tools to Ollama /api/chat
   *   2. If response has tool_calls → execute each → append results → repeat
   *   3. If response has no tool_calls → return final text
   */
  async query(prompt: string, additionalSystemContext?: string): Promise<QueryResult> {
    // Handle /confidence command
    if (prompt.trim().toLowerCase() === '/confidence') {
      return {
        content: formatConfidenceStats(),
        toolCallCount: 0,
        iterations: 0,
        confidence: 'HIGH',
      };
    }

    const messages: OllamaMessage[] = [];
    let totalToolCalls = 0;
    const confCtx: ConfidenceContext = { ragScores: [], usedTools: false, usedRag: false };

    // System prompt
    let fullSystem = this.systemPrompt;
    if (additionalSystemContext) {
      fullSystem += '\n\n' + additionalSystemContext;
    }
    messages.push({ role: 'system', content: fullSystem });

    // User message
    messages.push({ role: 'user', content: prompt });

    for (let iteration = 0; iteration < this.maxIterations; iteration++) {
      // Soft nudge: at 70% of max iterations, tell the model to wrap up
      const nudgeAt = Math.floor(this.maxIterations * 0.7);
      if (iteration === nudgeAt && totalToolCalls > 0) {
        this.log(`[iteration ${iteration + 1}] Injecting wrap-up nudge`);
        messages.push({
          role: 'system',
          content: 'You have used many tool calls. Stop calling tools now and respond to the user with a summary of what you found so far.',
        });
      }

      this.log(`[iteration ${iteration + 1}/${this.maxIterations}] Calling Ollama (${messages.length} messages)...`);

      const response = await this.chat(messages);

      // No tool calls → we're done
      if (!response.message.tool_calls || response.message.tool_calls.length === 0) {
        this.log(`[iteration ${iteration + 1}] Model responded with text (no tool calls)`);
        const content = response.message.content || '';
        const confidence = scoreConfidence(content, confCtx);
        recordConfidence(confidence);

        if (confidence === 'LOW') {
          logEscalationCandidate(prompt, content, confCtx.ragScores);
          this.log(`[confidence] LOW — logged to escalation candidates`);
        }

        return {
          content: `[${confidence}] ${content}`,
          toolCallCount: totalToolCalls,
          iterations: iteration + 1,
          confidence,
        };
      }

      // Append the assistant's message (with tool_calls) to history
      messages.push(response.message);

      // Execute each tool call
      for (const toolCall of response.message.tool_calls) {
        const { name, arguments: toolArgs } = toolCall.function;
        totalToolCalls++;

        this.log(`[tool #${totalToolCalls}] ${name}(${JSON.stringify(toolArgs).slice(0, 200)})`);
        this.onToolCall?.(name, toolArgs);

        const result = await this.executeTool(name, toolArgs);

        // Track confidence context
        if (name === 'search_knowledge' && 'ragScores' in result) {
          confCtx.usedRag = true;
          confCtx.ragScores.push(...(result as SearchKnowledgeResult).ragScores);
        }
        if (name !== 'search_knowledge') {
          confCtx.usedTools = true;
        }

        this.log(`[tool #${totalToolCalls}] ${name} → ${result.success ? 'OK' : 'FAIL'} (${result.output.length} chars)`);
        this.onToolResult?.(name, result);

        // Append tool result
        messages.push({
          role: 'tool',
          content: result.output,
          name,
        });
      }
    }

    // Hit max iterations — return whatever we have
    this.log(`[WARNING] Hit max iterations (${this.maxIterations})`);
    recordConfidence('MEDIUM');
    return {
      content: `[MEDIUM] [Agent stopped: reached maximum ${this.maxIterations} iterations with ${totalToolCalls} tool calls]`,
      toolCallCount: totalToolCalls,
      iterations: this.maxIterations,
      confidence: 'MEDIUM',
    };
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case 'Bash':
        return executeBash(args, this.cwd, this.toolTimeoutMs);
      case 'Read':
        return executeRead(args, this.cwd);
      case 'Write':
        return executeWrite(args, this.cwd);
      case 'Edit':
        return executeEdit(args, this.cwd);
      case 'Glob':
        return executeGlob(args, this.cwd, this.toolTimeoutMs);
      case 'Grep':
        return executeGrep(args, this.cwd, this.toolTimeoutMs);
      case 'send_message':
      case 'schedule_task':
        return executeIpcTool(name, args, this.chatJid);
      case 'search_knowledge':
        return executeSearchKnowledge(args, this.baseUrl);
      default:
        return { success: false, output: `Unknown tool: ${name}` };
    }
  }

  /**
   * Call Ollama /api/chat with retry logic.
   */
  private async chat(messages: OllamaMessage[]): Promise<OllamaChatResponse> {
    const body: OllamaChatRequest = {
      model: this.model,
      messages,
      tools: TOOL_DEFINITIONS,
      stream: false,
      options: {
        num_ctx: this.numCtx,
        temperature: this.temperature,
      },
    };

    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const text = await response.text();
          throw new Error(`Ollama API error ${response.status}: ${text}`);
        }

        return await response.json() as OllamaChatResponse;
      } catch (err) {
        lastError = err as Error;
        this.log(`[retry ${attempt}/3] Ollama request failed: ${lastError.message}`);
        if (attempt < 3) {
          await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
    }

    throw new Error(`Ollama unreachable after 3 attempts: ${lastError?.message}`);
  }
}
