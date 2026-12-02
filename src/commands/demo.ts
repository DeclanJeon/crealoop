import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStateDir, readJsonl, stateCheck, writeYamlFile } from '../core/state.js';
import type { LlmAdapter, Locale, PendingReviewItem, ReviewOutput } from '../types.js';
import { runCollect } from './collect.js';
import { runDraft } from './draft.js';
import { runReview } from './review.js';

/** Options for `runDemo()`. */
export interface DemoOptions {
  locale?: Locale;
}

/** Summary returned by `runDemo()`. */
export interface DemoResult {
  ok: boolean;
  durationMs: number;
  sandboxDir: string;
  stateDir: string;
  memoryRoot: string;
  dashboardPath: string;
  gAntiBlocked: boolean;
  missDetected: boolean;
  outlierDetected: boolean;
}

/**
 * Run a self-contained closed-loop learning demo in an isolated temporary directory
 * without network requests or credentials: Stage 0 (including `G-ANTI` block),
 * Stage 1 (`miss` + `win_outlier`), Stage 2 (diagnosis + rule/anti-pattern update),
 * and Stage 3 (`00_Dashboard.md` + promoted lessons).
 */
export async function runDemo(opts: DemoOptions = {}): Promise<DemoResult> {
  const startedAt = Date.now();
  const locale: Locale = opts.locale ?? 'en';
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-demo-'));
  const stateDir = path.join(sandboxDir, 'state');
  const memoryRoot = path.join(sandboxDir, 'memory');
  const lane = 'x-demo';

  initStateDir(stateDir, [lane]);

  writeYamlFile(path.join(stateDir, 'playbook', lane, 'anti-patterns.yaml'), {
    anti_patterns: [
      {
        id: 'ap-demo-clickbait',
        statement: 'Avoid hollow clickbait claims like "guaranteed viral"',
        status: 'locked',
        count: 3,
        last_validated: '2026-12-01',
        keywords: ['guaranteed viral']
      }
    ]
  });

  // Verify G-ANTI blocks recurring mistake
  const blockedDraft = await runDraft({
    stateDir,
    memoryRoot,
    lane,
    platform: 'x',
    mode: 'regular',
    hook_text: 'Guaranteed viral thread formula anyone can copy',
    hypothesis: 'Generic hype draws clicks',
    p10: 15,
    p50: 35,
    p90: 70,
    kill_condition: 'impressions < 300',
    locale
  });
  const gAntiBlocked = !blockedDraft.ok && blockedDraft.blockedBy === 'G-ANTI';

  // Register valid Stage 0 draft
  const goodDraft = await runDraft({
    stateDir,
    memoryRoot,
    lane,
    platform: 'x',
    mode: 'regular',
    hook_text: 'How we cut local inference latency by 42% in 3 steps',
    hypothesis: 'Concrete latency benchmarks earn saves and likes from builders',
    p10: 20,
    p50: 45,
    p90: 90,
    kill_condition: 'impressions < 300',
    locale
  });
  if (!goodDraft.ok) {
    throw new Error(`Demo draft unexpectedly failed: ${goodDraft.blockedBy}`);
  }

  // Stage 1: Collect miss + outlier snapshots via manual input
  const collectRes = await runCollect({
    stateDir,
    lane,
    laneConfig: { platform: 'x', kpi: 'likes', min_sample: 300, golden_window_hours: 6 },
    manualInput: [
      {
        id: 'demo-post-1',
        url: 'https://x.com/example/status/101',
        posted_at: '2026-12-03T00:00:00Z',
        format: 'text',
        hook_text: 'How we cut local inference latency by 42% in 3 steps',
        snapshot: {
          at: '2026-12-03T06:00:00Z',
          window_bucket: '6h',
          impressions: 620,
          likes: 9,
          replies: 1,
          reposts: 0,
          kpi: { name: 'likes', value: 9 }
        }
      },
      {
        id: 'demo-post-2',
        url: 'https://x.com/example/status/102',
        posted_at: '2026-12-03T01:00:00Z',
        format: 'text',
        hook_text: 'Benchmarked 4 local models on a laptop — chart inside',
        snapshot: {
          at: '2026-12-03T07:00:00Z',
          window_bucket: '6h',
          impressions: 2400,
          likes: 140,
          replies: 18,
          reposts: 22,
          kpi: { name: 'likes', value: 140 }
        }
      }
    ],
    locale
  });
  if (!collectRes.ok) {
    throw new Error(`Demo collect failed: ${collectRes.error}`);
  }

  const queued = readJsonl<PendingReviewItem>(
    path.join(stateDir, 'queue', 'pending-review.jsonl')
  );
  const missDetected = queued.some((item) => item.reason === 'miss');
  const outlierDetected = queued.some((item) => item.reason === 'win_outlier');

  // Stage 2 + 3: Run deterministic demo review with rollback protection and memory sync
  const cannedOutput: ReviewOutput = {
    bottleneck: 'Stop',
    peak_moment: 'Visual benchmark table in line 1',
    deltas: ['Posts pairing a concrete metric with an embedded comparison chart outperform abstract steps'],
    rule_updates: [
      {
        id: 'rule-demo-visual-benchmark',
        action: 'promote',
        statement: 'Pair specific percentage deltas with a concrete visual comparison',
        mechanism: 'Improves stop rate and shareability among technical readers',
        evidence_grade: 'E2',
        status: 'verified'
      }
    ],
    anti_pattern_updates: [],
    ab_drafts: ['Compare two specific models with a latency table in the opening hook'],
    new_predictions: [
      {
        hook_text: '2 local runners compared on cold-start latency (full numbers)',
        kpi: 'likes',
        p10: 25,
        p50: 55,
        p90: 110,
        kill_condition: 'impressions < 300'
      }
    ],
    five_line_log:
      '1. Miss on demo-post-1 (likes=9 < p10=20)\n2. Outlier on demo-post-2 (likes=140 >= 3x baseline)\n3. Delta: concrete visual benchmark comparison\n4. Promoted E2 rule-demo-visual-benchmark\n5. Next test queued with visual table'
  };

  const demoLlm: LlmAdapter = {
    id: 'demo-sandbox',
    kind: 'cli',
    isAvailable: async () => true,
    complete: async () => JSON.stringify(cannedOutput)
  };

  const reviewRes = await runReview({
    stateDir,
    memoryRoot,
    lanes: [lane],
    mode: 'auto',
    llmAdapter: demoLlm,
    locale
  });
  if (!reviewRes.ok) {
    throw new Error(`Demo review failed: ${reviewRes.error}`);
  }

  const check = stateCheck(stateDir, [lane]);
  if (!check.ok) {
    throw new Error(`Demo stateCheck failed: ${check.errors.join('; ')}`);
  }

  const dashboardPath = path.join(
    memoryRoot,
    '02_Areas',
    '01_SNS-Growth',
    '00_Dashboard.md'
  );

  return {
    ok: true,
    durationMs: Date.now() - startedAt,
    sandboxDir,
    stateDir,
    memoryRoot,
    dashboardPath,
    gAntiBlocked,
    missDetected,
    outlierDetected
  };
}
