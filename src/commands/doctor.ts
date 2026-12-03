import fs from 'node:fs';
import { getActiveProfile, loadConfig } from '../core/config.js';
import {
  checkCredentialsPermission,
  loadCredentials,
  maskSecret,
  resolveSecretValue
} from '../core/credentials.js';
import { isPaused } from '../core/lock.js';
import { resolveCrealoopPaths } from '../core/paths.js';
import { stateCheck } from '../core/state.js';
import { createDecisionAdapter } from '../decision/openrouter-jev.js';
import { createLlmAdapter } from '../llm/adapters.js';
import type {
  CrealoopConfig,
  CrealoopCredentials,
  DecisionAdapter,
  LlmAdapter,
  LlmContext,
  Locale
} from '../types.js';

/** Individual diagnostic check outcome reported by `runDoctor()`. */
export interface DoctorCheckItem {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

/** Options for `runDoctor()`. */
export interface DoctorOptions {
  workspace?: string;
  configPath?: string;
  credentialsPath?: string;
  stateDir?: string;
  pauseFilePath?: string;
  lanes?: string[];
  profileName?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  llmAdapter?: LlmAdapter;
  decisionAdapter?: DecisionAdapter;
}

/** Structured diagnostic report returned by `runDoctor()`. */
export interface DoctorResult {
  ok: boolean;
  passed: number;
  warned: number;
  failed: number;
  checks: DoctorCheckItem[];
  json?: string;
}

function checkTokenExpiryWarnings(
  creds: CrealoopCredentials,
  nowMs: number = Date.now()
): DoctorCheckItem[] {
  const items: DoctorCheckItem[] = [];
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const sections: Array<[string, string | undefined]> = [
    ['youtube', creds.youtube?.expires_at],
    ['instagram', creds.instagram?.expires_at],
    ['threads', creds.threads?.expires_at]
  ];
  for (const [name, expiresAt] of sections) {
    if (!expiresAt) continue;
    const ms = Date.parse(expiresAt);
    if (Number.isNaN(ms)) {
      items.push({
        name: `token_expiry:${name}`,
        status: 'warn',
        detail: `Invalid expires_at timestamp for ${name}`
      });
    } else if (ms <= nowMs) {
      items.push({
        name: `token_expiry:${name}`,
        status: 'warn',
        detail: `${name} token expired at ${expiresAt}; run "crealoop auth repair"`
      });
    } else if (ms - nowMs <= sevenDaysMs) {
      items.push({
        name: `token_expiry:${name}`,
        status: 'warn',
        detail: `${name} token expires soon (${expiresAt})`
      });
    }
  }
  return items;
}

/**
 * Inspect crealoop configuration, `0600` credentials permissions, token expiration,
 * `stateCheck()` integrity, killswitch pause file, and configured LLM availability.
 */
export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const paths = resolveCrealoopPaths({ workspace: opts.workspace, env, platform });

  const configPath = opts.configPath ?? paths.configPath;
  const credentialsPath = opts.credentialsPath ?? paths.credentialsPath;
  const pauseFilePath = opts.pauseFilePath ?? paths.pauseFilePath;

  const checks: DoctorCheckItem[] = [];
  let loadedConfig: CrealoopConfig | null = null;
  let effectiveLanes = opts.lanes ?? [];
  let effectiveStateDir = opts.stateDir ?? paths.stateDir;
  let locale: Locale = 'en';

