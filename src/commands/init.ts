import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { scanOpenCdpPorts } from '../browser/driver.js';
import { loadConfig, saveConfig } from '../core/config.js';
import { loadCredentials, resolveSecretValue, saveCredentials } from '../core/credentials.js';
import { ensureGitignoreEntries, resolveCrealoopPaths } from '../core/paths.js';
import { initStateDir, stateCheck } from '../core/state.js';
import { DEFAULT_JEV_MODEL, resolvePiOpenRouterKey } from '../decision/openrouter-jev.js';
import { detectLocale, t } from '../i18n/index.js';
import { detectAvailableCliAdapters } from '../llm/adapters.js';
import { defaultProviderRegistry, getPlatformDefaults } from '../providers/registry.js';
import type {
  BrowserDriverKind,
  CrealoopConfig,
  CrealoopCredentials,
  DecisionMode,
  LaneConfig,
  Locale,
  PlatformId,
  ProfileDecisionConfig,
  ProfileLlmConfig
} from '../types.js';
import { runAuth } from './auth.js';

const ALL_PLATFORMS: readonly PlatformId[] = [
  'youtube',
  'instagram',
  'x',
  'threads',
  'tiktok',
  'reddit',
  'linkedin',
  'facebook',
  'custom'
];

const TIER1_BROWSER_PLATFORMS = new Set<PlatformId>(['youtube', 'instagram', 'x', 'threads']);

/** Interactive prompter interface used by `promptInteractiveInit()`. */
export interface InitPrompter {
  intro: typeof clack.intro;
  note: typeof clack.note;
  outro: typeof clack.outro;
  select: typeof clack.select;
  multiselect: typeof clack.multiselect;
  text: typeof clack.text;
  password: typeof clack.password;
  confirm: typeof clack.confirm;
  isCancel: typeof clack.isCancel;
}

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
  platforms?: PlatformId[];
  decision?: ProfileDecisionConfig;
  decisionMode?: DecisionMode;
  importStatePath?: string;
  llm?: ProfileLlmConfig;
  browserDriver?: BrowserDriverKind;
  nonInteractive?: boolean;
  env?: NodeJS.ProcessEnv;
  prompter?: InitPrompter;
  scanCdpPortsFn?: () => Promise<number[]>;
  piKeyResolver?: () => string;
  runAuthFn?: typeof runAuth;
}

/** Format immediate auth check outcomes for interactive notes and CLI summary lines. */
export function formatAuthCheckLines(
  authChecks: ReadonlyArray<{ platform: PlatformId; ok: boolean; message: string }>
): string[] {
  return authChecks.map((check) => {
    const icon = check.ok ? '✓' : '⚠';
    const detail =
      check.message.trim() || (check.ok ? 'authenticated' : 'auth failed/timed out');
    return `${icon} ${check.platform}: ${detail}`;
  });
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
  decision?: ProfileDecisionConfig;
  detectedCdpPorts?: number[];
  authChecks?: Array<{ platform: PlatformId; ok: boolean; message: string }>;
  gitignore: { updated: boolean; added: string[] };
  imported: boolean;
}

/** Parse a comma-separated list of platform IDs (`--platforms`) into validated `PlatformId[]`. */
export function parsePlatformsCsv(raw: string): PlatformId[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const unique: PlatformId[] = [];
  for (const item of parts) {
    const isKnown =
      (ALL_PLATFORMS as readonly string[]).includes(item) ||
      defaultProviderRegistry.hasProvider(item);
    if (!isKnown) {
      throw new Error(
        `Unsupported platform "${item}". Valid platforms: ${ALL_PLATFORMS.join(', ')}`
      );
    }
    if (!unique.includes(item as PlatformId)) {
      unique.push(item as PlatformId);
    }
  }
  if (unique.length === 0) {
    throw new Error('Specify at least one platform via --platforms.');
  }
  return unique;
}

/** Parse a `--decision <none|openrouter|pi>` flag value. */
export function parseDecisionMode(raw: string): DecisionMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'none' || normalized === 'openrouter' || normalized === 'pi') {
    return normalized;
  }
  throw new Error(
    `Invalid decision mode "${raw}". Expected "none", "openrouter", or "pi".`
  );
}

function defaultLaneIdForPlatform(platform: PlatformId, locale: Locale): string {
  switch (platform) {
    case 'youtube':
      return `yt-${locale}`;
    case 'instagram':
      return `ig-${locale}`;
    case 'tiktok':
      return `tt-${locale}`;
    case 'facebook':
      return `fb-${locale}`;
    default:
      return `${platform}-${locale}`;
  }
}

