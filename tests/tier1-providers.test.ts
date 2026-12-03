import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  YouTubeProvider,
  parseYouTubeStudioPayload,
  extractYouTubeChannels
} from '../src/providers/youtube.js';
import {
  InstagramProvider,
  checkMetaTokenExpiry,
  parseInstagramGraphPayload
} from '../src/providers/instagram.js';
import { XProvider, parseXAnalyticsPayload } from '../src/providers/x.js';
import { ThreadsProvider, dedupeThreadsDomPosts } from '../src/providers/threads.js';
import {
  DEFAULT_CAPTURE_SETTLE_MS,
  captureBrowserPage,
  detectAuthExpired
} from '../src/providers/network-dom-helpers.js';
import { getProvider, listProviders } from '../src/providers/registry.js';
import { CdpDriver, type BrowserPage, type JsonResponseHandler } from '../src/browser/driver.js';
import { initStateDir } from '../src/core/state.js';
import { runCollect } from '../src/commands/collect.js';
import type { HealthState, PredictionRecord } from '../src/types.js';

function createMockDriver(opts: {
  url: string;
  title: string;
  bodyText?: string;
  jsonResponses?: Array<{ url: string; status?: number; data: unknown }>;
  evaluateResult?: unknown;
  evaluateByUrl?: Record<string, unknown>;
  urlByTarget?: Record<string, { url: string; title: string; bodyText?: string }>;
  throwOnGoto?: Error;
  throwOnEvaluate?: Error;
}): { driver: CdpDriver; visitedUrls: string[] } {
  const visitedUrls: string[] = [];
  const driver = new CdpDriver({
    openPage: async (initialUrl: string) => {
      let currentUrl = initialUrl;
      const pageListeners: Array<{ pattern: string | RegExp; handler: JsonResponseHandler }> = [];
      const page: BrowserPage = {
        goto: async (targetUrl: string) => {
          visitedUrls.push(targetUrl);
          if (opts.throwOnGoto) throw opts.throwOnGoto;
          currentUrl =
            opts.urlByTarget?.[targetUrl]?.url ??
            (opts.evaluateByUrl && opts.evaluateByUrl[targetUrl] !== undefined ? targetUrl : opts.url);
          for (const entry of opts.jsonResponses ?? []) {
            for (const listener of pageListeners) {
              const matches =
                typeof listener.pattern === 'string'
                  ? entry.url.includes(listener.pattern)
                  : listener.pattern.test(entry.url);
              if (matches) {
                await listener.handler({
                  url: entry.url,
                  status: entry.status ?? 200,
                  data: entry.data
                });
              }
            }
          }
        },
        evaluate: async <T = unknown>() => {
          if (opts.throwOnEvaluate) throw opts.throwOnEvaluate;
          if (opts.evaluateByUrl && opts.evaluateByUrl[currentUrl] !== undefined) {
            return opts.evaluateByUrl[currentUrl] as T;
          }
          return opts.evaluateResult as T;
        },
        url: async () => currentUrl,
        title: async () => opts.urlByTarget?.[currentUrl]?.title ?? opts.title,
        bodyText: async () =>
          opts.urlByTarget?.[currentUrl]?.bodyText ?? opts.bodyText ?? '',
        onJsonResponse: (pattern, handler) => {
          const item = { pattern, handler };
          pageListeners.push(item);
          return () => {
            const idx = pageListeners.indexOf(item);
            if (idx >= 0) pageListeners.splice(idx, 1);
          };
        },
        close: async () => {}
      };
      return page;
    }
  });
  return { driver, visitedUrls };
}

test('Tier-1 payload parsers normalize YouTube, Instagram, X, and dedupe Threads DOM', () => {
  const yt = parseYouTubeStudioPayload(
    {
      videoId: 'v1',
      title: 'How to CLI',
      views: '1.2K',
      ctrPct: 6.4,
      avgViewPct: 52.1,
      likes: 80,
      comments: 10
    },
    'yt-en'
  );
  assert.equal(yt.snapshot.impressions, 0);
  assert.equal(yt.snapshot.kpi.value, 1200);
  assert.equal(yt.snapshot.ctr, 6.4);

  const ig = parseInstagramGraphPayload(
    {
      id: 'ig1',
      permalink: 'https://instagram.com/p/1',
      timestamp: '2026-12-03T00:00:00Z',
      caption: 'Reel hook',
      media_type: 'REELS',
      reach: 900,
      likes: 45,
      comments: 5,
      shares: 3,
      saved: 12
    },
    'ig-en'
  );
  assert.equal(ig.snapshot.kpi.name, 'reach');
  assert.equal(ig.snapshot.saves, 12);

  assert.equal(
    checkMetaTokenExpiry('2026-12-08T00:00:00Z', '2026-12-03T00:00:00Z').expiringSoon,
    true
  );

  const xp = parseXAnalyticsPayload(
    {
      id: 'x1',
      url: 'https://x.com/u/status/1',
      text: 'Test post',
      impressions: '1.5K',
      likes: '30',
      replies: '4',
      reposts: '2'
    },
    'x-en',
    false
  );
  assert.equal(xp.snapshot.impressions, 1500);

  const th = dedupeThreadsDomPosts([
    { slug: 'abc', url: '/@u/post/abc', text: 'First', views: 200, likes: 10, replies: 2 },
    {
      slug: 'abc',
      url: 'https://threads.com/@u/post/abc',
      text: 'First',
      views: 200,
      likes: 10,
      replies: 2
    }
  ]);
  assert.equal(th.length, 1);
  assert.equal(th[0].url, 'https://threads.com/@u/post/abc');

  const channels = extractYouTubeChannels({
    items: [{ id: 'UC123', snippet: { title: 'Main Brand' } }]
  });
  assert.deepEqual(channels, [{ id: 'UC123', title: 'Main Brand' }]);
  assert.equal(detectAuthExpired('https://accounts.google.com/v3/signin', 'Sign in', ''), true);
  assert.equal(
    detectAuthExpired('https://studio.youtube.com/channel/UC123', 'Channel analytics', '[]'),
    false
  );
});

test('detectAuthExpired catches platform login walls strictly without false positives', () => {
  assert.equal(detectAuthExpired('https://x.com/i/flow/login', 'Log in to X / X', ''), true);
  assert.equal(
    detectAuthExpired('https://www.instagram.com/accounts/login/', 'Login • Instagram', ''),
    true
  );
  assert.equal(
    detectAuthExpired('https://threads.com/login', 'Threads', 'Log in to continue'),
    true
  );
  assert.equal(
    detectAuthExpired('https://x.com/i/account_analytics/content', 'Analytics', '{}'),
    false
  );
  assert.equal(
    detectAuthExpired(
      'https://x.com/i/account_analytics/content',
      'Account analytics',
      'Shipping a login tutorial post today with 1.2K views'
    ),
    false
  );
});

test('registry registers all 4 Tier-1 providers alongside custom', () => {
  for (const id of ['youtube', 'instagram', 'x', 'threads'] as const) {
    const provider = getProvider(id);
    assert.ok(provider, `Expected provider ${id} to be registered`);
    assert.equal(provider.id, id);
    assert.equal(provider.tier, 'tier1');
  }
  const ids = listProviders().map((p) => p.id);
  assert.ok(ids.includes('custom'));
  assert.ok(ids.includes('youtube'));
  assert.ok(ids.includes('instagram'));
  assert.ok(ids.includes('x'));
  assert.ok(ids.includes('threads'));
});