  // 1. Config check
  if (!fs.existsSync(configPath)) {
    checks.push({
      name: 'config',
      status: 'fail',
      detail: `Missing config.json at ${configPath}; run "crealoop init"`
    });
  } else {
    try {
      loadedConfig = loadConfig(configPath);
      locale = loadedConfig.locale;
      const profile = getActiveProfile(loadedConfig, opts.profileName);
      if (effectiveLanes.length === 0) {
        effectiveLanes = Object.keys(profile.lanes);
      }
      if (!opts.stateDir && profile.state_dir) {
        effectiveStateDir = profile.state_dir;
      }
      checks.push({
        name: 'config',
        status: 'pass',
        detail: `Loaded profile "${opts.profileName ?? loadedConfig.active_profile}" (${effectiveLanes.length} lanes)`
      });
    } catch (err: unknown) {
      checks.push({
        name: 'config',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  }

  // 2. Credentials permissions & format check
  let creds: CrealoopCredentials = {};
  const permCheck = checkCredentialsPermission(credentialsPath, platform);
  if (!permCheck.ok) {
    if (permCheck.reason === 'missing') {
      checks.push({
        name: 'credentials',
        status: 'warn',
        detail: `No credentials.json at ${credentialsPath} (zero-key mode only)`
      });
    } else {
      checks.push({
        name: 'credentials',
        status: 'fail',
        detail: `Insecure permissions (0${(permCheck.mode ?? 0).toString(8)}) on ${credentialsPath}; expected 0600`
      });
    }
  } else {
    try {
      creds = loadCredentials(credentialsPath);
      const maskedKeys = [
        ...Object.entries(creds.llm ?? {}),
        ...Object.entries(creds.decision ?? {}).map(([k, v]) => [`decision.${k}`, v] as const)
      ]
        .filter(([, v]) => typeof v === 'string' && v.length > 0)
        .map(([k, v]) => `${k}=${maskSecret(resolveSecretValue(v!, env) || v!)}`);
      checks.push({
        name: 'credentials',
        status: 'pass',
        detail:
          maskedKeys.length > 0
            ? `Permissions OK (${maskedKeys.join(', ')})`
            : 'Permissions OK (0600)'
      });
      checks.push(...checkTokenExpiryWarnings(creds));
    } catch (err: unknown) {
      checks.push({
        name: 'credentials',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  }

  // 3. State directory check
  const stateRes = stateCheck(effectiveStateDir, effectiveLanes);
  if (stateRes.ok) {
    checks.push({
      name: 'state',
      status: 'pass',
      detail: `State directory valid (${effectiveLanes.length} lanes)`
    });
  } else {
    checks.push({
      name: 'state',
      status: 'fail',
      detail: stateRes.errors.join('; ')
    });
  }

  // 4. Pause killswitch check
  if (isPaused(pauseFilePath)) {
    checks.push({
      name: 'killswitch',
      status: 'warn',
      detail: `Pause file active at ${pauseFilePath}; collect/review paused`
    });
  } else {
    checks.push({
      name: 'killswitch',
      status: 'pass',
      detail: 'Not paused'
    });
  }

  // 5. LLM availability check
  if (loadedConfig) {
    const profile = getActiveProfile(loadedConfig, opts.profileName);
    if (profile.llm.mode === 'none') {
      checks.push({
        name: 'llm',
        status: 'pass',
        detail: 'Zero-key mode (--export-prompt / --apply)'
      });
    } else {
      const adapter =
        opts.llmAdapter ??
        createLlmAdapter(loadedConfig, creds, { profileName: opts.profileName, env });
      const ctx: LlmContext = { config: loadedConfig, credentials: creds, locale };
      const available = await adapter.isAvailable(ctx);
      checks.push({
        name: 'llm',
        status: available ? 'pass' : 'fail',
        detail: available
          ? `LLM adapter "${adapter.id}" (${adapter.kind}) is ready`
          : `Configured LLM adapter "${adapter.id}" (${adapter.kind}) is not available`
      });
    }
  }

  // 6. Decision classifier check (Jev)
  if (loadedConfig || opts.decisionAdapter) {
    const profile = loadedConfig ? getActiveProfile(loadedConfig, opts.profileName) : undefined;
    const decisionAdapter =
      opts.decisionAdapter ??
      createDecisionAdapter(loadedConfig ?? undefined, creds, { profileName: opts.profileName, env });
    if (decisionAdapter.mode === 'none') {
      checks.push({
        name: 'decision',
        status: 'pass',
        detail: `mode=${decisionAdapter.mode}, model=${decisionAdapter.model}, available=false (deterministic gates only)`
      });
    } else {
      const available = await decisionAdapter.isAvailable();
      const strict = Boolean(profile?.decision?.strict);
      checks.push({
        name: 'decision',
        status: available ? 'pass' : strict ? 'fail' : 'warn',
        detail: `mode=${decisionAdapter.mode}, model=${decisionAdapter.model}, available=${available}`
      });
    }
  }

  const passed = checks.filter((c) => c.status === 'pass').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const ok = failed === 0;

  const result: DoctorResult = {
    ok,
    passed,
    warned,
    failed,
    checks
  };

  if (opts.json) {
    result.json = JSON.stringify(result, null, 2);
  }

  return result;
}
