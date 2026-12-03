import type { BrowserPage } from '../browser/driver.js';
import { parseMetricNumber } from '../core/matching.js';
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
  checkMetaTokenExpiry,
  extractMetaInsightsMap,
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
  type MetaTokenExpiryStatus,
  type Tier1ProviderOptions
} from './network-dom-helpers.js';

export { checkMetaTokenExpiry, type MetaTokenExpiryStatus };

const INSTAGRAM_NETWORK_RE = /instagram\.com\/(?:api\/v1\/|graphql)/i;

function optionalMetric(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const parsed = parseMetricNumber(val as string | number);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeInstagramFormat(raw: Record<string, unknown>): string {
  const mediaType = (pickString(raw.media_type, raw.product_type) ?? '').toUpperCase();
  if (mediaType === 'REELS' || mediaType === 'CLIPS' || mediaType === 'VIDEO') {
    return 'reel';
  }
  if (mediaType === 'CAROUSEL_ALBUM' || mediaType === 'CAROUSEL') {
    return 'carousel';
  }
  if (mediaType === 'IMAGE' || mediaType === 'FEED') {
    return 'image';
  }
  return pickString(raw.format) ?? 'post';
}

/**
 * Normalize an Instagram Graph API / GraphQL / DOM media item into a `NormalizedPostSnapshot`.
 * Throws on invalid or unidentifiable objects.
 */
export function parseInstagramGraphPayload(
  raw: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso: string = new Date().toISOString()
): NormalizedPostSnapshot {
  const outer = asRecord(raw);
  if (!outer) {
    throw new Error('Instagram payload entry must be an object');
  }
  const obj = asRecord(outer.node) ?? outer;
  const shortcode = pickString(obj.shortcode, obj.code);
  const id = pickString(obj.id, obj.pk, shortcode);
  if (!id) {
    throw new Error('Instagram payload entry missing id/shortcode');
  }

  const insights = extractMetaInsightsMap(obj.insights);
  const captionObj = asRecord(obj.caption);
  const captionEdges = asRecord(obj.edge_media_to_caption)?.edges;
  const firstEdgeNode = Array.isArray(captionEdges) ? asRecord(asRecord(captionEdges[0])?.node) : null;
  const hookText =
    pickString(obj.caption, captionObj?.text, obj.hook_text, obj.text, firstEdgeNode?.text) ?? '';

  const format = normalizeInstagramFormat(obj);
  const url =
    pickString(obj.permalink, obj.url) ??
    (shortcode
      ? `https://www.instagram.com/${format === 'reel' ? 'reel' : 'p'}/${shortcode}/`
      : '');

  const reach = parseMetricNumber(
    pickDefined(obj.reach, insights.reach, 0) as string | number
  );
  const views = optionalMetric(
    pickDefined(
      obj.views,
      obj.plays,
      obj.play_count,
      obj.video_views,
      insights.plays,
      insights.views,
      insights.ig_reels_aggregated_all_plays_count
    )
  );
  const impressions = parseMetricNumber(
    pickDefined(obj.impressions, insights.impressions, reach, views, 0) as string | number
  );
  const likes = parseMetricNumber(
    pickDefined(
      obj.likes,
      obj.like_count,
      asRecord(obj.edge_liked_by)?.count,
      asRecord(obj.edge_media_preview_like)?.count,
      insights.likes,
      0
    ) as string | number
  );
  const replies = parseMetricNumber(
    pickDefined(
      obj.comments,
      obj.comments_count,
      obj.comment_count,
      obj.replies,
      asRecord(obj.edge_media_to_comment)?.count,
      insights.comments,
      0
    ) as string | number
  );
  const reposts = parseMetricNumber(
    pickDefined(obj.shares, obj.share_count, obj.reposts, insights.shares, 0) as string | number
  );
  const saves = optionalMetric(pickDefined(obj.saved, obj.saves, insights.saved));
  const avgWatch = optionalMetric(
    pickDefined(obj.avg_watch_time, obj.ig_reels_avg_watch_time, insights.ig_reels_avg_watch_time)
  );

  const postedAt = normalizeTimestamp(
    pickDefined(obj.timestamp, obj.posted_at, obj.taken_at, obj.taken_at_timestamp),
    nowIso
  );
  const at = normalizeTimestamp(obj.at, nowIso);

  const defaults = getPlatformDefaults('instagram', lane, laneConfig);
  const kpiValue = selectKpiValue(
    defaults.kpi,
    {
      reach,
      views,
      impressions,
      likes,
      replies,
      reposts,
      saves,
      avg_view_duration: avgWatch
    },
    reach
  );

  return buildNormalizedSnapshot({
    id,
    lane,
    platform: 'instagram',
    url,
    posted_at: postedAt,
    format,
    hook_text: hookText,
    kpiName: defaults.kpi,
    kpiValue,
    at,
    window_bucket: pickString(obj.window_bucket) ?? resolveWindowBucket(laneConfig, defaults.windowHours),
    impressions,
    likes,
    replies,
    reposts,
    optionalMetrics: {
      reach,
      views,
      saves,
      avg_view_duration: avgWatch
    }
  });
}

function extractInstagramBatch(
  payload: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso?: string
): { posts: NormalizedPostSnapshot[]; recognized: boolean } {
  if (Array.isArray(payload)) {
    return {
      recognized: true,
      posts: payload.map((item) => parseInstagramGraphPayload(item, lane, laneConfig, nowIso))
    };
  }
  const obj = asRecord(payload);
  if (!obj) {
    return { recognized: false, posts: [] };
  }

  const dataObj = asRecord(obj.data);
  const timelineConn = asRecord(dataObj?.xdt_api__v1__feed__user_timeline_graphql_connection);
  const userMedia = asRecord(asRecord(dataObj?.user)?.edge_owner_to_timeline_media);

  const list = pickDefined(
    Array.isArray(obj.items) ? obj.items : undefined,
    Array.isArray(obj.data) ? obj.data : undefined,
    Array.isArray(timelineConn?.edges) ? timelineConn!.edges : undefined,
    Array.isArray(userMedia?.edges) ? userMedia!.edges : undefined
  );

  if (list) {
    return {
      recognized: true,
      posts: list.map((item) => parseInstagramGraphPayload(item, lane, laneConfig, nowIso))
    };
  }

  if (pickString(obj.id, obj.shortcode, obj.code)) {
    return {
      recognized: true,
      posts: [parseInstagramGraphPayload(obj, lane, laneConfig, nowIso)]
    };
  }

  return { recognized: false, posts: [] };
}

async function evaluateInstagramDom(page: BrowserPage): Promise<unknown> {
  return page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]'));
    const body = document.body ? document.body.innerText : '';
    const emptyState =
      links.length === 0 &&
      /(?:no posts yet|share photos|게시물 없음|첫 게시물을 공유)/i.test(body);

    if (links.length === 0) {
      return { items: [], emptyState, containerFound: Boolean(document.querySelector('main, article')) };
    }

    const seen = new Set<string>();
    const items: Record<string, unknown>[] = [];
    for (const anchor of links) {
      const href = anchor.getAttribute('href') || '';
      const match = href.match(/\/(p|reel)\/([^/?#]+)/);
      if (!match) continue;
      const shortcode = match[2];
      if (seen.has(shortcode)) continue;
      seen.add(shortcode);

      const container = anchor.closest('article, [role="button"], li') || anchor.closest('div') || anchor;
      const labels = Array.from(container.querySelectorAll('[aria-label], [role="button"]'))
        .map((el) => el.getAttribute('aria-label') || el.textContent || '')
        .filter(Boolean)
        .join(' | ');
      const text = `${labels} | ${container.textContent || ''}`.replace(/\s+/g, ' ').trim();

      const reachMatch = text.match(/(?:reach|도달|조회수?|views?|plays?)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
      const likeMatch = text.match(/(?:likes?|좋아요)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
      const commentMatch = text.match(/(?:comments?|댓글)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
      const imgAlt = anchor.querySelector('img')?.getAttribute('alt') || '';

      items.push({
        id: shortcode,
        shortcode,
        permalink: href.startsWith('http') ? href : `https://www.instagram.com${href}`,
        media_type: match[1] === 'reel' ? 'REELS' : 'IMAGE',
        caption: imgAlt || (anchor.textContent || '').trim(),
        reach: reachMatch ? reachMatch[1] : 0,
        likes: likeMatch ? likeMatch[1] : 0,
        comments: commentMatch ? commentMatch[1] : 0
      });
    }

    return { items, emptyState: false, containerFound: true };
  });
}

/** Tier-1 Instagram collector supporting Meta Graph API Insights (with 7-day token expiry check) and Zero-Key browser collection. */
export class InstagramProvider implements ProviderAdapter {
  readonly id = 'instagram' as const;
  readonly tier = 'tier1' as const;
  readonly authModes: ProviderAdapter['authModes'] = ['browser', 'api_token', 'manual', 'csv'];
  readonly defaultWindowHours = 24;
  readonly defaultMinSample = 300;

  private readonly fetchFn: typeof fetch;
  private readonly settleMs: number;
  private readonly now: () => string;

  constructor(opts: Tier1ProviderOptions = {}) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
    this.settleMs = opts.settleMs ?? DEFAULT_CAPTURE_SETTLE_MS;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  private getProfileUrl(ctx: ProviderContext): string {
    const rawHandle = pickString(ctx.laneConfig.handle);
    const handle = rawHandle ? rawHandle.replace(/^@/, '') : '';
    return handle
      ? `https://www.instagram.com/${encodeURIComponent(handle)}/`
      : 'https://www.instagram.com/';
  }

  async verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    const token = resolveCredentialSecret(ctx.credentials.instagram?.access_token);
    if (token) {
      const expiry = checkMetaTokenExpiry(ctx.credentials.instagram?.expires_at, this.now());
      if (expiry.expired) {
        return { ok: false, reason: 'auth_expired' };
      }
      const userId = pickString(ctx.credentials.instagram?.user_id, ctx.laneConfig.channel_id) ?? 'me';
      try {
        const res = await fetchJsonWithAuth(
          this.fetchFn,
          `https://graph.facebook.com/v21.0/${encodeURIComponent(userId)}?fields=id,username`,
          { headers: { authorization: `Bearer ${token}` } }
        );
        if (res.authExpired) {
          return { ok: false, reason: 'auth_expired' };
        }
        const rec = asRecord(res.data);
        return {
          ok: true,
          channelId: pickString(rec?.id),
          ...(expiry.expiringSoon ? { reason: expiry.warning } : {})
        };
      } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }

    const driver = resolveDriver(ctx);
    if (!driver) {
      return { ok: false, reason: 'cdp_offline' };
    }
    try {
      const captured = await captureBrowserPage(driver, this.getProfileUrl(ctx), {
        urlPattern: INSTAGRAM_NETWORK_RE,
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

  private async collectViaApi(ctx: ProviderContext, token: string): Promise<ProviderCollectResult> {
    const nowIso = this.now();
    const expiry = checkMetaTokenExpiry(ctx.credentials.instagram?.expires_at, nowIso);
    if (expiry.expired) {
      return {
        status: 'auth_expired',
        posts: [],
        error: expiry.warning ?? 'Instagram Meta access token expired'
      };
    }

    const userId = pickString(ctx.credentials.instagram?.user_id, ctx.laneConfig.channel_id) ?? 'me';
    const limit = Math.min(Math.max(ctx.maxResults ?? 25, 1), 50);
    const headers = { authorization: `Bearer ${token}` };

    try {
      const mediaUrl =
        `https://graph.facebook.com/v21.0/${encodeURIComponent(userId)}/media` +
        `?fields=id,caption,media_type,permalink,timestamp,like_count,comments_count,insights.metric(reach,impressions,saved,shares,plays)&limit=${limit}`;
      const res = await fetchJsonWithAuth(this.fetchFn, mediaUrl, { headers });
      if (res.authExpired) {
        return { status: 'auth_expired', posts: [], error: 'Instagram Meta access token unauthorized' };
      }

      const batch = extractInstagramBatch(res.data, ctx.lane, ctx.laneConfig, nowIso);
      if (!batch.recognized) {
        return {
          status: 'parser_error',
          posts: [],
          error: 'Instagram Graph API returned unrecognized media payload'
        };
      }
      return { status: 'ok', posts: batch.posts };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  private async collectViaBrowser(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const driver = resolveDriver(ctx);
    if (!driver) {
      return {
        status: 'cdp_offline',
        posts: [],
        error: 'BrowserDriver is not configured for Instagram collection'
      };
    }

    const nowIso = this.now();
    try {
      const captured = await captureBrowserPage(driver, this.getProfileUrl(ctx), {
        urlPattern: INSTAGRAM_NETWORK_RE,
        settleMs: this.settleMs,
        evaluateDom: evaluateInstagramDom
      });

      if (captured.kind === 'auth_expired') {
        return { status: 'auth_expired', posts: [] };
      }

      let sawEmptyNetworkPayload = false;
      const networkPosts: NormalizedPostSnapshot[] = [];
      for (const evt of captured.jsonEvents) {
        const batch = extractInstagramBatch(evt.data, ctx.lane, ctx.laneConfig, nowIso);
        if (batch.recognized) {
          if (batch.posts.length === 0) {
            sawEmptyNetworkPayload = true;
          } else {
            networkPosts.push(...batch.posts);
          }
        }
      }
      if (networkPosts.length > 0) {
        return { status: 'ok', posts: networkPosts };
      }

      const envelope = normalizeDomEnvelope(captured.domResult);
      if (envelope && envelope.items.length > 0) {
        const posts = envelope.items.map((item) =>
          parseInstagramGraphPayload(item, ctx.lane, ctx.laneConfig, nowIso)
        );
        return { status: 'ok', posts };
      }

      if (sawEmptyNetworkPayload || envelope?.emptyState) {
        return { status: 'ok', posts: [] };
      }

      return {
        status: 'parser_error',
        posts: [],
        error: 'Instagram returned no recognizable GraphQL payload or DOM posts'
      };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const token = resolveCredentialSecret(ctx.credentials.instagram?.access_token);
    if (token) {
      return this.collectViaApi(ctx, token);
    }
    return this.collectViaBrowser(ctx);
  }

  async fetchOutliers(_ctx: ProviderContext): Promise<OutlierPost[]> {
    return [];
  }
}

/** Shared instance of `InstagramProvider`. */
export const instagramProvider = new InstagramProvider();
