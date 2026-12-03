import type { BrowserDriver, BrowserPage, JsonResponseEvent } from '../browser/driver.js';
import { resolveSecretValue } from '../core/credentials.js';
import type {
  LaneConfig,
  NormalizedPostSnapshot,
  PostSnapshotMetrics,
  ProviderCollectResult,
  ProviderContext
} from '../types.js';

/** Optional dependencies injected into Tier-1 providers for testing or custom clocks. */
export interface Tier1ProviderOptions {
  fetchImpl?: typeof fetch;
  settleMs?: number;
  now?: () => string;
}

/** Structured DOM extraction envelope returned by in-page evaluation scripts. */
export interface DomExtractionEnvelope<T = Record<string, unknown>> {
  items: T[];
  emptyState?: boolean;
  containerFound?: boolean;
}

/** Result of capturing a page's intercepted JSON responses and DOM extraction fallback. */
export type BrowserCaptureResult<T> =
  | { kind: 'auth_expired'; url: string; title: string }
  | {
      kind: 'ok';
      url: string;
      title: string;
      bodyText: string;
      jsonEvents: JsonResponseEvent[];
      domResult: T;
    };

/** Result returned by `fetchJsonWithAuth()`. */
export interface FetchJsonResult {
  authExpired: boolean;
  status: number;
  data: unknown;
}

const LOGIN_URL_PATTERNS: RegExp[] = [
  /^https?:\/\/accounts\.google\.com(?:\/|$)/i,
  /^https?:\/\/(?:www\.)?youtube\.com\/signin(?:\/|\?|$)/i,
  /^https?:\/\/(?:www\.)?instagram\.com\/accounts\/login(?:\/|\?|$)/i,
  /^https?:\/\/(?:www\.)?instagram\.com\/challenge(?:\/|\?|$)/i,
  /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:i\/flow\/login|login)(?:\/|\?|$)/i,
  /^https?:\/\/(?:www\.)?threads\.(?:com|net)\/login(?:\/|\?|$)/i,
  /^https?:\/\/(?:www\.)?facebook\.com\/login(?:\/|\?|\.php|$)/i
];

const LOGIN_TITLE_PATTERNS: RegExp[] = [
  /^(?:sign\s*in|log\s*in|login|로그인)(?:\s*[-–—|•·:]\s*.*)?$/i,
  /^(?:sign\s*in|log\s*in)\s+to\s+(?:google|youtube|instagram|x|twitter|threads)\b/i,
  /^(?:google\s+accounts|youtube|youtube\s+studio|instagram|x|twitter|threads)\s*[-–—|•·:]\s*(?:sign\s*in|log\s*in|login|로그인)$/i
];

const AUTH_WALL_BODY_PATTERNS: RegExp[] = [
  /\b(?:sign\s*in\s+to\s+(?:continue|youtube|x|google)|log\s*in\s+to\s+(?:continue|x|instagram|threads)|please\s+(?:sign|log)\s+in|you\s+must\s+log\s+in|you\s+need\s+to\s+(?:sign|log)\s+in|your\s+session\s+has\s+expired|session\s+expired)\b/i,
  /(?:로그인하여\s*계속|다시\s*로그인해\s*주세요|세션이\s*만료되었|계정이\s*없으신가요\?|비밀번호를\s*잊으셨나요\?)/
];

const CDP_UNAVAILABLE_RE =
  /no open cdp port|cdp.*(?:closed|timed out|unavailable|not connected)|econnrefused|no chrome\/chromium executable|cannot connect|target closed|browser.*closed|playwright-core.*not available|not found on path|browserdriver is not configured/i;

/**
 * Strictly detect whether a navigated browser page represents an expired/unauthenticated session.
 * Never false-positives on empty JSON payloads (`[]`, `{}`) or normal analytics pages.
 */
export function detectAuthExpired(url: string, title: string, bodyText: string): boolean {
  const normalizedUrl = (url || '').trim();
  const normalizedTitle = (title || '').trim();
  const normalizedBody = (bodyText || '').trim();

  if (normalizedUrl && LOGIN_URL_PATTERNS.some((re) => re.test(normalizedUrl))) {
    return true;
  }

  if (normalizedTitle && LOGIN_TITLE_PATTERNS.some((re) => re.test(normalizedTitle))) {
    return true;
  }

  if (!normalizedBody || normalizedBody.startsWith('[') || normalizedBody.startsWith('{')) {
    return false;
  }

  if (AUTH_WALL_BODY_PATTERNS.some((re) => re.test(normalizedBody))) {
    return true;
  }

  if (
    normalizedBody.length < 180 &&
    /^(?:sign\s*in|log\s*in|로그인)$/im.test(normalizedBody) &&
    !/\b(?:analytics|insights|views|impressions|reach)\b/i.test(normalizedTitle)
  ) {
    return true;
  }

  return false;
}

