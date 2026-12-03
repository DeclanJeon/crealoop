import type { BrowserPage } from '../browser/driver.js';
import { detectLaneForPost, parseMetricNumber } from '../core/matching.js';
import type {
  LaneConfig,
  NormalizedPostSnapshot,
  OutlierPost,
  ProviderAdapter,
  ProviderCollectResult,
  ProviderContext
} from '../types.js';
import { getPlatformDefaults } from './manual-csv.js';
import {
  DEFAULT_CAPTURE_SETTLE_MS,
  asRecord,
  buildNormalizedSnapshot,
  captureBrowserPage,
  fetchJsonWithAuth,
  normalizeDomEnvelope,
  normalizeTimestamp,
  pickDefined,
  pickString,
  resolveCredentialSecret,
  resolveDriver,
  resolveWindowBucket,
  selectKpiValue,
  toCollectorErrorResult,
  type Tier1ProviderOptions
} from './network-dom-helpers.js';

const X_NETWORK_RE =
  /(?:x|twitter)\.com\/i\/api\/(?:graphql|2)\/|graphql|account_analytics|UserTweets|contentPageQuery|statuses\/user_timeline/i;

const ORGANIC_METRIC_ALIASES: Record<string, string> = {
  impressions: 'impressions',
  impression: 'impressions',
  impression_count: 'impressions',
  likes: 'likes',
  like: 'likes',
  like_count: 'likes',
  favorite_count: 'likes',
  favorites: 'likes',
  replies: 'replies',
  reply: 'replies',
  reply_count: 'replies',
  reposts: 'reposts',
  repost: 'reposts',
  retweets: 'reposts',
  retweet: 'reposts',
  retweet_count: 'reposts',
  repost_count: 'reposts',
  bookmarks: 'bookmarks',
  bookmark: 'bookmarks',
  bookmark_count: 'bookmarks',
  quotes: 'quotes',
  quote: 'quotes',
  quote_count: 'quotes',
  detail_expands: 'detail_expands',
  detail_expand: 'detail_expands',
  detailexpands: 'detail_expands',
  url_link_clicks: 'detail_expands',
  link_clicks: 'detail_expands',
  profile_clicks: 'profile_visits',
  user_profile_clicks: 'profile_visits',
  profile_visits: 'profile_visits',
  profileclicks: 'profile_visits',
  profilevisits: 'profile_visits'
};

function optionalMetric(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const parsed = parseMetricNumber(val as string | number);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeMetricKey(rawKey: string): string {
  return rawKey
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
    .trim();
}

function assignOrganicMetric(out: Record<string, number>, rawKey: string, rawVal: unknown): void {
  const canonical = ORGANIC_METRIC_ALIASES[normalizeMetricKey(rawKey)];
  if (!canonical) return;
  const nested = asRecord(rawVal);
  const candidateVal = nested ? pickDefined(nested.value, nested.count, nested.total) : rawVal;
  const parsed = optionalMetric(candidateVal);
  if (parsed !== undefined) {
    out[canonical] = parsed;
  }
}

function extractOrganicMetricsMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const metricName = pickString(
        rec.metric_type,
        rec.type,
        rec.name,
        rec.key,
        rec.metric,
        rec.label
      );
      if (metricName) {
        assignOrganicMetric(
          out,
          metricName,
          pickDefined(rec.metric_value, rec.value, rec.count, rec.total, rec.amount)
        );
      } else {
        for (const [key, val] of Object.entries(rec)) {
          assignOrganicMetric(out, key, val);
        }
      }
    }
    return out;
  }
  const rec = asRecord(raw);
  if (rec) {
    for (const [key, val] of Object.entries(rec)) {
      assignOrganicMetric(out, key, val);
    }
  }
  return out;
}

function unwrapXPayloadObject(outer: Record<string, unknown>): Record<string, unknown> {
  const directTweet = asRecord(outer.tweet);
  if (directTweet) return directTweet;
  const resultObj = asRecord(outer.result);
  if (resultObj) {
    return asRecord(resultObj.tweet) ?? resultObj;
  }
  return outer;
}

