import fs from 'node:fs';
import { getActiveProfile, loadConfig, saveConfig } from '../core/config.js';
import { loadCredentials } from '../core/credentials.js';
import { resolveCrealoopPaths } from '../core/paths.js';
import { initStateDir } from '../core/state.js';
import { detectLocale, t } from '../i18n/index.js';
import { createExtensibleProvider, isExtensiblePlatformId } from '../providers/extensible.js';
import { getPlatformDefaults } from '../providers/manual-csv.js';
import { defaultProviderRegistry, type ProviderRegistry } from '../providers/registry.js';
import type {
  LaneConfig,
  Locale,
  NormalizedPostSnapshot,
  PlatformId,
  ProviderAdapter,
  ProviderAuthMode
} from '../types.js';

/** Summary item emitted by `crealoop provider list`. */
export interface ProviderSummary {
  id: PlatformId;
  tier: 'tier1' | 'extensible';
  evidenceStatus: 'verified' | 'skeleton';
  authModes: ProviderAuthMode[];
  defaultWindowHours: number;
  defaultMinSample: number;
}

/** Options for `runProvider()`. */
export interface RunProviderOptions {
  action?: 'list' | 'add' | 'test';
  target?: string;
  lane?: string;
  kpi?: string;
  windowHours?: number;
  minSample?: number;
  handle?: string;
  csvPath?: string;
  manualInput?: Partial<NormalizedPostSnapshot>[];
  workspace?: string;
  profileName?: string;
  langOverride?: string;
  registry?: ProviderRegistry;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Result returned by `runProvider()`. */
export interface RunProviderResult {
  ok: boolean;
  action: 'list' | 'add' | 'test';
  locale: Locale;
  providers: ProviderSummary[];
  addedLane?: string;
  providerId?: PlatformId;
  evidenceStatus?: 'verified' | 'skeleton';
  authOk?: boolean;
  collectStatus?: string;
  postsCount?: number;
  message: string;
}

const KNOWN_PLATFORMS: readonly PlatformId[] = [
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

function summarizeProvider(adapter: ProviderAdapter): ProviderSummary {
  const withStatus = adapter as ProviderAdapter & { evidence_status?: 'verified' | 'skeleton' };
  const evidenceStatus =
    withStatus.evidence_status ?? (adapter.tier === 'extensible' ? 'skeleton' : 'verified');
  return {
    id: adapter.id,
    tier: adapter.tier,
    evidenceStatus,
    authModes: [...adapter.authModes],
    defaultWindowHours: adapter.defaultWindowHours,
    defaultMinSample: adapter.defaultMinSample
  };
}

function normalizePlatformTarget(target: string | undefined): PlatformId | null {
  if (!target) return null;
  const trimmed = target.trim().toLowerCase();
  if ((KNOWN_PLATFORMS as readonly string[]).includes(trimmed)) {
    return trimmed as PlatformId;
  }
  return null;
}

/**
 * Manage built-in and extensible platform provider slots (`list`, `add`, `test`).
 */
export async function runProvider(opts: RunProviderOptions = {}): Promise<RunProviderResult> {
  const action = opts.action ?? 'list';
  const registry = opts.registry ?? defaultProviderRegistry;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const paths = resolveCrealoopPaths({ workspace: opts.workspace, env, platform });

  let configLocale: string | undefined = opts.langOverride;
  if (!configLocale && fs.existsSync(paths.configPath)) {
    try {
      configLocale = loadConfig(paths.configPath).locale;
    } catch {
      // Fall back to environment locale if config cannot be read.
    }
  }
  const locale = detectLocale(env, configLocale);
  const providers = registry.listProviders().map(summarizeProvider);

  if (action === 'list') {
    return {
      ok: true,
      action: 'list',
      locale,
      providers,
      message: t(locale, 'provider.listed', { count: providers.length })
    };
  }

  if (action === 'add') {
    const platformId = normalizePlatformTarget(opts.target);
    if (!platformId) {
      return {
        ok: false,
        action: 'add',
        locale,
        providers,
        message: `Unsupported provider "${opts.target ?? ''}". Supported: ${KNOWN_PLATFORMS.join(', ')}`
      };
    }

    if (!fs.existsSync(paths.configPath)) {
      return {
        ok: false,
        action: 'add',
        locale,
        providers,
        message: `crealoop is not initialized at ${paths.configPath}. Run "crealoop init" first.`
      };
    }

    if (isExtensiblePlatformId(platformId) && !registry.hasProvider(platformId)) {
      registry.registerProvider(createExtensibleProvider(platformId));
    }

    const cfg = loadConfig(paths.configPath);
    const profile = getActiveProfile(cfg, opts.profileName);
    const laneName = opts.lane?.trim() || `${platformId}-main`;
    const defaults = getPlatformDefaults(platformId, laneName);

    const laneConfig: LaneConfig = {
      platform: platformId,
      kpi: opts.kpi || defaults.kpi,
      golden_window_hours: opts.windowHours ?? defaults.windowHours,
      min_sample: opts.minSample ?? defaults.minSample,
      enabled: true,
      ...(opts.handle ? { handle: opts.handle } : {})
    };

    profile.lanes[laneName] = laneConfig;
    saveConfig(paths.configPath, cfg);
    const stateDir = profile.state_dir ?? paths.stateDir;
    initStateDir(stateDir, Object.keys(profile.lanes));

    const updatedProviders = registry.listProviders().map(summarizeProvider);
    const summary = updatedProviders.find((p) => p.id === platformId);
    return {
      ok: true,
      action: 'add',
      locale,
      providers: updatedProviders,
      addedLane: laneName,
      providerId: platformId,
      evidenceStatus: summary?.evidenceStatus ?? 'skeleton',
      message: `Added lane "${laneName}" for provider "${platformId}" (${summary?.evidenceStatus ?? 'skeleton'})`
    };
  }

  // action === 'test'
  const targetTrimmed = opts.target?.trim();
  const platformId = targetTrimmed ? normalizePlatformTarget(targetTrimmed) : 'custom';
  let adapter =
    platformId !== null
      ? registry.getProvider(platformId)
      : registry.getProvider(targetTrimmed ?? '');
  if (!adapter && platformId !== null && isExtensiblePlatformId(platformId)) {
    adapter = createExtensibleProvider(platformId);
    registry.registerProvider(adapter);
  }
  if (!adapter) {
    return {
      ok: false,
      action: 'test',
      locale,
      providers,
      message: `Unknown or unregistered provider "${opts.target ?? ''}". Supported: ${KNOWN_PLATFORMS.join(', ')}`
    };
  }

  const effectivePlatform: PlatformId = platformId ?? adapter.id;
  const creds = fs.existsSync(paths.credentialsPath)
    ? loadCredentials(paths.credentialsPath)
    : {};
  const lane = opts.lane?.trim() || `${effectivePlatform}-test`;
  const defaults = getPlatformDefaults(effectivePlatform, lane);
  const ctx = {
    lane,
    laneConfig: {
      platform: effectivePlatform,
      kpi: opts.kpi || defaults.kpi,
      golden_window_hours: opts.windowHours ?? defaults.windowHours,
      min_sample: opts.minSample ?? defaults.minSample
    },
    credentials: creds,
    csvPath: opts.csvPath,
    manualInput: opts.manualInput
  };

  const auth = await adapter.verifyAuth(ctx);
  const collected = await adapter.collectOwnPosts(ctx);
  const summary = summarizeProvider(adapter);
  const ok = auth.ok && collected.status === 'ok';

  return {
    ok,
    action: 'test',
    locale,
    providers,
    providerId: adapter.id,
    evidenceStatus: summary.evidenceStatus,
    authOk: auth.ok,
    collectStatus: collected.status,
    postsCount: collected.posts.length,
    message: ok
      ? `Provider "${adapter.id}" (${adapter.tier}/${summary.evidenceStatus}) OK — ${collected.posts.length} posts parsed`
      : `Provider "${adapter.id}" test failed: ${collected.error ?? auth.reason ?? collected.status}`
  };
}