test('YouTubeProvider supports browser interception, DOM fallback, channel pinning, and REST API', async () => {
  const { driver: netDriver, visitedUrls } = createMockDriver({
    url: 'https://studio.youtube.com/channel/UC999/videos/upload',
    title: 'Channel content - YouTube Studio',
    jsonResponses: [
      {
        url: 'https://studio.youtube.com/youtubei/v1/creator/list_videos',
        data: {
          videos: [
            {
              videoId: 'yt-net-1',
              title: 'Zero-key studio video',
              metrics: { viewCount: '2.5K', commentCount: '14', likeCount: '120' },
              ctrPct: 7.2,
              avgViewPct: 48.5,
              lengthSeconds: 180
            }
          ]
        }
      }
    ]
  });

  const yt = new YouTubeProvider({ settleMs: 0 });
  const netRes = await yt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC999' },
    credentials: {},
    driver: netDriver
  });
  assert.equal(netRes.status, 'ok');
  assert.equal(netRes.posts.length, 1);
  assert.equal(netRes.posts[0].id, 'yt-net-1');
  assert.equal(netRes.posts[0].snapshot.kpi.value, 2500);
  assert.equal(netRes.posts[0].snapshot.ctr, 7.2);
  assert.ok(visitedUrls[0].includes('UC999'));

  // DOM fallback when no network payload arrives
  const { driver: domDriver } = createMockDriver({
    url: 'https://studio.youtube.com/channel/UC999/videos/upload',
    title: 'Channel content - YouTube Studio',
    evaluateResult: {
      items: [
        {
          videoId: 'yt-dom-1',
          title: 'DOM Short',
          views: '3.2만',
          likes: '400',
          comments: '20',
          format: 'shorts'
        }
      ]
    }
  });
  const domRes = await yt.collectOwnPosts({
    lane: 'yt-ko',
    laneConfig: { platform: 'youtube', channel_id: 'UC999' },
    credentials: {},
    driver: domDriver
  });
  assert.equal(domRes.status, 'ok');
  assert.equal(domRes.posts.length, 1);
  assert.equal(domRes.posts[0].snapshot.views, 32000);
  assert.equal(domRes.posts[0].format, 'shorts');

  // Official YouTube Data + Analytics REST API mode
  const apiYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/youtube/v3/channels')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UC_PINNED',
                snippet: { title: 'Pinned Brand' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_PINNED' } }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.includes('/youtube/v3/playlistItems')) {
        return new Response(
          JSON.stringify({
            items: [{ contentDetails: { videoId: 'api-v1' } }]
          }),
          { status: 200 }
        );
      }
      if (u.includes('/youtube/v3/videos')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'api-v1',
                snippet: { title: 'API Video', publishedAt: '2026-12-03T00:00:00Z' },
                statistics: { viewCount: '4100', likeCount: '210', commentCount: '18' },
                contentDetails: { duration: 'PT45S' }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.includes('youtubeanalytics.googleapis.com/v2/reports')) {
        return new Response(
          JSON.stringify({
            columnHeaders: [
              { name: 'video' },
              { name: 'views' },
              { name: 'averageViewPercentage' },
              { name: 'subscribersGained' }
            ],
            rows: [['api-v1', 4100, 63.5, 19]]
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch
  });

  const apiAuth = await apiYt.verifyAuth({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_PINNED' },
    credentials: { youtube: { access_token: 'ya29.mock' } }
  });
  assert.equal(apiAuth.ok, true);
  assert.equal(apiAuth.channelId, 'UC_PINNED');

  const apiRes = await apiYt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_PINNED' },
    credentials: { youtube: { access_token: 'ya29.mock' } }
  });
  assert.equal(apiRes.status, 'ok');
  assert.equal(apiRes.posts[0].id, 'api-v1');
  assert.equal(apiRes.posts[0].snapshot.avg_view_pct, 63.5);
  assert.equal(apiRes.posts[0].snapshot.subs_gained, 19);
});

test('InstagramProvider supports Graph API Insights, 7-day expiry check, and browser interception', async () => {
  assert.equal(
    checkMetaTokenExpiry('2026-12-20T00:00:00Z', '2026-12-03T00:00:00Z').expiringSoon,
    false
  );
  assert.equal(
    checkMetaTokenExpiry('2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z').expired,
    true
  );

  const ig = new InstagramProvider({
    settleMs: 0,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/media')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'ig-api-1',
                permalink: 'https://instagram.com/reel/xyz',
                timestamp: '2026-12-03T00:00:00Z',
                caption: 'Graph Reel',
                media_type: 'REELS',
                like_count: 88,
                comments_count: 9,
                insights: {
                  data: [
                    { name: 'reach', values: [{ value: 1400 }] },
                    { name: 'saved', values: [{ value: 31 }] },
                    { name: 'shares', values: [{ value: 7 }] }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: 'ig-user-1', username: 'creator' }), { status: 200 });
    }) as typeof fetch
  });

  const apiRes = await ig.collectOwnPosts({
    lane: 'ig-en',
    laneConfig: { platform: 'instagram' },
    credentials: { instagram: { access_token: 'meta-token', user_id: 'ig-user-1' } }
  });
  assert.equal(apiRes.status, 'ok');
  assert.equal(apiRes.posts.length, 1);
  assert.equal(apiRes.posts[0].snapshot.kpi.value, 1400);
  assert.equal(apiRes.posts[0].snapshot.saves, 31);
  assert.equal(apiRes.posts[0].format, 'reel');

  const { driver: igBrowser } = createMockDriver({
    url: 'https://www.instagram.com/creator/',
    title: 'Instagram',
    jsonResponses: [
      {
        url: 'https://www.instagram.com/graphql/query',
        data: {
          items: [
            {
              id: 'ig-gql-1',
              shortcode: 'ABC123',
              caption: 'Carousel post',
              media_type: 'CAROUSEL_ALBUM',
              reach: '2.1K',
              likes: 65,
              comments: 6,
              saved: 15
            }
          ]
        }
      }
    ]
  });
  const browserRes = await ig.collectOwnPosts({
    lane: 'ig-en',
    laneConfig: { platform: 'instagram', handle: 'creator' },
    credentials: {},
    driver: igBrowser
  });
  assert.equal(browserRes.status, 'ok');
  assert.equal(browserRes.posts[0].id, 'ig-gql-1');
  assert.equal(browserRes.posts[0].snapshot.impressions, 2100);
});

test('XProvider matches activeDrafts before script fallback, supports profile fallback and API v2', async () => {
  const drafts: PredictionRecord[] = [
    {
      id: 'd1',
      post_id: null,
      lane: 'x-jp',
      status: 'active',
      made_at: '2026-12-03T00:00:00Z',
      hook_text: 'AI 動画 테스트',
      kpi: 'likes',
      p10: 10,
      p50: 20,
      p90: 40,
      confidence: 'medium',
      kill_condition: 'impressions < 300',
      observe_at: '2026-12-03T06:00:00Z'
    }
  ];

  // Analytics returns empty, triggering profile fallback with DOM extraction
  const { driver: xDriver, visitedUrls } = createMockDriver({
    url: 'https://x.com/i/account_analytics/content',
    title: 'Post analytics / X',
    evaluateByUrl: {
      'https://x.com/i/account_analytics/content': { items: [] },
      'https://x.com/creator': {
        items: [
          {
            id: 'x-prof-1',
            url: '/creator/status/901',
            text: 'AI 動画 테스트',
            impressions: '2.4K',
            likes: '55',
            replies: '7',
            reposts: '3'
          }
        ]
      }
    }
  });

  const xp = new XProvider({ settleMs: 0 });
  const browserRes = await xp.collectOwnPosts({
    lane: 'x-kr',
    laneConfig: { platform: 'x', handle: '@creator' },
    credentials: {},
    driver: xDriver,
    activeDrafts: drafts
  });
  assert.equal(visitedUrls.length, 2);
  assert.equal(visitedUrls[0], 'https://x.com/i/account_analytics/content');
  assert.equal(visitedUrls[1], 'https://x.com/creator');
  assert.equal(browserRes.status, 'ok');
  assert.equal(browserRes.posts.length, 1);
  assert.equal(browserRes.posts[0].lane, 'x-jp');
  assert.equal(browserRes.posts[0].lane_inferred, false);
  assert.equal(browserRes.posts[0].url, 'https://x.com/creator/status/901');

  // X API v2 bearer mode
  const apiX = new XProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/2/users/me')) {
        return new Response(JSON.stringify({ data: { id: 'u-1', username: 'creator' } }), {
          status: 200
        });
      }
      if (u.includes('/2/users/u-1/tweets')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'tw-1',
                text: 'Deterministic X API tweet',
                created_at: '2026-12-03T01:00:00Z',
                public_metrics: {
                  impression_count: 1800,
                  like_count: 42,
                  reply_count: 9,
                  retweet_count: 5,
                  bookmark_count: 6
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch
  });

  const apiRes = await apiX.collectOwnPosts({
    lane: 'x-kr',
    laneConfig: { platform: 'x' },
    credentials: { x: { bearer_token: 'x-bearer-123' } }
  });
  assert.equal(apiRes.status, 'ok');
  assert.equal(apiRes.posts[0].snapshot.kpi.name, 'replies');
  assert.equal(apiRes.posts[0].snapshot.kpi.value, 9);
  assert.equal(apiRes.posts[0].snapshot.saves, 6);
});

