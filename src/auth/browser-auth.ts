import type { BrowserDriver, BrowserPage } from '../browser/driver.js';
import { asRecord, detectAuthExpired, pickString } from '../providers/network-dom-helpers.js';
import { extractYouTubeChannels, type YouTubeChannelInfo } from '../providers/youtube.js';
import type { HealthState, LaneConfig, PlatformId } from '../types.js';

/** Result returned by `runBrowserSessionAuth()`. */
export interface BrowserSessionAuthResult {
  ok: boolean;
  channelId?: string;
  channels?: YouTubeChannelInfo[];
}

/** Optional configuration for `runBrowserSessionAuth()`. */
export interface BrowserSessionAuthOptions {
  targetUrl?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  selectChannel?: (channels: YouTubeChannelInfo[]) => Promise<string | undefined> | string | undefined;
}

/** Optional configuration for `runAuthRepair()`. */
export interface AuthRepairOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  checkLoggedIn?: (platform: PlatformId, page?: BrowserPage) => Promise<boolean> | boolean;
  isPlatformExpired?: (platform: PlatformId) => Promise<boolean> | boolean;
  onPlatformRepaired?: (platform: PlatformId, result: BrowserSessionAuthResult) => Promise<void> | void;
}

const PLATFORM_AUTH_URLS: Record<PlatformId, string> = {
  youtube: 'https://studio.youtube.com/',
  instagram: 'https://www.instagram.com/',
  x: 'https://x.com/i/account_analytics/content',
  threads: 'https://threads.com/insights',
  tiktok: 'https://www.tiktok.com/',
  reddit: 'https://www.reddit.com/',
  linkedin: 'https://www.linkedin.com/',
  facebook: 'https://www.facebook.com/',
  custom: ''
};

const YOUTUBE_CHANNEL_URL_RE = /\/channel\/(UC[A-Za-z0-9_-]+)/;
const YOUTUBE_ACCOUNT_NETWORK_RE = /youtubei\/v1\/(?:account|creator|browse)/i;

const PLATFORM_LOGGED_IN_RULES: Partial<
  Record<PlatformId, { allowHost: RegExp; denyPath?: RegExp }>
> = {
  youtube: {
    allowHost: /^https?:\/\/(?:studio\.|www\.)?youtube\.com(?:\/|$)/i,
    denyPath: /\/signin\b/i
  },
  instagram: {
    allowHost: /^https?:\/\/(?:www\.)?instagram\.com(?:\/|$)/i,
    denyPath: /\/accounts\/(?:login|signup|password)|\/challenge\b/i
  },
  x: {
    allowHost: /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com(?:\/|$)/i,
    denyPath: /\/i\/flow\/|\/login\b|\/account\/access/i
  },
  threads: {
    allowHost: /^https?:\/\/(?:www\.)?threads\.(?:com|net)(?:\/|$)/i,
    denyPath: /\/login\b/i
  }
};

/** Resolve the interactive browser sign-in/session entry URL for a platform. */
export function getPlatformAuthUrl(platform: PlatformId, customUrl?: string): string {
  return customUrl?.trim() || PLATFORM_AUTH_URLS[platform] || '';
}

/**
 * Passively check whether the current browser page has completed authentication
 * (never types passwords or bypasses 2FA/Passkey/CAPTCHA challenges).
 */
export async function isBrowserSessionAuthenticated(
  platform: PlatformId,
  page?: BrowserPage
): Promise<boolean> {
  if (!page) return false;
  let url = '';
  let title = '';
  let bodyText = '';
  try {
    url = typeof page.url === 'function' ? await page.url() : '';
    title = typeof page.title === 'function' ? await page.title() : '';
    bodyText = typeof page.bodyText === 'function' ? await page.bodyText() : '';
  } catch {
    // Transient navigation/execution-context errors occur during 2FA/OAuth redirects; keep polling.
    return false;
  }

  if (!url || url === 'about:blank') {
    return false;
  }

  if (detectAuthExpired(url, title, bodyText)) {
    return false;
  }

  const rule = PLATFORM_LOGGED_IN_RULES[platform];
  if (rule) {
    if (!rule.allowHost.test(url)) return false;
    if (rule.denyPath?.test(url)) return false;
    return true;
  }

  return !/\/(?:login|signin|challenge|two[-_]?factor|checkpoint)\b/i.test(url);
}

