import type {
  CrealoopCredentials,
  LaneConfig,
  OutlierPost,
  PendingReviewItem,
  PlatformId,
  ProviderAdapter,
  ProviderContext
} from '../types.js';

const DEFAULT_X_MAX_QUERIES = 5;
const DEFAULT_MAX_AGE_DAYS = 30;
const MS_PER_DAY = 86_400_000;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'your',
  'have',
  'been',
  'what',
  'when',
  'where',
  'which',
  'about',
  'under',
  'over',
  'after',
  'before',
  'miss',
  'win',
  'outlier'
]);

/** Options controlling D5 outlier prefetching budgets and freshness windows. */
export interface PrefetchOutliersOptions {
  xMaxQueries?: number;
  maxAgeDays?: number;
  credentials?: CrealoopCredentials;
  laneConfigs?: Record<string, LaneConfig>;
  nowIso?: string;
  maxResults?: number;
}

/** Infer a default `PlatformId` from a lane identifier prefix/name. */
export function inferPlatformFromLane(lane: string): PlatformId {
  const lower = lane.toLowerCase();
  if (lower.startsWith('yt') || lower.includes('youtube')) return 'youtube';
  if (lower.startsWith('ig') || lower.includes('instagram')) return 'instagram';
  if (lower.startsWith('th') || lower.includes('threads')) return 'threads';
  if (lower.startsWith('x-') || lower === 'x' || lower.startsWith('x_')) return 'x';
  if (lower.startsWith('tt') || lower.includes('tiktok')) return 'tiktok';
  if (lower.includes('reddit')) return 'reddit';
  if (lower.includes('linkedin')) return 'linkedin';
  if (lower.includes('facebook') || lower.includes('fb')) return 'facebook';
  return 'custom';
}