test('ThreadsProvider supports multilingual DOM dedup/normalization and Threads Graph API', async () => {
  const { driver: thDriver } = createMockDriver({
    url: 'https://threads.com/insights',
    title: 'Insights • Threads',
    evaluateResult: {
      items: [
        { slug: 'postA', url: '/@sample/post/postA', text: '스레드 첫 글', views: '1.1만', likes: '120', replies: '18' },
        { slug: 'postA', url: 'https://www.threads.net/@sample/post/postA', text: '스레드 첫 글', views: '1.1만', likes: '120', replies: '18' }
      ]
    }
  });

  const th = new ThreadsProvider({ settleMs: 0 });
  const domRes = await th.collectOwnPosts({
    lane: 'threads-kr',
    laneConfig: { platform: 'threads' },
    credentials: {},
    driver: thDriver
  });
  assert.equal(domRes.status, 'ok');
  assert.equal(domRes.posts.length, 1);
  assert.equal(domRes.posts[0].url, 'https://threads.com/@sample/post/postA');
  assert.equal(domRes.posts[0].snapshot.impressions, 11000);
  assert.equal(domRes.posts[0].snapshot.kpi.name, 'replies');
  assert.equal(domRes.posts[0].snapshot.kpi.value, 18);

  const apiTh = new ThreadsProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/threads?')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'th-1',
                text: 'Threads API post',
                permalink: 'https://threads.com/@sample/post/th-1',
                timestamp: '2026-12-03T02:00:00Z'
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.includes('/th-1/insights')) {
        return new Response(
          JSON.stringify({
            data: [
              { name: 'views', values: [{ value: 950 }] },
              { name: 'likes', values: [{ value: 44 }] },
              { name: 'replies', values: [{ value: 11 }] },
              { name: 'reposts', values: [{ value: 4 }] },
              { name: 'quotes', values: [{ value: 2 }] }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: 'th-user-1' }), { status: 200 });
    }) as typeof fetch
  });

  const apiRes = await apiTh.collectOwnPosts({
    lane: 'threads-en',
    laneConfig: { platform: 'threads' },
    credentials: { threads: { access_token: 'th-token', user_id: 'th-user-1' } }
  });
  assert.equal(apiRes.status, 'ok');
  assert.equal(apiRes.posts.length, 1);
  assert.equal(apiRes.posts[0].snapshot.views, 950);
  assert.equal(apiRes.posts[0].snapshot.quotes, 2);
});

test('collector errors propagate to applyCircuitBreaker while explicit auth_expired does not increment parser failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-t9-cb-'));
  try {
    const stateDir = path.join(dir, 'state');
    initStateDir(stateDir, ['yt-en']);

    // 1) Auth expired returns auth_expired cleanly without incrementing consecutive_parser_failures
    const { driver: authDriver } = createMockDriver({
      url: 'https://accounts.google.com/v3/signin',
      title: 'Sign in - Google Accounts',
      bodyText: 'Sign in to continue to YouTube Studio'
    });
    const yt = new YouTubeProvider({ settleMs: 0 });
    const authCollect = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: yt,
      driver: authDriver
    });
    assert.equal(authCollect.ok, false);
    assert.equal(authCollect.status, 'auth_expired');
    let health = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(health.status, 'auth_expired');
    assert.equal(health.consecutive_parser_failures, 0);

    // 2) Unrecognizable DOM / parser failure propagates as parser_error and trips circuit breaker at 3
    const { driver: brokenDriver } = createMockDriver({
      url: 'https://studio.youtube.com/channel/UC123',
      title: 'Channel analytics',
      evaluateResult: null
    });
    for (let i = 1; i <= 3; i++) {
      const failCollect = await runCollect({
        stateDir,
        lane: 'yt-en',
        laneConfig: { platform: 'youtube' },
        provider: yt,
        driver: brokenDriver
      });
      assert.equal(failCollect.ok, false);
      assert.equal(failCollect.status, 'parser_error');
      health = JSON.parse(
        fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
      ) as HealthState;
      assert.equal(health.consecutive_parser_failures, i);
    }
    assert.equal(health.status, 'circuit_breaker_tripped');

    // 3) Valid authenticated empty payload returns ok with [] rather than parser_error
    const { driver: emptyDriver } = createMockDriver({
      url: 'https://studio.youtube.com/channel/UC123',
      title: 'Channel analytics',
      jsonResponses: [
        {
          url: 'https://studio.youtube.com/youtubei/v1/creator/list_videos',
          data: { videos: [] }
        }
      ]
    });
    const emptyCollect = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: yt,
      driver: emptyDriver
    });
    assert.equal(emptyCollect.ok, true);
    assert.equal(emptyCollect.posts.length, 0);

    // 4) API HTTP 500 error propagates as parser_error to applyCircuitBreaker, while 401 maps to auth_expired
    const http500Yt = new YouTubeProvider({
      fetchImpl: (async () => new Response('Server Error', { status: 500 })) as typeof fetch
    });
    const http500Res = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: http500Yt,
      credentials: { youtube: { access_token: 'tok-ok' } }
    });
    assert.equal(http500Res.ok, false);
    assert.equal(http500Res.status, 'parser_error');
    health = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(health.consecutive_parser_failures, 1);

    const http401Yt = new YouTubeProvider({
      fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch
    });
    const http401Res = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: http401Yt,
      credentials: { youtube: { access_token: 'tok-expired' } }
    });
    assert.equal(http401Res.ok, false);
    assert.equal(http401Res.status, 'auth_expired');
    health = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(health.consecutive_parser_failures, 1);

    // 5) Missing browser driver propagates as cdp_offline without incrementing parser failures
    const noDriverRes = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: yt
    });
    assert.equal(noDriverRes.ok, false);
    assert.equal(noDriverRes.status, 'cdp_offline');
    health = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(health.status, 'cdp_offline');
    assert.equal(health.consecutive_parser_failures, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('X GraphQL nested payload and YouTube/X fetchOutliers work cleanly', async () => {
  const { driver: gqlXDriver } = createMockDriver({
    url: 'https://x.com/i/account_analytics/content',
    title: 'Post analytics / X',
    jsonResponses: [
      {
        url: 'https://x.com/i/api/graphql/UserTweets',
        data: {
          data: {
            user: {
              result: {
                timeline_v2: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                tweet_results: {
                                  result: {
                                    rest_id: 'gql-101',
                                    views: { count: '3200' },
                                    legacy: {
                                      full_text: 'GraphQL captured post',
                                      favorite_count: 90,
                                      reply_count: 12,
                                      retweet_count: 8,
                                      bookmark_count: 15,
                                      created_at: '2026-12-03T03:00:00Z'
                                    }
                                  }
                                }
                              }
                            }
                          }
                        ]
                      }
                    ]
                  }
                }
              }
            }
          }
        }
      }
    ]
  });

  const xp = new XProvider({ settleMs: 0 });
  const res = await xp.collectOwnPosts({
    lane: 'x-en',
    laneConfig: { platform: 'x', handle: 'sample' },
    credentials: {},
    driver: gqlXDriver
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.posts.length, 1);
  assert.equal(res.posts[0].id, 'gql-101');
  assert.equal(res.posts[0].snapshot.impressions, 3200);
  assert.equal(res.posts[0].snapshot.saves, 15);

  const outlierX = new XProvider({
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'out-1',
              text: 'Outlier tweet',
              created_at: '2026-12-03T00:00:00Z',
              public_metrics: { like_count: 1200, reply_count: 90 }
            }
          ]
        }),
        { status: 200 }
      )) as typeof fetch
  });
  const outliers = await outlierX.fetchOutliers({
    lane: 'x-en',
    laneConfig: { platform: 'x' },
    credentials: { x: { bearer_token: 'tok' } },
    query: 'cli tools'
  });
  assert.equal(outliers.length, 1);
  assert.equal(outliers[0].metric_name, 'likes');
  assert.equal(outliers[0].metric_value, 1200);
});