function isNonTweetNode(rec: Record<string, unknown>): boolean {
  return rec.__typename === 'User' || rec.__typename === 'TweetTombstone' || 'tombstone' in rec;
}

function resolveXPostId(
  outer: Record<string, unknown>,
  obj: Record<string, unknown>,
  details: Record<string, unknown> | null,
  legacy: Record<string, unknown> | null,
  rawUrl?: string
): string | undefined {
  const urlIdMatch = rawUrl?.match(/\/status\/(\d+)/);
  return pickString(
    obj.rest_id,
    obj.tweet_id,
    obj.id_str,
    legacy?.id_str,
    details?.rest_id,
    details?.tweet_id,
    details?.id_str,
    obj !== outer ? outer.rest_id : undefined,
    obj.id,
    obj !== outer ? outer.id : undefined,
    urlIdMatch?.[1]
  );
}

function normalizeXUrl(rawUrl: string | undefined, id: string, handle?: string): string {
  if (rawUrl) {
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith('/')) {
      return `https://x.com${trimmed}`;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed.replace(/^https?:\/\/(?:www\.)?twitter\.com\//i, 'https://x.com/');
    }
  }
  const cleanHandle = handle ? handle.replace(/^@/, '') : '';
  return cleanHandle
    ? `https://x.com/${cleanHandle}/status/${id}`
    : `https://x.com/i/web/status/${id}`;
}

/**
 * Normalize a single X analytics, GraphQL, DOM, or API v2 tweet object into a `NormalizedPostSnapshot`.
 * Throws on invalid or unidentifiable input.
 */
