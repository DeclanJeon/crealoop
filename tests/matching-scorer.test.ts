import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMetricNumber,
  detectLaneForPost,
  matchDraftPrediction,
  expireStalePredictions
} from '../src/core/matching.js';
import {
  evaluateLatestSnapshot,
  applyCircuitBreaker,
  evaluateEvidenceGrade
} from '../src/core/scorer.js';
import type { HealthState, NormalizedPostSnapshot, PredictionRecord } from '../src/types.js';

function makePrediction(overrides: Partial<PredictionRecord> = {}): PredictionRecord {
  return {
    id: 'pred-1',
    post_id: null,
    status: 'active',
    made_at: '2026-12-03T00:00:00Z',
    hook_text: 'Why local-first CLI tools outperform cloud wrappers',
    kpi: 'likes',
    p10: 10,
    p50: 20,
    p90: 40,
    confidence: 'medium',
    kill_condition: 'impressions < 300',
    observe_at: '2026-12-03T06:00:00Z',
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<NormalizedPostSnapshot> = {}): NormalizedPostSnapshot {
  return {
    id: 'post-1',
    lane: 'x-en',
    platform: 'x',
    url: 'https://x.com/creator/status/1001',
    posted_at: '2026-12-03T01:00:00Z',
    format: 'text',
    hook_text: 'Why local-first CLI tools outperform cloud wrappers',
    snapshot: {
      at: '2026-12-03T07:00:00Z',
      window_bucket: '6h',
      impressions: 500,
      likes: 25,
      replies: 3,
      reposts: 2,
      kpi: { name: 'likes', value: 25 }
    },
    ...overrides
  };
}

test('parseMetricNumber parses M, K, B, 천, 만, 万, 억 and plain numbers accurately', () => {
  assert.equal(parseMetricNumber('1.5M'), 1_500_000);
  assert.equal(parseMetricNumber('2.4万'), 24_000);
  assert.equal(parseMetricNumber('3.2만'), 32_000);
  assert.equal(parseMetricNumber('12.5K'), 12_500);
  assert.equal(parseMetricNumber('1.2B'), 1_200_000_000);
  assert.equal(parseMetricNumber('5천'), 5_000);
  assert.equal(parseMetricNumber('1.2억'), 120_000_000);
  assert.equal(parseMetricNumber('2.3만'), 23_000);
  assert.equal(parseMetricNumber('1,234'), 1_234);
  assert.equal(parseMetricNumber('3.2만 회'), 32_000);
  assert.equal(parseMetricNumber(420), 420);
  assert.equal(parseMetricNumber('—'), 0);
  assert.equal(parseMetricNumber(''), 0);
});

test('detectLaneForPost checks activeDrafts before script heuristics and falls back to script detection', () => {
  const drafts: PredictionRecord[] = [
    makePrediction({
      id: 'd1',
      hook_text: 'AI 動画 테스트',
      lane: 'x-jp'
    })
  ];
  assert.deepEqual(
    detectLaneForPost('AI 動画 테스트', drafts, ['x-kr', 'x-jp'], 'x-kr'),
    { lane: 'x-jp', inferred: false }
  );

  // Script detection fallback when no active draft matches
  assert.deepEqual(
    detectLaneForPost('오늘 만든 로컬 CLI 자동화 회고', drafts, ['x-kr', 'x-jp', 'x-en'], 'x-en'),
    { lane: 'x-kr', inferred: true }
  );
  assert.deepEqual(
    detectLaneForPost('新しいCLIツールを作ってみました', drafts, ['x-kr', 'x-jp', 'x-en'], 'x-kr'),
    { lane: 'x-jp', inferred: true }
  );
  assert.deepEqual(
    detectLaneForPost('Shipping a deterministic CLI loop today', drafts, ['x-kr', 'x-jp', 'x-en'], 'x-kr'),
    { lane: 'x-en', inferred: true }
  );
  // Default lane fallback when script has no matching configured lane
  assert.deepEqual(
    detectLaneForPost('Pure Latin post', drafts, ['x-kr', 'x-jp'], 'x-kr'),
    { lane: 'x-kr', inferred: true }
  );
});

test('matchDraftPrediction resolves 3 tiers: URL/ID, normalized 20-char prefix, and token Jaccard >= 0.6', () => {
  const byId = makePrediction({ id: 'p-id', post_id: 'post-1', hook_text: 'Unrelated draft text' });
  const byPrefix = makePrediction({
    id: 'p-prefix',
    post_id: null,
    hook_text: 'Why local-first CLI tools outperform everything else in 2026'
  });
  const byJaccard = makePrediction({
    id: 'p-jaccard',
    post_id: null,
    hook_text: 'local-first CLI tools outperform cloud wrappers easily'
  });
  const expired = makePrediction({
    id: 'p-expired',
    status: 'expired',
    post_id: null,
    hook_text: 'Why local-first CLI tools outperform cloud wrappers'
  });

  // Tier 1: ID match takes precedence over prefix/Jaccard
  const post = makeSnapshot({ id: 'post-1' });
  assert.equal(matchDraftPrediction(post, [expired, byPrefix, byId])?.id, 'p-id');

  // Tier 1: URL match
  const byUrl = makePrediction({ id: 'p-url', post_id: 'https://x.com/creator/status/1001', hook_text: 'Different' });
  assert.equal(matchDraftPrediction(post, [byPrefix, byUrl])?.id, 'p-url');

  // Tier 2: Normalized 20-char prefix match
  const post2 = makeSnapshot({
    id: 'post-2',
    url: 'https://x.com/creator/status/1002',
    hook_text: 'Why local-first CLI tools! (edited ending)'
  });
  assert.equal(matchDraftPrediction(post2, [expired, byJaccard, byPrefix])?.id, 'p-prefix');

  // Tier 3: Token Jaccard >= 0.6
  const post3 = makeSnapshot({
    id: 'post-3',
    url: 'https://x.com/creator/status/1003',
    hook_text: 'How local-first CLI tools outperform cloud wrappers'
  });
  assert.equal(matchDraftPrediction(post3, [expired, byJaccard])?.id, 'p-jaccard');

  // Below Jaccard threshold -> null
  const postUnmatched = makeSnapshot({
    id: 'post-4',
    url: 'https://x.com/creator/status/1004',
    hook_text: 'Completely unrelated topic about gardening'
  });
  assert.equal(matchDraftPrediction(postUnmatched, [expired, byJaccard, byPrefix]), null);
});

test('expireStalePredictions marks >48h unbound active predictions as expired', () => {
  const preds: PredictionRecord[] = [
    makePrediction({ id: 'stale-unbound', post_id: null, status: 'active', made_at: '2026-12-01T00:00:00Z' }),
    makePrediction({ id: 'exact-48h', post_id: null, status: 'active', made_at: '2026-12-01T12:00:00Z' }),
    makePrediction({ id: 'fresh-unbound', post_id: null, status: 'active', made_at: '2026-12-02T00:00:00Z' }),
    makePrediction({ id: 'stale-bound', post_id: 'post-9', status: 'active', made_at: '2026-11-28T00:00:00Z' }),
    makePrediction({ id: 'already-canceled', post_id: null, status: 'canceled', made_at: '2026-11-28T00:00:00Z' })
  ];
  const expiredCount = expireStalePredictions(preds, '2026-12-03T12:00:00Z');
  assert.equal(expiredCount, 1);
  assert.equal(preds[0].status, 'expired');
  assert.equal(preds[1].status, 'active');
  assert.equal(preds[2].status, 'active');
  assert.equal(preds[3].status, 'active');
  assert.equal(preds[4].status, 'canceled');
});

test('evaluateLatestSnapshot uses latest snapshot only and flags undersampled, miss, and win_outlier', () => {
  const snaps = [
    { id: 'p1', snapshot: { at: '2026-12-03T02:00:00Z', impressions: 50, kpi: { name: 'likes', value: 1 } } },
    { id: 'p1', snapshot: { at: '2026-12-03T06:00:00Z', impressions: 400, kpi: { name: 'likes', value: 25 } } }
  ] as unknown as NormalizedPostSnapshot[];
  assert.equal(evaluateLatestSnapshot(snaps, { p10: 10, p50: 20, p90: 40 } as PredictionRecord, 15, 300), 'ok');
  assert.equal(evaluateLatestSnapshot([snaps[0]], { p10: 10, p50: 20, p90: 40 } as PredictionRecord, 15, 300), 'miss');

  // Miss on actual < p10 or actual < 0.5 * baselineMedian
  const lowSnap = [{ id: 'p2', snapshot: { at: '2026-12-03T06:00:00Z', impressions: 400, kpi: { name: 'likes', value: 8 } } }] as unknown as NormalizedPostSnapshot[];
  assert.equal(evaluateLatestSnapshot(lowSnap, { p10: 10, p50: 20, p90: 40 } as PredictionRecord, 10, 300), 'miss');
  assert.equal(evaluateLatestSnapshot(lowSnap, null, 20, 300), 'miss');

  // Win outlier on actual > p90 or actual >= 3 * baselineMedian
  const highSnap = [{ id: 'p3', snapshot: { at: '2026-12-03T06:00:00Z', impressions: 400, kpi: { name: 'likes', value: 45 } } }] as unknown as NormalizedPostSnapshot[];
  assert.equal(evaluateLatestSnapshot(highSnap, { p10: 10, p50: 20, p90: 40 } as PredictionRecord, 20, 300), 'win_outlier');
  assert.equal(evaluateLatestSnapshot(highSnap, null, 15, 300), 'win_outlier');
});

test('evaluateLatestSnapshot allows YouTube views >= 300 fallback when impressions < minSample', () => {
  const ytOkSnap = [
    {
      id: 'yt-1',
      platform: 'youtube',
      snapshot: {
        at: '2026-12-03T06:00:00Z',
        impressions: 0,
        views: 500,
        kpi: { name: 'views', value: 500 }
      }
    }
  ] as unknown as NormalizedPostSnapshot[];
  assert.equal(
    evaluateLatestSnapshot(ytOkSnap, { p10: 200, p50: 500, p90: 900 } as PredictionRecord, 450, 1000),
    'ok'
  );
  assert.equal(
    evaluateLatestSnapshot(ytOkSnap, { p10: 600, p50: 800, p90: 1200 } as PredictionRecord, 450, 1000),
    'miss'
  );
  assert.equal(
    evaluateLatestSnapshot(ytOkSnap, { p10: 100, p50: 250, p90: 400 } as PredictionRecord, 450, 1000),
    'win_outlier'
  );

  // Below 300 views and below minSample impressions still flags miss
  const ytUnderSnap = [
    {
      id: 'yt-2',
      platform: 'youtube',
      snapshot: {
        at: '2026-12-03T06:00:00Z',
        impressions: 0,
        views: 250,
        kpi: { name: 'views', value: 250 }
      }
    }
  ] as unknown as NormalizedPostSnapshot[];
  assert.equal(
    evaluateLatestSnapshot(ytUnderSnap, { p10: 100, p50: 200, p90: 400 } as PredictionRecord, 200, 1000),
    'miss'
  );

  // Non-YouTube platform does not bypass impressions < minSample via views
  const nonYtSnap = [
    {
      id: 'x-1',
      platform: 'x',
      snapshot: {
        at: '2026-12-03T06:00:00Z',
        impressions: 0,
        views: 500,
        kpi: { name: 'views', value: 500 }
      }
    }
  ] as unknown as NormalizedPostSnapshot[];
  assert.equal(
    evaluateLatestSnapshot(nonYtSnap, { p10: 200, p50: 500, p90: 900 } as PredictionRecord, 450, 1000),
    'miss'
  );
});

test('applyCircuitBreaker ignores auth_expired and cdp_offline for parser_error count and trips at 3', () => {
  let h: HealthState = { status: 'ok', consecutive_parser_failures: 2, updated_at: '' };
  h = applyCircuitBreaker(h, 'auth_expired', 'login needed');
  assert.equal(h.consecutive_parser_failures, 2);
  assert.equal(h.status, 'auth_expired');
  assert.equal(h.last_error, 'login needed');

  h = applyCircuitBreaker(h, 'cdp_offline', 'cdp unavailable');
  assert.equal(h.consecutive_parser_failures, 2);
  assert.equal(h.status, 'cdp_offline');

  h = applyCircuitBreaker(h, 'parser_error', 'dom changed');
  assert.equal(h.consecutive_parser_failures, 3);
  assert.equal(h.status, 'circuit_breaker_tripped');

  h = applyCircuitBreaker(h, 'ok');
  assert.equal(h.consecutive_parser_failures, 0);
  assert.equal(h.status, 'ok');
  assert.equal(h.last_error, undefined);

  // Per-platform affected_platforms tracking
  let mh: HealthState = { status: 'ok', consecutive_parser_failures: 0, updated_at: '' };
  mh = applyCircuitBreaker(mh, 'auth_expired', 'yt expired', 'youtube');
  assert.equal(mh.status, 'auth_expired');
  assert.deepEqual(mh.affected_platforms, ['youtube']);

  mh = applyCircuitBreaker(mh, 'parser_error', 'ig dom broken', 'instagram');
  assert.equal(mh.status, 'parser_error');
  assert.equal(mh.consecutive_parser_failures, 1);
  assert.deepEqual(mh.affected_platforms, ['youtube', 'instagram']);

  // Recovering instagram leaves youtube failing and preserves status & failure count
  mh = applyCircuitBreaker(mh, 'ok', undefined, 'instagram');
  assert.equal(mh.status, 'parser_error');
  assert.equal(mh.consecutive_parser_failures, 1);
  assert.deepEqual(mh.affected_platforms, ['youtube']);

  // Recovering youtube empties affected_platforms and resets health to ok
  mh = applyCircuitBreaker(mh, 'ok', undefined, 'youtube');
  assert.equal(mh.status, 'ok');
  assert.equal(mh.consecutive_parser_failures, 0);
  assert.equal(mh.affected_platforms, undefined);
});

test('evaluateEvidenceGrade enforces E0, E1, E2, and E3 criteria', () => {
  assert.equal(evaluateEvidenceGrade(1, 1, 2.0, 1.0, 0, false), 'E0');
  assert.equal(evaluateEvidenceGrade(2, 0, 2.0, 1.0, 0, false), 'E0');
  assert.equal(evaluateEvidenceGrade(2, 2, 2.0, 1.0, 0, false), 'E1');
  assert.equal(evaluateEvidenceGrade(3, 3, 1.5, 1.0, 0, false), 'E1');
  assert.equal(evaluateEvidenceGrade(3, 3, 2.0, 1.0, 0, false), 'E2');
  assert.equal(evaluateEvidenceGrade(4, 4, 2.0, 1.0, 0, true), 'E3');
  assert.equal(evaluateEvidenceGrade(3, 3, 2.0, 1.0, 1, true), 'E1');
});