function collectNestedYouTubeAccounts(payload: unknown, out: YouTubeChannelInfo[]): void {
  const seen = new Set(out.map((c) => c.id));
  const stack: unknown[] = [payload];
  let visited = 0;

  while (stack.length > 0 && visited < 2000) {
    visited++;
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    const rec = asRecord(current);
    if (!rec) continue;

    const renderer = asRecord(rec.accountItemRenderer);
    if (renderer) {
      const browseId = pickString(
        asRecord(asRecord(renderer.navigationEndpoint)?.browseEndpoint)?.browseId,
        renderer.channelId
      );
      if (browseId && /^UC[A-Za-z0-9_-]+$/.test(browseId) && !seen.has(browseId)) {
        seen.add(browseId);
        const nameRuns = Array.isArray(asRecord(renderer.accountName)?.runs)
          ? (asRecord(renderer.accountName)!.runs as unknown[])
          : [];
        const nameText = pickString(
          asRecord(renderer.accountName)?.simpleText,
          asRecord(nameRuns[0])?.text
        );
        out.push({ id: browseId, title: nameText ?? browseId });
      }
    }

    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') {
        stack.push(val);
      }
    }
  }
}

async function detectYouTubeChannelsFromSession(
  page: BrowserPage,
  networkPayloads: unknown[]
): Promise<{ channels: YouTubeChannelInfo[]; urlChannelId?: string }> {
  const merged = new Map<string, YouTubeChannelInfo>();
  const addChannels = (items: YouTubeChannelInfo[]) => {
    for (const ch of items) {
      if (!ch.id || merged.has(ch.id)) continue;
      merged.set(ch.id, ch);
    }
  };

  let urlChannelId: string | undefined;
  if (typeof page.url === 'function') {
    try {
      const currentUrl = await page.url();
      const match = currentUrl.match(YOUTUBE_CHANNEL_URL_RE);
      if (match) {
        urlChannelId = match[1];
      }
    } catch {
      // Ignore transient URL read errors.
    }
  }

  for (const payload of networkPayloads) {
    addChannels(extractYouTubeChannels(payload));
    const nested: YouTubeChannelInfo[] = [];
    collectNestedYouTubeAccounts(payload, nested);
    addChannels(nested);
  }

  if (typeof page.evaluate === 'function') {
    try {
      const domPayload = await page.evaluate(() => {
        const list: Array<{ id: string; title: string }> = [];
        const seen = new Set<string>();
        const push = (id: string, title: string) => {
          if (!id || seen.has(id)) return;
          seen.add(id);
          list.push({ id, title: title.trim() || id });
        };

        const links = Array.from(document.querySelectorAll('a[href*="/channel/UC"]'));
        for (const el of links) {
          const href = el.getAttribute('href') || '';
          const match = href.match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
          if (match) {
            push(match[1], el.textContent || '');
          }
        }

        const tagged = Array.from(document.querySelectorAll('[data-channel-id^="UC"]'));
        for (const el of tagged) {
          const id = el.getAttribute('data-channel-id') || '';
          if (id) {
            push(id, el.textContent || '');
          }
        }

        return list;
      });
      addChannels(extractYouTubeChannels(domPayload));
    } catch {
      // Ignore non-DOM mock pages or navigation transitions.
    }
  }

  if (urlChannelId && !merged.has(urlChannelId)) {
    merged.set(urlChannelId, { id: urlChannelId, title: urlChannelId });
  }

  return { channels: Array.from(merged.values()), urlChannelId };
}

/**
 * Open a visible browser tab for `platform` via `driver.withTempPage` and wait for
 * the user to complete login (including 2FA/Passkey/CAPTCHA) via `driver.waitForLoggedIn`.
 * For YouTube, passively detects Brand Account channels (`UC...`) when available.
 */