function buildLanesForPlatforms(
  platforms: PlatformId[],
  locale: Locale
): Record<string, LaneConfig> {
  const lanes: Record<string, LaneConfig> = {};
  for (const platform of platforms) {
    const laneId = defaultLaneIdForPlatform(platform, locale);
    lanes[laneId] = buildDefaultLaneConfig(platform, laneId, locale);
  }
  return lanes;
}

function toDecisionConfig(mode: DecisionMode): ProfileDecisionConfig {
  return mode === 'none' ? { mode: 'none' } : { mode, model: DEFAULT_JEV_MODEL };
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
    platforms: PlatformId[];
  },
  existingCreds: CrealoopCredentials,
  env: NodeJS.ProcessEnv,
  deps: {
    prompter: InitPrompter;
    scanCdpPortsFn: () => Promise<number[]>;
    piKeyResolver: () => string;
  }
): Promise<{
  locale: Locale;
  memoryRoot: string;
  lanes: Record<string, LaneConfig>;
  llm: ProfileLlmConfig;
  decision: ProfileDecisionConfig;
  openrouterApiKey?: string;
  detectedCdpPorts: number[];
  runImmediateAuth: boolean;
}> {
  const ui = deps.prompter;
  ui.intro(t(defaults.locale, 'init.title'));

  const localeChoice = await ui.select({
    message: 'Language / 언어',
    initialValue: defaults.locale,
    options: [
      { value: 'en', label: 'English' },
      { value: 'ko', label: '한국어' }
    ]
  });
  if (ui.isCancel(localeChoice)) {
    throw new Error(t(defaults.locale, 'cli.cancelled'));
  }
  const locale = localeChoice as Locale;

  const platformChoices = await ui.multiselect({
    message:
      locale === 'ko'
        ? '사용할 플랫폼을 선택하세요 (1개 이상)'
        : 'Select 1+ platforms to configure',
    initialValues: defaults.platforms,
    required: true,
    options: [
      { value: 'youtube', label: 'YouTube', hint: `yt-${locale}` },
      { value: 'instagram', label: 'Instagram', hint: `ig-${locale}` },
      { value: 'x', label: 'X (Twitter)', hint: `x-${locale}` },
      { value: 'threads', label: 'Threads', hint: `threads-${locale}` },
      { value: 'tiktok', label: 'TikTok', hint: `tt-${locale} (CSV/manual)` },
      { value: 'reddit', label: 'Reddit', hint: `reddit-${locale} (CSV/manual)` },
      { value: 'linkedin', label: 'LinkedIn', hint: `linkedin-${locale} (CSV/manual)` },
      { value: 'facebook', label: 'Facebook', hint: `fb-${locale} (CSV/manual)` },
      { value: 'custom', label: 'Custom / Manual CSV', hint: `custom-${locale}` }
    ]
  });
  if (ui.isCancel(platformChoices)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }
  const selectedPlatforms = (Array.isArray(platformChoices) ? platformChoices : []) as PlatformId[];
  const lanes = buildLanesForPlatforms(
    selectedPlatforms.length > 0 ? selectedPlatforms : defaults.platforms,
    locale
  );

  const memInput = await ui.text({
    message: locale === 'ko' ? '메모리 미러 경로' : 'Memory mirror directory',
    initialValue: defaults.memoryRoot
  });
  if (ui.isCancel(memInput)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }
  const memTrimmed = typeof memInput === 'string' ? memInput.trim() : '';
  const memoryRoot = path.resolve(memTrimmed || defaults.memoryRoot);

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

  const llmChoice = await ui.select({
    message: locale === 'ko' ? 'LLM 어댑터 선택' : 'Select LLM adapter',
    initialValue: detectedClis.length > 0 ? `cli:${detectedClis[0].id}` : 'none',
    options: llmOptions
  });
  if (ui.isCancel(llmChoice)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }

  let llm: ProfileLlmConfig = { mode: 'none' };
  const llmStr = String(llmChoice);
  if (llmStr.startsWith('cli:')) {
    llm = { mode: 'cli', cli_tool: llmStr.slice(4) };
  } else if (llmStr.startsWith('api:')) {
    llm = { mode: 'api', provider: llmStr.slice(4) };
  }

  let piOpenRouterReady = false;
  try {
    piOpenRouterReady = Boolean(deps.piKeyResolver().trim());
  } catch {
    piOpenRouterReady = false;
  }
  const openrouterKeyReady = Boolean(
    resolveSecretValue(existingCreds.decision?.openrouter_api_key ?? '', env) ||
      env.OPENROUTER_API_KEY?.trim()
  );

  const decisionChoice = await ui.select({
    message:
      locale === 'ko'
        ? 'Jev 의미 기반 QA 판별기 설정 (decision.mode)'
        : 'Configure Jev Semantic QA (decision.mode)',
    initialValue: piOpenRouterReady ? 'pi' : openrouterKeyReady ? 'openrouter' : 'none',
    options: [
      {
        value: 'pi',
        label: 'pi (~typesafe/jev-latest)',
        hint: piOpenRouterReady
          ? locale === 'ko'
            ? 'Pi OpenRouter 인증 준비됨'
            : 'Pi OpenRouter auth ready'
          : locale === 'ko'
            ? 'pi openrouter 로그인 필요'
            : 'requires Pi OpenRouter auth'
      },
      {
        value: 'openrouter',
        label: 'openrouter (API key)',
        hint: openrouterKeyReady
          ? locale === 'ko'
            ? 'OPENROUTER_API_KEY 감지됨'
            : 'OPENROUTER_API_KEY ready'
          : DEFAULT_JEV_MODEL
      },
      {
        value: 'none',
        label:
          locale === 'ko'
            ? 'none — 1단계 결정론적 QA 게이트만 사용'
            : 'none (deterministic gates only)'
      }
    ]
  });
  if (ui.isCancel(decisionChoice)) {
    throw new Error(t(locale, 'cli.cancelled'));
  }

  const decisionMode = parseDecisionMode(String(decisionChoice));
  const decision = toDecisionConfig(decisionMode);
  let openrouterApiKey: string | undefined;
  if (decisionMode === 'openrouter' && !openrouterKeyReady) {
    const keyInput = await ui.password({
      message:
        locale === 'ko'
          ? 'OpenRouter API 키 입력 (또는 env:OPENROUTER_API_KEY, 건너뛰려면 Enter)'
          : 'OpenRouter API key (or env:OPENROUTER_API_KEY, press Enter to skip)'
    });
    if (ui.isCancel(keyInput)) {
      throw new Error(t(locale, 'cli.cancelled'));
    }
    const trimmed = typeof keyInput === 'string' ? keyInput.trim() : '';
    if (trimmed) {
      openrouterApiKey = trimmed;
    }
  }

  let detectedCdpPorts: number[] = [];
  try {
    detectedCdpPorts = await deps.scanCdpPortsFn();
  } catch {
    detectedCdpPorts = [];
  }

  const laneSummary = Object.keys(lanes).join(', ');
  const cdpMsg =
    detectedCdpPorts.length > 0
      ? locale === 'ko'
        ? `감지된 로그인 브라우저 CDP 포트: ${detectedCdpPorts.join(', ')}\n생성될 레인: ${laneSummary}`
        : `Detected open CDP browser port(s): ${detectedCdpPorts.join(', ')}\nLanes: ${laneSummary}`
      : locale === 'ko'
        ? `9222-9229 범위에서 열려 있는 CDP 포트를 찾지 못했습니다.\n생성될 레인: ${laneSummary}`
        : `No open CDP browser port detected on 9222-9229.\nLanes: ${laneSummary}`;
  ui.note(cdpMsg, locale === 'ko' ? '브라우저 CDP 점검' : 'Browser CDP Scan');

  const hasBrowserPlatforms = Object.values(lanes).some((cfg) =>
    TIER1_BROWSER_PLATFORMS.has(cfg.platform)
  );
  let runImmediateAuth = false;
  if (hasBrowserPlatforms) {
    const confirmAuth = await ui.confirm({
      message:
        detectedCdpPorts.length > 0
          ? locale === 'ko'
            ? `감지된 CDP 포트(${detectedCdpPorts.join(', ')})에서 브라우저 세션 인증을 지금 확인할까요?`
            : `Run immediate browser auth check using CDP port(s) ${detectedCdpPorts.join(', ')}?`
          : locale === 'ko'
            ? '지금 브라우저 세션 인증(auth)을 실행할까요? (나중에 "crealoop auth"로 실행 가능)'
            : 'Run browser auth check now? (You can also run "crealoop auth" later)',
      initialValue: detectedCdpPorts.length > 0
    });
    runImmediateAuth = !ui.isCancel(confirmAuth) && Boolean(confirmAuth);
  }

  return {
    locale,
    memoryRoot,
    lanes,
    llm,
    decision,
    ...(openrouterApiKey ? { openrouterApiKey } : {}),
    detectedCdpPorts,
    runImmediateAuth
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

  let lanes: Record<string, LaneConfig> =
    opts.lanes ??
    (opts.platforms && opts.platforms.length > 0
      ? buildLanesForPlatforms(opts.platforms, locale)
      : { [`x-${locale}`]: buildDefaultLaneConfig('x', `x-${locale}`, locale) });
  let llm: ProfileLlmConfig = opts.llm ?? { mode: 'none' };
  let decision: ProfileDecisionConfig | undefined =
    opts.decision ?? (opts.decisionMode ? toDecisionConfig(opts.decisionMode) : undefined);

  const existingCreds = loadCredentials(credentialsPath);
  const shouldPrompt =
    !opts.nonInteractive &&
    !opts.importStatePath &&
    Boolean(opts.prompter || (process.stdin.isTTY && process.stdout.isTTY));

  let openrouterApiKey: string | undefined;
  let detectedCdpPorts: number[] | undefined;
  let runImmediateAuth = false;
  const ui: InitPrompter | undefined = opts.prompter ?? (shouldPrompt ? clack : undefined);

  if (shouldPrompt && ui) {
    const defaultPlatforms = Array.from(
      new Set(Object.values(lanes).map((cfg) => cfg.platform))
    );
    const prompted = await promptInteractiveInit(
      {
        locale,
        memoryRoot,
        platforms: defaultPlatforms.length > 0 ? defaultPlatforms : ['x']
      },
      existingCreds,
      env,
      {
        prompter: ui,
        scanCdpPortsFn: opts.scanCdpPortsFn ?? (() => scanOpenCdpPorts(9222, 9229)),
        piKeyResolver: opts.piKeyResolver ?? (() => resolvePiOpenRouterKey())
      }
    );
    locale = prompted.locale;
    memoryRoot = prompted.memoryRoot;
    lanes = prompted.lanes;
    llm = prompted.llm;
    decision = prompted.decision;
    openrouterApiKey = prompted.openrouterApiKey;
    detectedCdpPorts = prompted.detectedCdpPorts;
    runImmediateAuth = prompted.runImmediateAuth;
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
        llm,
        ...(decision ? { decision } : {})
      }
    }
  };
  saveConfig(configPath, nextConfig);

  const nextCreds = openrouterApiKey
    ? {
        ...existingCreds,
        decision: {
          ...existingCreds.decision,
          openrouter_api_key: openrouterApiKey
        }
      }
    : existingCreds;
  saveCredentials(credentialsPath, nextCreds);

  const gitCheckDir = opts.workspace ? path.resolve(opts.workspace) : process.cwd();
  const gitignore = ensureGitignoreEntries(gitCheckDir);

  let authChecks: Array<{ platform: PlatformId; ok: boolean; message: string }> | undefined;
  if (runImmediateAuth) {
    const authFn = opts.runAuthFn ?? runAuth;
    const browserPlatforms = Array.from(
      new Set(
        Object.values(lanes)
          .map((cfg) => cfg.platform)
          .filter((p) => TIER1_BROWSER_PLATFORMS.has(p))
      )
    );
    authChecks = [];
    for (const targetPlatform of browserPlatforms) {
      try {
        const authRes = await authFn({
          workspace: opts.workspace,
          configPath,
          credentialsPath,
          stateDir,
          profileName,
          langOverride: locale,
          target: targetPlatform,
          timeoutMs: detectedCdpPorts && detectedCdpPorts.length > 0 ? 15_000 : 120_000,
          prompter: ui,
          env,
          onStatus: (msg) => ui?.note(msg, targetPlatform)
        });
        authChecks.push({
          platform: targetPlatform,
          ok: authRes.ok,
          message: authRes.message
        });
      } catch (err: unknown) {
        authChecks.push({
          platform: targetPlatform,
          ok: false,
          message: err instanceof Error ? err.message : String(err)
        });
      }
    }
    if (ui && authChecks.length > 0) {
      ui.note(
        formatAuthCheckLines(authChecks).join('\n'),
        locale === 'ko' ? '브라우저 인증 결과' : 'Browser Auth Results'
      );
    }
  }

  return {
    ok: true,
    configPath,
    credentialsPath,
    stateDir,
    memoryRoot,
    locale,
    profile: profileName,
    lanes: Object.keys(lanes),
    ...(decision ? { decision } : {}),
    ...(detectedCdpPorts !== undefined ? { detectedCdpPorts } : {}),
    ...(authChecks !== undefined ? { authChecks } : {}),
    gitignore,
    imported
  };
}