test('X GraphQL metadata-only responses do not mask parser_error as empty ok', async () => {
  const xp = new XProvider({ settleMs: 0 });

  // Non-tweet Viewer / UserByScreenName metadata responses + broken DOM must return parser_error
  const { driver: metaOnlyDriver } = createMockDriver({
    url: 'https://x.com/i/account_analytics/content',
    title: 'Post analytics / X',
    jsonResponses: [
      {
        url: 'https://x.com/i/api/graphql/Viewer',
        data: { data: { viewer: { user_results: { result: { rest_id: 'u-1' } } } } }
      },
      {
        url: 'https://x.com/i/api/graphql/UserByScreenName',
        data: { data: { user: { result: { rest_id: 'u-1', legacy: { screen_name: 'creator' } } } } }
      }
    ],
    evaluateResult: null
  });

  const metaRes = await xp.collectOwnPosts({
    lane: 'x-en',
    laneConfig: { platform: 'x' },
    credentials: {},
    driver: metaOnlyDriver
  });
  assert.equal(metaRes.status, 'parser_error');

  // Genuine empty timeline_v2.timeline.instructions still returns ok with []
  const { driver: emptyTimelineDriver } = createMockDriver({
    url: 'https://x.com/i/account_analytics/content',
    title: 'Post analytics / X',
    jsonResponses: [
      {
        url: 'https://x.com/i/api/graphql/UserTweets',
        data: {
          data: {
            user: {
              result: {
                timeline_v2: {
                  timeline: {
                    instructions: [{ type: 'TimelineAddEntries', entries: [] }]
                  }
                }
              }
            }
          }
        }
      }
    ],
    evaluateResult: null
  });

  const emptyRes = await xp.collectOwnPosts({
    lane: 'x-en',
    laneConfig: { platform: 'x' },
    credentials: {},
    driver: emptyTimelineDriver
  });
  assert.equal(emptyRes.status, 'ok');
  assert.deepEqual(emptyRes.posts, []);
});

test('Instagram & Threads DOM fallbacks prefer outer article/pressable container over inner div wrapper', async () => {
  interface FakeEl {
    attrs: Record<string, string>;
    text: string;
    parent: FakeEl | null;
    children: FakeEl[];
    getAttribute(name: string): string | null;
    matches(selector: string): boolean;
    closest(selector: string): FakeEl | null;
    querySelectorAll(selector: string): FakeEl[];
    querySelector(selector: string): FakeEl | null;
    get textContent(): string;
  }

  const makeEl = (
    tag: string,
    attrs: Record<string, string>,
    text = '',
    children: FakeEl[] = []
  ): FakeEl => {
    const el: FakeEl = {
      attrs: { ...attrs, _tag: tag.toLowerCase() },
      text,
      parent: null,
      children,
      getAttribute(name: string) {
        return name in this.attrs ? this.attrs[name] : null;
      },
      matches(selector: string) {
        return selector
          .split(',')
          .map((s) => s.trim())
          .some((part) => {
            if (part === this.attrs._tag) return true;
            const attrExact = part.match(/^\[([^=\]]+)="([^"]+)"\]$/);
            if (attrExact) return this.attrs[attrExact[1]] === attrExact[2];
            const attrSub = part.match(/^\[([^\]*]+)\*="([^"]+)"\]$/);
            if (attrSub) return (this.attrs[attrSub[1]] || '').includes(attrSub[2]);
            const attrPres = part.match(/^\[([^\]=*]+)\]$/);
            if (attrPres) return attrPres[1] in this.attrs;
            const tagAttr = part.match(/^([a-z]+)\[([^\]*]+)\*="([^"]+)"\]$/i);
            if (tagAttr) {
              return (
                this.attrs._tag === tagAttr[1].toLowerCase() &&
                (this.attrs[tagAttr[2]] || '').includes(tagAttr[3])
              );
            }
            return false;
          });
      },
      closest(selector: string) {
        let cur: FakeEl | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parent;
        }
        return null;
      },
      querySelectorAll(selector: string) {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector: string) {
        return this.querySelectorAll(selector)[0] ?? null;
      },
      get textContent(): string {
        return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
      }
    };
    for (const c of children) c.parent = el;
    return el;
  };

  const runWithFakeDocument = async <T>(
    root: FakeEl,
    fn: () => Promise<T>
  ): Promise<T> => {
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      body: { innerText: root.textContent },
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
      querySelector: (sel: string) => root.querySelector(sel)
    };
    try {
      return await fn();
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDoc;
      }
    }
  };

  // Instagram: <article> holds reach/likes outside inner <div> wrapping <a href="/p/igDom1/">
  const igAnchor = makeEl('a', { href: '/p/igDom1/' }, 'Nested IG Hook');
  const igInnerDiv = makeEl('div', {}, '', [igAnchor]);
  const igMetricsBtn = makeEl('span', { 'aria-label': 'reach 850 likes 42 comments 5' }, '');
  const igArticle = makeEl('article', {}, '', [igInnerDiv, igMetricsBtn]);
  const igRoot = makeEl('main', {}, '', [igArticle]);

  const igDriver = new CdpDriver({
    openPage: async () =>
      ({
        goto: async () => {},
        evaluate: async (fnOrExpr: unknown) =>
          typeof fnOrExpr === 'function' ? (fnOrExpr as () => unknown)() : null,
        url: async () => 'https://www.instagram.com/creator/',
        title: async () => 'Instagram',
        bodyText: async () => '',
        onJsonResponse: () => () => {},
        close: async () => {}
      }) as BrowserPage
  });
  const ig = new InstagramProvider({ settleMs: 0 });
  const igRes = await runWithFakeDocument(igRoot, () =>
    ig.collectOwnPosts({
      lane: 'ig-en',
      laneConfig: { platform: 'instagram', handle: 'creator' },
      credentials: {},
      driver: igDriver
    })
  );
  assert.equal(igRes.status, 'ok');
  assert.equal(igRes.posts.length, 1);
  assert.equal(igRes.posts[0].snapshot.reach, 850);
  assert.equal(igRes.posts[0].snapshot.likes, 42);

  // Threads: [data-pressable-container] holds 조회/좋아요/답글 outside inner <div> wrapping <a href="/@u/post/thDom1">
  const thAnchor = makeEl('a', { href: '/@u/post/thDom1' }, 'Threads DOM Hook');
  const thInnerDiv = makeEl('div', {}, '', [thAnchor]);
  const thMetricsBtn = makeEl('div', { role: 'button', 'aria-label': '조회 1.2K 좋아요 33 답글 9' }, '');
  const thContainer = makeEl('div', { 'data-pressable-container': 'true' }, '', [
    thInnerDiv,
    thMetricsBtn
  ]);
  const thRoot = makeEl('main', {}, '', [thContainer]);

  const thDriver = new CdpDriver({
    openPage: async () =>
      ({
        goto: async () => {},
        evaluate: async (fnOrExpr: unknown) =>
          typeof fnOrExpr === 'function' ? (fnOrExpr as () => unknown)() : null,
        url: async () => 'https://threads.com/insights',
        title: async () => 'Insights • Threads',
        bodyText: async () => '',
        onJsonResponse: () => () => {},
        close: async () => {}
      }) as BrowserPage
  });
  const th = new ThreadsProvider({ settleMs: 0 });
  const thRes = await runWithFakeDocument(thRoot, () =>
    th.collectOwnPosts({
      lane: 'threads-kr',
      laneConfig: { platform: 'threads' },
      credentials: {},
      driver: thDriver
    })
  );
  assert.equal(thRes.status, 'ok');
  assert.equal(thRes.posts.length, 1);
  assert.equal(thRes.posts[0].url, 'https://threads.com/@u/post/thDom1');
  assert.equal(thRes.posts[0].snapshot.views, 1200);
  assert.equal(thRes.posts[0].snapshot.replies, 9);
});

