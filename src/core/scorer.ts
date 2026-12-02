import type {
  EvidenceGrade,
  HealthState,
  NormalizedPostSnapshot,
  PredictionRecord
} from '../types.js';

const CIRCUIT_BREAKER_THRESHOLD = 3;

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

  if (target.snapshot.impressions < minSample) {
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
 */
export function applyCircuitBreaker(
  health: HealthState,
  outcome: 'ok' | 'auth_expired' | 'cdp_offline' | 'parser_error',
  errMsg?: string
): HealthState {
  const updated_at = new Date().toISOString();
  const base: HealthState = {
    status: health.status,
    consecutive_parser_failures: health.consecutive_parser_failures ?? 0,
    ...(health.affected_platforms ? { affected_platforms: [...health.affected_platforms] } : {}),
    updated_at
  };

  if (outcome === 'ok') {
    return {
      ...base,
      status: 'ok',
      consecutive_parser_failures: 0
    };
  }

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
