import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prefetchOutliers } from '../src/providers/outliers.js';
import { runReview } from '../src/commands/review.js';
import { appendJsonl, initStateDir } from '../src/core/state.js';
import type { LlmAdapter, PendingReviewItem, ProviderAdapter, ProviderContext } from '../src/types.js';

test('prefetchOutliers enforces shared 5-query X cap across lanes and 30-day filter', async () => {
  let xCalls = 0;
  const xAdapter = {
    id: 'x',
    fetchOutliers: async () => {
      xCalls++;
      return [{ id: `o${xCalls}`, posted_at: new Date().toISOString() }];
    }
  } as unknown as ProviderAdapter;

  const items = Array.from({ length: 8 }, (_, i) => ({
    id: `q${i}`,
    lane: i % 2 === 0 ? 'x-en' : 'x-ko',
    post_id: `p${i}`,
    reason: 'miss',
    status: 'pending',
    created_at: '',
    window_bucket: '6h',
    summary: `topic ${i}`
  })) as PendingReviewItem[];

  const xResult = await prefetchOutliers(
    items,
    new Map([
      ['x-en', xAdapter],
      ['x-ko', xAdapter]
    ]),
    { xMaxQueries: 5 }
  );
  assert.equal(xCalls, 5);
  assert.equal(xResult['x-en'].length, 3);
  assert.equal(xResult['x-ko'].length, 2);

  // Verify 30-day filter on Instagram and Threads lanes
  const nowMs = Date.parse('2026-12-03T00:00:00Z');
  const freshIso = new Date(nowMs - 5 * 86_400_000).toISOString();
  const staleIso = new Date(nowMs - 45 * 86_400_000).toISOString();

  const igAdapter = {
    id: 'instagram',
    fetchOutliers: async () => [
      { id: 'ig-fresh', posted_at: freshIso },
      { id: 'ig-stale', posted_at: staleIso }
    ]
  } as unknown as ProviderAdapter;

  const thAdapter = {
    id: 'threads',
    fetchOutliers: async () => [
      { id: 'th-fresh', posted_at: freshIso },
      { id: 'th-stale', posted_at: staleIso }
    ]
  } as unknown as ProviderAdapter;

  const socialItems: PendingReviewItem[] = [
    {
      id: 'q-ig',
      lane: 'ig-main',
      post_id: 'ig-1',
      reason: 'win_outlier',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '24h',
      summary: 'Reels lighting breakdown'
    },
    {
      id: 'q-th',
      lane: 'threads-en',
      post_id: 'th-1',
      reason: 'miss',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'Carousel hook test'
    }
  ];

  const socialRes = await prefetchOutliers(
    socialItems,
    new Map([
      ['ig-main', igAdapter],
      ['threads-en', thAdapter]
    ]),
    { maxAgeDays: 30, nowIso: '2026-12-03T00:00:00Z' }
  );
  assert.deepEqual(
    socialRes['ig-main'].map((o) => (o as { id: string }).id),
    ['ig-fresh']
  );
  assert.deepEqual(
    socialRes['threads-en'].map((o) => (o as { id: string }).id),
    ['th-fresh']
  );
});

test('prefetchOutliers falls back to hashtag query within X budget and skips weekly_meta/non-pending items', async () => {
  const queriesSeen: string[] = [];
  const xAdapter = {
    id: 'x',
    fetchOutliers: async (ctx: ProviderContext) => {
      const q = ctx.query ?? '';
      queriesSeen.push(q);
      if (q.startsWith('#')) {
        return [{ id: 'x-hash-1', posted_at: '2026-12-02T12:00:00Z', text: 'Hashtag hit' }];
      }
      return [];
    }
  } as unknown as ProviderAdapter;

  let ytCalls = 0;
  const ytAdapter = {
    id: 'youtube',
    fetchOutliers: async () => {
      ytCalls++;
      // Evergreen 90-day-old YouTube outlier must NOT be dropped by IG/Threads 30-day filter
      return [{ id: 'yt-evergreen', posted_at: '2026-09-01T00:00:00Z', title: 'Evergreen hit' }];
    }
  } as unknown as ProviderAdapter;

  const mixedItems: PendingReviewItem[] = [
    {
      id: 'q-done',
      lane: 'x-en',
      post_id: 'p-done',
      reason: 'miss',
      status: 'done',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'Already handled'
    },
    {
      id: 'q-meta',
      lane: 'x-en',
      post_id: 'p-meta',
      reason: 'weekly_meta',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '7d',
      summary: 'Weekly summary'
    },
    {
      id: 'q-x-miss',
      lane: 'x-en',
      post_id: 'p-x1',
      reason: 'miss',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'miss: local cli benchmarks (likes=2, impressions=120)'
    },
    {
      id: 'q-yt-win',
      lane: 'yt-en',
      post_id: 'p-yt1',
      reason: 'win_outlier',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '24h',
      summary: 'win_outlier: terminal automation walkthrough (views=9000, impressions=40000)'
    }
  ];

  const res = await prefetchOutliers(
    mixedItems,
    new Map([
      ['x-en', xAdapter],
      ['yt-en', ytAdapter]
    ]),
    { xMaxQueries: 5, nowIso: '2026-12-03T00:00:00Z' }
  );

  assert.equal(queriesSeen.length, 2);
  assert.equal(queriesSeen[0].startsWith('#'), false);
  assert.equal(queriesSeen[1].startsWith('#'), true);
  assert.equal(res['x-en'].length, 1);
  assert.equal((res['x-en'][0] as { id: string }).id, 'x-hash-1');
  assert.equal(ytCalls, 1);
  assert.equal(res['yt-en'].length, 1);

  // When xMaxQueries is 1, keyword query consumes the budget and hashtag fallback is skipped
  const cappedQueries: string[] = [];
  const cappedX = {
    id: 'x',
    fetchOutliers: async (ctx: ProviderContext) => {
      cappedQueries.push(ctx.query ?? '');
      return [];
    }
  } as unknown as ProviderAdapter;

  await prefetchOutliers([mixedItems[2]], new Map([['x-en', cappedX]]), { xMaxQueries: 1 });
  assert.equal(cappedQueries.length, 1);
});