/** Determine whether a thrown error indicates an offline/unavailable browser driver rather than a parser failure. */
export function isCdpUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return CDP_UNAVAILABLE_RE.test(msg);
}

/** Validate and return `ctx.driver` as a `BrowserDriver`, or `null` when unavailable. */
export function resolveDriver(ctx: ProviderContext): BrowserDriver | null {
  const candidate = ctx.driver as Partial<BrowserDriver> | undefined;
  if (
    candidate &&
    typeof candidate.withTempPage === 'function' &&
    typeof candidate.onJsonResponse === 'function'
  ) {
    return candidate as BrowserDriver;
  }
  return null;
}

/** Resolve an optional credential string, supporting `"env:VAR_NAME"` indirection. */
export function resolveCredentialSecret(raw?: string): string {
  return raw ? resolveSecretValue(raw) : '';
}

/** Return true when `expiresAt` is a valid timestamp at or before `nowMs`. */
export function isTokenExpired(expiresAt?: string, nowMs: number = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) return false;
  return parsed <= nowMs;
}

/** Narrow an unknown value to a plain string-keyed record. */
export function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    return null;
  }
  return val as Record<string, unknown>;
}

/** Return the first non-empty string among candidate keys or direct values. */
export function pickString(...candidates: unknown[]): string | undefined {
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) {
      return cand.trim();
    }
  }
  return undefined;
}

/** Return the first defined (non-null, non-undefined) candidate value. */
export function pickDefined<T = unknown>(...candidates: T[]): Exclude<T, null | undefined> | undefined {
  for (const cand of candidates) {
    if (cand !== undefined && cand !== null) {
      return cand as Exclude<T, null | undefined>;
    }
  }
  return undefined;
}

/** Normalize an ISO string, Twitter date string, or Unix epoch (seconds or ms) into an ISO timestamp. */
export function normalizeTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = num < 10_000_000_000 ? num * 1000 : num;
        return new Date(ms).toISOString();
      }
    }
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackIso;
}

/** Resolve the numeric KPI value from a `PostSnapshotMetrics`-shaped map. */
export function selectKpiValue(
  kpiName: string,
  metrics: Partial<PostSnapshotMetrics>,
  fallbackValue: number = 0
): number {
  const lookup: Record<string, number | undefined> = {
    views: metrics.views,
    impressions: metrics.impressions,
    reach: metrics.reach,
    likes: metrics.likes,
    replies: metrics.replies,
    reposts: metrics.reposts,
    saves: metrics.saves,
    ctr: metrics.ctr,
    avg_view_pct: metrics.avg_view_pct,
    avg_view_duration: metrics.avg_view_duration,
    detail_expands: metrics.detail_expands,
    profile_visits: metrics.profile_visits,
    quotes: metrics.quotes,
    subs_gained: metrics.subs_gained
  };
  const val = lookup[kpiName];
  return typeof val === 'number' && Number.isFinite(val) ? val : fallbackValue;
}

/** Convert an API JSON response error payload into an explicit auth-expired flag when appropriate. */
export function isApiAuthErrorPayload(status: number, data: unknown): boolean {
  if (status === 401) return true;
  const obj = asRecord(data);
  if (!obj) return false;
  const err = asRecord(obj.error);
  if (err) {
    const errStatus = pickString(err.status, err.type);
    const errCode = err.code;
    const errMsg = pickString(err.message) ?? '';
    if (
      errStatus === 'UNAUTHENTICATED' ||
      errStatus === 'OAuthException' ||
      errCode === 190 ||
      /invalid.*token|expired.*token|auth.*expired|invalid credentials/i.test(errMsg)
    ) {
      return true;
    }
  }
  const errorStr = pickString(obj.error, obj.title, obj.detail) ?? '';
  if (status === 403 && /invalid.*token|expired|unauthorized/i.test(errorStr)) {
    return true;
  }
  return false;
}

/** Fetch a JSON endpoint with Bearer auth, classifying 401/expired-token errors separately from parser/HTTP failures. */
export async function fetchJsonWithAuth(
  fetchFn: typeof fetch,
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {}
): Promise<FetchJsonResult> {
  const res = await fetchFn(url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      ...(opts.headers ?? {})
    },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000)
  });

  const text = await res.text();
  let data: unknown = {};
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      if (res.status === 401) {
        return { authExpired: true, status: res.status, data: {} };
      }
      throw new Error(`Invalid JSON from ${url} (HTTP ${res.status}): ${reason}`);
    }
  }

  if (isApiAuthErrorPayload(res.status, data)) {
    return { authExpired: true, status: res.status, data };
  }

  if (!res.ok) {
    const errObj = asRecord(asRecord(data)?.error);
    const detail = pickString(errObj?.message, asRecord(data)?.detail, asRecord(data)?.error) ?? text.slice(0, 200);
    throw new Error(`HTTP ${res.status} from ${url}${detail ? `: ${detail}` : ''}`);
  }

  return { authExpired: false, status: res.status, data };
}