export function parseXAnalyticsPayload(
  raw: unknown,
  lane: string,
  laneInferred?: boolean,
  laneConfig?: Partial<LaneConfig>,
  nowIso: string = new Date().toISOString()
): NormalizedPostSnapshot {
  const outer = asRecord(raw);
  if (!outer) {
    throw new Error('X payload entry must be an object');
  }

  const obj = unwrapXPayloadObject(outer);
  if (obj.__typename === 'TweetTombstone' || 'tombstone' in obj) {
    throw new Error('X payload entry is a tombstone');
  }
  const details = asRecord(obj.details);
  const legacy = asRecord(obj.legacy);
  const publicM = asRecord(obj.public_metrics);
  const nonPublicM = asRecord(obj.non_public_metrics);
  const organicM = asRecord(obj.organic_metrics);
  const organicTotalM = extractOrganicMetricsMap(
    pickDefined(obj.organic_metrics_total, outer.organic_metrics_total)
  );
  const viewsObj = asRecord(obj.views);

  const rawUrl = pickString(obj.url, legacy?.url, outer.url);
  const id = resolveXPostId(outer, obj, details, legacy, rawUrl);
  if (!id) {
    throw new Error('X payload entry missing id/rest_id/status url');
  }

  const text =
    pickString(
      obj.text,
      obj.full_text,
      obj.hook_text,
      details?.full_text,
      details?.text,
      legacy?.full_text,
      legacy?.text
    ) ?? '';
  const handle = pickString(obj.username, obj.screen_name, laneConfig?.handle);
  const url = normalizeXUrl(rawUrl, id, handle);

  const impressions = parseMetricNumber(
    pickDefined(
      obj.impressions,
      obj.impression_count,
      viewsObj?.count,
      nonPublicM?.impression_count,
      organicM?.impression_count,
      organicTotalM.impressions,
      publicM?.impression_count,
      0
    ) as string | number
  );
  const likes = parseMetricNumber(
    pickDefined(
      obj.likes,
      obj.like_count,
      obj.favorite_count,
      publicM?.like_count,
      organicM?.like_count,
      organicTotalM.likes,
      legacy?.favorite_count,
      0
    ) as string | number
  );
  const replies = parseMetricNumber(
    pickDefined(
      obj.replies,
      obj.reply_count,
      publicM?.reply_count,
      organicM?.reply_count,
      organicTotalM.replies,
      legacy?.reply_count,
      0
    ) as string | number
  );
  const reposts = parseMetricNumber(
    pickDefined(
      obj.reposts,
      obj.retweets,
      obj.retweet_count,
      publicM?.retweet_count,
      organicM?.retweet_count,
      organicTotalM.reposts,
      legacy?.retweet_count,
      0
    ) as string | number
  );

  const saves = optionalMetric(
    pickDefined(
      obj.bookmarks,
      obj.bookmark_count,
      obj.saves,
      publicM?.bookmark_count,
      organicTotalM.bookmarks,
      legacy?.bookmark_count
    )
  );
  const quotes = optionalMetric(
    pickDefined(
      obj.quotes,
      obj.quote_count,
      publicM?.quote_count,
      organicTotalM.quotes,
      legacy?.quote_count
    )
  );
  const detailExpands = optionalMetric(
    pickDefined(
      obj.detail_expands,
      nonPublicM?.url_link_clicks,
      organicM?.url_link_clicks,
      organicTotalM.detail_expands
    )
  );
  const profileVisits = optionalMetric(
    pickDefined(
      obj.profile_visits,
      nonPublicM?.user_profile_clicks,
      organicM?.user_profile_clicks,
      organicTotalM.profile_visits
    )
  );

  const postedAt = normalizeTimestamp(
    pickDefined(
      obj.created_at,
      obj.posted_at,
      obj.timestamp,
      details?.created_at_ms,
      details?.created_at,
      legacy?.created_at
    ),
    nowIso
  );
  const at = normalizeTimestamp(obj.at, nowIso);

  const media = asRecord(legacy?.extended_entities)?.media ?? obj.media;
  const format =
    pickString(obj.format) ??
    (Array.isArray(media) && media.length > 0 ? 'media' : 'text');

  const defaults = getPlatformDefaults('x', lane, laneConfig);
  const kpiValue = selectKpiValue(
    defaults.kpi,
    {
      impressions,
      likes,
      replies,
      reposts,
      saves,
      quotes,
      detail_expands: detailExpands,
      profile_visits: profileVisits
    },
    likes
  );

  return buildNormalizedSnapshot({
    id,
    lane,
    platform: 'x',
    url,
    posted_at: postedAt,
    format,
    hook_text: text,
    lane_inferred: laneInferred,
    kpiName: defaults.kpi,
    kpiValue,
    at,
    window_bucket: pickString(obj.window_bucket) ?? resolveWindowBucket(laneConfig, defaults.windowHours),
    impressions,
    likes,
    replies,
    reposts,
    optionalMetrics: {
      saves,
      quotes,
      detail_expands: detailExpands,
      profile_visits: profileVisits
    }
  });
}

function hasXPostIdentifier(raw: unknown): boolean {
  const outer = asRecord(raw);
  if (!outer) return false;
  const obj = unwrapXPayloadObject(outer);
  if (isNonTweetNode(obj)) {
    return false;
  }
  const details = asRecord(obj.details);
  const legacy = asRecord(obj.legacy);
  const rawUrl = pickString(obj.url, legacy?.url, outer.url);
  return Boolean(resolveXPostId(outer, obj, details, legacy, rawUrl));
}