export async function runBrowserSessionAuth(
  platform: PlatformId,
  driver: BrowserDriver,
  checkLoggedIn?: (page?: BrowserPage) => Promise<boolean> | boolean,
  opts: BrowserSessionAuthOptions = {}
): Promise<BrowserSessionAuthResult> {
  const targetUrl = getPlatformAuthUrl(platform, opts.targetUrl);
  if (!targetUrl) {
    return { ok: false };
  }

  const networkPayloads: unknown[] = [];
  const off =
    platform === 'youtube' && typeof driver.onJsonResponse === 'function'
      ? driver.onJsonResponse(YOUTUBE_ACCOUNT_NETWORK_RE, (evt) => {
          networkPayloads.push(evt.data);
        })
      : () => {};

  try {
    return await driver.withTempPage(targetUrl, async (page) => {
      const checkFn: (p?: BrowserPage) => Promise<boolean> | boolean = checkLoggedIn
        ? (p) => checkLoggedIn(p ?? page)
        : (p) => isBrowserSessionAuthenticated(platform, p ?? page);

      const ok = await driver.waitForLoggedIn(
        checkFn,
        opts.timeoutMs ?? 120_000,
        opts.pollIntervalMs ?? 1000
      );
      if (!ok) {
        return { ok: false };
      }

      if (platform !== 'youtube') {
        return { ok: true };
      }

      const detected = await detectYouTubeChannelsFromSession(page, networkPayloads);
      let selectedChannelId = detected.urlChannelId ?? detected.channels[0]?.id;
      if (opts.selectChannel && detected.channels.length > 0) {
        const chosen = await opts.selectChannel(detected.channels);
        if (chosen) {
          selectedChannelId = chosen;
        }
      }

      return {
        ok: true,
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        ...(detected.channels.length > 0 ? { channels: detected.channels } : {})
      };
    });
  } finally {
    off();
  }
}

function collectLanePlatforms(
  lanes: Record<string, LaneConfig> | LaneConfig[]
): PlatformId[] {
  const entries = Array.isArray(lanes) ? lanes : Object.values(lanes);
  const seen = new Set<PlatformId>();
  const result: PlatformId[] = [];
  for (const lane of entries) {
    if (!lane || lane.enabled === false || lane.platform === 'custom') continue;
    if (!seen.has(lane.platform)) {
      seen.add(lane.platform);
      result.push(lane.platform);
    }
  }
  return result;
}

/**
 * Re-open browser sign-in windows strictly for platforms that are expired/unauthenticated,
 * returning the list of platforms successfully repaired.
 */
export async function runAuthRepair(
  health: HealthState,
  lanes: Record<string, LaneConfig> | LaneConfig[],
  driver: BrowserDriver,
  opts: AuthRepairOptions = {}
): Promise<string[]> {
  const affected = (health.affected_platforms ?? []).filter((p) => p !== 'custom');
  if (health.status !== 'auth_expired' && affected.length === 0) {
    return [];
  }

  const lanePlatforms = collectLanePlatforms(lanes);
  let targetPlatforms: PlatformId[];

  if (affected.length > 0) {
    const uniqueAffected = Array.from(new Set(affected));
    const filteredByLanes =
      lanePlatforms.length > 0
        ? uniqueAffected.filter((p) => lanePlatforms.includes(p))
        : uniqueAffected;
    targetPlatforms = filteredByLanes.length > 0 ? filteredByLanes : uniqueAffected;
  } else if (opts.isPlatformExpired) {
    const expiredOnly: PlatformId[] = [];
    for (const platform of lanePlatforms) {
      if (await opts.isPlatformExpired(platform)) {
        expiredOnly.push(platform);
      }
    }
    targetPlatforms = expiredOnly;
  } else {
    targetPlatforms = lanePlatforms;
  }

  const repaired: string[] = [];
  for (const platform of targetPlatforms) {
    const authRes = await runBrowserSessionAuth(
      platform,
      driver,
      opts.checkLoggedIn ? (page) => opts.checkLoggedIn!(platform, page) : undefined,
      {
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs
      }
    );
    if (authRes.ok) {
      repaired.push(platform);
      await opts.onPlatformRepaired?.(platform, authRes);
    }
  }

  return repaired;
}