/** Default settle timeout (ms) when capturing live browser network payloads. */
export const DEFAULT_CAPTURE_SETTLE_MS = 2500;
/** Default quiet window (ms) after at least one matched JSON response arrives. */
export const DEFAULT_CAPTURE_QUIET_MS = 350;

/**
 * Open a temporary page via `BrowserDriver`, intercept JSON responses matching `urlPattern`,
 * run strict auth-expiry detection, and execute `evaluateDom(page)` as fallback.
 */
export async function captureBrowserPage<T>(
  driver: BrowserDriver,
  url: string,
  opts: {
    urlPattern: string | RegExp;
    settleMs?: number;
    quietMs?: number;
    shouldStopWaiting?: (events: JsonResponseEvent[]) => boolean;
    evaluateDom: (page: BrowserPage) => Promise<T>;
  }
): Promise<BrowserCaptureResult<T>> {
  const jsonEvents: JsonResponseEvent[] = [];
  let lastEventAt = 0;
  const off = driver.onJsonResponse(opts.urlPattern, (event) => {
    jsonEvents.push(event);
    lastEventAt = Date.now();
  });

  const settleMs = Math.max(0, opts.settleMs ?? DEFAULT_CAPTURE_SETTLE_MS);
  const quietMs = Math.max(0, opts.quietMs ?? DEFAULT_CAPTURE_QUIET_MS);

  try {
    return await driver.withTempPage(url, async (page) => {
      const readMeta = async () => {
        const currentUrl = typeof page.url === 'function' ? await page.url() : url;
        const currentTitle = typeof page.title === 'function' ? await page.title() : '';
        const currentBody = typeof page.bodyText === 'function' ? await page.bodyText() : '';
        return { currentUrl, currentTitle, currentBody };
      };

      let meta = await readMeta();
      if (detectAuthExpired(meta.currentUrl, meta.currentTitle, meta.currentBody)) {
        return {
          kind: 'auth_expired' as const,
          url: meta.currentUrl,
          title: meta.currentTitle
        };
      }

      if (settleMs > 0) {
        const deadline = Date.now() + settleMs;
        let waited = false;
        while (Date.now() < deadline) {
          if (opts.shouldStopWaiting?.(jsonEvents)) {
            break;
          }
          if (jsonEvents.length > 0 && Date.now() - lastEventAt >= quietMs) {
            break;
          }
          const remainingToDeadline = deadline - Date.now();
          if (remainingToDeadline <= 0) break;
          let sleepMs = Math.min(25, remainingToDeadline);
          if (jsonEvents.length > 0 && quietMs > 0) {
            const remainingQuiet = quietMs - (Date.now() - lastEventAt);
            if (remainingQuiet <= 0) break;
            sleepMs = Math.min(sleepMs, remainingQuiet);
          }
          waited = true;
          await new Promise((r) => setTimeout(r, Math.max(1, sleepMs)));
        }
        if (waited) {
          meta = await readMeta();
          if (detectAuthExpired(meta.currentUrl, meta.currentTitle, meta.currentBody)) {
            return {
              kind: 'auth_expired' as const,
              url: meta.currentUrl,
              title: meta.currentTitle
            };
          }
        }
      }

      if (jsonEvents.some((ev) => isApiAuthErrorPayload(ev.status, ev.data))) {
        return {
          kind: 'auth_expired' as const,
          url: meta.currentUrl,
          title: meta.currentTitle
        };
      }

      const domResult = await opts.evaluateDom(page);
      return {
        kind: 'ok' as const,
        url: meta.currentUrl,
        title: meta.currentTitle,
        bodyText: meta.currentBody,
        jsonEvents,
        domResult
      };
    });
  } finally {
    off();
  }
}

/** Normalize an error thrown by a collector into `cdp_offline` or `parser_error` for `applyCircuitBreaker()`. */
export function toCollectorErrorResult(err: unknown): ProviderCollectResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    status: isCdpUnavailableError(err) ? 'cdp_offline' : 'parser_error',
    posts: [],
    error: message
  };
}

/** Interpret an unknown DOM evaluation result into a structured envelope or `null` when unrecognized. */
export function normalizeDomEnvelope(raw: unknown): DomExtractionEnvelope | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (Array.isArray(raw)) {
    return { items: raw as Record<string, unknown>[], containerFound: true };
  }
  const obj = asRecord(raw);
  if (!obj) {
    return null;
  }
  const items = Array.isArray(obj.items)
    ? (obj.items as Record<string, unknown>[])
    : Array.isArray(obj.posts)
      ? (obj.posts as Record<string, unknown>[])
      : Array.isArray(obj.videos)
        ? (obj.videos as Record<string, unknown>[])
        : null;
  if (!items) {
    return null;
  }
  return {
    items,
    emptyState: obj.emptyState === true || obj.empty === true,
    containerFound: obj.containerFound === true
  };
}