function isLikelyTweetRecord(rec: Record<string, unknown>): boolean {
  if (isNonTweetNode(rec)) {
    return false;
  }
  if (Array.isArray(rec.items) || Array.isArray(rec.edges) || Array.isArray(rec.entries)) {
    return false;
  }
  if ('tweet_results' in rec || 'tweets_results' in rec || 'timeline_v2' in rec) {
    return false;
  }
  if (!hasXPostIdentifier(rec)) {
    return false;
  }
  if (rec.__typename === 'Tweet') return true;
  const details = asRecord(rec.details);
  if (
    details &&
    (details.full_text !== undefined ||
      details.text !== undefined ||
      details.created_at_ms !== undefined)
  ) {
    return true;
  }
  if (rec.organic_metrics_total !== undefined) {
    return true;
  }
  const legacy = asRecord(rec.legacy);
  if (
    legacy &&
    (legacy.full_text !== undefined ||
      legacy.text !== undefined ||
      legacy.favorite_count !== undefined ||
      legacy.reply_count !== undefined ||
      legacy.retweet_count !== undefined ||
      legacy.id_str !== undefined)
  ) {
    return true;
  }
  const rawUrl = pickString(rec.url, legacy?.url);
  return Boolean(
    rec.full_text !== undefined ||
      rec.text !== undefined ||
      rec.views !== undefined ||
      rec.public_metrics !== undefined ||
      rec.non_public_metrics !== undefined ||
      rec.organic_metrics !== undefined ||
      rawUrl?.match(/\/status\/(\d+)/)
  );
}

function collectGraphqlTweets(
  node: unknown,
  out: Record<string, unknown>[],
  depth: number = 0,
  inTweetsResults: boolean = false
): void {
  if (depth > 18 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectGraphqlTweets(item, out, depth + 1, inTweetsResults);
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.tweet_results && typeof rec.tweet_results === 'object') {
    const trRec = asRecord(rec.tweet_results);
    if (trRec?.result && typeof trRec.result === 'object') {
      const res = asRecord(trRec.result);
      const inner = asRecord(res?.tweet) ?? res;
      if (
        inner &&
        !isNonTweetNode(inner) &&
        (pickString(inner.rest_id, inner.id, inner.tweet_id, inner.id_str) ||
          asRecord(inner.legacy) ||
          asRecord(inner.details))
      ) {
        out.push(inner);
      }
      return;
    }
    collectGraphqlTweets(rec.tweet_results, out, depth + 1, true);
  }
  if (rec.tweets_results && typeof rec.tweets_results === 'object') {
    collectGraphqlTweets(rec.tweets_results, out, depth + 1, true);
  }
  if (inTweetsResults) {
    if (rec.result && typeof rec.result === 'object') {
      const res = asRecord(rec.result);
      const inner = asRecord(res?.tweet) ?? res;
      if (inner) {
        if (isNonTweetNode(inner)) {
          return;
        }
        const candidate =
          !hasXPostIdentifier(inner) && hasXPostIdentifier(rec)
            ? {
                ...inner,
                ...(pickString(rec.rest_id) ? { rest_id: rec.rest_id } : {}),
                ...(pickString(rec.id) ? { id: rec.id } : {})
              }
            : inner;
        if (hasXPostIdentifier(candidate) && isLikelyTweetRecord(candidate)) {
          out.push(candidate);
          return;
        }
      }
      return;
    }
    if (hasXPostIdentifier(rec) && isLikelyTweetRecord(rec)) {
      out.push(rec);
      return;
    }
  }
  for (const [key, val] of Object.entries(rec)) {
    if (
      key === 'tweet_results' ||
      key === 'tweets_results' ||
      key === 'details' ||
      key === 'legacy' ||
      key === 'reply_to_results' ||
      key === 'core'
    ) {
      continue;
    }
    if (val && typeof val === 'object') {
      collectGraphqlTweets(val, out, depth + 1, inTweetsResults);
    }
  }
}

function hasTimelineOrAnalyticsContainer(node: unknown, depth: number = 0): boolean {
  if (depth > 12 || !node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((item) => hasTimelineOrAnalyticsContainer(item, depth + 1));
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.instructions) || Array.isArray(rec.entries)) {
    return true;
  }
  for (const [key, val] of Object.entries(rec)) {
    if (!val || typeof val !== 'object') continue;
    if (/^(?:account_analytics|content_analytics|analytics|tweets_results)$/i.test(key)) {
      return true;
    }
    if (/^(?:timeline|timeline_v2)$/i.test(key)) {
      const tRec = asRecord(val);
      if (tRec && (Array.isArray(tRec.instructions) || Array.isArray(tRec.entries))) {
        return true;
      }
      if (hasTimelineOrAnalyticsContainer(val, depth + 1)) {
        return true;
      }
      continue;
    }
    if (hasTimelineOrAnalyticsContainer(val, depth + 1)) {
      return true;
    }
  }
  return false;
}

