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
  type Tier1ProviderOptions
} from './network-dom-helpers.js';

/** Raw DOM or network Threads post input accepted by `dedupeThreadsDomPosts()`. */
export interface ThreadsRawDomPost {
  slug?: string;
  id?: string;
  url?: string;
  permalink?: string;
  text?: string;
  views?: number | string;
  likes?: number | string;
  replies?: number | string;
  reposts?: number | string;
  quotes?: number | string;
  posted_at?: string;
  timestamp?: string;
  format?: string;
}

/** Normalized and slug-deduplicated Threads post item. */
export interface ThreadsNormalizedDomPost {
  slug: string;
  id?: string;
  url: string;
  text: string;
  views: number;
  likes: number;
  replies: number;
  reposts: number;
  quotes?: number;
  posted_at?: string;
  format?: string;
}

const THREADS_NETWORK_RE =
  /threads\.(?:com|net)\/(?:api\/v1\/|graphql|insights)|\/api\/v1\/text_feed/i;

function optionalMetric(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const parsed = parseMetricNumber(val as string | number);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extractSlugFromThreadsUrl(url: string): string | undefined {
  const match = url.match(/\/post\/([^/?#]+)/);
  return match ? match[1] : undefined;
}

/** Normalize relative `/@u/post/...` or `threads.net` URLs into canonical `https://threads.com/...` URLs. */
export function normalizeThreadsUrl(rawUrl?: string, slug?: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (trimmed) {
    let normalized = trimmed.startsWith('/') ? `https://threads.com${trimmed}` : trimmed;
    normalized = normalized.replace(
      /^https?:\/\/(?:www\.)?threads\.(?:net|com)/i,
      'https://threads.com'
    );
    normalized = normalized.split(/[?#]/)[0].replace(/\/+$/, '');
    return normalized;
  }
  return slug ? `https://threads.com/t/${slug}` : '';
}

/**
 * Deduplicate Threads DOM/network post entries by post slug and normalize relative or
 * `threads.net` URLs to canonical `https://threads.com/@user/post/slug` form.
 */
export function dedupeThreadsDomPosts(
  posts: ThreadsRawDomPost[]
): ThreadsNormalizedDomPost[] {
  const byKey = new Map<string, ThreadsNormalizedDomPost>();

  for (const item of posts) {
    const rawUrl = pickString(item.url, item.permalink);
    let url = normalizeThreadsUrl(rawUrl, pickString(item.slug, item.id));
    const slug =
      pickString(item.slug) ??
      (url ? extractSlugFromThreadsUrl(url) : undefined) ??
      pickString(item.id) ??
      '';
    if (!slug && !url) continue;

    if (!url && slug) {
      url = `https://threads.com/t/${slug}`;
    }

    const normalized: ThreadsNormalizedDomPost = {
      slug: slug || url,
      ...(pickString(item.id) ? { id: pickString(item.id) } : {}),
      url,
      text: (item.text ?? '').trim(),
      views: parseMetricNumber(item.views ?? 0),
      likes: parseMetricNumber(item.likes ?? 0),
      replies: parseMetricNumber(item.replies ?? 0),
      reposts: parseMetricNumber(item.reposts ?? 0),
      ...(item.quotes !== undefined ? { quotes: parseMetricNumber(item.quotes) } : {}),
      ...(pickString(item.posted_at, item.timestamp)
        ? { posted_at: pickString(item.posted_at, item.timestamp) }
        : {}),
      ...(pickString(item.format) ? { format: pickString(item.format) } : {})
    };

    const key = normalized.slug;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, normalized);
      continue;
    }

    const preferNewUrl =
      normalized.url.includes('/@') && !prev.url.includes('/@')
        ? normalized.url
        : prev.url || normalized.url;
    byKey.set(key, {
      ...prev,
      id: prev.id ?? normalized.id,
      url: preferNewUrl,
      text: prev.text || normalized.text,
      views: Math.max(prev.views, normalized.views),
      likes: Math.max(prev.likes, normalized.likes),
      replies: Math.max(prev.replies, normalized.replies),
      reposts: Math.max(prev.reposts, normalized.reposts),
      quotes:
        prev.quotes !== undefined || normalized.quotes !== undefined
          ? Math.max(prev.quotes ?? 0, normalized.quotes ?? 0)
          : undefined,
      posted_at: prev.posted_at ?? normalized.posted_at,
      format: prev.format ?? normalized.format
    });
  }

  return Array.from(byKey.values());
}

/**
 * Normalize a single Threads Graph API, GraphQL, or deduplicated DOM post object
 * into a `NormalizedPostSnapshot`. Throws on invalid or unidentifiable input.
 */
export function parseThreadsPayload(
  raw: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso: string = new Date().toISOString()
): NormalizedPostSnapshot {
  const outer = asRecord(raw);
  if (!outer) {
    throw new Error('Threads payload entry must be an object');
  }
  const obj = asRecord(outer.post) ?? asRecord(outer.node) ?? outer;
  const textApp = asRecord(obj.text_post_app_info);

  const rawUrl = pickString(obj.permalink, obj.url);
  const slug = pickString(obj.slug, obj.code) ?? (rawUrl ? extractSlugFromThreadsUrl(rawUrl) : undefined);
  const id = pickString(obj.id, obj.pk, slug);
  if (!id) {
    throw new Error('Threads payload entry missing id/slug');
  }

  const url = normalizeThreadsUrl(rawUrl, slug ?? id);
  const captionObj = asRecord(obj.caption);
  const hookText = pickString(obj.text, captionObj?.text, obj.hook_text, obj.caption) ?? '';

  const insights = extractMetaInsightsMap(obj.insights);
  const views = parseMetricNumber(
    pickDefined(obj.views, obj.view_count, insights.views, 0) as string | number
  );
  const likes = parseMetricNumber(
    pickDefined(obj.likes, obj.like_count, insights.likes, 0) as string | number
  );
  const replies = parseMetricNumber(
    pickDefined(
      obj.replies,
      obj.reply_count,
      textApp?.direct_reply_count,
      insights.replies,
      0
    ) as string | number
  );
  const reposts = parseMetricNumber(
    pickDefined(
      obj.reposts,
      obj.repost_count,
      textApp?.repost_count,
      insights.reposts,
      0
    ) as string | number
  );
  const quotes = optionalMetric(
    pickDefined(obj.quotes, obj.quote_count, textApp?.quote_count, insights.quotes)
  );

  const mediaType = (pickString(obj.media_type) ?? '').toUpperCase();
  const format =
    pickString(obj.format) ??
    (mediaType === 'VIDEO'
      ? 'video'
      : mediaType === 'CAROUSEL_ALBUM'
        ? 'carousel'
        : mediaType === 'IMAGE'
          ? 'image'
          : 'text');

  const postedAt = normalizeTimestamp(
    pickDefined(obj.timestamp, obj.posted_at, obj.taken_at),
    nowIso
  );
  const at = normalizeTimestamp(obj.at, nowIso);

  const defaults = getPlatformDefaults('threads', lane, laneConfig);
  const kpiValue = selectKpiValue(
    defaults.kpi,
    { views, impressions: views, likes, replies, reposts, quotes },
    replies
  );

  return buildNormalizedSnapshot({
    id,
    lane,
    platform: 'threads',
    url,
    posted_at: postedAt,
    format,
    hook_text: hookText,
    kpiName: defaults.kpi,
    kpiValue,
    at,
    window_bucket: pickString(obj.window_bucket) ?? resolveWindowBucket(laneConfig, defaults.windowHours),
    impressions: views,
    likes,
    replies,
    reposts,
    optionalMetrics: {
      views,
      quotes
    }
  });
}

function extractThreadsBatch(
  payload: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso?: string
): { posts: NormalizedPostSnapshot[]; recognized: boolean } {
  if (Array.isArray(payload)) {
    return {
      recognized: true,
      posts: payload.map((item) => parseThreadsPayload(item, lane, laneConfig, nowIso))
    };
  }
  const obj = asRecord(payload);
  if (!obj) {
    return { recognized: false, posts: [] };
  }

  const dataObj = asRecord(obj.data);
  const list = pickDefined(
    Array.isArray(obj.data) ? obj.data : undefined,
    Array.isArray(obj.items) ? obj.items : undefined,
    Array.isArray(obj.threads) ? obj.threads : undefined,
    Array.isArray(asRecord(dataObj?.mediaData)?.threads)
      ? (asRecord(dataObj?.mediaData)!.threads as unknown[])
      : undefined
  );
  if (list) {
    return {
      recognized: true,
      posts: list.map((item) => parseThreadsPayload(item, lane, laneConfig, nowIso))
    };
  }

  if (pickString(obj.id, obj.slug, obj.code)) {
    return {
      recognized: true,
      posts: [parseThreadsPayload(obj, lane, laneConfig, nowIso)]
    };
  }

  return { recognized: false, posts: [] };
}

async function evaluateThreadsDom(page: BrowserPage): Promise<unknown> {
  return page.evaluate(() => {
    const postLinks = Array.from(document.querySelectorAll('a[href*="/post/"]'));
    const body = document.body ? document.body.innerText : '';
    const emptyState =
      postLinks.length === 0 &&
      /(?:no threads|no insights|no posts|게시물이 없습니다|인사이트가 없습니다|스레드가 없습니다)/i.test(
        body
      );

    if (postLinks.length === 0) {
      return {
        items: [],
        emptyState,
        containerFound: Boolean(document.querySelector('main, [role="main"]'))
      };
    }

    const rawItems: Record<string, unknown>[] = [];
    for (const anchor of postLinks) {
      const href = anchor.getAttribute('href') || '';
      const slugMatch = href.match(/\/post\/([^/?#]+)/);
      if (!slugMatch) continue;
      const slug = slugMatch[1];

      const container =
        anchor.closest('[data-pressable-container], article, [role="article"], div') || anchor;
      const ariaChunks = Array.from(
        container.querySelectorAll(
          '[role="button"], [aria-label*="조회"], [aria-label*="views"], [aria-label*="좋아요"], [aria-label*="likes"], [aria-label*="답글"], [aria-label*="replies"], [aria-label*="리포스트"], [aria-label*="reposts"], [aria-label]'
        )
      )
        .map((el) => `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.trim())
        .join(' ');
      const fullText = `${container.textContent || ''} ${ariaChunks}`.replace(/\s+/g, ' ').trim();

      const viewMatch = fullText.match(
        /(?:조회(?:수)?|views?)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)|([\d.,]+\s*[KMB천만억万]?)\s*(?:조회(?:수)?|views?)/i
      );
      const likeMatch = fullText.match(
        /(?:좋아요|likes?)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)|([\d.,]+\s*[KMB천만억万]?)\s*(?:좋아요|likes?)/i
      );
      const replyMatch = fullText.match(
        /(?:답글|댓글|repl(?:y|ies))\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)|([\d.,]+\s*[KMB천만억万]?)\s*(?:답글|댓글|repl(?:y|ies))/i
      );
      const repostMatch = fullText.match(
        /(?:리포스트|재게시|reposts?)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)|([\d.,]+\s*[KMB천만억万]?)\s*(?:리포스트|재게시|reposts?)/i
      );
      const quoteMatch = fullText.match(
        /(?:인용|quotes?)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)|([\d.,]+\s*[KMB천만억万]?)\s*(?:인용|quotes?)/i
      );

      const textEl = container.querySelector('[dir="auto"], span');
      const postText = (textEl?.textContent || anchor.textContent || '').trim();
      const timeEl = container.querySelector('time[datetime]');

      rawItems.push({
        slug,
        url: href,
        text: postText,
        posted_at: timeEl?.getAttribute('datetime') || undefined,
        views: viewMatch ? viewMatch[1] || viewMatch[2] : 0,
        likes: likeMatch ? likeMatch[1] || likeMatch[2] : 0,
        replies: replyMatch ? replyMatch[1] || replyMatch[2] : 0,
        reposts: repostMatch ? repostMatch[1] || repostMatch[2] : 0,
        ...(quoteMatch ? { quotes: quoteMatch[1] || quoteMatch[2] } : {})
      });
    }

    return { items: rawItems, emptyState: false, containerFound: true };
  });
}

/** Tier-1 Threads collector supporting `threads.com/insights` network/multilingual DOM collection and Meta Threads Graph API. */
export class ThreadsProvider implements ProviderAdapter {
  readonly id = 'threads' as const;
  readonly tier = 'tier1' as const;
  readonly authModes: ProviderAdapter['authModes'] = ['browser', 'api_token', 'manual', 'csv'];
  readonly defaultWindowHours = 6;
  readonly defaultMinSample = 300;

  private readonly fetchFn: typeof fetch;
  private readonly settleMs: number;
  private readonly now: () => string;

  constructor(opts: Tier1ProviderOptions = {}) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
    this.settleMs = opts.settleMs ?? 120;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  private getProfileUrl(ctx: ProviderContext): string | null {
    const rawHandle = pickString(ctx.laneConfig.handle);
    if (!rawHandle) return null;
    const handle = rawHandle.replace(/^@/, '');
    return `https://threads.com/@${encodeURIComponent(handle)}`;
  }

  async verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    const token = resolveCredentialSecret(ctx.credentials.threads?.access_token);
    if (token) {
      const expiry = checkMetaTokenExpiry(ctx.credentials.threads?.expires_at, this.now());
      if (expiry.expired) {
        return { ok: false, reason: 'auth_expired' };
      }
      const userId = pickString(ctx.credentials.threads?.user_id, ctx.laneConfig.channel_id) ?? 'me';
      try {
        const res = await fetchJsonWithAuth(
          this.fetchFn,
          `https://graph.threads.net/v1.0/${encodeURIComponent(userId)}?fields=id,username`,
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
      const captured = await captureBrowserPage(driver, 'https://threads.com/insights', {
        urlPattern: THREADS_NETWORK_RE,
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
    const expiry = checkMetaTokenExpiry(ctx.credentials.threads?.expires_at, nowIso);
    if (expiry.expired) {
      return {
        status: 'auth_expired',
        posts: [],
        error: expiry.warning ?? 'Threads Meta access token expired'
      };
    }

    const userId = pickString(ctx.credentials.threads?.user_id, ctx.laneConfig.channel_id) ?? 'me';
    const limit = Math.min(Math.max(ctx.maxResults ?? 25, 1), 100);
    const headers = { authorization: `Bearer ${token}` };

    try {
      const threadsRes = await fetchJsonWithAuth(
        this.fetchFn,
        `https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads?fields=id,media_type,text,permalink,timestamp&limit=${limit}`,
        { headers }
      );
      if (threadsRes.authExpired) {
        return { status: 'auth_expired', posts: [], error: 'Threads Meta access token unauthorized' };
      }

      const rawList = Array.isArray(asRecord(threadsRes.data)?.data)
        ? (asRecord(threadsRes.data)!.data as unknown[])
        : null;
      if (!rawList) {
        return {
          status: 'parser_error',
          posts: [],
          error: 'Threads Graph API returned unrecognized media payload'
        };
      }

      const enriched: unknown[] = [];
      for (const item of rawList) {
        const rec = asRecord(item);
        const id = pickString(rec?.id);
        if (!rec || !id) {
          throw new Error('Threads Graph API item missing id');
        }
        if (rec.insights || rec.views !== undefined) {
          enriched.push(rec);
          continue;
        }
        try {
          const insRes = await fetchJsonWithAuth(
            this.fetchFn,
            `https://graph.threads.net/v1.0/${encodeURIComponent(id)}/insights?metric=views,likes,replies,reposts,quotes`,
            { headers }
          );
          if (insRes.authExpired) {
            return { status: 'auth_expired', posts: [] };
          }
          enriched.push({ ...rec, insights: insRes.data });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/HTTP (?:400|404)/.test(msg)) {
            enriched.push(rec);
          } else {
            throw err;
          }
        }
      }

      return {
        status: 'ok',
        posts: enriched.map((item) => parseThreadsPayload(item, ctx.lane, ctx.laneConfig, nowIso))
      };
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
      urlPattern: THREADS_NETWORK_RE,
      settleMs: this.settleMs,
      evaluateDom: evaluateThreadsDom
    });

    if (captured.kind === 'auth_expired') {
      return { result: { status: 'auth_expired', posts: [] }, sawEmpty: false };
    }

    let sawEmpty = false;
    const networkPosts: NormalizedPostSnapshot[] = [];
    for (const evt of captured.jsonEvents) {
      const batch = extractThreadsBatch(evt.data, ctx.lane, ctx.laneConfig, nowIso);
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
      const deduped = dedupeThreadsDomPosts(envelope.items as ThreadsRawDomPost[]);
      const posts = deduped.map((item) =>
        parseThreadsPayload(item, ctx.lane, ctx.laneConfig, nowIso)
      );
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
        error: 'BrowserDriver is not configured for Threads collection'
      };
    }

    const nowIso = this.now();
    try {
      const primary = await this.captureAndExtract(
        driver,
        'https://threads.com/insights',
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
        error: 'Threads insights and profile returned no recognizable payload or DOM posts'
      };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const token = resolveCredentialSecret(ctx.credentials.threads?.access_token);
    if (token) {
      return this.collectViaApi(ctx, token);
    }
    return this.collectViaBrowser(ctx);
  }

  async fetchOutliers(_ctx: ProviderContext): Promise<OutlierPost[]> {
    return [];
  }
}

/** Shared instance of `ThreadsProvider`. */
export const threadsProvider = new ThreadsProvider();
