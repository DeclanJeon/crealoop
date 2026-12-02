import type {
  EvidenceGrade,
  HealthState,
  NormalizedPostSnapshot,
  PlatformId,
  PredictionRecord
} from '../types.js';

const CIRCUIT_BREAKER_THRESHOLD = 3;
const YOUTUBE_MIN_VIEWS_SAMPLE = 300;

function pickLatestByAt(
  a: NormalizedPostSnapshot,
  b: NormalizedPostSnapshot
): NormalizedPostSnapshot {
  const aMs = Date.parse(a.snapshot.at);
  const bMs = Date.parse(b.snapshot.at);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    return bMs >= aMs ? b : a;
  }
  return b.snapshot.at >= a.snapshot.at ? b : a;
}

/**
 * Evaluate the latest snapshot (by `snapshot.at` per `post.id`) against sample threshold,
 * prediction quantiles (`p10`/`p90`), and baseline median multipliers.
 */
export function evaluateLatestSnapshot(
  snapshots: NormalizedPostSnapshot[],
  pred: PredictionRecord | null,
  baselineMedian: number,
  minSample: number
): 'ok' | 'miss' | 'win_outlier' {
  if (snapshots.length === 0) {
    return 'miss';
  }

  const latestByPost = new Map<string, NormalizedPostSnapshot>();
  for (const snap of snapshots) {
    const prev = latestByPost.get(snap.id);
    latestByPost.set(snap.id, prev ? pickLatestByAt(prev, snap) : snap);
  }

  let target: NormalizedPostSnapshot | undefined;
  if (pred?.post_id && latestByPost.has(pred.post_id)) {
    target = latestByPost.get(pred.post_id);
  } else {
    for (const snap of latestByPost.values()) {
      target = target ? pickLatestByAt(target, snap) : snap;
    }
  }

  if (!target) {
    return 'miss';
  }

  const ytViews = Math.max(
    typeof target.snapshot.views === 'number' && Number.isFinite(target.snapshot.views)
      ? target.snapshot.views
      : 0,
    target.snapshot.kpi?.name === 'views' && Number.isFinite(target.snapshot.kpi.value)
      ? target.snapshot.kpi.value
      : 0
  );
  const meetsYouTubeViewsFallback =
    target.platform === 'youtube' && ytViews >= YOUTUBE_MIN_VIEWS_SAMPLE;

  if (target.snapshot.impressions < minSample && !meetsYouTubeViewsFallback) {
    return 'miss';
  }

  const actual = target.snapshot.kpi.value;
  const hasBaseline = Number.isFinite(baselineMedian) && baselineMedian > 0;

  if (
    (pred !== null && actual < pred.p10) ||
    (hasBaseline && actual < 0.5 * baselineMedian)
  ) {
    return 'miss';
  }

  if (
    (pred !== null && actual > pred.p90) ||
    (hasBaseline && actual >= 3 * baselineMedian)
  ) {
    return 'win_outlier';
  }

  return 'ok';
}

/**
 * Update collector health state after a run; trips at 3 consecutive `parser_error`s
 * without incrementing the parser failure counter on `auth_expired` or `cdp_offline`.
 * Tracks per-platform failures in `affected_platforms` and only resets to `ok` when empty.
 */
export function applyCircuitBreaker(
  health: HealthState,
  outcome: 'ok' | 'auth_expired' | 'cdp_offline' | 'parser_error',
  errMsg?: string,
  platform?: PlatformId
): HealthState {
  const updated_at = new Date().toISOString();
  const prevAffected = Array.isArray(health.affected_platforms)
    ? [...health.affected_platforms]
    : [];

  if (outcome === 'ok') {
    const remainingAffected = platform
      ? prevAffected.filter((p) => p !== platform)
      : [];
    if (remainingAffected.length === 0) {
      return {
        status: 'ok',
        consecutive_parser_failures: 0,
        updated_at
      };
    }
    return {
      status: health.status,
      consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
      ...(health.last_error !== undefined ? { last_error: health.last_error } : {}),
      affected_platforms: remainingAffected,
      updated_at
    };
  }

  const nextAffected = platform
    ? Array.from(new Set<PlatformId>([...prevAffected, platform]))
    : prevAffected;
  const base: HealthState = {
    status: health.status,
    consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
    ...(nextAffected.length > 0 ? { affected_platforms: nextAffected } : {}),
    updated_at
  };

  if (outcome === 'auth_expired' || outcome === 'cdp_offline') {
    const last_error = errMsg ?? health.last_error;
    return {
      ...base,
      status: outcome,
      ...(last_error !== undefined ? { last_error } : {})
    };
  }

  const nextFailures = base.consecutive_parser_failures + 1;
  const last_error = errMsg ?? health.last_error;
  return {
    ...base,
    status: nextFailures >= CIRCUIT_BREAKER_THRESHOLD ? 'circuit_breaker_tripped' : 'parser_error',
    consecutive_parser_failures: nextFailures,
    ...(last_error !== undefined ? { last_error } : {})
  };
}

/**
 * Classify evidence strength into `E0`–`E3`:
 * `E2` requires `observations >= 3 && consistentCount >= 3 && effectSize > 1.5 * mad && counterexamples === 0`;
 * `E3` additionally requires `crossContextValidated === true`.
 */
export function evaluateEvidenceGrade(
  observations: number,
  consistentCount: number,
  effectSize: number,
  mad: number,
  counterexamples: number,
  crossContextValidated: boolean
): EvidenceGrade {
  if (
    observations >= 3 &&
    consistentCount >= 3 &&
    effectSize > 1.5 * mad &&
    counterexamples === 0
  ) {
    return crossContextValidated ? 'E3' : 'E2';
  }

  if (observations >= 2 && consistentCount >= 1) {
    return 'E1';
  }

  return 'E0';
}
