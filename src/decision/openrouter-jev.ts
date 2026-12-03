import { execFileSync } from 'node:child_process';
import { getActiveProfile } from '../core/config.js';
import { resolveSecretValue } from '../core/credentials.js';
import { redactText } from '../core/redact.js';
import type {
  CrealoopConfig,
  CrealoopCredentials,
  DecisionAdapter,
  DecisionAnswer,
  DecisionClassifyResult,
  DecisionContext,
  DecisionMode,
  ProfileConfig,
  ProfileDecisionConfig
} from '../types.js';

export const DEFAULT_JEV_MODEL = '~typesafe/jev-latest';
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_JEV_IMAGES = 4;

/** Function signature compatible with `execFileSync` for resolving Pi OpenRouter auth. */
export type PiExecFileSync = (
  file: string,
  args: string[],
  options: {
    encoding: 'utf8';
    shell: false;
    timeout?: number;
    stdio?: ['ignore', 'pipe', 'pipe'];
  }
) => string;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively apply `redactText()` to all strings inside `value` without mutating inputs.
 */
export function redactUnknown<T>(value: T): T {
  if (typeof value === 'string') {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    if (value instanceof Date) {
      return value.toISOString() as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Resolve the OpenRouter API key or OAuth bearer token via `pi auth print-api-key --provider openrouter`
 * with fallback to `pi auth print-bearer-token --provider openrouter` (`shell: false`).
 * Returns trimmed credential or `''` when unavailable. Never logs or persists to disk.
 */
export function resolvePiOpenRouterKey(execFileSyncImpl?: PiExecFileSync): string {
  const run =
    execFileSyncImpl ??
    ((file, args, options) => execFileSync(file, args, options) as unknown as string);
  for (const subcommand of ['print-api-key', 'print-bearer-token'] as const) {
    try {
      const raw = run('pi', ['auth', subcommand, '--provider', 'openrouter'], {
        encoding: 'utf8',
        shell: false,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const trimmed = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
      if (trimmed) return trimmed;
    } catch {
      // Try next auth lookup mode (e.g. OAuth bearer token when OpenRouter uses /login).
    }
  }
  return '';
}

function parseUsage(raw: unknown): DecisionClassifyResult['usage'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const inputTokens =
    typeof raw.input_tokens === 'number' && Number.isFinite(raw.input_tokens)
      ? raw.input_tokens
      : typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens)
        ? raw.inputTokens
        : undefined;
  const outputTokens =
    typeof raw.output_tokens === 'number' && Number.isFinite(raw.output_tokens)
      ? raw.output_tokens
      : typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens)
        ? raw.outputTokens
        : undefined;
  const totalTokens =
    typeof raw.total_tokens === 'number' && Number.isFinite(raw.total_tokens)
      ? raw.total_tokens
      : typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens)
        ? raw.totalTokens
        : inputTokens !== undefined || outputTokens !== undefined
          ? (inputTokens ?? 0) + (outputTokens ?? 0)
          : undefined;

  let cost: number | undefined;
  if (typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0) {
    cost = raw.cost;
    if (raw.is_byok === true && isPlainObject(raw.cost_details)) {
      const upstream = raw.cost_details.upstream_inference_cost;
      if (typeof upstream === 'number' && Number.isFinite(upstream) && upstream >= 0) {
        cost += upstream;
      }
    }
  }

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cost === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined ? { cost } : {})
  };
}

