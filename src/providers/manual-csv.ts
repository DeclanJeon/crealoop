import fs from 'node:fs';
import { parseMetricNumber } from '../core/matching.js';
import type {
  LaneConfig,
  NormalizedPostSnapshot,
  OutlierPost,
  PlatformId,
  PostSnapshotMetrics,
  ProviderAdapter,
  ProviderCollectResult,
  ProviderContext
} from '../types.js';

/** Default platform metadata used when a lane omits explicit overrides. */
export interface PlatformDefaults {
  windowHours: number;
  minSample: number;
  kpi: string;
}

const KR_LANE_RE = /(^|[-_])(kr|ko)([-_]|$)/i;

/** Return default observation window, minimum sample, and primary KPI for a platform and lane. */
export function getPlatformDefaults(
  platform: PlatformId,
  lane: string = '',
  laneConfig?: Partial<LaneConfig>
): PlatformDefaults {
  const defaultByPlatform: Record<PlatformId, PlatformDefaults> = {
    youtube: { windowHours: 24, minSample: 1000, kpi: 'views' },
    instagram: { windowHours: 24, minSample: 300, kpi: 'reach' },
    x: { windowHours: 6, minSample: 300, kpi: KR_LANE_RE.test(lane) ? 'replies' : 'likes' },
    threads: { windowHours: 6, minSample: 300, kpi: 'replies' },
    tiktok: { windowHours: 24, minSample: 300, kpi: 'views' },
    reddit: { windowHours: 24, minSample: 300, kpi: 'impressions' },
    linkedin: { windowHours: 24, minSample: 300, kpi: 'impressions' },
    facebook: { windowHours: 24, minSample: 300, kpi: 'reach' },
    custom: { windowHours: 24, minSample: 300, kpi: 'impressions' }
  };

  const base = defaultByPlatform[platform] ?? defaultByPlatform.custom;
  return {
    windowHours: laneConfig?.golden_window_hours ?? base.windowHours,
    minSample: laneConfig?.min_sample ?? base.minSample,
    kpi: laneConfig?.kpi ?? base.kpi
  };
}

/** Parse RFC-4180 CSV content into a matrix of trimmed/unquoted cell strings. */
function parseCsvRows(raw: string): string[][] {
  const input = raw.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') {
        i++;
      }
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim().length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

function resolveMetricField(record: Record<string, string>, metricName: string): number {
  const aliases: Record<string, string[]> = {
    impressions: ['impressions'],
    likes: ['likes'],
    replies: ['replies', 'comments'],
    reposts: ['reposts', 'shares'],
    saves: ['saves', 'saved', 'bookmarks'],
    ctr: ['ctr'],
    avg_view_pct: ['avg_view_pct'],
    avg_view_duration: ['avg_view_duration'],
    detail_expands: ['detail_expands'],
    profile_visits: ['profile_visits'],
    quotes: ['quotes'],
    subs_gained: ['subs_gained'],
    reach: ['reach', 'impressions'],
    views: ['views', 'impressions']
  };

  const candidates = aliases[metricName] ?? [metricName];
  for (const key of candidates) {
    const raw = record[key];
    if (raw !== undefined && raw.trim().length > 0) {
      return parseMetricNumber(raw);
    }
  }
  return 0;
}

function optionalMetric(record: Record<string, string>, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = record[key];
    if (raw !== undefined && raw.trim().length > 0) {
      return parseMetricNumber(raw);
    }
  }
  return undefined;
}

