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
  fetchJsonWithAuth,
  isTokenExpired,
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

/** Brand Account / YouTube channel summary extracted from YouTube Studio or Data API. */
export interface YouTubeChannelInfo {
  id: string;
  title: string;
}

const YOUTUBE_STUDIO_NETWORK_RE = /youtubei\/v1\/(?:creator|analytics|browse|account)/i;

function parseIsoDurationSeconds(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : undefined;
  }
  const match = trimmed.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return undefined;
  const h = Number(match[1] ?? 0);
  const m = Number(match[2] ?? 0);
  const s = Number(match[3] ?? 0);
  return h * 3600 + m * 60 + s;
}

function optionalMetric(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const parsed = parseMetricNumber(val as string | number);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Extract selectable YouTube channel entries (`id` such as `UC...` and display `title`)
 * from YouTube Data API v3 `/channels` or Studio channel-switcher payloads.
 */
export function extractYouTubeChannels(payload: unknown): YouTubeChannelInfo[] {
  const candidates: unknown[] = [];
  if (Array.isArray(payload)) {
    candidates.push(...payload);
  } else {
    const obj = asRecord(payload);
    if (obj) {
      if (Array.isArray(obj.items)) candidates.push(...obj.items);
      if (Array.isArray(obj.channels)) candidates.push(...obj.channels);
      if (Array.isArray(obj.accounts)) candidates.push(...obj.accounts);
    }
  }

  const seen = new Set<string>();
  const channels: YouTubeChannelInfo[] = [];

  for (const item of candidates) {
    const rec = asRecord(item);
    if (!rec) continue;
    const snippet = asRecord(rec.snippet);
    const id = pickString(rec.id, rec.channelId, rec.externalChannelId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = pickString(snippet?.title, rec.title, rec.accountName, rec.name) ?? id;
    channels.push({ id, title });
  }

  return channels;
}

/**
 * Normalize a single YouTube Studio or YouTube Data/Analytics payload record
 * into a `NormalizedPostSnapshot`. Throws on malformed/unidentifiable input.
 */
export function parseYouTubeStudioPayload(
  raw: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso: string = new Date().toISOString()
): NormalizedPostSnapshot {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('YouTube payload entry must be an object');
  }

  const snippet = asRecord(obj.snippet);
  const metrics = asRecord(obj.metrics) ?? asRecord(obj.statistics);
  const publicMetrics = asRecord(obj.publicMetrics);
  const contentDetails = asRecord(obj.contentDetails);

  const videoId = pickString(obj.videoId, obj.video_id, obj.id, obj.externalId);
  if (!videoId) {
    throw new Error('YouTube payload entry missing videoId/id');
  }

  const titleObj = asRecord(obj.title);
  const title =
    pickString(obj.title, titleObj?.simpleText, snippet?.title, obj.hook_text, obj.text) ?? '';
  const durationSec = parseIsoDurationSeconds(
    pickDefined(obj.lengthSeconds, obj.durationSec, obj.duration_sec, contentDetails?.duration)
  );
  const rawUrlCandidate = pickString(obj.url, obj.watchUrl);
  const normalizedRawUrl =
    rawUrlCandidate && rawUrlCandidate.startsWith('/')
      ? `https://www.youtube.com${rawUrlCandidate}`
      : rawUrlCandidate;
  const explicitFormat = pickString(obj.format);
  const isShorts =
    obj.isShorts === true ||
    obj.is_short === true ||
    Boolean(normalizedRawUrl?.includes('/shorts/')) ||
    (durationSec !== undefined && durationSec > 0 && durationSec <= 60);
  const format = explicitFormat ?? (isShorts ? 'shorts' : 'video');
  const url =
    normalizedRawUrl ??
    (format === 'shorts'
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`);

  const views = parseMetricNumber(
    pickDefined(
      obj.views,
      obj.viewCount,
      metrics?.views,
      metrics?.viewCount,
      publicMetrics?.externalViewCount,
      publicMetrics?.viewCount,
      publicMetrics?.views,
      0
    ) as string | number
  );
  const impressionsRaw = pickDefined(
    obj.impressions,
    obj.thumbnailImpressions,
    obj.videoThumbnailImpressions,
    metrics?.impressions
  );
  const impressions =
    impressionsRaw !== undefined ? parseMetricNumber(impressionsRaw as string | number) : 0;

  const ctr = optionalMetric(
    pickDefined(
      obj.ctrPct,
      obj.ctr,
      obj.thumbnailCtrPct,
      obj.impressionClickThroughRate,
      metrics?.ctrPct,
      metrics?.ctr
    )
  );
  const avgViewPct = optionalMetric(
    pickDefined(
      obj.avgViewPct,
      obj.avg_view_pct,
      obj.averageViewPercentage,
      metrics?.avgViewPct,
      metrics?.averageViewPercentage
    )
  );
  const avgViewDuration = optionalMetric(
    pickDefined(
      obj.avgViewDurationSec,
      obj.avgViewDuration,
      obj.avg_view_duration,
      obj.averageViewDuration,
      metrics?.avgViewDurationSec,
      metrics?.averageViewDuration
    )
  );
  const subsGained = optionalMetric(
    pickDefined(obj.subsGained, obj.subs_gained, obj.subscribersGained, metrics?.subscribersGained)
  );

  const likes = parseMetricNumber(
    pickDefined(
      obj.likes,
      obj.likeCount,
      metrics?.likes,
      metrics?.likeCount,
      publicMetrics?.likeCount,
      publicMetrics?.likes,
      0
    ) as string | number
  );
  const replies = parseMetricNumber(
    pickDefined(
      obj.comments,
      obj.commentCount,
      obj.replies,
      metrics?.comments,
      metrics?.commentCount,
      publicMetrics?.commentCount,
      publicMetrics?.comments,
      0
    ) as string | number
  );
  const reposts = parseMetricNumber(
    pickDefined(
      obj.shares,
      obj.shareCount,
      obj.reposts,
      metrics?.shares,
      publicMetrics?.shareCount,
      publicMetrics?.shares,
      0
    ) as string | number
  );

  const publishedTimeSec =
    obj.timePublishedSec !== undefined && String(obj.timePublishedSec) !== '0'
      ? obj.timePublishedSec
      : undefined;
  const postedAt = normalizeTimestamp(
    pickDefined(
      obj.publishedAt,
      obj.published_at,
      snippet?.publishedAt,
      publishedTimeSec,
      obj.timeCreatedSeconds,
      obj.posted_at
    ),
    nowIso
  );
  const at = normalizeTimestamp(obj.at, nowIso);

  const defaults = getPlatformDefaults('youtube', lane, laneConfig);
  const kpiValue = selectKpiValue(
    defaults.kpi,
    {
      views,
      impressions,
      likes,
      replies,
      reposts,
      ctr,
      avg_view_pct: avgViewPct,
      avg_view_duration: avgViewDuration,
      subs_gained: subsGained
    },
    views
  );

  return buildNormalizedSnapshot({
    id: videoId,
    lane,
    platform: 'youtube',
    url,
    posted_at: postedAt,
    format,
    hook_text: title,
    kpiName: defaults.kpi,
    kpiValue,
    at,
    window_bucket: pickString(obj.window_bucket) ?? resolveWindowBucket(laneConfig, defaults.windowHours),
    impressions,
    likes,
    replies,
    reposts,
    optionalMetrics: {
      views,
      ctr,
      avg_view_pct: avgViewPct,
      avg_view_duration: avgViewDuration,
      subs_gained: subsGained
    }
  });
}

function extractYouTubeBatch(
  payload: unknown,
  lane: string,
  laneConfig?: Partial<LaneConfig>,
  nowIso?: string
): { posts: NormalizedPostSnapshot[]; recognized: boolean } {
  if (Array.isArray(payload)) {
    return {
      recognized: true,
      posts: payload.map((item) => parseYouTubeStudioPayload(item, lane, laneConfig, nowIso))
    };
  }
  const obj = asRecord(payload);
  if (!obj) {
    return { recognized: false, posts: [] };
  }

  const dataObj = asRecord(obj.data);
  const listCandidate = pickDefined(
    Array.isArray(obj.videos) ? obj.videos : undefined,
    Array.isArray(obj.items) ? obj.items : undefined,
    Array.isArray(obj.data) ? obj.data : undefined,
    Array.isArray(dataObj?.videos) ? (dataObj!.videos as unknown[]) : undefined
  );
  if (listCandidate) {
    return {
      recognized: true,
      posts: listCandidate.map((item) => parseYouTubeStudioPayload(item, lane, laneConfig, nowIso))
    };
  }

  if (pickString(obj.videoId, obj.video_id)) {
    return {
      recognized: true,
      posts: [parseYouTubeStudioPayload(obj, lane, laneConfig, nowIso)]
    };
  }

  return { recognized: false, posts: [] };
}

function parseAnalyticsReportsMap(data: unknown): Map<string, Record<string, unknown>> {
  const byVideo = new Map<string, Record<string, unknown>>();
  const obj = asRecord(data);
  if (!obj || !Array.isArray(obj.columnHeaders) || !Array.isArray(obj.rows)) {
    return byVideo;
  }

  const headers = obj.columnHeaders.map((h) => pickString(asRecord(h)?.name) ?? '');
  const videoIdx = headers.indexOf('video');
  if (videoIdx < 0) return byVideo;

  for (const row of obj.rows) {
    if (!Array.isArray(row)) continue;
    const videoId = pickString(row[videoIdx]);
    if (!videoId) continue;
    const mapped: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      if (headers[i]) {
        mapped[headers[i]] = row[i];
      }
    }
    byVideo.set(videoId, mapped);
  }
  return byVideo;
}

function requireItemsArray(data: unknown, endpoint: string): unknown[] {
  const rec = asRecord(data);
  if (!rec || !Array.isArray(rec.items)) {
    throw new Error(`YouTube ${endpoint} response missing valid items array`);
  }
  return rec.items as unknown[];
}

async function evaluateYouTubeStudioDom(page: BrowserPage): Promise<unknown> {
  return page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll('ytcp-video-row, [data-video-id], tr[data-video-id]')
    );
    const body = document.body ? document.body.innerText : '';
    const emptyState =
      rows.length === 0 &&
      /(?:no videos|no content available|동영상이 없습니다|업로드한 동영상이 없습니다|데이터가 없습니다)/i.test(
        body
      );

    if (rows.length === 0) {
      return { items: [], emptyState, containerFound: Boolean(document.querySelector('ytcp-video-list, main')) };
    }

    const items = rows
      .map((row) => {
        const attrId = row.getAttribute('data-video-id');
        const link = row.querySelector('a[href*="/video/"], a[href*="watch?v="], a[href*="/shorts/"]');
        const href = link?.getAttribute('href') || '';
        const hrefMatch =
          href.match(/\/video\/([^/?#]+)/) ||
          href.match(/[?&]v=([^&#]+)/) ||
          href.match(/\/shorts\/([^/?#]+)/);
        const videoId = attrId || (hrefMatch ? hrefMatch[1] : '');
        if (!videoId) return null;

        const titleEl = row.querySelector('#video-title, [id*="video-title"], .video-title, a[href]');
        const title = (titleEl?.textContent || '').trim();
        const text = (row.textContent || '').replace(/\s+/g, ' ').trim();
        const viewMatch = text.match(/(?:views?|조회수)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
        const likeMatch = text.match(/(?:likes?|좋아요)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
        const commentMatch = text.match(/(?:comments?|댓글)\s*[:\-]?\s*([\d.,]+\s*[KMB천만억万]?)/i);
        const ctrMatch = text.match(/(?:ctr|클릭률)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*%/i);

        return {
          videoId,
          title,
          url: href.includes('youtube.com') ? href : undefined,
          views: viewMatch ? viewMatch[1] : 0,
          likes: likeMatch ? likeMatch[1] : 0,
          comments: commentMatch ? commentMatch[1] : 0,
          ...(ctrMatch ? { ctrPct: Number(ctrMatch[1]) } : {})
        };
      })
      .filter(Boolean);

    return { items, emptyState: false, containerFound: true };
  });
}

/** Tier-1 YouTube collector supporting Zero-Key Studio interception/DOM and YouTube Data/Analytics REST APIs. */
export class YouTubeProvider implements ProviderAdapter {
  readonly id = 'youtube' as const;
  readonly tier = 'tier1' as const;
  readonly authModes: ProviderAdapter['authModes'] = ['browser', 'oauth2', 'manual', 'csv'];
  readonly defaultWindowHours = 24;
  readonly defaultMinSample = 1000;

  private readonly fetchFn: typeof fetch;
  private readonly settleMs: number;
  private readonly now: () => string;

  constructor(opts: Tier1ProviderOptions = {}) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
    this.settleMs = opts.settleMs ?? DEFAULT_CAPTURE_SETTLE_MS;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  private getStudioUrl(ctx: ProviderContext): string {
    const channelId =
      pickString(ctx.laneConfig.channel_id) ??
      resolveCredentialSecret(ctx.credentials.youtube?.channel_id);
    return channelId
      ? `https://studio.youtube.com/channel/${encodeURIComponent(channelId)}/videos/upload`
      : 'https://studio.youtube.com/';
  }

  async verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    const token = resolveCredentialSecret(ctx.credentials.youtube?.access_token);
    if (token) {
      if (isTokenExpired(ctx.credentials.youtube?.expires_at)) {
        return { ok: false, reason: 'auth_expired' };
      }
      try {
        const res = await fetchJsonWithAuth(
          this.fetchFn,
          'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
          { headers: { authorization: `Bearer ${token}` } }
        );
        if (res.authExpired) {
          return { ok: false, reason: 'auth_expired' };
        }
        requireItemsArray(res.data, 'channels');
        let channels = extractYouTubeChannels(res.data);
        const pinned = pickString(ctx.laneConfig.channel_id, ctx.credentials.youtube?.channel_id);
        let selected = pinned ? channels.find((c) => c.id === pinned) : channels[0];
        if (pinned && !selected) {
          const byIdRes = await fetchJsonWithAuth(
            this.fetchFn,
            `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(pinned)}`,
            { headers: { authorization: `Bearer ${token}` } }
          );
          if (byIdRes.authExpired) {
            return { ok: false, reason: 'auth_expired' };
          }
          requireItemsArray(byIdRes.data, 'channels');
          channels = extractYouTubeChannels(byIdRes.data);
          selected = channels.find((c) => c.id === pinned);
          if (!selected) {
            return { ok: false, reason: `Pinned YouTube channel "${pinned}" not found` };
          }
        }
        if (!selected) {
          return { ok: false, reason: 'no_channel_found' };
        }
        return { ok: true, channelId: selected.id };
      } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }

    const driver = resolveDriver(ctx);
    if (!driver) {
      return { ok: false, reason: 'cdp_offline' };
    }

    try {
      const captured = await captureBrowserPage(driver, this.getStudioUrl(ctx), {
        urlPattern: YOUTUBE_STUDIO_NETWORK_RE,
        settleMs: 0,
        evaluateDom: async () => null
      });
      if (captured.kind === 'auth_expired') {
        return { ok: false, reason: 'auth_expired' };
      }
      const match = captured.url.match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
      return { ok: true, ...(match ? { channelId: match[1] } : {}) };
    } catch (err: unknown) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async collectViaApi(ctx: ProviderContext, token: string): Promise<ProviderCollectResult> {
    if (isTokenExpired(ctx.credentials.youtube?.expires_at)) {
      return { status: 'auth_expired', posts: [], error: 'YouTube OAuth token expired' };
    }

    const headers = { authorization: `Bearer ${token}` };
    const maxResults = Math.min(Math.max(ctx.maxResults ?? 20, 1), 50);

    try {
      const channelsRes = await fetchJsonWithAuth(
        this.fetchFn,
        'https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true',
        { headers }
      );
      if (channelsRes.authExpired) {
        return { status: 'auth_expired', posts: [], error: 'YouTube OAuth token unauthorized' };
      }

      const rawItems = requireItemsArray(channelsRes.data, 'channels');
      const pinnedId = pickString(
        ctx.laneConfig.channel_id,
        resolveCredentialSecret(ctx.credentials.youtube?.channel_id)
      );

      let selectedChannelObj: unknown;
      if (pinnedId) {
        selectedChannelObj = rawItems.find((item) => pickString(asRecord(item)?.id) === pinnedId);
        if (!selectedChannelObj) {
          const byIdRes = await fetchJsonWithAuth(
            this.fetchFn,
            `https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&id=${encodeURIComponent(pinnedId)}`,
            { headers }
          );
          if (byIdRes.authExpired) {
            return { status: 'auth_expired', posts: [], error: 'YouTube OAuth token unauthorized' };
          }
          const byIdItems = requireItemsArray(byIdRes.data, 'channels');
          selectedChannelObj = byIdItems.find((item) => pickString(asRecord(item)?.id) === pinnedId);
          if (!selectedChannelObj) {
            return {
              status: 'parser_error',
              posts: [],
              error: `Pinned YouTube channel "${pinnedId}" not found`
            };
          }
        }
      } else {
        selectedChannelObj = rawItems[0];
      }

      const channelId = pickString(asRecord(selectedChannelObj)?.id) ?? pinnedId;
      const uploadsPlaylistId = pickString(
        asRecord(asRecord(asRecord(selectedChannelObj)?.contentDetails)?.relatedPlaylists)?.uploads
      );

      let videoIds: string[] = [];
      if (uploadsPlaylistId) {
        const plRes = await fetchJsonWithAuth(
          this.fetchFn,
          `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsPlaylistId)}&maxResults=${maxResults}`,
          { headers }
        );
        if (plRes.authExpired) {
          return { status: 'auth_expired', posts: [] };
        }
        const plItems = requireItemsArray(plRes.data, 'playlistItems');
        videoIds = plItems
          .map((item) => pickString(asRecord(asRecord(item)?.contentDetails)?.videoId))
          .filter((id): id is string => Boolean(id));
      } else {
        const searchRes = await fetchJsonWithAuth(
          this.fetchFn,
          `https://www.googleapis.com/youtube/v3/search?part=snippet&forMine=true&type=video&order=date&maxResults=${maxResults}`,
          { headers }
        );
        if (searchRes.authExpired) {
          return { status: 'auth_expired', posts: [] };
        }
        const sItems = requireItemsArray(searchRes.data, 'search');
        videoIds = sItems
          .map((item) => pickString(asRecord(asRecord(item)?.id)?.videoId, asRecord(item)?.id))
          .filter((id): id is string => Boolean(id));
      }

      if (videoIds.length === 0) {
        return { status: 'ok', posts: [] };
      }

      const videosRes = await fetchJsonWithAuth(
        this.fetchFn,
        `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails&id=${encodeURIComponent(videoIds.join(','))}`,
        { headers }
      );
      if (videosRes.authExpired) {
        return { status: 'auth_expired', posts: [] };
      }

      let analyticsByVideo = new Map<string, Record<string, unknown>>();
      const nowIso = this.now();
      const endDate = nowIso.slice(0, 10);
      const startDate = new Date(Date.parse(nowIso) - 30 * 86_400_000).toISOString().slice(0, 10);
      const idsParam = channelId ? `channel==${channelId}` : 'channel==MINE';
      try {
        const analyticsRes = await fetchJsonWithAuth(
          this.fetchFn,
          `https://youtubeanalytics.googleapis.com/v2/reports?ids=${encodeURIComponent(idsParam)}&startDate=${startDate}&endDate=${endDate}&metrics=views,likes,comments,shares,averageViewDuration,averageViewPercentage,subscribersGained&dimensions=video&filters=${encodeURIComponent(`video==${videoIds.join(',')}`)}`,
          { headers }
        );
        if (analyticsRes.authExpired) {
          return { status: 'auth_expired', posts: [] };
        }
        analyticsByVideo = parseAnalyticsReportsMap(analyticsRes.data);
      } catch (err: unknown) {
        // Ignore Analytics API 403/404 when token only carries youtube.readonly; propagate auth/parse issues.
        const msg = err instanceof Error ? err.message : String(err);
        if (!/HTTP (?:403|404)/.test(msg)) {
          throw err;
        }
      }

      const videoItems = requireItemsArray(videosRes.data, 'videos');
      const posts = videoItems.map((item) => {
        const rec = asRecord(item) ?? {};
        const vid = pickString(rec.id) ?? '';
        const analytics = analyticsByVideo.get(vid);
        return parseYouTubeStudioPayload(
          analytics ? { ...rec, ...analytics, id: vid } : rec,
          ctx.lane,
          ctx.laneConfig,
          nowIso
        );
      });

      return { status: 'ok', posts };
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
        error: 'BrowserDriver is not configured for YouTube Studio collection'
      };
    }

    const nowIso = this.now();
    try {
      const captured = await captureBrowserPage(driver, this.getStudioUrl(ctx), {
        urlPattern: YOUTUBE_STUDIO_NETWORK_RE,
        settleMs: this.settleMs,
        evaluateDom: evaluateYouTubeStudioDom
      });

      if (captured.kind === 'auth_expired') {
        return { status: 'auth_expired', posts: [] };
      }

      let sawEmptyNetworkPayload = false;
      const networkPosts: NormalizedPostSnapshot[] = [];
      for (const evt of captured.jsonEvents) {
        const batch = extractYouTubeBatch(evt.data, ctx.lane, ctx.laneConfig, nowIso);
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
          parseYouTubeStudioPayload(item, ctx.lane, ctx.laneConfig, nowIso)
        );
        return { status: 'ok', posts };
      }

      if (sawEmptyNetworkPayload || envelope?.emptyState) {
        return { status: 'ok', posts: [] };
      }

      return {
        status: 'parser_error',
        posts: [],
        error: 'YouTube Studio returned no recognizable analytics payload or DOM video rows'
      };
    } catch (err: unknown) {
      return toCollectorErrorResult(err);
    }
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    const token = resolveCredentialSecret(ctx.credentials.youtube?.access_token);
    if (token) {
      return this.collectViaApi(ctx, token);
    }
    return this.collectViaBrowser(ctx);
  }

  async fetchOutliers(ctx: ProviderContext): Promise<OutlierPost[]> {
    const token = resolveCredentialSecret(ctx.credentials.youtube?.access_token);
    const query = pickString(ctx.query);
    if (!token || !query) {
      return [];
    }

    const maxResults = Math.min(Math.max(ctx.maxResults ?? 10, 1), 25);
    const headers = { authorization: `Bearer ${token}` };
    const searchRes = await fetchJsonWithAuth(
      this.fetchFn,
      `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=viewCount&q=${encodeURIComponent(query)}&maxResults=${maxResults}`,
      { headers }
    );
    if (searchRes.authExpired) {
      return [];
    }

    const searchItems = requireItemsArray(searchRes.data, 'search');
    const ids = searchItems
      .map((item) => pickString(asRecord(asRecord(item)?.id)?.videoId, asRecord(item)?.id))
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) {
      return [];
    }

    const videosRes = await fetchJsonWithAuth(
      this.fetchFn,
      `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${encodeURIComponent(ids.join(','))}`,
      { headers }
    );
    if (videosRes.authExpired) {
      return [];
    }

    const videoItems = requireItemsArray(videosRes.data, 'videos');
    const nowIso = this.now();
    return videoItems
      .map((item): OutlierPost | null => {
        const rec = asRecord(item);
        if (!rec) return null;
        const id = pickString(rec.id);
        if (!id) return null;
        const snippet = asRecord(rec.snippet);
        const stats = asRecord(rec.statistics);
        const views = parseMetricNumber((stats?.viewCount as string | number) ?? 0);
        return {
          id,
          url: `https://www.youtube.com/watch?v=${id}`,
          title: pickString(snippet?.title) ?? '',
          posted_at: normalizeTimestamp(snippet?.publishedAt, nowIso),
          metric_value: views,
          metric_name: 'views'
        };
      })
      .filter((item): item is OutlierPost => item !== null);
  }
}

/** Shared instance of `YouTubeProvider`. */
export const youtubeProvider = new YouTubeProvider();