function parseDecisionAnswers(
  rawAnswers: unknown,
  questions: DecisionContext['questions']
): Record<string, DecisionAnswer> {
  if (!isPlainObject(rawAnswers)) {
    throw new Error('OpenRouter Jev response missing answers object');
  }

  const parsed: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = rawAnswers[id];
    if (!isPlainObject(answer)) {
      throw new Error(`OpenRouter Jev response missing answer for "${id}"`);
    }

    if (question.type === 'bool') {
      if (
        answer.type !== 'noul' ||
        typeof answer.noul !== 'number' ||
        !Number.isFinite(answer.noul) ||
        answer.noul < 0 ||
        answer.noul > 1
      ) {
        throw new Error(
          `OpenRouter Jev returned invalid noul probability for "${id}" (expected finite number in [0, 1])`
        );
      }
      parsed[id] = { type: 'bool', probability: answer.noul };
      continue;
    }

    if (answer.type !== 'choice' || typeof answer.choice !== 'string' || answer.choice.length === 0) {
      throw new Error(`OpenRouter Jev returned invalid choice answer for "${id}"`);
    }
    if (!isPlainObject(answer.probabilities)) {
      throw new Error(`OpenRouter Jev returned invalid probabilities for "${id}"`);
    }
    const probabilities: Record<string, number> = {};
    for (const [label, prob] of Object.entries(answer.probabilities)) {
      if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1) {
        throw new Error(
          `OpenRouter Jev returned invalid probability for "${id}.${label}"`
        );
      }
      probabilities[label] = prob;
    }
    if (
      typeof answer.confidence !== 'number' ||
      !Number.isFinite(answer.confidence) ||
      answer.confidence < 0 ||
      answer.confidence > 1
    ) {
      throw new Error(`OpenRouter Jev returned invalid confidence for "${id}"`);
    }
    parsed[id] = {
      type: 'choice',
      choice: answer.choice,
      probabilities,
      confidence: answer.confidence
    };
  }

  return parsed;
}

/** Options for constructing `OpenRouterJevDecisionAdapter`. */
export interface OpenRouterJevAdapterOptions {
  mode?: Exclude<DecisionMode, 'none'>;
  model?: string;
  baseUrl?: string;
  credentials?: CrealoopCredentials;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  piKeyResolver?: () => string;
  execFileSyncImpl?: PiExecFileSync;
}

/**
 * Calibrated System One decision adapter targeting OpenRouter's Jev classifier endpoint
 * (`POST /systemone`), supporting direct OpenRouter credentials or Pi CLI key resolution.
 */
export class OpenRouterJevDecisionAdapter implements DecisionAdapter {
  readonly id = 'openrouter-jev';
  readonly mode: Exclude<DecisionMode, 'none'>;
  readonly model: string;

  private readonly baseUrl: string;
  private readonly credentials: CrealoopCredentials;
  private readonly explicitApiKey?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly piKeyResolver: () => string;
  private cachedPiKey?: string;

  constructor(opts: OpenRouterJevAdapterOptions = {}) {
    this.mode = opts.mode ?? 'openrouter';
    this.model = opts.model?.trim() || DEFAULT_JEV_MODEL;
    this.baseUrl = opts.baseUrl?.trim() || DEFAULT_OPENROUTER_BASE_URL;
    this.credentials = opts.credentials ?? {};
    this.explicitApiKey = opts.apiKey;
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.piKeyResolver =
      opts.piKeyResolver ?? (() => resolvePiOpenRouterKey(opts.execFileSyncImpl));
  }

  private resolveApiKey(): string {
    if (this.explicitApiKey) {
      return resolveSecretValue(this.explicitApiKey, this.env);
    }

    if (this.mode === 'pi') {
      if (this.cachedPiKey) {
        return this.cachedPiKey;
      }
      const key = (this.piKeyResolver() ?? '').trim();
      if (key) {
        this.cachedPiKey = key;
      }
      return key;
    }

    const candidates = [
      this.credentials.decision?.openrouter_api_key,
      this.env.OPENROUTER_API_KEY
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      const resolved = resolveSecretValue(raw, this.env);
      if (resolved) return resolved;
    }
    return '';
  }

  async isAvailable(): Promise<boolean> {
    return this.resolveApiKey().length > 0;
  }

