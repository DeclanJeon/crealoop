import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildGoogleOAuthAuthorizeUrl,
  generatePkcePair,
  runGuidedYouTubeOAuth,
  runLocalOAuthCallback,
  watchDownloadsClientSecret
} from '../src/auth/guided-oauth.js';
import {
  isBrowserSessionAuthenticated,
  runAuthRepair,
  runBrowserSessionAuth
} from '../src/auth/browser-auth.js';
import { runAuth } from '../src/commands/auth.js';
import { runInit } from '../src/commands/init.js';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/core/config.js';
import { loadCredentials, saveCredentials } from '../src/core/credentials.js';
import type { BrowserDriver, BrowserPage } from '../src/browser/driver.js';
import type { HealthState } from '../src/types.js';

const origTmpDir = process.env.TMPDIR;
const origTemp = process.env.TEMP;
const origTmp = process.env.TMP;
const suiteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-t10-auth-'));

test.before(() => {
  process.env.TMPDIR = suiteTmp;
  process.env.TEMP = suiteTmp;
  process.env.TMP = suiteTmp;
});

test.after(() => {
  if (origTmpDir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = origTmpDir;
  if (origTemp === undefined) delete process.env.TEMP;
  else process.env.TEMP = origTemp;
  if (origTmp === undefined) delete process.env.TMP;
  else process.env.TMP = origTmp;
  fs.rmSync(suiteTmp, { recursive: true, force: true });
});

test('generatePkcePair generates RFC 7636 S256 verifier/challenge and >=16 char state', () => {
  const first = generatePkcePair();
  const second = generatePkcePair();

  assert.ok(first.verifier.length >= 43);
  assert.ok(first.state.length >= 16);
  assert.notEqual(first.verifier, second.verifier);
  assert.notEqual(first.state, second.state);

  const expectedChallenge = crypto
    .createHash('sha256')
    .update(first.verifier)
    .digest('base64url');
  assert.equal(first.challenge, expectedChallenge);
});

test('runLocalOAuthCallback accepts matching state and rejects CSRF mismatch or access_denied cleanly', async () => {
  const { state } = generatePkcePair();
  assert.ok(state.length >= 16);

  const badStatePromise = runLocalOAuthCallback('expected-state', 19333, 2000);
  badStatePromise.catch(() => {});
  const badStateRes = await fetch('http://127.0.0.1:19333/callback?state=wrong&code=123');
  assert.equal(badStateRes.status, 400);
  await assert.rejects(() => badStatePromise, /state/i);

  const deniedPromise = runLocalOAuthCallback('expected-state', 19334, 2000);
  deniedPromise.catch(() => {});
  const deniedRes = await fetch(
    'http://127.0.0.1:19334/callback?state=expected-state&error=access_denied'
  );
  assert.equal(deniedRes.status, 400);
  await assert.rejects(() => deniedPromise, /access_denied/i);

  const okP = runLocalOAuthCallback(state, 19335, 2000);
  // Ignore browser /favicon.ico probe while awaiting callback
  const favRes = await fetch('http://127.0.0.1:19335/favicon.ico');
  assert.equal(favRes.status, 404);

  const okHttpRes = await fetch(
    `http://127.0.0.1:19335/callback?state=${encodeURIComponent(state)}&code=auth_code_99`
  );
  assert.equal(okHttpRes.status, 200);
  assert.match(await okHttpRes.text(), /Authentication complete|crealoop/i);

  const res = await okP;
  assert.equal(res.code, 'auth_code_99');
  assert.equal(res.redirectUri, 'http://127.0.0.1:19335/callback');
});

test('runLocalOAuthCallback rejects cleanly on timeout without dangling server', async () => {
  await assert.rejects(
    () => runLocalOAuthCallback('timeout-state', 19336, 80),
    /timed out/i
  );
});

test('watchDownloadsClientSecret detects installed and web client_secret_*.json shapes', async () => {
  const dlWeb = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-dl-web-'));
  // Pre-existing stale file should not satisfy watcher before a new/updated download arrives
  fs.writeFileSync(
    path.join(dlWeb, 'client_secret_stale.apps.googleusercontent.com.json'),
    JSON.stringify({ web: { client_id: 'old-id', client_secret: 'old-sec' } })
  );

  const pWeb = watchDownloadsClientSecret(dlWeb, 2000);
  setTimeout(() => {
    fs.writeFileSync(path.join(dlWeb, 'client_secret_partial.json.crdownload'), '{not-ready');
    fs.writeFileSync(
      path.join(dlWeb, 'client_secret_123.apps.googleusercontent.com.json'),
      JSON.stringify({ web: { client_id: 'cid', client_secret: 'csec' } })
    );
  }, 50);
  const credsWeb = await pWeb;
  assert.deepEqual(credsWeb, { clientId: 'cid', clientSecret: 'csec' });

  const dlInstalled = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-dl-inst-'));
  const pInstalled = watchDownloadsClientSecret(dlInstalled, 2000);
  setTimeout(() => {
    fs.writeFileSync(
      path.join(dlInstalled, 'client_secret_456.apps.googleusercontent.com.json'),
      JSON.stringify({
        installed: { client_id: 'inst-id', client_secret: 'inst-sec' }
      })
    );
  }, 50);
  const credsInstalled = await pInstalled;
  assert.deepEqual(credsInstalled, { clientId: 'inst-id', clientSecret: 'inst-sec' });

  const dlTimeout = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-dl-timeout-'));
  await assert.rejects(() => watchDownloadsClientSecret(dlTimeout, 80), /timed out/i);
});

test('runBrowserSessionAuth and runAuthRepair only open unauthenticated or expired platforms', async () => {
  const opened: string[] = [];
  const mockDriver = {
    kind: 'cdp',
    withTempPage: async (url: string, fn: (p: any) => Promise<any>) => {
      opened.push(url);
      return fn({});
    },
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true
  } as unknown as BrowserDriver;

  const authRes = await runBrowserSessionAuth('youtube', mockDriver, async () => true);
  assert.equal(authRes.ok, true);

  const repaired = await runAuthRepair(
    { status: 'auth_expired', consecutive_parser_failures: 0, updated_at: '' },
    { 'x-en': { platform: 'x' } },
    mockDriver
  );
  assert.deepEqual(repaired, ['x']);
  assert.ok(opened.length >= 2);

  // Healthy state opens nothing
  const beforeHealthy = opened.length;
  const okRepair = await runAuthRepair(
    { status: 'ok', consecutive_parser_failures: 0, updated_at: '' },
    { 'x-en': { platform: 'x' }, 'yt-en': { platform: 'youtube' } },
    mockDriver
  );
  assert.deepEqual(okRepair, []);
  assert.equal(opened.length, beforeHealthy);

  // Targeted affected_platforms only opens expired platform and skips healthy ones
  const targeted = await runAuthRepair(
    {
      status: 'auth_expired',
      consecutive_parser_failures: 0,
      affected_platforms: ['threads'],
      updated_at: ''
    },
    {
      'x-en': { platform: 'x' },
      'th-en-1': { platform: 'threads' },
      'th-en-2': { platform: 'threads' },
      'ig-en': { platform: 'instagram' }
    },
    mockDriver
  );
  assert.deepEqual(targeted, ['threads']);
  assert.equal(opened.length, beforeHealthy + 1);
  assert.match(opened[opened.length - 1], /threads\.com/i);
});

test('runBrowserSessionAuth detects YouTube Brand Account UC channel IDs when available', async () => {
  const mockPage = {
    goto: async () => {},
    url: async () => 'https://studio.youtube.com/channel/UCbrandPrimary99',
    title: async () => 'YouTube Studio',
    bodyText: async () => 'Channel dashboard',
    evaluate: async () => [
      { id: 'UCbrandPrimary99', title: 'Main Studio Brand' },
      { id: 'UCbrandSecondary88', title: 'Second Brand Channel' }
    ],
    onJsonResponse: () => () => {},
    close: async () => {}
  } as unknown as BrowserPage;

  const mockDriver = {
    kind: 'cdp',
    withTempPage: async (_url: string, fn: (p: BrowserPage) => Promise<any>) => fn(mockPage),
    onJsonResponse: () => () => {},
    waitForLoggedIn: async (checkFn: (p?: BrowserPage) => Promise<boolean> | boolean) =>
      Boolean(await checkFn(mockPage))
  } as unknown as BrowserDriver;

  const res = await runBrowserSessionAuth('youtube', mockDriver);
  assert.equal(res.ok, true);
  assert.equal(res.channelId, 'UCbrandPrimary99');
  assert.equal(res.channels?.length, 2);
});

test('runGuidedYouTubeOAuth executes Downloads watcher + PKCE callback + token exchange and saves 0600 credentials', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-ws-'));
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-dl-'));
  const initRes = await runInit({
    workspace: ws,
    lanes: { 'yt-en': { platform: 'youtube' } },
    nonInteractive: true
  });

  const openedUrls: string[] = [];
  let tokenRequestBody = '';

  const mockDriver = {
    kind: 'cdp',
    withTempPage: async (url: string, fn: (p: BrowserPage) => Promise<any>) => {
      openedUrls.push(url);
      if (url.startsWith('https://accounts.google.com/o/oauth2/v2/auth')) {
        const parsed = new URL(url);
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
        assert.ok((parsed.searchParams.get('code_challenge') ?? '').length >= 20);
        // Simulate user approving consent in browser and Google redirecting to local PKCE callback
        await fetch(`${redirectUri}?state=${encodeURIComponent(state)}&code=google_auth_code_42`);
      }
      return fn({} as BrowserPage);
    },
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true
  } as unknown as BrowserDriver;

  setTimeout(() => {
    fs.writeFileSync(
      path.join(dlDir, 'client_secret_guided.apps.googleusercontent.com.json'),
      JSON.stringify({
        installed: {
          client_id: 'guided-client-id',
          client_secret: 'guided-client-secret'
        }
      })
    );
  }, 40);

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      tokenRequestBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          access_token: 'ya29.guided-access-token',
          refresh_token: '1//guided-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'UCguidedBrand1', snippet: { title: 'Guided Brand Channel' } }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const oauthRes = await runGuidedYouTubeOAuth({
    credentialsPath: initRes.credentialsPath,
    configPath: initRes.configPath,
    downloadsDir: dlDir,
    driver: mockDriver,
    callbackPort: 19337,
    timeoutMs: 3000,
    fetchImpl: mockFetch
  });

  assert.equal(oauthRes.ok, true);
  assert.equal(oauthRes.channelId, 'UCguidedBrand1');
  assert.ok(openedUrls.some((u) => u.includes('console.cloud.google.com/apis/library/youtube.googleapis.com')));
  assert.ok(openedUrls.some((u) => u.includes('console.cloud.google.com/apis/credentials')));
  assert.ok(openedUrls.some((u) => u.startsWith('https://accounts.google.com/o/oauth2/v2/auth')));
  assert.match(tokenRequestBody, /code_verifier=/);
  assert.match(tokenRequestBody, /code=google_auth_code_42/);

  const savedCreds = loadCredentials(initRes.credentialsPath);
  assert.equal(savedCreds.youtube?.client_id, 'guided-client-id');
  assert.equal(savedCreds.youtube?.client_secret, 'guided-client-secret');
  assert.equal(savedCreds.youtube?.access_token, 'ya29.guided-access-token');
  assert.equal(savedCreds.youtube?.refresh_token, '1//guided-refresh-token');
  assert.equal(savedCreds.youtube?.channel_id, 'UCguidedBrand1');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(initRes.credentialsPath).mode & 0o777, 0o600);
  }

  // Build URL helper check
  const sampleAuthUrl = buildGoogleOAuthAuthorizeUrl({
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:19337/callback',
    challenge: 'chal',
    state: 'state123456789012'
  });
  assert.match(sampleAuthUrl, /yt-analytics\.readonly/);
  assert.match(sampleAuthUrl, /youtube\.readonly/);
});

