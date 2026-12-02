import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getActiveProfile } from '../core/config.js';
import { resolveSecretValue } from '../core/credentials.js';
import { redactText } from '../core/redact.js';
import type {
  CrealoopConfig,
  CrealoopCredentials,
  LlmAdapter,
  LlmContext,
  ProfileConfig,
  ProfileLlmConfig
} from '../types.js';

/** Metadata for a detected local agent CLI binary. */
export interface CliAdapterCandidate {
  id: string;
  bin: string;
  args: string[];
  path: string;
}

const KNOWN_CLI_TOOLS: Array<{ id: string; bin: string; args: string[] }> = [
  { id: 'claude', bin: 'claude', args: ['--print'] },
  { id: 'codex', bin: 'codex', args: [] },
  { id: 'pi', bin: 'pi', args: ['--print', '--no-session'] },
  { id: 'gemini', bin: 'gemini', args: [] },
  { id: 'opencode', bin: 'opencode', args: [] }
];

function findExecutableInPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!bin) return null;
  if (path.isAbsolute(bin) || bin.includes('/') || bin.includes('\\')) {
    try {
      fs.accessSync(bin, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }

  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        platform === 'win32' && !bin.toLowerCase().endsWith(ext)
          ? path.join(dir, `${bin}${ext}`)
          : path.join(dir, bin);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return null;
}

/** Detect installed local CLI agent runners (`claude`, `codex`, `pi`, `gemini`, `opencode`) on PATH. */
export function detectAvailableCliAdapters(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): CliAdapterCandidate[] {
  const found: CliAdapterCandidate[] = [];
  for (const spec of KNOWN_CLI_TOOLS) {
    const resolved = findExecutableInPath(spec.bin, env, platform);
    if (resolved) {
      found.push({
        id: spec.id,
        bin: spec.bin,
        args: [...spec.args],
        path: resolved
      });
    }
  }
  return found;
}

function runCliProcess(
  binPath: string,
  args: string[],
  stdinText: string,
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<string> {
  return new Promise((resolve, reject) => {
    const useShell =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
    const child = spawn(binPath, args, {
      cwd: opts?.cwd,
      env: opts?.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timeoutMs = opts?.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`CLI LLM adapter timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        reject(new Error(`CLI LLM "${binPath}" exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(stdout);
    });

    child.stdin.on('error', () => {});
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

/** Local CLI agent adapter implementing `LlmAdapter` via stdin/stdout without shell injection. */
export class CliLlmAdapter implements LlmAdapter {
  readonly id: string;
  readonly kind = 'cli' as const;
  private readonly bin: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(opts?: {
    cliTool?: string;
    customCmd?: string[];
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  }) {
    this.env = opts?.env ?? process.env;
    this.timeoutMs = opts?.timeoutMs ?? 120_000;

    if (opts?.customCmd && opts.customCmd.length > 0) {
      this.id = opts.cliTool || path.basename(opts.customCmd[0]);
      this.bin = opts.customCmd[0];
      this.args = opts.customCmd.slice(1);
      return;
    }

    const requested = opts?.cliTool;
    const known = requested
      ? KNOWN_CLI_TOOLS.find((t) => t.id === requested || t.bin === requested)
      : undefined;
    if (known) {
      this.id = known.id;
      this.bin = known.bin;
      this.args = [...known.args];
      return;
    }

    if (requested) {
      this.id = requested;
      this.bin = requested;
      this.args = [];
      return;
    }

    const detected = detectAvailableCliAdapters(this.env);
    if (detected.length > 0) {
      this.id = detected[0].id;
      this.bin = detected[0].bin;
      this.args = detected[0].args;
    } else {
      this.id = 'claude';
      this.bin = 'claude';
      this.args = ['--print'];
    }
  }

  async isAvailable(_ctx: LlmContext): Promise<boolean> {
    return findExecutableInPath(this.bin, this.env) !== null;
  }

  async complete(prompt: string, ctx: LlmContext): Promise<string> {
    const resolvedBin = findExecutableInPath(this.bin, this.env);
    if (!resolvedBin) {
      throw new Error(`CLI LLM tool "${this.bin}" not found in PATH`);
    }
    const safePrompt = redactText(prompt);
    return runCliProcess(resolvedBin, this.args, safePrompt, {
      cwd: ctx.cwd,
      timeoutMs: this.timeoutMs,
      env: this.env
    });
  }
}

type ApiProviderName = 'openai' | 'anthropic' | 'gemini' | 'openai-compatible';

/** REST API adapter supporting OpenAI, Anthropic, Gemini, and OpenAI-compatible endpoints. */
export class ApiLlmAdapter implements LlmAdapter {
  readonly id: string;
  readonly kind = 'api' as const;
  private readonly provider: ApiProviderName;
  private readonly model?: string;
  private readonly baseUrl?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    provider?: string;
    model?: string;
    baseUrl?: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }) {
    const normalized = (opts.provider || 'openai').toLowerCase();
    if (
      normalized === 'openai' ||
      normalized === 'anthropic' ||
      normalized === 'gemini' ||
      normalized === 'openai-compatible'
    ) {
      this.provider = normalized;
    } else {
      this.provider = 'openai-compatible';
    }
    this.id = this.provider;
    this.model = opts.model;
    this.baseUrl = opts.baseUrl;
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private resolveApiKey(creds: CrealoopCredentials): string {
    const llm = creds.llm ?? {};
    const candidatesByProvider: Record<ApiProviderName, Array<string | undefined>> = {
      openai: [llm.openai_api_key, this.env.OPENAI_API_KEY],
      anthropic: [llm.anthropic_api_key, this.env.ANTHROPIC_API_KEY],
      gemini: [llm.gemini_api_key, this.env.GEMINI_API_KEY],
      'openai-compatible': [
        llm.openai_compatible_api_key,
        llm.openai_api_key,
        this.env.OPENAI_COMPATIBLE_API_KEY,
        this.env.OPENAI_API_KEY
      ]
    };

    for (const raw of candidatesByProvider[this.provider]) {
      if (!raw) continue;
      const resolved = resolveSecretValue(raw, this.env);
      if (resolved) return resolved;
    }
    return '';
  }

  async isAvailable(ctx: LlmContext): Promise<boolean> {
    if (this.provider === 'openai-compatible') {
      return Boolean(this.baseUrl && this.baseUrl.trim().length > 0);
    }
    return this.resolveApiKey(ctx.credentials).length > 0;
  }

  async complete(prompt: string, ctx: LlmContext): Promise<string> {
    const safePrompt = redactText(prompt);
    const apiKey = this.resolveApiKey(ctx.credentials);

    if (this.provider !== 'openai-compatible' && !apiKey) {
      throw new Error(`Missing API key for LLM provider "${this.provider}"`);
    }

    if (this.provider === 'anthropic') {
      const base = this.baseUrl?.replace(/\/+$/, '') || 'https://api.anthropic.com/v1';
      const endpoint = base.endsWith('/messages')
        ? base
        : base.endsWith('/v1')
          ? `${base}/messages`
          : `${base}/v1/messages`;
      const resp = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: this.model || 'claude-3-5-sonnet-latest',
          max_tokens: 2048,
          messages: [{ role: 'user', content: safePrompt }]
        })
      });
      if (!resp.ok) {
        throw new Error(`Anthropic API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const text = data.content?.find((c) => typeof c.text === 'string')?.text;
      if (!text) {
        throw new Error('Anthropic API returned empty content');
      }
      return text;
    }

    if (this.provider === 'gemini') {
      const model = this.model || 'gemini-2.5-flash';
      const base = this.baseUrl
        ? this.baseUrl.replace(/\/+$/, '')
        : 'https://generativelanguage.googleapis.com/v1beta';
      const endpoint = `${base}/models/${encodeURIComponent(model)}:generateContent`;
      const resp = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: safePrompt }] }]
        })
      });
      if (!resp.ok) {
        throw new Error(`Gemini API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        throw new Error('Gemini API returned empty content');
      }
      return text;
    }

    // openai or openai-compatible
    const base =
      this.baseUrl?.replace(/\/+$/, '') ||
      (this.provider === 'openai' ? 'https://api.openai.com/v1' : '');
    if (!base) {
      throw new Error('openai-compatible LLM provider requires base_url');
    }
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const headers: Record<string, string> = {
      'content-type': 'application/json'
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const resp = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model || 'gpt-4o-mini',
        messages: [{ role: 'user', content: safePrompt }]
      })
    });
    if (!resp.ok) {
      throw new Error(`${this.provider} API error (${resp.status}): ${await resp.text()}`);
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error(`${this.provider} API returned empty choices`);
    }
    return text;
  }
}