/** Build a clean `NormalizedPostSnapshot` while omitting undefined optional metric keys. */
export function buildNormalizedSnapshot(params: {
  id: string;
  lane: string;
  platform: NormalizedPostSnapshot['platform'];
  url: string;
  posted_at: string;
  format: string;
  hook_text: string;
  lane_inferred?: boolean;
  kpiName: string;
  kpiValue: number;
  at: string;
  window_bucket: string;
  impressions: number;
  likes: number;
  replies: number;
  reposts: number;
  optionalMetrics?: Partial<
    Pick<
      PostSnapshotMetrics,
      | 'saves'
      | 'ctr'
      | 'avg_view_pct'
      | 'avg_view_duration'
      | 'detail_expands'
      | 'profile_visits'
      | 'quotes'
      | 'subs_gained'
      | 'reach'
      | 'views'
    >
  >;
}): NormalizedPostSnapshot {
  const snapshot: PostSnapshotMetrics = {
    at: params.at,
    window_bucket: params.window_bucket,
    impressions: params.impressions,
    likes: params.likes,
    replies: params.replies,
    reposts: params.reposts,
    kpi: {
      name: params.kpiName,
      value: params.kpiValue
    }
  };

  if (params.optionalMetrics) {
    for (const [key, val] of Object.entries(params.optionalMetrics)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        (snapshot as unknown as Record<string, unknown>)[key] = val;
      }
    }
  }

  return {
    id: params.id,
    lane: params.lane,
    platform: params.platform,
    url: params.url,
    posted_at: params.posted_at,
    format: params.format,
    hook_text: params.hook_text,
    ...(params.lane_inferred !== undefined ? { lane_inferred: params.lane_inferred } : {}),
    snapshot
  };
}

/** Resolve default window bucket string for a lane config override or platform default. */
export function resolveWindowBucket(
  laneConfig: Partial<LaneConfig> | undefined,
  defaultWindowHours: number
): string {
  const hours = laneConfig?.golden_window_hours ?? defaultWindowHours;
  return `${hours}h`;
}

/** Result of evaluating a Meta (Instagram/Threads) long-lived token expiration timestamp. */
export interface MetaTokenExpiryStatus {
  expired: boolean;
  expiringSoon: boolean;
  daysRemaining: number | null;
  warning?: string;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Evaluate Meta Graph API token expiration against a 7-day warning window.
 * Shared across Instagram and Threads providers.
 */
export function checkMetaTokenExpiry(
  expiresAt?: string,
  nowIso: string = new Date().toISOString()
): MetaTokenExpiryStatus {
  if (!expiresAt) {
    return { expired: false, expiringSoon: false, daysRemaining: null };
  }
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(expMs) || Number.isNaN(nowMs)) {
    return {
      expired: false,
      expiringSoon: false,
      daysRemaining: null,
      warning: 'Invalid Meta token expiration timestamp'
    };
  }
  const diffMs = expMs - nowMs;
  const daysRemaining = Math.ceil(diffMs / 86_400_000);
  if (diffMs <= 0) {
    return {
      expired: true,
      expiringSoon: true,
      daysRemaining,
      warning: `Meta access token expired at ${expiresAt}`
    };
  }
  if (diffMs <= SEVEN_DAYS_MS) {
    return {
      expired: false,
      expiringSoon: true,
      daysRemaining,
      warning: `Meta access token expires in ${daysRemaining} day(s) (${expiresAt})`
    };
  }
  return { expired: false, expiringSoon: false, daysRemaining };
}

/** Extract a `{ metricName: numericValue }` map from Meta Graph `insights: { data: [...] }` arrays. */
export function extractMetaInsightsMap(insightsNode: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  const list = Array.isArray(insightsNode)
    ? insightsNode
    : Array.isArray(asRecord(insightsNode)?.data)
      ? (asRecord(insightsNode)!.data as unknown[])
      : [];

  for (const entry of list) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const name = pickString(rec.name);
    if (!name) continue;
    let rawVal: unknown;
    if (Array.isArray(rec.values) && rec.values.length > 0) {
      rawVal = asRecord(rec.values[0])?.value;
    } else if (asRecord(rec.total_value)) {
      rawVal = asRecord(rec.total_value)!.value;
    } else {
      rawVal = rec.value;
    }
    if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      result[name] = rawVal;
    }
  }
  return result;
}