test('runGuidedYouTubeOAuth keeps GCP dataApi and analyticsApi tabs open until watchDownloadsClientSecret resolves', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-tabs-ws-'));
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-tabs-dl-'));
  const initRes = await runInit({
    workspace: ws,
    lanes: { 'yt-en': { platform: 'youtube' } },
    nonInteractive: true
  });

  const openedTabs: string[] = [];
  const closedTabs = new Set<string>();
  let closedBeforeSecretWritten: string[] = [];

  const mockDriver = {
    kind: 'cdp',
    withTempPage: async (url: string, fn: (p: BrowserPage) => Promise<any>) => {
      openedTabs.push(url);
      try {
        if (url.startsWith('https://accounts.google.com/o/oauth2/v2/auth')) {
          const parsed = new URL(url);
          const redirectUri = parsed.searchParams.get('redirect_uri')!;
          const state = parsed.searchParams.get('state')!;
          await fetch(`${redirectUri}?state=${encodeURIComponent(state)}&code=google_auth_code_tabs`);
        }
        return await fn({} as BrowserPage);
      } finally {
        closedTabs.add(url);
      }
    },
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true
  } as unknown as BrowserDriver;

  setTimeout(() => {
    closedBeforeSecretWritten = Array.from(closedTabs);
    fs.writeFileSync(
      path.join(dlDir, 'client_secret_tabs.apps.googleusercontent.com.json'),
      JSON.stringify({
        installed: {
          client_id: 'tabs-client-id',
          client_secret: 'tabs-client-secret'
        }
      })
    );
  }, 60);

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({
          access_token: 'ya29.tabs-access',
          refresh_token: '1//tabs-refresh',
          expires_in: 3600
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      return new Response(
        JSON.stringify({ items: [{ id: 'UCtabs1', snippet: { title: 'Tabs Brand' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const oauthRes = await runGuidedYouTubeOAuth({
    credentialsPath: initRes.credentialsPath,
    configPath: initRes.configPath,
    downloadsDir: dlDir,
    driver: mockDriver,
    callbackPort: 19339,
    timeoutMs: 3000,
    fetchImpl: mockFetch
  });

  assert.equal(oauthRes.ok, true);
  assert.ok(openedTabs.some((u) => u.includes('youtube.googleapis.com')));
  assert.ok(openedTabs.some((u) => u.includes('youtubeanalytics.googleapis.com')));
  assert.ok(openedTabs.some((u) => u.includes('/apis/credentials')));
  assert.equal(
    closedBeforeSecretWritten.some((u) => u.includes('youtube.googleapis.com')),
    false,
    'dataApi tab must NOT close before client_secret_*.json arrives'
  );
  assert.equal(
    closedBeforeSecretWritten.some((u) => u.includes('youtubeanalytics.googleapis.com')),
    false,
    'analyticsApi tab must NOT close before client_secret_*.json arrives'
  );
  assert.ok(closedTabs.has('https://console.cloud.google.com/apis/library/youtube.googleapis.com'));
  assert.ok(
    closedTabs.has('https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com')
  );
  assert.ok(closedTabs.has('https://console.cloud.google.com/apis/credentials'));
});

test('runAuth and CLI auth subcommand handle repair and --api token verification', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cmd-auth-'));
  const initRes = await runInit({
    workspace: ws,
    lanes: { 'x-en': { platform: 'x' }, 'yt-en': { platform: 'youtube' } },
    nonInteractive: true
  });

  const healthPath = path.join(initRes.stateDir, 'queue', 'health.json');
  const expiredHealth: HealthState = {
    status: 'auth_expired',
    consecutive_parser_failures: 0,
    affected_platforms: ['x'],
    updated_at: '2026-12-03T00:00:00Z'
  };
  fs.writeFileSync(healthPath, JSON.stringify(expiredHealth, null, 2));

  const mockDriver = {
    kind: 'cdp',
    withTempPage: async (_url: string, fn: (p: BrowserPage) => Promise<any>) => fn({} as BrowserPage),
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true
  } as unknown as BrowserDriver;

  const repairRes = await runAuth({
    workspace: ws,
    target: 'repair',
    driver: mockDriver
  });
  assert.equal(repairRes.ok, true);
  assert.deepEqual(repairRes.repairedPlatforms, ['x']);
  const updatedHealth = JSON.parse(fs.readFileSync(healthPath, 'utf8')) as HealthState;
  assert.equal(updatedHealth.status, 'ok');

  // API token storage + verification via runAuth
  const apiRes = await runAuth({
    workspace: ws,
    target: 'x',
    api: true,
    token: 'env:CREALOOP_TEST_X_BEARER',
    env: { ...process.env, CREALOOP_TEST_X_BEARER: 'test-x-bearer-12345' },
    fetchImpl: async (url) => {
      assert.equal(String(url), 'https://api.x.com/2/users/me');
      return new Response(JSON.stringify({ data: { id: 'x-user-99' } }), { status: 200 });
    }
  });
  assert.equal(apiRes.ok, true);
  assert.equal(loadCredentials(initRes.credentialsPath).x?.bearer_token, 'env:CREALOOP_TEST_X_BEARER');

  // Missing env variable does not overwrite existing credentials
  const missingEnvRes = await runAuth({
    workspace: ws,
    target: 'x',
    api: true,
    token: 'env:CREALOOP_UNSET_TOKEN_VAR',
    env: {}
  });
  assert.equal(missingEnvRes.ok, false);
  assert.equal(loadCredentials(initRes.credentialsPath).x?.bearer_token, 'env:CREALOOP_TEST_X_BEARER');

  // Browser YouTube auth pins Brand Account UC channel_id into config.json and credentials.json
  const ytPage = {
    goto: async () => {},
    url: async () => 'https://studio.youtube.com/channel/UCpinnedFromBrowser77',
    title: async () => 'YouTube Studio',
    bodyText: async () => 'Dashboard',
    evaluate: async () => [{ id: 'UCpinnedFromBrowser77', title: 'Pinned Browser Brand' }],
    onJsonResponse: () => () => {},
    close: async () => {}
  } as unknown as BrowserPage;
  const ytDriver = {
    kind: 'cdp',
    withTempPage: async (_url: string, fn: (p: BrowserPage) => Promise<any>) => fn(ytPage),
    onJsonResponse: () => () => {},
    waitForLoggedIn: async (checkFn: (p?: BrowserPage) => Promise<boolean> | boolean) =>
      Boolean(await checkFn(ytPage))
  } as unknown as BrowserDriver;

  const ytBrowserRes = await runAuth({
    workspace: ws,
    target: 'youtube',
    driver: ytDriver
  });
  assert.equal(ytBrowserRes.ok, true);
  assert.equal(ytBrowserRes.channelId, 'UCpinnedFromBrowser77');
  assert.equal(loadCredentials(initRes.credentialsPath).youtube?.channel_id, 'UCpinnedFromBrowser77');
  assert.equal(loadConfig(initRes.configPath).profiles.default.lanes['yt-en'].channel_id, 'UCpinnedFromBrowser77');

  // CLI help includes auth command and unknown auth target exits 1
  const origWrite = process.stdout.write;
  const origErr = process.stderr.write;
  let out = '';
  let err = '';
  process.stdout.write = ((chunk: string) => {
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => {
    err += chunk;
    return true;
  }) as typeof process.stderr.write;
  try {
    const helpCode = await runCli(['--help']);
    assert.equal(helpCode, 0);
    assert.match(out, /\bauth\b/);

    const repairCode = await runCli(['auth', 'repair', '--workspace', ws]);
    assert.equal(repairCode, 0);
    assert.match(out, /No expired platforms detected|만료된 플랫폼이 없습니다/i);

    const badCode = await runCli(['auth', 'nonexistent-platform', '--workspace', ws]);
    assert.equal(badCode, 1);
    assert.match(err, /unknown|unsupported/i);
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErr;
  }
});

test('runGuidedYouTubeOAuth rejects EADDRINUSE without deadlocking, rejects unset env:VAR, and cleans up watcher on early failure', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-err-ws-'));
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-oauth-err-dl-'));
  const initRes = await runInit({
    workspace: ws,
    lanes: { 'yt-en': { platform: 'youtube' } },
    nonInteractive: true
  });

  // 1) Early bind error (EADDRINUSE) must reject immediately instead of hanging listeningPromise
  const busyServer = http.createServer((_req, res) => res.end('busy'));
  await new Promise<void>((resolve) => busyServer.listen(19338, '127.0.0.1', resolve));
  let hangTimer: NodeJS.Timeout | undefined;
  try {
    await assert.rejects(
      () =>
        Promise.race([
          runGuidedYouTubeOAuth({
            credentialsPath: initRes.credentialsPath,
            configPath: initRes.configPath,
            downloadsDir: dlDir,
            clientId: 'cid-123',
            clientSecret: 'csec-456',
            callbackPort: 19338,
            timeoutMs: 5000,
            openUrl: async () => {}
          }),
          new Promise<never>((_resolve, reject) => {
            hangTimer = setTimeout(() => reject(new Error('TEST_DEADLOCK_TIMEOUT')), 800);
          })
        ]),
      /EADDRINUSE/i
    );
  } finally {
    if (hangTimer) clearTimeout(hangTimer);
    await new Promise<void>((resolve) => busyServer.close(() => resolve()));
  }

  // 2) Unset env:VAR_NAME must throw explicit error instead of falling back to literal "env:..."
  let openedOnMissingEnv = false;
  await assert.rejects(
    () =>
      runGuidedYouTubeOAuth({
        credentialsPath: initRes.credentialsPath,
        configPath: initRes.configPath,
        downloadsDir: dlDir,
        clientId: 'env:MISSING_YT_CLIENT_ID',
        clientSecret: 'env:MISSING_YT_CLIENT_SECRET',
        env: {},
        openUrl: async () => {
          openedOnMissingEnv = true;
        }
      }),
    /MISSING_YT_CLIENT_ID/
  );
  assert.equal(openedOnMissingEnv, false);

  // 3) Early openUrl/browser failure must abort watchDownloadsClientSecret watcher/timers immediately
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(), 30);
  await assert.rejects(
    () => watchDownloadsClientSecret(dlDir, 60_000, abortCtrl.signal),
    /aborted/i
  );

  await assert.rejects(
    () =>
      runGuidedYouTubeOAuth({
        credentialsPath: initRes.credentialsPath,
        configPath: initRes.configPath,
        downloadsDir: dlDir,
        timeoutMs: 60_000,
        openUrl: async () => {
          throw new Error('browser open failed early');
        }
      }),
    /browser open failed early/i
  );
});

test('isBrowserSessionAuthenticated swallows transient navigation errors during 2FA/OAuth redirects', async () => {
  let checks = 0;
  const redirectingPage = {
    url: async () => {
      checks += 1;
      if (checks === 1) throw new Error('Execution context was destroyed, most likely because of a navigation');
      return 'https://studio.youtube.com/channel/UCnavOk123';
    },
    title: async () => {
      if (checks === 2) throw new Error('Cannot find context with specified id');
      return 'YouTube Studio';
    },
    bodyText: async () => 'Dashboard'
  } as unknown as BrowserPage;

  assert.equal(await isBrowserSessionAuthenticated('youtube', redirectingPage), false);
  assert.equal(await isBrowserSessionAuthenticated('youtube', redirectingPage), false);
  assert.equal(await isBrowserSessionAuthenticated('youtube', redirectingPage), true);
});

test('handleAuthRepair merges health + API expiry, refreshes YouTube OAuth, guides manual API renewal, and preserves parser_error/circuit_breaker status', async () => {
  // Case A: health.status === 'auth_expired' (affected_platforms: ['x']) + expired YouTube refresh_token + expired Instagram token
  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-repair-a-'));
  const initA = await runInit({
    workspace: wsA,
    lanes: {
      'x-en': { platform: 'x' },
      'yt-en': { platform: 'youtube' },
      'ig-en': { platform: 'instagram' }
    },
    nonInteractive: true
  });

  saveCredentials(initA.credentialsPath, {
    youtube: {
      client_id: 'yt-cid',
      client_secret: 'yt-csec',
      access_token: 'ya29.expired',
      refresh_token: '1//valid-refresh',
      expires_at: '2020-01-01T00:00:00Z'
    },
    instagram: {
      access_token: 'ig-expired',
      expires_at: '2020-01-01T00:00:00Z'
    }
  });

  const healthPathA = path.join(initA.stateDir, 'queue', 'health.json');
  fs.writeFileSync(
    healthPathA,
    JSON.stringify({
      status: 'auth_expired',
      consecutive_parser_failures: 0,
      affected_platforms: ['x'],
      updated_at: '2026-12-03T00:00:00Z'
    })
  );

  const openedA: string[] = [];
  const driverA = {
    kind: 'cdp',
    withTempPage: async (url: string, fn: (p: BrowserPage) => Promise<any>) => {
      openedA.push(url);
      return fn({} as BrowserPage);
    },
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true
  } as unknown as BrowserDriver;

  let refreshedWithToken = false;
  const resA = await runAuth({
    workspace: wsA,
    target: 'repair',
    driver: driverA,
    fetchImpl: async (url, init) => {
      if (String(url) === 'https://oauth2.googleapis.com/token') {
        const body = String(init?.body ?? '');
        assert.match(body, /grant_type=refresh_token/);
        assert.match(body, /refresh_token=1%2F%2Fvalid-refresh/);
        refreshedWithToken = true;
        return new Response(
          JSON.stringify({ access_token: 'ya29.refreshed-new', expires_in: 3600 }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }
  });

  assert.equal(refreshedWithToken, true);
  assert.equal(loadCredentials(initA.credentialsPath).youtube?.access_token, 'ya29.refreshed-new');
  // Browser opened ONLY for 'x', never for API-expired 'instagram' or refreshed 'youtube'
  assert.equal(openedA.length, 1);
  assert.match(openedA[0], /x\.com/i);
  assert.deepEqual(resA.repairedPlatforms?.sort(), ['x', 'youtube']);
  assert.deepEqual(resA.apiExpiredPlatforms, ['instagram']);
  assert.match(resA.message, /crealoop auth instagram --api/);
  assert.equal(resA.ok, false);

  const nextHealthA = JSON.parse(fs.readFileSync(healthPathA, 'utf8')) as HealthState;
  assert.equal(nextHealthA.status, 'auth_expired');
  assert.deepEqual(nextHealthA.affected_platforms, ['instagram']);

  // Case B: health.status === 'circuit_breaker_tripped' + expired YouTube refresh_token must NOT reset status to 'ok'
  const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-repair-b-'));
  const initB = await runInit({
    workspace: wsB,
    lanes: { 'yt-en': { platform: 'youtube' } },
    nonInteractive: true
  });
  saveCredentials(initB.credentialsPath, {
    youtube: {
      client_id: 'yt-cid',
      client_secret: 'yt-csec',
      access_token: 'ya29.expired',
      refresh_token: '1//valid-refresh',
      expires_at: '2020-01-01T00:00:00Z'
    }
  });
  const healthPathB = path.join(initB.stateDir, 'queue', 'health.json');
  fs.writeFileSync(
    healthPathB,
    JSON.stringify({
      status: 'circuit_breaker_tripped',
      consecutive_parser_failures: 3,
      last_error: 'DOM selector failed',
      affected_platforms: ['youtube'],
      updated_at: '2026-12-03T00:00:00Z'
    })
  );

  const resB = await runAuth({
    workspace: wsB,
    target: 'repair',
    driver: driverA,
    fetchImpl: async () =>
      new Response(JSON.stringify({ access_token: 'ya29.refreshed-b', expires_in: 3600 }), {
        status: 200
      })
  });
  assert.equal(resB.ok, true);
  assert.deepEqual(resB.repairedPlatforms, ['youtube']);
  const nextHealthB = JSON.parse(fs.readFileSync(healthPathB, 'utf8')) as HealthState;
  assert.equal(nextHealthB.status, 'circuit_breaker_tripped');
  assert.equal(nextHealthB.consecutive_parser_failures, 3);
  assert.equal(nextHealthB.last_error, 'DOM selector failed');
});