test('runReview prefetches D5 outliers in auto mode and --dry-run-prompt/--export-prompt, skipping in queue-only mode', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-d5-review-'));
  try {
    const stateDir = path.join(root, 'state');
    const memRoot = path.join(root, 'memory');
    initStateDir(stateDir, ['x-en']);

    const item: PendingReviewItem = {
      id: 'rev-d5-1',
      lane: 'x-en',
      post_id: 'post-1',
      reason: 'miss',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'miss: benchmark thread opening hook (likes=3, impressions=200)'
    };
    appendJsonl(path.join(stateDir, 'queue/pending-review.jsonl'), item);

    let fetchCalls = 0;
    const mockX = {
      id: 'x',
      tier: 'tier1',
      authModes: ['api_token'],
      defaultWindowHours: 6,
      defaultMinSample: 10,
      verifyAuth: async () => ({ ok: true }),
      collectOwnPosts: async () => ({ status: 'ok', posts: [] }),
      fetchOutliers: async () => {
        fetchCalls++;
        return [
          {
            id: 'out-x-99',
            url: 'https://x.com/i/web/status/out-x-99',
            text: 'High-performing benchmark opening',
            posted_at: '2026-12-02T10:00:00Z',
            metric_value: 1400,
            metric_name: 'likes'
          }
        ];
      }
    } as unknown as ProviderAdapter;

    const adapters = new Map<string, ProviderAdapter>([['x-en', mockX]]);

    // 1) queue-only must NOT prefetch outliers
    const queueRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'queue-only',
      providerAdapters: adapters
    });
    assert.equal(queueRes.ok, true);
    assert.equal(fetchCalls, 0);

    // 2) --dry-run-prompt in auto mode prefetches outliers into the prompt bundle
    const dryRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'auto',
      dryRunPrompt: true,
      providerAdapters: adapters
    });
    assert.equal(dryRes.ok, true);
    assert.equal(fetchCalls, 1);
    assert.match(dryRes.prompt ?? '', /out-x-99/);
    assert.match(dryRes.prompt ?? '', /High-performing benchmark opening/);

    // 3) --export-prompt in auto mode prefetches outliers into the exported prompt file
    const exportPath = path.join(root, 'prompt.txt');
    const expRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'auto',
      exportPromptPath: exportPath,
      providerAdapters: adapters
    });
    assert.equal(expRes.ok, true);
    assert.equal(fetchCalls, 2);
    assert.match(fs.readFileSync(exportPath, 'utf8'), /out-x-99/);

    // 4) full auto run passes prefetched outliers to LLM prompt
    let promptSeenByLlm = '';
    const spyLlm: LlmAdapter = {
      id: 'spy',
      kind: 'cli',
      isAvailable: async () => true,
      complete: async (prompt) => {
        promptSeenByLlm = prompt;
        return JSON.stringify({
          bottleneck: 'Stop',
          peak_moment: 'line 1',
          deltas: ['Added benchmark figure'],
          rule_updates: [],
          anti_pattern_updates: [],
          ab_drafts: ['Try numeric opener'],
          new_predictions: [],
          five_line_log: 'L1\nL2\nL3\nL4\nL5'
        });
      }
    };

    const autoRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'auto',
      llmAdapter: spyLlm,
      providerAdapters: adapters
    });
    assert.equal(autoRes.ok, true);
    assert.equal(fetchCalls, 3);
    assert.match(promptSeenByLlm, /out-x-99/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