/** Parse a CSV string of post observations into normalized crealoop snapshots. */
export function parsePostsCsv(csvContent: string, ctx: ProviderContext): NormalizedPostSnapshot[] {
  const rows = parseCsvRows(csvContent);
  if (rows.length === 0) {
    throw new Error('CSV file is empty; expected header row');
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const hasId = headers.includes('id') || headers.includes('post_id') || headers.includes('url');
  const hasHook =
    headers.includes('hook_text') || headers.includes('text') || headers.includes('title');
  if (!hasId || !hasHook) {
    throw new Error('CSV header must include an id/url column and a hook_text/text/title column');
  }

  const defaults = getPlatformDefaults(ctx.laneConfig.platform, ctx.lane, ctx.laneConfig);
  const nowIso = new Date().toISOString();
  const posts: NormalizedPostSnapshot[] = [];

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      record[headers[c]] = (row[c] ?? '').trim();
    }

    const id = record.id || record.post_id || record.url;
    if (!id) {
      throw new Error(`CSV row ${r + 1}: missing id/post_id/url`);
    }

    const hookText = record.hook_text || record.text || record.title || '';
    const platform = (record.platform as PlatformId) || ctx.laneConfig.platform;
    const kpiName = record.kpi_name || defaults.kpi;
    const kpiValue =
      record.kpi_value !== undefined && record.kpi_value.length > 0
        ? parseMetricNumber(record.kpi_value)
        : resolveMetricField(record, kpiName);

    const impressionsRaw = optionalMetric(record, ['impressions']);
    const viewsRaw = optionalMetric(record, ['views']);
    const reachRaw = optionalMetric(record, ['reach']);
    const impressions = impressionsRaw ?? reachRaw ?? viewsRaw ?? 0;

    const snapshot: PostSnapshotMetrics = {
      at: record.at || nowIso,
      window_bucket: record.window_bucket || `${defaults.windowHours}h`,
      impressions,
      likes: resolveMetricField(record, 'likes'),
      replies: resolveMetricField(record, 'replies'),
      reposts: resolveMetricField(record, 'reposts'),
      kpi: { name: kpiName, value: kpiValue }
    };

    const optPairs: Array<[keyof PostSnapshotMetrics, number | undefined]> = [
      ['saves', optionalMetric(record, ['saves', 'saved', 'bookmarks'])],
      ['ctr', optionalMetric(record, ['ctr'])],
      ['avg_view_pct', optionalMetric(record, ['avg_view_pct'])],
      ['avg_view_duration', optionalMetric(record, ['avg_view_duration'])],
      ['detail_expands', optionalMetric(record, ['detail_expands'])],
      ['profile_visits', optionalMetric(record, ['profile_visits'])],
      ['quotes', optionalMetric(record, ['quotes'])],
      ['subs_gained', optionalMetric(record, ['subs_gained'])],
      ['reach', reachRaw],
      ['views', viewsRaw]
    ];
    for (const [key, val] of optPairs) {
      if (val !== undefined) {
        (snapshot as unknown as Record<string, unknown>)[key] = val;
      }
    }

    const post: NormalizedPostSnapshot = {
      id,
      lane: record.lane || ctx.lane,
      platform,
      url: record.url || '',
      posted_at: record.posted_at || nowIso,
      format: record.format || 'text',
      hook_text: hookText,
      snapshot
    };
    if (record.evidence_status === 'verified' || record.evidence_status === 'skeleton') {
      post.evidence_status = record.evidence_status;
    }

    posts.push(post);
  }

  return posts;
}