const TWEET_LIKE_FIELDS = [
  'id',
  'rest_id',
  'tweet_id',
  'id_str',
  'url',
  'text',
  'full_text',
  'hook_text',
  'legacy',
  'details',
  'result',
  'tweet',
  'impressions',
  'likes',
  'views',
  'public_metrics',
  'organic_metrics',
  'organic_metrics_total'
] as const;

function hasAnyTweetLikeField(rec: Record<string, unknown>): boolean {
  return TWEET_LIKE_FIELDS.some((key) => rec[key] !== undefined);
}

function extractXBatch(
  payload: unknown,
  ctx: ProviderContext,
  nowIso: string
): { posts: NormalizedPostSnapshot[]; recognized: boolean } {
  let rawItems: unknown[] | null = null;
  let fromGraphql = false;

  if (Array.isArray(payload)) {
    if (
      payload.length > 0 &&
      !payload.some((el) => {
        const rec = asRecord(el);
        return rec !== null && hasAnyTweetLikeField(rec);
      })
    ) {
      return { recognized: false, posts: [] };
    }
    rawItems = payload;
  } else {
    const obj = asRecord(payload);
    if (!obj) {
      return { recognized: false, posts: [] };
    }
    const direct = pickDefined(
      Array.isArray(obj.data) ? obj.data : undefined,
      Array.isArray(obj.tweets) ? obj.tweets : undefined,
      Array.isArray(obj.items) ? obj.items : undefined,
      Array.isArray(obj.posts) ? obj.posts : undefined
    );
    if (direct) {
      rawItems = direct;
    } else if (obj.data && typeof obj.data === 'object') {
      const gqlTweets: Record<string, unknown>[] = [];
      collectGraphqlTweets(obj.data, gqlTweets);
      const validGql = gqlTweets.filter((item) => hasXPostIdentifier(item));
      if (validGql.length > 0 || hasTimelineOrAnalyticsContainer(obj.data)) {
        rawItems = validGql;
        fromGraphql = true;
      }
    } else if (pickString(obj.id, obj.rest_id, obj.tweet_id)) {
      rawItems = [obj];
    }
  }

  if (!rawItems) {
    return { recognized: false, posts: [] };
  }

  if (fromGraphql) {
    const posts: NormalizedPostSnapshot[] = [];
    for (const item of rawItems) {
      if (!hasXPostIdentifier(item)) continue;
      posts.push(normalizeWithLaneDetection(item, ctx, nowIso));
    }
    return { recognized: true, posts };
  }

  return {
    recognized: true,
    posts: rawItems.map((item) => normalizeWithLaneDetection(item, ctx, nowIso))
  };
}

function normalizeWithLaneDetection(
  item: unknown,
  ctx: ProviderContext,
  nowIso: string
): NormalizedPostSnapshot {
  const outer = asRecord(item) ?? {};
  const rec = unwrapXPayloadObject(outer);
  const details = asRecord(rec.details);
  const legacy = asRecord(rec.legacy);
  const text =
    pickString(
      rec.text,
      rec.full_text,
      rec.hook_text,
      details?.full_text,
      details?.text,
      legacy?.full_text,
      legacy?.text
    ) ?? '';

  let targetLane = ctx.lane;
  let inferred: boolean | undefined;

  if (Array.isArray(ctx.activeDrafts)) {
    const configuredLanes = Array.from(
      new Set([
        ctx.lane,
        ...ctx.activeDrafts
          .map((d) => d.lane)
          .filter((l): l is string => typeof l === 'string' && l.length > 0)
      ])
    );
    const detected = detectLaneForPost(text, ctx.activeDrafts, configuredLanes, ctx.lane);
    targetLane = detected.lane;
    inferred = detected.inferred;
  }

  return parseXAnalyticsPayload(item, targetLane, inferred, ctx.laneConfig, nowIso);
}