  async classify(
    context: DecisionContext,
    opts?: { signal?: AbortSignal }
  ): Promise<DecisionClassifyResult> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new Error(`Missing OpenRouter API key for decision mode "${this.mode}"`);
    }

    const redactedState = redactUnknown(context.state);
    const redactedQuestions = redactUnknown(context.questions);

    const wireQuestions: Record<string, Record<string, unknown>> = {};
    for (const [id, question] of Object.entries(redactedQuestions)) {
      if (question.type === 'bool') {
        wireQuestions[id] = {
          type: 'noul',
          instructions: question.instructions,
          criteria: question.criteria
        };
      } else {
        wireQuestions[id] = {
          type: 'choice',
          instructions: question.instructions,
          criteria: question.criteria
        };
      }
    }

    let wireState: unknown = redactedState;
    if (context.images && context.images.length > 0) {
      if (context.images.length > MAX_JEV_IMAGES) {
        throw new Error(
          `OpenRouter Jev accepts at most ${MAX_JEV_IMAGES} images, got ${context.images.length}`
        );
      }
      const imageParts = context.images.map((image) => {
        if (!SUPPORTED_IMAGE_MIMES.has(image.mimeType)) {
          throw new Error(
            `Unsupported Jev image mimeType "${image.mimeType}" (expected image/png, image/jpeg, or image/webp)`
          );
        }
        const url = image.data.startsWith('data:')
          ? image.data
          : `data:${image.mimeType};base64,${image.data}`;
        return {
          type: 'image_url',
          image_url: { url }
        };
      });
      wireState = [...imageParts, redactedState];
    }

    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/systemone`;
    const signal = opts?.signal ?? AbortSignal.timeout(30_000);
    const resp = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        state: wireState,
        questions: wireQuestions
      }),
      signal
    });

    if (!resp.ok) {
      const errBody = redactText(await resp.text());
      throw new Error(`OpenRouter Jev API error (${resp.status}): ${errBody}`);
    }

    const payload = (await resp.json()) as unknown;
    if (!isPlainObject(payload)) {
      throw new Error('OpenRouter Jev returned non-object JSON response');
    }

    const resultObj = isPlainObject(payload.result) ? payload.result : payload;
    const rawAnswers = isPlainObject(payload.answers) ? payload.answers : resultObj.answers;
    const answers = parseDecisionAnswers(rawAnswers, context.questions);
    const usage = parseUsage(payload.usage ?? resultObj.usage);
    const responseId =
      typeof payload.id === 'string' && payload.id
        ? payload.id
        : typeof resultObj.id === 'string' && resultObj.id
          ? resultObj.id
          : undefined;

    return {
      model: this.model,
      provider: this.mode === 'pi' ? 'pi-openrouter' : 'openrouter',
      ...(responseId ? { responseId } : {}),
      answers,
      ...(usage ? { usage } : {})
    };
  }
}

/** Disabled placeholder decision adapter used when `decision.mode === 'none'`. */
export class NoneDecisionAdapter implements DecisionAdapter {
  readonly id = 'none';
  readonly mode: DecisionMode = 'none';
  readonly model = 'none';

  async isAvailable(): Promise<boolean> {
    return false;
  }

  async classify(_context: DecisionContext): Promise<DecisionClassifyResult> {
    throw new Error(
      'No decision classifier configured (mode: none). Configure profile.decision with mode "openrouter" or "pi".'
    );
  }
}

function extractDecisionConfig(
  cfg: CrealoopConfig | ProfileConfig | ProfileDecisionConfig | null | undefined,
  profileName?: string
): ProfileDecisionConfig {
  if (!cfg) {
    return { mode: 'none' };
  }
  if ('profiles' in cfg) {
    return getActiveProfile(cfg, profileName).decision ?? { mode: 'none' };
  }
  if ('lanes' in cfg) {
    return cfg.decision ?? { mode: 'none' };
  }
  return cfg;
}

/** Construct the configured `DecisionAdapter` from a crealoop config/profile and credentials. */
export function createDecisionAdapter(
  cfg: CrealoopConfig | ProfileConfig | ProfileDecisionConfig | null | undefined,
  creds: CrealoopCredentials = {},
  opts?: {
    profileName?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    piKeyResolver?: () => string;
    execFileSyncImpl?: PiExecFileSync;
  }
): DecisionAdapter {
  const decision = extractDecisionConfig(cfg, opts?.profileName);
  if (decision.mode === 'openrouter' || decision.mode === 'pi') {
    return new OpenRouterJevDecisionAdapter({
      mode: decision.mode,
      model: decision.model,
      baseUrl: decision.base_url,
      credentials: creds,
      env: opts?.env,
      fetchFn: opts?.fetchFn,
      piKeyResolver: opts?.piKeyResolver,
      execFileSyncImpl: opts?.execFileSyncImpl
    });
  }
  return new NoneDecisionAdapter();
}