function normalizeManualEntry(
  raw: Partial<NormalizedPostSnapshot>,
  ctx: ProviderContext,
  index: number
): NormalizedPostSnapshot {
  const defaults = getPlatformDefaults(ctx.laneConfig.platform, ctx.lane, ctx.laneConfig);
  const nowIso = new Date().toISOString();
  const snap = raw.snapshot;
  const kpiName = snap?.kpi?.name || defaults.kpi;
  const metricLookup: Record<string, number | undefined> = {
    impressions: snap?.impressions,
    likes: snap?.likes,
    replies: snap?.replies,
    reposts: snap?.reposts,
    saves: snap?.saves,
    ctr: snap?.ctr,
    avg_view_pct: snap?.avg_view_pct,
    avg_view_duration: snap?.avg_view_duration,
    detail_expands: snap?.detail_expands,
    profile_visits: snap?.profile_visits,
    quotes: snap?.quotes,
    subs_gained: snap?.subs_gained,
    reach: snap?.reach,
    views: snap?.views
  };
  const kpiValue = snap?.kpi?.value ?? metricLookup[kpiName] ?? 0;

  return {
    id: raw.id || `manual-${Date.now()}-${index}`,
    lane: raw.lane || ctx.lane,
    platform: raw.platform || ctx.laneConfig.platform,
    url: raw.url || '',
    posted_at: raw.posted_at || nowIso,
    format: raw.format || 'text',
    hook_text: raw.hook_text || '',
    ...(raw.evidence_status ? { evidence_status: raw.evidence_status } : {}),
    snapshot: {
      at: snap?.at || nowIso,
      window_bucket: snap?.window_bucket || `${defaults.windowHours}h`,
      impressions: snap?.impressions ?? snap?.reach ?? snap?.views ?? 0,
      likes: snap?.likes ?? 0,
      replies: snap?.replies ?? 0,
      reposts: snap?.reposts ?? 0,
      ...(snap?.saves !== undefined ? { saves: snap.saves } : {}),
      ...(snap?.ctr !== undefined ? { ctr: snap.ctr } : {}),
      ...(snap?.avg_view_pct !== undefined ? { avg_view_pct: snap.avg_view_pct } : {}),
      ...(snap?.avg_view_duration !== undefined ? { avg_view_duration: snap.avg_view_duration } : {}),
      ...(snap?.detail_expands !== undefined ? { detail_expands: snap.detail_expands } : {}),
      ...(snap?.profile_visits !== undefined ? { profile_visits: snap.profile_visits } : {}),
      ...(snap?.quotes !== undefined ? { quotes: snap.quotes } : {}),
      ...(snap?.subs_gained !== undefined ? { subs_gained: snap.subs_gained } : {}),
      ...(snap?.reach !== undefined ? { reach: snap.reach } : {}),
      ...(snap?.views !== undefined ? { views: snap.views } : {}),
      kpi: { name: kpiName, value: kpiValue }
    }
  };
}

/** Built-in zero-credential `ProviderAdapter` supporting `--manual` and `--csv` ingestion. */
export class ManualCsvProvider implements ProviderAdapter {
  readonly id: PlatformId;
  readonly tier: 'tier1' | 'extensible' = 'extensible';
  readonly authModes: ProviderAdapter['authModes'] = ['manual', 'csv'];
  readonly defaultWindowHours: number;
  readonly defaultMinSample: number;

  constructor(platformId: PlatformId = 'custom') {
    this.id = platformId;
    const defaults = getPlatformDefaults(platformId);
    this.defaultWindowHours = defaults.windowHours;
    this.defaultMinSample = defaults.minSample;
  }

  async verifyAuth(_ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }> {
    return { ok: true };
  }

  async collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult> {
    if (ctx.csvPath) {
      try {
        if (!fs.existsSync(ctx.csvPath)) {
          return {
            status: 'parser_error',
            posts: [],
            error: `CSV file not found: ${ctx.csvPath}`
          };
        }
        const content = fs.readFileSync(ctx.csvPath, 'utf8');
        const posts = parsePostsCsv(content, ctx);
        return { status: 'ok', posts };
      } catch (err: unknown) {
        return {
          status: 'parser_error',
          posts: [],
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    if (Array.isArray(ctx.manualInput) && ctx.manualInput.length > 0) {
      const posts = ctx.manualInput.map((entry, idx) => normalizeManualEntry(entry, ctx, idx));
      return { status: 'ok', posts };
    }

    return { status: 'ok', posts: [] };
  }

  async fetchOutliers(_ctx: ProviderContext): Promise<OutlierPost[]> {
    return [];
  }
}

/** Shared instance of `ManualCsvProvider`. */
export const manualCsvProvider = new ManualCsvProvider();