test('YouTube API mode returns parser_error on malformed .items and rejects missing pinned channel_id', async () => {
  // 1) Malformed non-array .items on channels, playlistItems, search, and videos -> parser_error
  const badChannelsYt = new YouTubeProvider({
    fetchImpl: (async () => new Response(JSON.stringify({ kind: 'youtube#channelListResponse' }), { status: 200 })) as typeof fetch
  });
  const badChannelsRes = await badChannelsYt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube' },
    credentials: { youtube: { access_token: 'ya29.ok' } }
  });
  assert.equal(badChannelsRes.status, 'parser_error');

  const badPlaylistYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/youtube/v3/channels')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'UC1', contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ items: 'corrupt' }), { status: 200 });
    }) as typeof fetch
  });
  assert.equal(
    (
      await badPlaylistYt.collectOwnPosts({
        lane: 'yt-en',
        laneConfig: { platform: 'youtube' },
        credentials: { youtube: { access_token: 'ya29.ok' } }
      })
    ).status,
    'parser_error'
  );

  const badSearchYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/youtube/v3/channels')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC1' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: null }), { status: 200 });
    }) as typeof fetch
  });
  assert.equal(
    (
      await badSearchYt.collectOwnPosts({
        lane: 'yt-en',
        laneConfig: { platform: 'youtube' },
        credentials: { youtube: { access_token: 'ya29.ok' } }
      })
    ).status,
    'parser_error'
  );

  const badVideosYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/youtube/v3/channels')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'UC1', contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }]
          }),
          { status: 200 }
        );
      }
      if (u.includes('/youtube/v3/playlistItems')) {
        return new Response(
          JSON.stringify({ items: [{ contentDetails: { videoId: 'v1' } }] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch
  });
  assert.equal(
    (
      await badVideosYt.collectOwnPosts({
        lane: 'yt-en',
        laneConfig: { platform: 'youtube' },
        credentials: { youtube: { access_token: 'ya29.ok' } }
      })
    ).status,
    'parser_error'
  );

  // 2) Explicitly pinned channel_id missing from mine=true and ?id=<pinnedId> must NOT fall back to channels[0]
  const missingPinYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('mine=true')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UC_WRONG',
                snippet: { title: 'Wrong Channel' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_WRONG' } }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.includes('id=UC_MISSING')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      throw new Error(`Unexpected fallback fetch to ${u}`);
    }) as typeof fetch
  });

  const pinAuth = await missingPinYt.verifyAuth({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_MISSING' },
    credentials: { youtube: { access_token: 'ya29.ok' } }
  });
  assert.equal(pinAuth.ok, false);
  assert.match(pinAuth.reason ?? '', /UC_MISSING/);

  const pinCollect = await missingPinYt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_MISSING' },
    credentials: { youtube: { access_token: 'ya29.ok' } }
  });
  assert.equal(pinCollect.status, 'parser_error');
  assert.match(pinCollect.error ?? '', /UC_MISSING/);

  // 3) Pinned Brand channel absent from mine=true but resolved via ?id=<pinnedId> succeeds cleanly
  const brandByIdYt = new YouTubeProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('mine=true')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC_PERSONAL' }] }), { status: 200 });
      }
      if (u.includes('id=UC_BRAND')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UC_BRAND',
                snippet: { title: 'Brand Channel' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_BRAND' } }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.includes('playlistId=UU_BRAND')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch
  });

  const brandCollect = await brandByIdYt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_BRAND' },
    credentials: { youtube: { access_token: 'ya29.ok' } }
  });
  assert.equal(brandCollect.status, 'ok');
  assert.deepEqual(brandCollect.posts, []);
});

