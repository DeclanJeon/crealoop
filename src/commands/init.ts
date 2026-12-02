import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { loadConfig, saveConfig } from '../core/config.js';
import { loadCredentials, saveCredentials } from '../core/credentials.js';
import { ensureGitignoreEntries, resolveCrealoopPaths } from '../core/paths.js';
import { initStateDir, stateCheck } from '../core/state.js';
import { detectLocale, t } from '../i18n/index.js';
import { detectAvailableCliAdapters } from '../llm/adapters.js';
import { getPlatformDefaults } from '../providers/registry.js';
import type {
  BrowserDriverKind,
  CrealoopConfig,
  LaneConfig,
  Locale,
  PlatformId,
  ProfileLlmConfig
} from '../types.js';

/** Options for `runInit()`. */
export interface InitOptions {
  workspace?: string;
  configPath?: string;
  credentialsPath?: string;
  stateDir?: string;
  memoryRoot?: string;
  lang?: string;
  locale?: Locale;
  profile?: string;
  lanes?: Record<string, LaneConfig>;
  importStatePath?: string;
  llm?: ProfileLlmConfig;
  browserDriver?: BrowserDriverKind;
  nonInteractive?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Result returned by `runInit()`. */
export interface InitResult {
  ok: boolean;
  configPath: string;
  credentialsPath: string;
  stateDir: string;
  memoryRoot: string;
  locale: Locale;
  profile: string;
  lanes: string[];
  gitignore: { updated: boolean; added: string[] };
  imported: boolean;
}

function inferPlatformFromLane(laneName: string): PlatformId {
  const lower = laneName.toLowerCase();
  if (lower.startsWith('yt') || lower.includes('youtube')) return 'youtube';
  if (lower.startsWith('ig') || lower.includes('instagram')) return 'instagram';
  if (lower.startsWith('th') || lower.includes('threads')) return 'threads';
  if (lower.startsWith('x-') || lower === 'x' || lower.startsWith('x_')) return 'x';
  if (lower.startsWith('tt') || lower.includes('tiktok')) return 'tiktok';
  if (lower.includes('reddit')) return 'reddit';
  if (lower.includes('linkedin')) return 'linkedin';
  if (lower.includes('facebook') || lower.startsWith('fb')) return 'facebook';
  return 'custom';
}

function discoverStateLanes(stateDir: string): string[] {
  const lanes = new Set<string>();
  for (const sub of ['ledger', 'playbook']) {
    const dir = path.join(stateDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        lanes.add(entry.name);
      }
    }
  }
  return [...lanes].sort();
}

function buildDefaultLaneConfig(platform: PlatformId, lane: string, locale: Locale): LaneConfig {
  const defaults = getPlatformDefaults(platform, lane);
  return {
    platform,
    kpi: defaults.kpi,
    golden_window_hours: defaults.windowHours,
    min_sample: defaults.minSample,
    language: locale,
    enabled: true
  };
}

async function promptInteractiveInit(
  defaults: {
    locale: Locale;
    memoryRoot: string;
    laneName: string;
    platform: PlatformId;
  },
  env: NodeJS.ProcessEnv
): Promise<{
  locale: Locale;
  memoryRoot: string;
  lanes: Record<string, LaneConfig>;
  llm: ProfileLlmConfig;
}> {
  clack.intro(t(defaults.locale, 'init.title'));

  const localeChoice = await clack.select({
    message: 'Language / 언어',
    initialValue: defaults.locale,
    options: [
      { value: 'en', label: 'English' },
      { value: 'ko', label: '한국어' }
    ]
  });
  if (clack.isCancel(localeChoice)) {
    throw new Error(t(defaults.locale, 'cli.cancelled'));
  }
  const locale = localeChoice as Locale;

  const platformChoice = await clack.select({
    message: locale === 'ko' ? '기본 플랫폼을 선택하세요' : 'Select primary platform',
    initialValue: defaults.platform,
    options: [
      { value: 'x', label: 'X' },
      { value: 'youtube', label: 'YouTube' },
      { value: 'instagram', label: 'Instagram' },
      { value: 'threads', label: 'Threads' },
      { value: 'custom', label: 'Custom / Manual CSV' }
    ]
  });
  if (clack.isCancel(platformChoice)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }
  const platform = platformChoice as PlatformId;

  const laneInput = await clack.text({
    message: locale === 'ko' ? '레인 ID' : 'Lane ID',
    initialValue: `${platform === 'youtube' ? 'yt' : platform === 'instagram' ? 'ig' : platform}-${locale}`
  });
  if (clack.isCancel(laneInput)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }
  const laneId = String(laneInput).trim() || defaults.laneName;

  const memInput = await clack.text({
    message: locale === 'ko' ? '메모리 미러 경로' : 'Memory mirror directory',
    initialValue: defaults.memoryRoot
  });
  if (clack.isCancel(memInput)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }
  const memoryRoot = path.resolve(String(memInput).trim() || defaults.memoryRoot);

  const detectedClis = detectAvailableCliAdapters(env);
  const llmOptions: Array<{ value: string; label: string }> = [
    ...detectedClis.map((c) => ({
      value: `cli:${c.id}`,
      label: `CLI (${c.id})`
    })),
    { value: 'api:openai', label: 'API (OpenAI)' },
    { value: 'api:anthropic', label: 'API (Anthropic)' },
    { value: 'api:gemini', label: 'API (Gemini)' },
    { value: 'api:openai-compatible', label: 'API (OpenAI-compatible / Ollama)' },
    { value: 'none', label: 'None (Manual --export-prompt / --apply)' }
  ];

  const llmChoice = await clack.select({
    message: locale === 'ko' ? 'LLM 어댑터 선택' : 'Select LLM adapter',
    initialValue: detectedClis.length > 0 ? `cli:${detectedClis[0].id}` : 'none',
    options: llmOptions
  });
  if (clack.isCancel(llmChoice)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }

  let llm: ProfileLlmConfig = { mode: 'none' };
  const llmStr = String(llmChoice);
  if (llmStr.startsWith('cli:')) {
    llm = { mode: 'cli', cli_tool: llmStr.slice(4) };
  } else if (llmStr.startsWith('api:')) {
    llm = { mode: 'api', provider: llmStr.slice(4) };
  }

  return {
    locale,
    memoryRoot,
    lanes: {
      [laneId]: buildDefaultLaneConfig(platform, laneId, locale)
    },
    llm
  };
}