/** Zero-key placeholder adapter used when `llm.mode === 'none'`. */
export class NoneLlmAdapter implements LlmAdapter {
  readonly id = 'none';
  readonly kind = 'cli' as const;

  async isAvailable(_ctx: LlmContext): Promise<boolean> {
    return false;
  }

  async complete(_prompt: string, _ctx: LlmContext): Promise<string> {
    throw new Error(
      'No LLM configured (mode: none). Use "crealoop review --export-prompt" and "--apply <file>", or configure a CLI/API LLM.'
    );
  }
}

function extractLlmConfig(
  cfg: CrealoopConfig | ProfileConfig | ProfileLlmConfig,
  profileName?: string
): ProfileLlmConfig {
  if ('profiles' in cfg) {
    return getActiveProfile(cfg, profileName).llm;
  }
  if ('llm' in cfg) {
    return cfg.llm;
  }
  return cfg;
}

/** Construct the configured `LlmAdapter` from a crealoop config/profile and credentials. */
export function createLlmAdapter(
  cfg: CrealoopConfig | ProfileConfig | ProfileLlmConfig,
  _creds: CrealoopCredentials,
  opts?: { profileName?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch }
): LlmAdapter {
  const llm = extractLlmConfig(cfg, opts?.profileName);
  if (llm.mode === 'cli') {
    return new CliLlmAdapter({
      cliTool: llm.cli_tool,
      customCmd: llm.custom_cmd,
      env: opts?.env
    });
  }
  if (llm.mode === 'api') {
    return new ApiLlmAdapter({
      provider: llm.provider,
      model: llm.model,
      baseUrl: llm.base_url,
      env: opts?.env,
      fetchImpl: opts?.fetchImpl
    });
  }
  return new NoneLlmAdapter();
}