async function evaluateXDom(page: BrowserPage): Promise<unknown> {
  return page.evaluate(() => {
    const candidates = Array.from(
      document.querySelectorAll('article, [data-testid="tweet"], tr[data-testid], [role="row"]')
    );
    const body = document.body ? document.body.innerText : '';
    const emptyState =
      candidates.length === 0 &&
      /(?:no posts|haven't posted|nothing to see here|게시물이 없습니다|트윗이 없습니다)/i.test(body);

    if (candidates.length === 0) {
      return {
        items: [],
        emptyState,
        containerFound: Boolean(document.querySelector('[data-testid="primaryColumn"], main'))
      };
    }

    const numPat = '[\\d.,]+\\s*[KMB천만억万]?';
    const extractMetric = (source: string, labelPattern: string): string | undefined => {
      const prefixRe = new RegExp(`(?:^|[|\\s,;:])(?:${labelPattern})\\s*[:\\-]?\\s*(${numPat})`, 'i');
      const prefixMatch = source.match(prefixRe);
      if (prefixMatch?.[1]) return prefixMatch[1];
      const suffixRe = new RegExp(`(${numPat})\\s*(?:${labelPattern})(?=$|[|\\s,;.!?:])`, 'i');
      const suffixMatch = source.match(suffixRe);
      return suffixMatch?.[1];
    };

    const items: Record<string, unknown>[] = [];
    const seen = new Set<string>();

    for (const el of candidates) {
      const link = el.querySelector('a[href*="/status/"]');
      const href = link?.getAttribute('href') || '';
      const idMatch = href.match(/\/status\/(\d+)/);
      const id = idMatch ? idMatch[1] : el.getAttribute('data-tweet-id') || '';
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const textNode = el.querySelector('[data-testid="tweetText"]');
      const text = (textNode?.textContent || el.textContent || '').replace(/\s+/g, ' ').trim();
      const ariaTokens = Array.from(el.querySelectorAll('[role="button"], [aria-label]'))
        .map((n) => n.getAttribute('aria-label') || n.textContent || '')
        .filter(Boolean)
        .join(' | ');

      const timeEl = el.querySelector('time[datetime]');
      items.push({
        id,
        url: href,
        text,
        created_at: timeEl?.getAttribute('datetime') || undefined,
        impressions: extractMetric(ariaTokens, 'views?|impressions?|조회수?|노출') ?? 0,
        likes: extractMetric(ariaTokens, 'likes?|마음에\\s*들어|좋아요') ?? 0,
        replies: extractMetric(ariaTokens, 'repl(?:y|ies)|답글') ?? 0,
        reposts: extractMetric(ariaTokens, 'reposts?|retweets?|재게시|리트윗') ?? 0
      });
    }

    return { items, emptyState: false, containerFound: true };
  });
}

/** Tier-1 X collector supporting Zero-Key `account_analytics/content` + profile fallback, activeDrafts lane matching, and X API v2. */
export class XProvider implements ProviderAdapter {
  readonly id = 'x' as const;
  readonly tier = 'tier1' as const;
  readonly authModes: ProviderAdapter['authModes'] = ['browser', 'api_token', 'oauth2', 'manual', 'csv'];
  readonly defaultWindowHours = 6;
  readonly defaultMinSample = 300;

  private readonly fetchFn: typeof fetch;
  private readonly settleMs: number;
  private readonly now: () => string;

  constructor(opts: Tier1ProviderOptions = {}) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
    this.settleMs = opts.settleMs ?? DEFAULT_CAPTURE_SETTLE_MS;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  private getApiToken(ctx: ProviderContext): { token: string; isOauth: boolean } {
    const oauth = resolveCredentialSecret(ctx.credentials.x?.oauth_token);
    if (oauth) return { token: oauth, isOauth: true };
    const bearer = resolveCredentialSecret(ctx.credentials.x?.bearer_token);
    return { token: bearer, isOauth: false };
  }

  private getProfileUrl(ctx: ProviderContext): string | null {
    const rawHandle = pickString(ctx.laneConfig.handle);
    if (!rawHandle) return null;
    const handle = rawHandle.replace(/^@/, '');
    return `https://x.com/${encodeURIComponent(handle)}`;
  }

  async verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    const { token } = this.getApiToken(ctx);
    if (token) {
      try {
        const res = await fetchJsonWithAuth(this.fetchFn, 'https://api.x.com/2/users/me', {
          headers: { authorization: `Bearer ${token}` }
        });
        if (res.authExpired) {
          return { ok: false, reason: 'auth_expired' };
        }
        const id = pickString(asRecord(asRecord(res.data)?.data)?.id);
        return { ok: true, ...(id ? { channelId: id } : {}) };
      } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }

    const driver = resolveDriver(ctx);
    if (!driver) {
      return { ok: false, reason: 'cdp_offline' };
    }
    try {
      const captured = await captureBrowserPage(driver, 'https://x.com/i/account_analytics/content', {
        urlPattern: X_NETWORK_RE,
        settleMs: 0,
        evaluateDom: async () => null
      });
      if (captured.kind === 'auth_expired') {
        return { ok: false, reason: 'auth_expired' };
      }
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async collectViaApi(
    ctx: ProviderContext,
    token: string,
    isOauth: boolean
  ): Promise<ProviderCollectResult> {
    const headers = { authorization: `Bearer ${token}` };
    const maxResults = Math.min(Math.max(ctx.maxResults ?? 20, 5), 100);
    const nowIso = this.now();

    try {
      let userId = pickString(ctx.laneConfig.channel_id);
      if (!userId) {
        const rawHandle = pickString(ctx.laneConfig.handle)?.replace(/^@/, '');
        let meRes = await fetchJsonWithAuth(this.fetchFn, 'https://api.x.com/2/users/me', {
          headers
        }).catch(async (err) => {
          if (rawHandle && /HTTP 403/.test(String(err))) {
            return fetchJsonWithAuth(
              this.fetchFn,
              `https://api.x.com/2/users/by/username/${encodeURIComponent(rawHandle)}`,
              { headers }
            );
          }
          throw err;
        });
        if (meRes.authExpired) {
          return { status: 'auth_expired', posts: [] };
        }
        userId = pickString(asRecord(asRecord(meRes.data)?.data)?.id);
      }

      if (!userId) {
        return { status: 'parser_error', posts: [], error: 'X API v2 could not resolve user id' };
      }

      const fields = isOauth
        ? 'created_at,public_metrics,non_public_metrics,organic_metrics'
        : 'created_at,public_metrics';
      const tweetsRes = await fetchJsonWithAuth(
        this.fetchFn,
        `https://api.x.com/2/users/${encodeURIComponent(userId)}/tweets?max_results=${maxResults}&tweet.fields=${fields}`,
        { headers }
      );
      if (tweetsRes.authExpired) {
        return { status: 'auth_expired', posts: [] };
      }

      const batch = extractXBatch(tweetsRes.data, ctx, nowIso);
      if (!batch.recognized) {
        return { status: 'parser_error', posts: [], error: 'X API v2 returned unrecognized tweets payload' };
      }
      return { status: 'ok', posts: batch.posts };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  private async captureAndExtract(
    driver: NonNullable<ReturnType<typeof resolveDriver>>,
    url: string,
    ctx: ProviderContext,
    nowIso: string
  ): Promise<{ result?: ProviderCollectResult; sawEmpty: boolean }> {
    const captured = await captureBrowserPage(driver, url, {
      urlPattern: X_NETWORK_RE,
      settleMs: this.settleMs,
      quietMs: 800,
      shouldStopWaiting: (events) =>
        events.some((ev) => /contentPageQuery|UserTweets|analytics/i.test(ev.url)),
      evaluateDom: evaluateXDom
    });

    if (captured.kind === 'auth_expired') {
      return { result: { status: 'auth_expired', posts: [] }, sawEmpty: false };
    }

    let sawEmpty = false;
    const networkPosts: NormalizedPostSnapshot[] = [];
    for (const evt of captured.jsonEvents) {
      const batch = extractXBatch(evt.data, ctx, nowIso);
      if (batch.recognized) {
        if (batch.posts.length === 0) {
          sawEmpty = true;
        } else {
          networkPosts.push(...batch.posts);
        }
      }
    }
    if (networkPosts.length > 0) {
      return { result: { status: 'ok', posts: networkPosts }, sawEmpty: false };
    }

    const envelope = normalizeDomEnvelope(captured.domResult);
    if (envelope && envelope.items.length > 0) {
      const posts = envelope.items.map((item) => normalizeWithLaneDetection(item, ctx, nowIso));
      return { result: { status: 'ok', posts }, sawEmpty: false };
    }

    return { sawEmpty: sawEmpty || Boolean(envelope?.emptyState) };
  }

  private async collectViaBrowser(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const driver = resolveDriver(ctx);
    if (!driver) {
      return {
        status: 'cdp_offline',
        posts: [],
        error: 'BrowserDriver is not configured for X collection'
      };
    }

    const nowIso = this.now();
    try {
      const primary = await this.captureAndExtract(
        driver,
        'https://x.com/i/account_analytics/content',
        ctx,
        nowIso
      );
      if (primary.result) {
        return primary.result;
      }

      const profileUrl = this.getProfileUrl(ctx);
      if (profileUrl) {
        const fallback = await this.captureAndExtract(driver, profileUrl, ctx, nowIso);
        if (fallback.result) {
          return fallback.result;
        }
        if (fallback.sawEmpty) {
          return { status: 'ok', posts: [] };
        }
      }

      if (primary.sawEmpty) {
        return { status: 'ok', posts: [] };
      }

      return {
        status: 'parser_error',
        posts: [],
        error: 'X analytics and profile returned no recognizable GraphQL payload or DOM posts'
      };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const { token, isOauth } = this.getApiToken(ctx);
    if (token) {
      return this.collectViaApi(ctx, token, isOauth);
    }
    return this.collectViaBrowser(ctx);
  }

  async fetchOutliers(ctx: ProviderContext): Promise<OutlierPost[]> {
    const { token } = this.getApiToken(ctx);
    const query = pickString(ctx.query);
    if (!token || !query) {
      return [];
    }

    const maxResults = Math.min(Math.max(ctx.maxResults ?? 10, 10), 100);
    const res = await fetchJsonWithAuth(
      this.fetchFn,
      `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(query)}&max_results=${maxResults}&tweet.fields=created_at,public_metrics,author_id`,
      { headers: { authorization: `Bearer ${token}` } }
    );
    if (res.authExpired) {
      return [];
    }

    const items = Array.isArray(asRecord(res.data)?.data)
      ? (asRecord(res.data)!.data as unknown[])
      : [];
    const defaults = getPlatformDefaults('x', ctx.lane, ctx.laneConfig);
    const nowIso = this.now();

    return items
      .map((item): OutlierPost | null => {
        const rec = asRecord(item);
        if (!rec) return null;
        const id = pickString(rec.id);
        if (!id) return null;
        const pm = asRecord(rec.public_metrics);
        const likes = parseMetricNumber((pm?.like_count as string | number) ?? 0);
        const replies = parseMetricNumber((pm?.reply_count as string | number) ?? 0);
        const metricVal = defaults.kpi === 'replies' ? replies : likes;
        return {
          id,
          url: `https://x.com/i/web/status/${id}`,
          text: pickString(rec.text) ?? '',
          posted_at: normalizeTimestamp(rec.created_at, nowIso),
          metric_value: metricVal,
          metric_name: defaults.kpi
        };
      })
      .filter((item): item is OutlierPost => item !== null);
  }
}

/** Shared instance of `XProvider`. */
export const xProvider = new XProvider();
