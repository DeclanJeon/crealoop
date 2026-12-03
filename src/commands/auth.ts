import fs from 'node:fs';
import path from 'node:path';
import * as clack from '@clack/prompts';
import {
  runAuthRepair,
  runBrowserSessionAuth,
  type BrowserSessionAuthOptions
} from '../auth/browser-auth.js';
import { refreshGoogleOAuthToken, runGuidedYouTubeOAuth } from '../auth/guided-oauth.js';
import {
  createBrowserDriver,
  type BrowserDriver,
  type BrowserPage
} from '../browser/driver.js';
import { getActiveProfile, loadConfig, saveConfig } from '../core/config.js';
import {
  loadCredentials,
  maskSecret,
  resolveSecretValue,
  saveCredentials
} from '../core/credentials.js';
import { resolveCrealoopPaths } from '../core/paths.js';
import { detectLocale, t } from '../i18n/index.js';
import { InstagramProvider } from '../providers/instagram.js';
import { checkMetaTokenExpiry, isTokenExpired } from '../providers/network-dom-helpers.js';
import { defaultProviderRegistry, getProvider } from '../providers/registry.js';
import { ThreadsProvider } from '../providers/threads.js';
import { XProvider } from '../providers/x.js';
import { YouTubeProvider, type YouTubeChannelInfo } from '../providers/youtube.js';
import type {
  CrealoopConfig,
  CrealoopCredentials,
  HealthState,
  LaneConfig,
  Locale,
  PlatformId,
  ProfileConfig,
  ProviderAdapter
} from '../types.js';