function buildOutlierQueries(
  summary: string,
  lane: string
): { keywordQuery: string; hashtagQuery?: string } {
  const stripped = summary
    .replace(/^(?:miss|win_outlier|weekly_meta)\s*:\s*/i, '')
    .replace(/\s*\([^)]*=[^)]*\)\s*$/, '')
    .trim();

  const explicitTags = stripped.match(/#[\p{L}\p{N}_-]+/gu) ?? [];
  const rawTokens = stripped
    .replace(/#[\p{L}\p{N}_-]+/gu, ' ')
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  const keywordTokens = rawTokens.filter(
    (token) => token.length >= 2 && !STOP_WORDS.has(token.toLowerCase())
  );
  const queryTokens = (keywordTokens.length > 0 ? keywordTokens : rawTokens).slice(0, 4);
  const keywordQuery =
    queryTokens.length > 0
      ? queryTokens.join(' ')
      : explicitTags.length > 0
        ? explicitTags.slice(0, 3).join(' ')
        : stripped || lane;

  let hashtagQuery: string | undefined;
  if (explicitTags.length > 0) {
    hashtagQuery = explicitTags.slice(0, 3).join(' ');
  } else {
    const tagCandidates = (keywordTokens.length > 0 ? keywordTokens : rawTokens)
      .filter((token) => !/^\d+$/.test(token))
      .slice(0, 2);
    if (tagCandidates.length > 0) {
      hashtagQuery = tagCandidates.map((token) => `#${token.replace(/^#+/, '')}`).join(' ');
    }
  }

  if (hashtagQuery && hashtagQuery.toLowerCase() === keywordQuery.toLowerCase()) {
    hashtagQuery = undefined;
  }

  return { keywordQuery, hashtagQuery };
}

function resolveAdapter(
  lane: string,
  adapters: Map<string, ProviderAdapter>,
  laneConfig?: LaneConfig
): ProviderAdapter | undefined {
  return (
    adapters.get(lane) ??
    (laneConfig?.platform ? adapters.get(laneConfig.platform) : undefined) ??
    adapters.get(inferPlatformFromLane(lane))
  );
}

function resolvePlatform(
  lane: string,
  adapter: ProviderAdapter,
  laneConfig?: LaneConfig
): PlatformId {
  return adapter.id ?? laneConfig?.platform ?? inferPlatformFromLane(lane);
}

function isXLane(lane: string, adapter: ProviderAdapter, laneConfig?: LaneConfig): boolean {
  const lower = lane.toLowerCase();
  return (
    adapter.id === 'x' ||
    laneConfig?.platform === 'x' ||
    lower === 'x' ||
    lower.startsWith('x-') ||
    lower.startsWith('x_')
  );
}

function filterByMaxAge(posts: OutlierPost[], maxAgeDays: number, nowMs: number): OutlierPost[] {
  const maxAgeMs = Math.max(0, maxAgeDays) * MS_PER_DAY;
  return posts.filter((post) => {
    const rawDate =
      typeof post.posted_at === 'string'
        ? post.posted_at
        : typeof (post as Record<string, unknown>).created_at === 'string'
          ? String((post as Record<string, unknown>).created_at)
          : '';
    if (!rawDate) return false;
    const postedMs = Date.parse(rawDate);
    if (Number.isNaN(postedMs)) return false;
    return nowMs - postedMs <= maxAgeMs;
  });
}

/**
 * D5 outlier prefetch for pending `miss` and `win_outlier` review items.
 * Enforces a shared X query cap across all X lanes, falls back to hashtag queries
 * when keyword queries return empty (within budget), and filters IG/Threads results
 * to `<= maxAgeDays` (default 30 days).
 */
export async function prefetchOutliers(
  items: PendingReviewItem[],
  adapters: Map<string, ProviderAdapter>,
  opts?: PrefetchOutliersOptions
): Promise<Record<string, unknown[]>> {
  let remainingXBudget = Math.max(0, opts?.xMaxQueries ?? DEFAULT_X_MAX_QUERIES);
  const maxAgeDays = opts?.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const parsedNow = opts?.nowIso ? Date.parse(opts.nowIso) : NaN;
  const nowMs = Number.isNaN(parsedNow) ? Date.now() : parsedNow;

  const result: Record<string, unknown[]> = {};
  const seenIdsByLane = new Map<string, Set<string>>();

  for (const item of items) {
    if (item.status !== 'pending') continue;
    if (item.reason !== 'miss' && item.reason !== 'win_outlier') continue;

    const configuredLane = opts?.laneConfigs?.[item.lane];
    const adapter = resolveAdapter(item.lane, adapters, configuredLane);
    if (!adapter) continue;

    const platform = resolvePlatform(item.lane, adapter, configuredLane);
    const laneConfig: LaneConfig = configuredLane ?? { platform };
    const xLane = isXLane(item.lane, adapter, laneConfig);
    const filterRecent = platform === 'instagram' || platform === 'threads';
    const { keywordQuery, hashtagQuery } = buildOutlierQueries(item.summary, item.lane);

    const runQuery = async (query: string): Promise<OutlierPost[] | null> => {
      if (xLane) {
        if (remainingXBudget <= 0) {
          return null;
        }
        remainingXBudget--;
      }

      const ctx: ProviderContext = {
        lane: item.lane,
        laneConfig,
        credentials: opts?.credentials ?? {},
        query,
        maxResults: opts?.maxResults ?? 10
      };

      let fetched: OutlierPost[];
      try {
        fetched = await adapter.fetchOutliers(ctx);
      } catch {
        fetched = [];
      }
      if (!Array.isArray(fetched)) {
        return [];
      }
      return filterRecent ? filterByMaxAge(fetched, maxAgeDays, nowMs) : fetched;
    };

    let posts = await runQuery(keywordQuery);
    if (posts === null) {
      continue;
    }

    if (posts.length === 0 && hashtagQuery) {
      const fallback = await runQuery(hashtagQuery);
      if (fallback !== null) {
        posts = fallback;
      }
    }

    if (!result[item.lane]) {
      result[item.lane] = [];
      seenIdsByLane.set(item.lane, new Set<string>());
    }
    const seenIds = seenIdsByLane.get(item.lane)!;
    for (const post of posts) {
      if (typeof post.id === 'string' && post.id.length > 0) {
        if (seenIds.has(post.id)) continue;
        seenIds.add(post.id);
      }
      result[item.lane].push(post);
    }
  }

  return result;
}