test('multi-lane runCollect preserves affected_platforms and non-ok status when another platform succeeds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-multi-lane-health-'));
  try {
    const stateDir = path.join(dir, 'state');
    initStateDir(stateDir, ['yt-en', 'x-en']);

    // Lane 1 (youtube) fails with auth_expired
    const { driver: ytAuthDriver } = createMockDriver({
      url: 'https://accounts.google.com/v3/signin',
      title: 'Sign in - Google Accounts',
      bodyText: 'Sign in to continue to YouTube Studio'
    });
    const ytRes = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: new YouTubeProvider({ settleMs: 0 }),
      driver: ytAuthDriver
    });
    assert.equal(ytRes.ok, false);
    assert.equal(ytRes.status, 'auth_expired');

    // Lane 2 (x) succeeds
    const { driver: xOkDriver } = createMockDriver({
      url: 'https://x.com/i/account_analytics/content',
      title: 'Post analytics / X',
      jsonResponses: [
        {
          url: 'https://x.com/i/api/graphql/UserTweets',
          data: { tweets: [] }
        }
      ]
    });
    const xRes = await runCollect({
      stateDir,
      lane: 'x-en',
      laneConfig: { platform: 'x' },
      provider: new XProvider({ settleMs: 0 }),
      driver: xOkDriver
    });
    assert.equal(xRes.ok, true);

    const healthMid = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(healthMid.status, 'auth_expired');
    assert.deepEqual(healthMid.affected_platforms, ['youtube']);

    // Once Lane 1 (youtube) recovers, affected_platforms empties and status resets to ok
    const { driver: ytOkDriver } = createMockDriver({
      url: 'https://studio.youtube.com/channel/UC123',
      title: 'Channel analytics',
      jsonResponses: [
        {
          url: 'https://studio.youtube.com/youtubei/v1/creator/list_videos',
          data: { videos: [] }
        }
      ]
    });
    const ytRecover = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube' },
      provider: new YouTubeProvider({ settleMs: 0 }),
      driver: ytOkDriver
    });
    assert.equal(ytRecover.ok, true);

    const healthAfter = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue', 'health.json'), 'utf8')
    ) as HealthState;
    assert.equal(healthAfter.status, 'ok');
    assert.equal(healthAfter.consecutive_parser_failures, 0);
    assert.equal(healthAfter.affected_platforms, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('captureBrowserPage defaults settleMs to 2500 and waits on shouldStopWaiting / quietMs', async () => {
  assert.equal(DEFAULT_CAPTURE_SETTLE_MS, 2500);

  const timers: NodeJS.Timeout[] = [];
  const createDelayedDriver = (delayed: Array<{ delayMs: number; url: string; data: unknown }>) =>
    new CdpDriver({
      openPage: async (initialUrl: string) => {
        let currentUrl = initialUrl;
        const listeners: Array<{ pattern: string | RegExp; handler: JsonResponseHandler }> = [];
        return {
          goto: async () => {
            for (const entry of delayed) {
              const t = setTimeout(() => {
                for (const l of listeners) {
                  const ok =
                    typeof l.pattern === 'string'
                      ? entry.url.includes(l.pattern)
                      : l.pattern.test(entry.url);
                  if (ok) {
                    void l.handler({ url: entry.url, status: 200, data: entry.data });
                  }
                }
              }, entry.delayMs);
              timers.push(t);
            }
          },
          evaluate: async <T = unknown>() => null as T,
          url: async () => currentUrl,
          title: async () => 'Post analytics / X',
          bodyText: async () => '',
          onJsonResponse: (pattern, handler) => {
            const item = { pattern, handler };
            listeners.push(item);
            return () => {
              const idx = listeners.indexOf(item);
              if (idx >= 0) listeners.splice(idx, 1);
            };
          },
          close: async () => {}
        } as BrowserPage;
      }
    });

  try {
    // 1) Does not exit on DataSaverMode; stops promptly once contentPageQuery arrives
    const driverStop = createDelayedDriver([
      { delayMs: 0, url: 'https://x.com/i/api/graphql/abc/DataSaverMode', data: { data: {} } },
      { delayMs: 45, url: 'https://x.com/i/api/graphql/def/contentPageQuery', data: { data: { ok: true } } }
    ]);
    const capStop = await captureBrowserPage(driverStop, 'https://x.com/i/account_analytics/content', {
      urlPattern: /graphql/i,
      settleMs: 1200,
      quietMs: 250,
      shouldStopWaiting: (events) => events.some((ev) => /contentPageQuery/i.test(ev.url)),
      evaluateDom: async () => null
    });
    assert.equal(capStop.kind, 'ok');
    assert.equal(capStop.jsonEvents.length, 2);

    // 2) Exits after quietMs silence following an auxiliary event without waiting full settleMs
    const driverQuiet = createDelayedDriver([
      { delayMs: 5, url: 'https://x.com/i/api/graphql/abc/DataSaverMode', data: { data: {} } }
    ]);
    const tStart = Date.now();
    const capQuiet = await captureBrowserPage(driverQuiet, 'https://x.com/i/account_analytics/content', {
      urlPattern: /graphql/i,
      settleMs: 1500,
      quietMs: 80,
      shouldStopWaiting: (events) => events.some((ev) => /contentPageQuery/i.test(ev.url)),
      evaluateDom: async () => null
    });
    const elapsed = Date.now() - tStart;
    assert.equal(capQuiet.kind, 'ok');
    assert.equal(capQuiet.jsonEvents.length, 1);
    assert.ok(elapsed >= 60 && elapsed < 700, `Expected quietMs exit around ~80ms, got ${elapsed}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});

test('YouTubeProvider parses live get_creator_videos publicMetrics, watchUrl, channelId, and string lengthSeconds', async () => {
  const parsed = parseYouTubeStudioPayload(
    {
      videoId: 'yt-live-1',
      channelId: 'UC_LIVE_CHANNEL',
      title: 'Live Studio Short',
      watchUrl: 'https://www.youtube.com/watch?v=yt-live-1',
      lengthSeconds: '48',
      timePublishedSec: '1733184000',
      publicMetrics: {
        externalViewCount: '14500',
        likeCount: '412',
        commentCount: '29'
      }
    },
    'yt-en'
  );
  assert.equal(parsed.id, 'yt-live-1');
  assert.equal(parsed.url, 'https://www.youtube.com/watch?v=yt-live-1');
  assert.equal(parsed.format, 'shorts');
  assert.equal(parsed.snapshot.views, 14500);
  assert.equal(parsed.snapshot.kpi.value, 14500);
  assert.equal(parsed.snapshot.likes, 412);
  assert.equal(parsed.snapshot.replies, 29);

  const { driver } = createMockDriver({
    url: 'https://studio.youtube.com/channel/UC_LIVE_CHANNEL/videos/upload',
    title: 'Channel content - YouTube Studio',
    jsonResponses: [
      {
        url: 'https://studio.youtube.com/youtubei/v1/creator/get_creator_videos',
        data: {
          videos: [
            {
              videoId: 'yt-live-2',
              channelId: 'UC_LIVE_CHANNEL',
              title: 'Longform Breakdown',
              watchUrl: '/watch?v=yt-live-2',
              lengthSeconds: '420',
              publicMetrics: {
                externalViewCount: '8920',
                likeCount: '305',
                commentCount: '41'
              }
            }
          ]
        }
      }
    ]
  });

  const yt = new YouTubeProvider({ settleMs: 0 });
  const res = await yt.collectOwnPosts({
    lane: 'yt-en',
    laneConfig: { platform: 'youtube', channel_id: 'UC_LIVE_CHANNEL' },
    credentials: {},
    driver
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.posts.length, 1);
  assert.equal(res.posts[0].format, 'video');
  assert.equal(res.posts[0].url, 'https://www.youtube.com/watch?v=yt-live-2');
  assert.equal(res.posts[0].snapshot.views, 8920);
  assert.equal(res.posts[0].snapshot.likes, 305);
  assert.equal(res.posts[0].snapshot.replies, 41);
});

test('XProvider parses contentPageQuery viewer_v2.user_results.result.tweets_results, skips tombstones/cursors, and waits past DataSaverMode', async () => {
  const timers: NodeJS.Timeout[] = [];
  const asyncDriver = new CdpDriver({
    openPage: async (initialUrl: string) => {
      let currentUrl = initialUrl;
      const listeners: Array<{ pattern: string | RegExp; handler: JsonResponseHandler }> = [];
      return {
        goto: async () => {
          const emit = (url: string, data: unknown) => {
            for (const l of listeners) {
              const ok = typeof l.pattern === 'string' ? url.includes(l.pattern) : l.pattern.test(url);
              if (ok) void l.handler({ url, status: 200, data });
            }
          };
          emit('https://x.com/i/api/graphql/hash1/DataSaverMode', { data: { viewer: {} } });
          const timer = setTimeout(() => {
            emit('https://x.com/i/api/graphql/hash2/contentPageQuery', {
              data: {
                viewer_v2: {
                  user_results: {
                    result: {
                      tweets_results: {
                        items: [
                          { cursorType: 'Top', value: 'cursor-1' },
                          { result: { __typename: 'TweetTombstone', tombstone: { text: 'deleted' } } },
                          {
                            result: {
                              rest_id: 'cpq-101',
                              views: { count: '6400' },
                              legacy: {
                                full_text: 'Live contentPageQuery post',
                                favorite_count: 145,
                                reply_count: 19,
                                retweet_count: 11,
                                bookmark_count: 23,
                                created_at: '2026-12-03T01:00:00Z'
                              }
                            }
                          },
                          {
                            edges: [
                              {
                                node: {
                                  result: {
                                    __typename: 'TweetWithVisibilityResults',
                                    tweet: {
                                      rest_id: 'cpq-102',
                                      views: { count: '920' },
                                      legacy: {
                                        full_text: 'Nested edge tweet',
                                        favorite_count: 28,
                                        reply_count: 3,
                                        retweet_count: 2
                                      }
                                    }
                                  }
                                }
                              }
                            ]
                          }
                        ]
                      }
                    }
                  }
                }
              }
            });
          }, 35);
          timers.push(timer);
        },
        evaluate: async <T = unknown>() => null as T,
        url: async () => currentUrl,
        title: async () => 'Post analytics / X',
        bodyText: async () => '',
        onJsonResponse: (pattern, handler) => {
          const item = { pattern, handler };
          listeners.push(item);
          return () => {
            const idx = listeners.indexOf(item);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        close: async () => {}
      } as BrowserPage;
    }
  });

  try {
    const xp = new XProvider({ settleMs: 600 });
    const res = await xp.collectOwnPosts({
      lane: 'x-en',
      laneConfig: { platform: 'x', handle: 'sample' },
      credentials: {},
      driver: asyncDriver
    });
    assert.equal(res.status, 'ok');
    assert.equal(res.posts.length, 2);
    assert.equal(res.posts[0].id, 'cpq-101');
    assert.equal(res.posts[0].snapshot.impressions, 6400);
    assert.equal(res.posts[0].snapshot.likes, 145);
    assert.equal(res.posts[0].snapshot.saves, 23);
    assert.equal(res.posts[1].id, 'cpq-102');
    assert.equal(res.posts[1].snapshot.impressions, 920);

    // Direct non-empty malformed array must still fail as parser_error
    const { driver: badDirectDriver } = createMockDriver({
      url: 'https://x.com/i/account_analytics/content',
      title: 'Post analytics / X',
      jsonResponses: [
        {
          url: 'https://x.com/i/api/graphql/UserTweets',
          data: { tweets: [{ text: 'missing id' }] }
        }
      ],
      evaluateResult: null
    });
    const xpZero = new XProvider({ settleMs: 0 });
    const badRes = await xpZero.collectOwnPosts({
      lane: 'x-en',
      laneConfig: { platform: 'x' },
      credentials: {},
      driver: badDirectDriver
    });
    assert.equal(badRes.status, 'parser_error');
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});

test('XProvider parses live CDP tweets_results[].result.details + organic_metrics_total and waits quietMs=800 past DataSaverMode', async () => {
  const createdMs = Date.parse('2026-12-03T01:20:00.000Z');
  const direct = parseXAnalyticsPayload(
    {
      id: 'VXNlclR3ZWV0OjE5MDAx',
      rest_id: '19001',
      result: {
        __typename: 'AnalyticsTweet',
        rest_id: '19001',
        details: {
          created_at_ms: createdMs,
          full_text: 'Live details tweet from direct wrapper'
        },
        organic_metrics_total: {
          impressions: 3100,
          likes: 77,
          replies: 8,
          reposts: 5,
          bookmarks: 11,
          profile_clicks: 9,
          detail_expands: 24
        },
        legacy: { entities: { hashtags: [] } }
      }
    },
    'x-en'
  );
  assert.equal(direct.id, '19001');
  assert.equal(direct.posted_at, '2026-12-03T01:20:00.000Z');
  assert.equal(direct.hook_text, 'Live details tweet from direct wrapper');
  assert.equal(direct.snapshot.impressions, 3100);
  assert.equal(direct.snapshot.likes, 77);
  assert.equal(direct.snapshot.replies, 8);
  assert.equal(direct.snapshot.reposts, 5);
  assert.equal(direct.snapshot.saves, 11);
  assert.equal(direct.snapshot.profile_visits, 9);
  assert.equal(direct.snapshot.detail_expands, 24);

  const timers: NodeJS.Timeout[] = [];
  const asyncDriver = new CdpDriver({
    openPage: async (initialUrl: string) => {
      const currentUrl = initialUrl;
      const listeners: Array<{ pattern: string | RegExp; handler: JsonResponseHandler }> = [];
      return {
        goto: async () => {
          const emit = (url: string, data: unknown) => {
            for (const l of listeners) {
              const ok = typeof l.pattern === 'string' ? url.includes(l.pattern) : l.pattern.test(url);
              if (ok) void l.handler({ url, status: 200, data });
            }
          };
          emit('https://x.com/i/api/graphql/hash1/DataSaverMode', { data: { viewer: {} } });
          // Fire contentPageQuery 450ms after DataSaverMode (> 350ms default quietMs, < 800ms XProvider quietMs)
          const timer = setTimeout(() => {
            emit('https://x.com/i/api/graphql/hash2/contentPageQuery', {
              data: {
                viewer_v2: {
                  user_results: {
                    result: {
                      tweets_results: [
                        {
                          id: 'VHdlZXQ6MTkwMDI=',
                          rest_id: '19002',
                          result: {
                            __typename: 'Tweet',
                            rest_id: '19002',
                            details: {
                              created_at_ms: createdMs,
                              full_text: 'Live array tweets_results post'
                            },
                            organic_metrics_total: [
                              { metric_type: 'Impressions', metric_value: 8400 },
                              { metric_type: 'Likes', metric_value: 210 },
                              { metric_type: 'Replies', metric_value: 18 },
                              { metric_type: 'Reposts', metric_value: 27 },
                              { metric_type: 'Bookmarks', metric_value: 44 },
                              { metric_type: 'ProfileClicks', metric_value: 31 },
                              { metric_type: 'DetailExpands', metric_value: 95 }
                            ],
                            legacy: { entities: { urls: [] } }
                          }
                        },
                        {
                          id: 'VHdlZXQ6dG9tYg==',
                          rest_id: '19003',
                          result: {
                            __typename: 'TweetTombstone',
                            tombstone: { text: 'deleted' }
                          }
                        }
                      ]
                    }
                  }
                }
              }
            });
          }, 450);
          timers.push(timer);
        },
        evaluate: async <T = unknown>() => null as T,
        url: async () => currentUrl,
        title: async () => 'Post analytics / X',
        bodyText: async () => '',
        onJsonResponse: (pattern, handler) => {
          const item = { pattern, handler };
          listeners.push(item);
          return () => {
            const idx = listeners.indexOf(item);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        close: async () => {}
      } as BrowserPage;
    }
  });

  try {
    const xp = new XProvider({ settleMs: 1200 });
    const res = await xp.collectOwnPosts({
      lane: 'x-en',
      laneConfig: { platform: 'x', handle: 'sample' },
      credentials: {},
      driver: asyncDriver
    });
    assert.equal(res.status, 'ok');
    assert.equal(res.posts.length, 1);
    assert.equal(res.posts[0].id, '19002');
    assert.equal(res.posts[0].url, 'https://x.com/sample/status/19002');
    assert.equal(res.posts[0].posted_at, '2026-12-03T01:20:00.000Z');
    assert.equal(res.posts[0].hook_text, 'Live array tweets_results post');
    assert.equal(res.posts[0].snapshot.impressions, 8400);
    assert.equal(res.posts[0].snapshot.likes, 210);
    assert.equal(res.posts[0].snapshot.replies, 18);
    assert.equal(res.posts[0].snapshot.reposts, 27);
    assert.equal(res.posts[0].snapshot.saves, 44);
    assert.equal(res.posts[0].snapshot.profile_visits, 31);
    assert.equal(res.posts[0].snapshot.detail_expands, 95);
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});

test('ThreadsProvider isolates multi-post [data-pressable-container] rows and parses xdtTextAppViewer/xth_insights GraphQL', async () => {
  interface MiniEl {
    attrs: Record<string, string>;
    text: string;
    tagName: string;
    parentElement: MiniEl | null;
    children: MiniEl[];
    getAttribute(name: string): string | null;
    matches(selector: string): boolean;
    closest(selector: string): MiniEl | null;
    querySelectorAll(selector: string): MiniEl[];
    querySelector(selector: string): MiniEl | null;
    get textContent(): string;
  }

  const mk = (tag: string, attrs: Record<string, string>, text = '', children: MiniEl[] = []): MiniEl => {
    const el: MiniEl = {
      attrs: { ...attrs, _tag: tag.toLowerCase() },
      text,
      tagName: tag.toUpperCase(),
      parentElement: null,
      children,
      getAttribute(name: string) {
        return name in this.attrs ? this.attrs[name] : null;
      },
      matches(selector: string) {
        return selector
          .split(',')
          .map((s) => s.trim())
          .some((part) => {
            if (part === this.attrs._tag) return true;
            const attrExact = part.match(/^\[([^=\]]+)="([^"]+)"\]$/);
            if (attrExact) return this.attrs[attrExact[1]] === attrExact[2];
            const attrSub = part.match(/^\[([^\]*]+)\*="([^"]+)"\]$/);
            if (attrSub) return (this.attrs[attrSub[1]] || '').includes(attrSub[2]);
            const attrPres = part.match(/^\[([^\]=*]+)\]$/);
            if (attrPres) return attrPres[1] in this.attrs;
            const tagAttr = part.match(/^([a-z]+)\[([^\]*]+)\*="([^"]+)"\]$/i);
            if (tagAttr) {
              return (
                this.attrs._tag === tagAttr[1].toLowerCase() &&
                (this.attrs[tagAttr[2]] || '').includes(tagAttr[3])
              );
            }
            return false;
          });
      },
      closest(selector: string) {
        let cur: MiniEl | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(selector: string) {
        const out: MiniEl[] = [];
        const walk = (node: MiniEl) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector: string) {
        return this.querySelectorAll(selector)[0] ?? null;
      },
      get textContent(): string {
        return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
      }
    };
    for (const c of children) c.parentElement = el;
    return el;
  };

  // Single [data-pressable-container] wrapping TWO separate post rows
  const row1 = mk('div', {}, '', [
    mk('div', {}, '', [
      mk('a', { href: '/@creator/post/slugOne', 'aria-label': 'First insights post' }, '')
    ]),
    mk('div', { role: 'button', 'aria-label': '조회 520 좋아요 18 답글 4' }, '')
  ]);
  const row2 = mk('div', {}, '', [
    mk('div', {}, '', [
      mk('a', { href: '/@creator/post/slugTwo', 'aria-label': 'Second insights post' }, '')
    ]),
    mk('div', { role: 'button', 'aria-label': '조회 1.4K 좋아요 60 답글 11' }, '')
  ]);
  const giantPressable = mk('div', { 'data-pressable-container': 'true' }, '', [row1, row2]);
  const root = mk('main', {}, '', [giantPressable]);

  const thDriver = new CdpDriver({
    openPage: async () =>
      ({
        goto: async () => {},
        evaluate: async (fnOrExpr: unknown) =>
          typeof fnOrExpr === 'function' ? (fnOrExpr as () => unknown)() : null,
        url: async () => 'https://threads.com/insights',
        title: async () => 'Insights • Threads',
        bodyText: async () => '',
        onJsonResponse: () => () => {},
        close: async () => {}
      }) as BrowserPage
  });

  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    body: { innerText: root.textContent },
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    querySelector: (sel: string) => root.querySelector(sel)
  };
  try {
    const th = new ThreadsProvider({ settleMs: 0 });
    const domRes = await th.collectOwnPosts({
      lane: 'threads-kr',
      laneConfig: { platform: 'threads' },
      credentials: {},
      driver: thDriver
    });
    assert.equal(domRes.status, 'ok');
    assert.equal(domRes.posts.length, 2);
    assert.equal(domRes.posts[0].id, 'slugOne');
    assert.equal(domRes.posts[0].hook_text, 'First insights post');
    assert.equal(domRes.posts[0].snapshot.views, 520);
    assert.equal(domRes.posts[0].snapshot.likes, 18);
    assert.equal(domRes.posts[0].snapshot.replies, 4);
    assert.equal(domRes.posts[1].id, 'slugTwo');
    assert.equal(domRes.posts[1].hook_text, 'Second insights post');
    assert.equal(domRes.posts[1].snapshot.views, 1400);
    assert.equal(domRes.posts[1].snapshot.likes, 60);
    assert.equal(domRes.posts[1].snapshot.replies, 11);
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }

  // GraphQL xdtTextAppViewer + xth_insights_* recursion
  const { driver: gqlThDriver } = createMockDriver({
    url: 'https://threads.com/insights',
    title: 'Insights • Threads',
    jsonResponses: [
      {
        url: 'https://threads.com/graphql/query',
        data: {
          data: {
            xdtTextAppViewer: {
              user: { id: 'viewer-1', username: 'creator' },
              xth_insights_post_metrics: {
                edges: [
                  {
                    node: {
                      post: {
                        pk: 'th-gql-1',
                        code: 'C_GQL_1',
                        permalink: 'https://threads.com/@creator/post/C_GQL_1',
                        caption: { text: 'GraphQL Insights Thread' },
                        like_count: 55,
                        view_count: 2300,
                        text_post_app_info: { direct_reply_count: 14, repost_count: 5 }
                      }
                    }
                  }
                ]
              }
            }
          }
        }
      }
    ]
  });

  const thGql = new ThreadsProvider({ settleMs: 0 });
  const gqlRes = await thGql.collectOwnPosts({
    lane: 'threads-en',
    laneConfig: { platform: 'threads' },
    credentials: {},
    driver: gqlThDriver
  });
  assert.equal(gqlRes.status, 'ok');
  assert.equal(gqlRes.posts.length, 1);
  assert.equal(gqlRes.posts[0].id, 'th-gql-1');
  assert.equal(gqlRes.posts[0].snapshot.views, 2300);
  assert.equal(gqlRes.posts[0].snapshot.replies, 14);
});

test('XProvider ignores non-tweet utility arrays like hashflags.json and bare non-tweet GraphQL arrays', async () => {
  const { driver } = createMockDriver({
    url: 'https://x.com/i/account_analytics/content',
    title: 'Post analytics / X',
    jsonResponses: [
      {
        url: 'https://x.com/i/api/1.1/hashflags.json',
        data: [
          {
            hashtag: 'demo',
            starting_timestamp_ms: 1700000000000,
            ending_timestamp_ms: 1700086400000,
            asset_url: 'https://abs.twimg.com/hashflags/demo.png',
            is_hashfetti_enabled: false
          }
        ]
      },
      {
        url: 'https://x.com/i/api/graphql/hash0/UtilityList',
        data: [{ label: 'not a tweet', active: true }]
      },
      {
        url: 'https://x.com/i/api/graphql/hash2/contentPageQuery',
        data: {
          data: {
            viewer_v2: {
              user_results: {
                result: {
                  tweets_results: [
                    {
                      id: 'VXNlclR3ZWV0OjIwMDAx',
                      rest_id: '20001',
                      result: {
                        __typename: 'AnalyticsTweet',
                        rest_id: '20001',
                        details: {
                          created_at_ms: Date.parse('2026-12-03T02:00:00.000Z'),
                          full_text: 'Valid tweet after hashflags array'
                        },
                        organic_metrics_total: {
                          impressions: 1250,
                          likes: 42,
                          replies: 3,
                          reposts: 6
                        }
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      }
    ],
    evaluateResult: null
  });

  const xp = new XProvider({ settleMs: 0 });
  const res = await xp.collectOwnPosts({
    lane: 'x-en',
    laneConfig: { platform: 'x' },
    credentials: {},
    driver
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.posts.length, 1);
  assert.equal(res.posts[0].id, '20001');
  assert.equal(res.posts[0].snapshot.impressions, 1250);
  assert.equal(res.posts[0].snapshot.likes, 42);
});