const BUILTIN_PLATFORMS: readonly PlatformId[] = [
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

/** Minimal interactive prompter contract used by `runAuth()`. */
export interface AuthPrompter {
  select: typeof clack.select;
  text: typeof clack.text;
  password: typeof clack.password;
  isCancel: typeof clack.isCancel;
}

/** Input options for `runAuth()`. */
export interface RunAuthOptions {
  workspace?: string;
  configPath?: string;
  credentialsPath?: string;
  stateDir?: string;
  profileName?: string;
  langOverride?: string;
  target?: string;
  api?: boolean;
  token?: string;
  userId?: string;
  channelId?: string;
  expiresAt?: string;
  downloadsDir?: string;
  callbackPort?: number;
  timeoutMs?: number;
  driver?: BrowserDriver;
  openUrl?: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  checkLoggedIn?: (page?: BrowserPage) => Promise<boolean> | boolean;
  prompter?: AuthPrompter;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onStatus?: (message: string) => void;
}

/** Structured result returned by `runAuth()`. */
export interface RunAuthResult {
  ok: boolean;
  mode: 'repair' | 'browser' | 'api';
  target: string;
  locale: Locale;
  message: string;
  repairedPlatforms?: string[];
  apiExpiredPlatforms?: string[];
  channelId?: string;
  channels?: YouTubeChannelInfo[];
  maskedToken?: string;
}

function isSupportedPlatform(target: string): target is PlatformId {
  return (
    (BUILTIN_PLATFORMS as readonly string[]).includes(target) ||
    defaultProviderRegistry.hasProvider(target)
  );
}

function resolveConfiguredCdpPort(
  profile: ProfileConfig,
  env: NodeJS.ProcessEnv
): number | undefined {
  if (
    typeof profile.cdp_port === 'number' &&
    Number.isInteger(profile.cdp_port) &&
    profile.cdp_port > 0 &&
    profile.cdp_port <= 65535
  ) {
    return profile.cdp_port;
  }
  const raw = env.CREALOOP_CDP_PORT;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return undefined;
}

function readHealthState(healthPath: string): HealthState {
  if (!fs.existsSync(healthPath)) {
    return {
      status: 'ok',
      consecutive_parser_failures: 0,
      updated_at: new Date().toISOString()
    };
  }
  try {
    return JSON.parse(fs.readFileSync(healthPath, 'utf8')) as HealthState;
  } catch {
    return {
      status: 'parser_error',
      consecutive_parser_failures: 0,
      updated_at: new Date().toISOString()
    };
  }
}

function writeHealthState(healthPath: string, health: HealthState): void {
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  fs.writeFileSync(healthPath, `${JSON.stringify(health, null, 2)}\n`, 'utf8');
}

function detectExpiredCredentialPlatforms(creds: CrealoopCredentials): PlatformId[] {
  const expired: PlatformId[] = [];
  if (creds.youtube?.access_token && isTokenExpired(creds.youtube.expires_at)) {
    expired.push('youtube');
  }
  if (creds.instagram?.access_token && checkMetaTokenExpiry(creds.instagram.expires_at).expired) {
    expired.push('instagram');
  }
  if (creds.threads?.access_token && checkMetaTokenExpiry(creds.threads.expires_at).expired) {
    expired.push('threads');
  }
  return expired;
}

function createVerificationProvider(
  target: PlatformId,
  fetchImpl?: typeof fetch
): ProviderAdapter | undefined {
  switch (target) {
    case 'youtube':
      return new YouTubeProvider({ fetchImpl });
    case 'instagram':
      return new InstagramProvider({ fetchImpl });
    case 'x':
      return new XProvider({ fetchImpl });
    case 'threads':
      return new ThreadsProvider({ fetchImpl });
    default:
      return getProvider(target);
  }
}

function findLaneForPlatform(
  lanes: Record<string, LaneConfig>,
  platform: PlatformId
): { lane: string; laneConfig: LaneConfig } {
  for (const [lane, cfg] of Object.entries(lanes)) {
    if (cfg.platform === platform) {
      return { lane, laneConfig: cfg };
    }
  }
  return { lane: platform, laneConfig: { platform } };
}

function pinYouTubeChannel(
  configPath: string,
  config: CrealoopConfig,
  profile: ProfileConfig,
  credentialsPath: string,
  creds: CrealoopCredentials,
  channelId: string,
  platform: NodeJS.Platform
): void {
  const nextCreds: CrealoopCredentials = {
    ...creds,
    youtube: {
      ...creds.youtube,
      channel_id: channelId
    }
  };
  saveCredentials(credentialsPath, nextCreds, platform);

  let changed = false;
  for (const laneCfg of Object.values(profile.lanes)) {
    if (laneCfg.platform === 'youtube' && laneCfg.channel_id !== channelId) {
      laneCfg.channel_id = channelId;
      changed = true;
    }
  }
  if (changed) {
    saveConfig(configPath, config);
  }
}

async function resolveInteractiveAuthTarget(
  ui: AuthPrompter,
  locale: Locale,
  initialApi: boolean
): Promise<{ target: string; api: boolean } | null> {
  const chosenTarget = await ui.select({
    message: t(locale, 'auth.title'),
    options: [
      { value: 'repair', label: 'repair — Re-authenticate expired sessions' },
      { value: 'youtube', label: 'youtube' },
      { value: 'instagram', label: 'instagram' },
      { value: 'x', label: 'x' },
      { value: 'threads', label: 'threads' }
    ]
  });
  if (ui.isCancel(chosenTarget)) {
    return null;
  }

  const target = String(chosenTarget);
  if (target === 'repair' || initialApi) {
    return { target, api: initialApi };
  }

  const chosenMode = await ui.select({
    message: locale === 'ko' ? '인증 방식을 선택하세요' : 'Select authentication mode',
    options: [
      { value: 'browser', label: 'Browser Session (Zero-Key)' },
      { value: 'api', label: 'API / OAuth (--api)' }
    ]
  });
  if (ui.isCancel(chosenMode)) {
    return null;
  }
  return { target, api: chosenMode === 'api' };
}

async function tryRefreshYouTubeCredentials(opts: {
  credentialsPath: string;
  creds: CrealoopCredentials;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const yt = opts.creds.youtube;
  if (!yt?.refresh_token || !yt?.client_id || !yt?.client_secret) {
    return false;
  }
  const clientId = resolveSecretValue(yt.client_id, opts.env);
  const clientSecret = resolveSecretValue(yt.client_secret, opts.env);
  const refreshToken = resolveSecretValue(yt.refresh_token, opts.env);
  if (!clientId || !clientSecret || !refreshToken) {
    return false;
  }
  try {
    const tokens = await refreshGoogleOAuthToken(
      { clientId, clientSecret, refreshToken },
      opts.fetchImpl
    );
    const nextCreds: CrealoopCredentials = {
      ...opts.creds,
      youtube: {
        ...yt,
        access_token: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
        ...(tokens.expiresAt ? { expires_at: tokens.expiresAt } : {})
      }
    };
    saveCredentials(opts.credentialsPath, nextCreds, opts.platform);
    return true;
  } catch {
    return false;
  }
}

async function handleAuthRepair(opts: {
  healthPath: string;
  credentialsPath: string;
  profile: ProfileConfig;
  creds: CrealoopCredentials;
  driver?: BrowserDriver;
  browserProfileDir: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  locale: Locale;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): Promise<RunAuthResult> {
  const health = readHealthState(opts.healthPath);
  const expiredCredPlatforms = detectExpiredCredentialPlatforms(opts.creds);
  const apiExpiredSet = new Set<PlatformId>(expiredCredPlatforms);

  const apiRepaired: PlatformId[] = [];
  const apiNeedsManual: PlatformId[] = [];

  for (const platform of expiredCredPlatforms) {
    if (platform === 'youtube') {
      const refreshed = await tryRefreshYouTubeCredentials({
        credentialsPath: opts.credentialsPath,
        creds: opts.creds,
        env: opts.env,
        platform: opts.platform,
        fetchImpl: opts.fetchImpl
      });
      if (refreshed) {
        apiRepaired.push('youtube');
      } else {
        apiNeedsManual.push('youtube');
      }
    } else {
      apiNeedsManual.push(platform);
    }
  }

  const healthAffected = (health.affected_platforms ?? []).filter((p) => p !== 'custom');
  const browserAffected = healthAffected.filter((p) => !apiExpiredSet.has(p));
  const browserLanes = Object.fromEntries(
    Object.entries(opts.profile.lanes).filter(([, cfg]) => !apiExpiredSet.has(cfg.platform))
  );

  const shouldRunBrowserRepair =
    health.status === 'auth_expired' &&
    (healthAffected.length > 0
      ? browserAffected.length > 0
      : Object.keys(browserLanes).length > 0);

  let browserRepaired: string[] = [];
  if (shouldRunBrowserRepair) {
    const ownsDriver = !opts.driver;
    const cdpPort = resolveConfiguredCdpPort(opts.profile, opts.env);
    const driver =
      opts.driver ??
      (await createBrowserDriver(opts.profile.browser_driver ?? 'auto', {
        profileDir: opts.browserProfileDir,
        ...(cdpPort !== undefined ? { cdpPort } : {}),
        env: opts.env,
        platform: opts.platform
      }));

    try {
      const browserHealth: HealthState =
        healthAffected.length > 0
          ? { ...health, affected_platforms: browserAffected }
          : health;
      browserRepaired = await runAuthRepair(browserHealth, browserLanes, driver, {
        timeoutMs: opts.timeoutMs
      });
    } finally {
      if (ownsDriver) {
        await driver.close?.();
      }
    }
  }

  const allRepaired = Array.from(new Set<string>([...apiRepaired, ...browserRepaired]));
  const repairedSet = new Set<string>(allRepaired);
  const remainingAffected = Array.from(
    new Set<PlatformId>([
      ...healthAffected.filter((p) => !repairedSet.has(p)),
      ...apiNeedsManual
    ])
  );

  if (allRepaired.length > 0 || apiNeedsManual.length > 0 || health.status === 'auth_expired') {
    let nextHealth: HealthState;
    if (health.status === 'auth_expired') {
      if (remainingAffected.length === 0 && apiNeedsManual.length === 0 && allRepaired.length > 0) {
        nextHealth = {
          status: 'ok',
          consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
          updated_at: new Date().toISOString()
        };
      } else {
        nextHealth = {
          status: 'auth_expired',
          consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
          ...(health.last_error !== undefined ? { last_error: health.last_error } : {}),
          ...(remainingAffected.length > 0 ? { affected_platforms: remainingAffected } : {}),
          updated_at: new Date().toISOString()
        };
      }
    } else {
      // Preserve non-auth health statuses (e.g. parser_error, circuit_breaker_tripped)
      nextHealth = {
        status: health.status,
        consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
        ...(health.last_error !== undefined ? { last_error: health.last_error } : {}),
        ...(remainingAffected.length > 0 ? { affected_platforms: remainingAffected } : {}),
        updated_at: new Date().toISOString()
      };
    }

    if (fs.existsSync(opts.healthPath) || health.status === 'auth_expired' || remainingAffected.length > 0) {
      writeHealthState(opts.healthPath, nextHealth);
    }
  }

  if (apiNeedsManual.length > 0) {
    const guidance = apiNeedsManual.map((p) => `crealoop auth ${p} --api`).join(', ');
    const prefix =
      allRepaired.length > 0
        ? `${t(opts.locale, 'auth.repair_done', { platforms: allRepaired.join(', ') })} `
        : '';
    return {
      ok: false,
      mode: 'repair',
      target: 'repair',
      locale: opts.locale,
      repairedPlatforms: allRepaired,
      apiExpiredPlatforms: apiNeedsManual,
      message: `${prefix}Expired API credentials require renewal: run "${guidance}".`
    };
  }

  if (allRepaired.length > 0) {
    return {
      ok: true,
      mode: 'repair',
      target: 'repair',
      locale: opts.locale,
      repairedPlatforms: allRepaired,
      message: t(opts.locale, 'auth.repair_done', { platforms: allRepaired.join(', ') })
    };
  }

  if (health.status === 'auth_expired') {
    return {
      ok: false,
      mode: 'repair',
      target: 'repair',
      locale: opts.locale,
      repairedPlatforms: [],
      message: t(opts.locale, 'auth.repair_none')
    };
  }

  return {
    ok: true,
    mode: 'repair',
    target: 'repair',
    locale: opts.locale,
    repairedPlatforms: [],
    message: t(opts.locale, 'auth.repair_none')
  };
}

async function handleApiAuth(opts: {
  target: PlatformId;
  runOpts: RunAuthOptions;
  configPath: string;
  config: CrealoopConfig;
  profile: ProfileConfig;
  credentialsPath: string;
  creds: CrealoopCredentials;
  browserProfileDir: string;
  locale: Locale;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  ui?: AuthPrompter;
  isInteractive: boolean;
}): Promise<RunAuthResult> {
  if (opts.target === 'youtube') {
    const ownsDriver = !opts.runOpts.driver && !opts.runOpts.openUrl;
    const cdpPort = resolveConfiguredCdpPort(opts.profile, opts.env);
    const driver =
      opts.runOpts.driver ??
      (opts.runOpts.openUrl
        ? undefined
        : await createBrowserDriver(opts.profile.browser_driver ?? 'auto', {
            profileDir: opts.browserProfileDir,
            ...(cdpPort !== undefined ? { cdpPort } : {}),
            env: opts.env,
            platform: opts.platform
          }));

    try {
      const oauthRes = await runGuidedYouTubeOAuth({
        credentialsPath: opts.credentialsPath,
        configPath: opts.configPath,
        profileName: opts.runOpts.profileName,
        downloadsDir: opts.runOpts.downloadsDir,
        driver,
        openUrl: opts.runOpts.openUrl,
        callbackPort: opts.runOpts.callbackPort,
        timeoutMs: opts.runOpts.timeoutMs,
        fetchImpl: opts.runOpts.fetchImpl,
        channelId: opts.runOpts.channelId,
        env: opts.env,
        platform: opts.platform,
        onStatus: opts.runOpts.onStatus
      });

      return {
        ok: true,
        mode: 'api',
        target: opts.target,
        locale: opts.locale,
        ...(oauthRes.channelId ? { channelId: oauthRes.channelId } : {}),
        channels: oauthRes.channels,
        message: t(opts.locale, 'auth.ok', { platform: opts.target })
      };
    } finally {
      if (ownsDriver && driver) {
        await driver.close?.();
      }
    }
  }

  let token = opts.runOpts.token?.trim() ?? '';
  if (!token && opts.isInteractive && opts.ui) {
    const entered = await opts.ui.password({
      message:
        opts.locale === 'ko'
          ? `${opts.target} API 토큰 또는 env:VAR_NAME 입력`
          : `Enter ${opts.target} API token (or env:VAR_NAME)`
    });
    if (opts.ui.isCancel(entered)) {
      return {
        ok: false,
        mode: 'api',
        target: opts.target,
        locale: opts.locale,
        message: t(opts.locale, 'cli.cancelled')
      };
    }
    token = String(entered).trim();
  }

  if (!token) {
    return {
      ok: false,
      mode: 'api',
      target: opts.target,
      locale: opts.locale,
      message: `Missing API token for ${opts.target}; pass --token <value|env:VAR_NAME>.`
    };
  }

  const resolvedToken = resolveSecretValue(token, opts.env);
  if (!resolvedToken) {
    return {
      ok: false,
      mode: 'api',
      target: opts.target,
      locale: opts.locale,
      message: token.startsWith('env:')
        ? `Environment variable "${token.slice(4).trim()}" is not set or empty.`
        : `Missing API token for ${opts.target}.`
    };
  }

  const withPlatformToken = (
    baseCreds: CrealoopCredentials,
    storedOrResolvedToken: string
  ): CrealoopCredentials => {
    const updated: CrealoopCredentials = { ...baseCreds };
    if (opts.target === 'instagram') {
      updated.instagram = {
        ...updated.instagram,
        access_token: storedOrResolvedToken,
        ...(opts.runOpts.userId ? { user_id: opts.runOpts.userId } : {}),
        ...(opts.runOpts.expiresAt ? { expires_at: opts.runOpts.expiresAt } : {})
      };
    } else if (opts.target === 'threads') {
      updated.threads = {
        ...updated.threads,
        access_token: storedOrResolvedToken,
        ...(opts.runOpts.userId ? { user_id: opts.runOpts.userId } : {}),
        ...(opts.runOpts.expiresAt ? { expires_at: opts.runOpts.expiresAt } : {})
      };
    } else if (opts.target === 'x') {
      updated.x = {
        ...updated.x,
        bearer_token: storedOrResolvedToken
      };
    } else {
      updated.providers = {
        ...(updated.providers ?? {}),
        [opts.target]: {
          ...(updated.providers?.[opts.target] ?? {}),
          api_token: storedOrResolvedToken
        }
      };
    }
    return updated;
  };

  const nextCreds = withPlatformToken(opts.creds, token);
  const verifyCreds = withPlatformToken(opts.creds, resolvedToken);

  const provider = createVerificationProvider(opts.target, opts.runOpts.fetchImpl);
  const { lane, laneConfig } = findLaneForPlatform(opts.profile.lanes, opts.target);
  let channelId: string | undefined;

  if (provider) {
    const verifyRes = await provider.verifyAuth({
      lane,
      laneConfig,
      credentials: verifyCreds
    });
    if (!verifyRes.ok) {
      return {
        ok: false,
        mode: 'api',
        target: opts.target,
        locale: opts.locale,
        message: `Authentication verification failed for ${opts.target}: ${verifyRes.reason ?? 'unknown'}`
      };
    }
    channelId = verifyRes.channelId;
  }

  saveCredentials(opts.credentialsPath, nextCreds, opts.platform);

  return {
    ok: true,
    mode: 'api',
    target: opts.target,
    locale: opts.locale,
    ...(channelId ? { channelId } : {}),
    maskedToken: maskSecret(resolvedToken),
    message: t(opts.locale, 'auth.ok', { platform: opts.target })
  };
}

/**
 * Authenticate a single platform via visible browser login (`Zero-Key`),
 * repair expired browser sessions (`repair`), or configure API/OAuth credentials (`--api`).
 */
export async function runAuth(opts: RunAuthOptions = {}): Promise<RunAuthResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const paths = resolveCrealoopPaths({ workspace: opts.workspace, env, platform });
  const configPath = opts.configPath ?? paths.configPath;
  const credentialsPath = opts.credentialsPath ?? paths.credentialsPath;

  if (!fs.existsSync(configPath)) {
    throw new Error(
      `crealoop is not initialized at ${configPath}. Run "crealoop init" first.`
    );
  }

  const config = loadConfig(configPath);
  const profile = getActiveProfile(config, opts.profileName);
  const stateDir = opts.stateDir ?? profile.state_dir ?? paths.stateDir;
  const locale = detectLocale(env, opts.langOverride ?? config.locale);
  const creds = loadCredentials(credentialsPath);
  const healthPath = path.join(stateDir, 'queue', 'health.json');

  const isInteractive = Boolean(
    opts.prompter || (process.stdin.isTTY && process.stdout.isTTY)
  );
  const ui: AuthPrompter | undefined = opts.prompter ?? (isInteractive ? clack : undefined);

  let target = opts.target?.trim().toLowerCase() ?? '';
  let apiMode = Boolean(opts.api);

  if (!target) {
    if (ui) {
      const picked = await resolveInteractiveAuthTarget(ui, locale, apiMode);
      if (!picked) {
        return {
          ok: false,
          mode: apiMode ? 'api' : 'browser',
          target: '',
          locale,
          message: t(locale, 'cli.cancelled')
        };
      }
      target = picked.target;
      apiMode = picked.api;
    } else {
      return {
        ok: false,
        mode: apiMode ? 'api' : 'browser',
        target: '',
        locale,
        message: 'Specify an auth target: youtube, instagram, x, threads, <provider>, or repair.'
      };
    }
  }

  if (target === 'repair') {
    return handleAuthRepair({
      healthPath,
      credentialsPath,
      profile,
      creds,
      driver: opts.driver,
      browserProfileDir: paths.browserProfileDir,
      timeoutMs: opts.timeoutMs,
      fetchImpl: opts.fetchImpl,
      locale,
      env,
      platform
    });
  }

  if (!isSupportedPlatform(target)) {
    return {
      ok: false,
      mode: apiMode ? 'api' : 'browser',
      target,
      locale,
      message: `Unsupported auth platform "${target}".`
    };
  }

  if (apiMode) {
    return handleApiAuth({
      target,
      runOpts: opts,
      configPath,
      config,
      profile,
      credentialsPath,
      creds,
      browserProfileDir: paths.browserProfileDir,
      locale,
      env,
      platform,
      ui,
      isInteractive
    });
  }

  if (target === 'custom') {
    return {
      ok: true,
      mode: 'browser',
      target,
      locale,
      message: t(locale, 'auth.ok', { platform: target })
    };
  }

  const ownsDriver = !opts.driver;
  const cdpPort = resolveConfiguredCdpPort(profile, env);
  const driver =
    opts.driver ??
    (await createBrowserDriver(profile.browser_driver ?? 'auto', {
      profileDir: paths.browserProfileDir,
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      env,
      platform
    }));

  try {
    opts.onStatus?.(t(locale, 'auth.browser_waiting'));

    const selectChannel: BrowserSessionAuthOptions['selectChannel'] =
      target === 'youtube' && ui && !opts.channelId
        ? async (channels) => {
            if (channels.length <= 1) return channels[0]?.id;
            const choice = await ui.select({
              message:
                locale === 'ko'
                  ? '고정할 YouTube 채널을 선택하세요'
                  : 'Select YouTube channel to pin',
              options: channels.map((c) => ({
                value: c.id,
                label: `${c.title} (${c.id})`
              }))
            });
            return ui.isCancel(choice) ? undefined : String(choice);
          }
        : undefined;

    const sessionRes = await runBrowserSessionAuth(target, driver, opts.checkLoggedIn, {
      timeoutMs: opts.timeoutMs,
      selectChannel
    });

    if (!sessionRes.ok) {
      return {
        ok: false,
        mode: 'browser',
        target,
        locale,
        message: `Browser authentication failed or timed out for ${target}.`
      };
    }

    const pinnedChannelId = opts.channelId ?? sessionRes.channelId;
    if (target === 'youtube' && pinnedChannelId) {
      pinYouTubeChannel(
        configPath,
        config,
        profile,
        credentialsPath,
        creds,
        pinnedChannelId,
        platform
      );
    }

    return {
      ok: true,
      mode: 'browser',
      target,
      locale,
      ...(pinnedChannelId ? { channelId: pinnedChannelId } : {}),
      ...(sessionRes.channels ? { channels: sessionRes.channels } : {}),
      message: t(locale, 'auth.ok', { platform: target })
    };
  } finally {
    if (ownsDriver) {
      await driver.close?.();
    }
  }
}