/**
 * Initialize a crealoop configuration, `0600` credentials store, state directory
 * (or validated `--import-state` legacy store), and `.gitignore` secret exclusions.
 */
export async function runInit(opts: InitOptions = {}): Promise<InitResult> {
  const env = opts.env ?? process.env;
  const resolved = resolveCrealoopPaths({ workspace: opts.workspace, env });
  const configPath = opts.configPath ?? resolved.configPath;
  const credentialsPath = opts.credentialsPath ?? resolved.credentialsPath;
  const profileName = opts.profile ?? 'default';

  let locale = detectLocale(env, opts.lang ?? opts.locale);
  let memoryRoot =
    opts.memoryRoot ??
    (opts.workspace
      ? path.join(path.resolve(opts.workspace), 'memory')
      : path.join(resolved.rootDir, 'memory'));

  let lanes: Record<string, LaneConfig> = opts.lanes ?? {
    [`x-${locale}`]: buildDefaultLaneConfig('x', `x-${locale}`, locale)
  };
  let llm: ProfileLlmConfig = opts.llm ?? { mode: 'none' };

  const shouldPrompt =
    !opts.nonInteractive &&
    !opts.importStatePath &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (shouldPrompt) {
    const firstLane = Object.keys(lanes)[0] ?? `x-${locale}`;
    const prompted = await promptInteractiveInit(
      {
        locale,
        memoryRoot,
        laneName: firstLane,
        platform: lanes[firstLane]?.platform ?? 'x'
      },
      env
    );
    locale = prompted.locale;
    memoryRoot = prompted.memoryRoot;
    lanes = prompted.lanes;
    llm = prompted.llm;
  }

  let stateDir = opts.stateDir ?? resolved.stateDir;
  let imported = false;

  if (opts.importStatePath) {
    const importDir = path.resolve(opts.importStatePath);
    if (!fs.existsSync(importDir) || !fs.statSync(importDir).isDirectory()) {
      throw new Error(`Import state directory does not exist: ${importDir}`);
    }
    const discovered = discoverStateLanes(importDir);
    const checkLanes =
      discovered.length > 0 ? discovered : Object.keys(lanes);
    const check = stateCheck(importDir, checkLanes);
    if (!check.ok) {
      throw new Error(
        `Imported state failed validation at ${importDir}: ${check.errors.join('; ')}`
      );
    }

    if (!opts.lanes && discovered.length > 0) {
      const rebuilt: Record<string, LaneConfig> = {};
      for (const laneId of discovered) {
        const platform = inferPlatformFromLane(laneId);
        rebuilt[laneId] = buildDefaultLaneConfig(platform, laneId, locale);
      }
      lanes = rebuilt;
    }

    stateDir = importDir;
    imported = true;
  } else {
    initStateDir(stateDir, Object.keys(lanes));
  }

  const existingConfig: CrealoopConfig | null = fs.existsSync(configPath)
    ? loadConfig(configPath)
    : null;

  const nextConfig: CrealoopConfig = {
    locale,
    active_profile: profileName,
    profiles: {
      ...(existingConfig?.profiles ?? {}),
      [profileName]: {
        lanes,
        memory_root: memoryRoot,
        state_dir: stateDir,
        browser_driver: opts.browserDriver ?? 'auto',
        review_mode: 'auto',
        max_reviews_per_run: 3,
        llm
      }
    }
  };
  saveConfig(configPath, nextConfig);

  const existingCreds = loadCredentials(credentialsPath);
  saveCredentials(credentialsPath, existingCreds);

  const gitCheckDir = opts.workspace ? path.resolve(opts.workspace) : process.cwd();
  const gitignore = ensureGitignoreEntries(gitCheckDir);

  return {
    ok: true,
    configPath,
    credentialsPath,
    stateDir,
    memoryRoot,
    locale,
    profile: profileName,
    lanes: Object.keys(lanes),
    gitignore,
    imported
  };
}
