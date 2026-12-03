import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ProviderRegistry } from '../src/providers/registry.js';
import { ManualCsvProvider } from '../src/providers/manual-csv.js';
import { runInit, type InitPrompter } from '../src/commands/init.js';
import { runDraft } from '../src/commands/draft.js';
import { runCollect } from '../src/commands/collect.js';
import { runMemory } from '../src/commands/memory.js';
import { runDoctor } from '../src/commands/doctor.js';
import { runDemo } from '../src/commands/demo.js';
import { runInteractiveMenu, runCli, type InteractivePrompter } from '../src/cli.js';
import { initStateDir, readJsonl, stateCheck, writeYamlFile } from '../src/core/state.js';
import { saveConfig, loadConfig } from '../src/core/config.js';
import { loadCredentials, saveCredentials } from '../src/core/credentials.js';
import { resolveCrealoopPaths } from '../src/core/paths.js';
import { registerProvider } from '../src/providers/registry.js';
import { xProvider } from '../src/providers/x.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import type {
  BrowserDriverKind,
  HealthState,
  PendingReviewItem,
  PredictionRecord,
  ProviderAdapter
} from '../src/types.js';

const origTmpDir = process.env.TMPDIR;
const origTemp = process.env.TEMP;
const origTmp = process.env.TMP;
const suiteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-t7-cli-'));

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

test('ProviderRegistry and ManualCsvProvider register, parse CSV with units, and handle manualInput', async () => {
  const reg = new ProviderRegistry();
  const manual = new ManualCsvProvider();
  reg.registerProvider(manual);
  assert.equal(reg.getProvider('custom'), manual);
  assert.equal(reg.listProviders().length, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-csv-'));
  const csvPath = path.join(dir, 'sample.csv');
  fs.writeFileSync(
    csvPath,
    'id,url,posted_at,format,hook_text,impressions,likes,replies,reposts\np1,https://x.com/u/1,2026-12-03T00:00:00Z,text,"Local AI, fast & private",1.5K,25,3,1\n'
  );
  const res = await manual.collectOwnPosts({
    lane: 'x-en',
    laneConfig: { platform: 'x', kpi: 'likes' },
    credentials: {},
    csvPath
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.posts.length, 1);
  assert.equal(res.posts[0].snapshot.impressions, 1500);
  assert.equal(res.posts[0].hook_text, 'Local AI, fast & private');
});

test('runDemo completes 10s sample loop in isolated temp dir without auth', async () => {
  const res = await runDemo({ locale: 'en' });
  assert.equal(res.ok, true);
  assert.equal(res.gAntiBlocked, true);
  assert.equal(res.missDetected, true);
  assert.equal(res.outlierDetected, true);
  assert.ok(res.durationMs < 2000);
  assert.ok(fs.existsSync(res.dashboardPath));
});

test('runDraft + runCollect --csv and --manual execute Stage 0 -> Stage 1 end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-e2e-'));
  const stateDir = path.join(dir, 'state');
  initStateDir(stateDir, ['x-en']);

  // Seed locked anti-pattern and verify runDraft G-ANTI blocking
  writeYamlFile(path.join(stateDir, 'playbook/x-en/anti-patterns.yaml'), {
    anti_patterns: [
      {
        id: 'ap-block',
        statement: 'No clickbait phrasing',
        status: 'locked',
        count: 3,
        last_validated: '2026-12-03',
        keywords: ['guaranteed viral']
      }
    ]
  });

  const blockedDraft = await runDraft({
    stateDir,
    lane: 'x-en',
    platform: 'x',
    mode: 'regular',
    hook_text: 'This guaranteed viral trick works',
    hypothesis: 'h',
    p10: 10,
    p50: 20,
    p90: 40,
    kill_condition: 'impressions < 300'
  });
  assert.equal(blockedDraft.ok, false);
  assert.equal(blockedDraft.blockedBy, 'G-ANTI');

  const draftRes = await runDraft({
    stateDir,
    lane: 'x-en',
    platform: 'x',
    mode: 'regular',
    hook_text: 'Why local-first AI wins',
    hypothesis: 'Builders share local tools',
    p10: 10,
    p50: 25,
    p90: 60,
    kill_condition: 'impressions < 300'
  });
  assert.equal(draftRes.ok, true);

  const csvPath = path.join(dir, 'posts.csv');
  fs.writeFileSync(
    csvPath,
    'id,url,posted_at,format,hook_text,impressions,likes,replies,reposts\np1,https://x.com/u/1,2026-12-03T00:00:00Z,text,Why local-first AI wins,500,5,1,0\n'
  );
  const colRes = await runCollect({ stateDir, lane: 'x-en', csvPath, dryRun: false });
  assert.equal(colRes.appended, 1);
  assert.equal(colRes.enqueued, 1);
  assert.equal(colRes.calibrationRows, 1);

  const calCsv = fs.readFileSync(path.join(stateDir, 'calibration/predictions.csv'), 'utf8');
  const calLines = calCsv.trim().split('\n');
  assert.equal(calLines.length, 2);
  assert.match(calLines[1], /,x-en,likes,10,25,60,5,false,below$/);

  // Re-running same CSV snapshot is idempotent
  const colResRepeat = await runCollect({ stateDir, lane: 'x-en', csvPath, dryRun: false });
  assert.equal(colResRepeat.appended, 0);

  // Manual collect mode works
  const manualRes = await runCollect({
    stateDir,
    lane: 'x-en',
    manualInput: [
      {
        id: 'p2',
        url: 'https://x.com/u/2',
        posted_at: '2026-12-03T01:00:00Z',
        format: 'text',
        hook_text: 'Manual post sample',
        snapshot: {
          at: '2026-12-03T07:00:00Z',
          window_bucket: '6h',
          impressions: 600,
          likes: 50,
          replies: 5,
          reposts: 4,
          kpi: { name: 'likes', value: 50 }
        }
      }
    ]
  });
  assert.equal(manualRes.appended, 1);

  // Pause file skips collect cleanly
  const pauseFile = path.join(dir, 'paused');
  fs.writeFileSync(pauseFile, '1');
  const pausedRes = await runCollect({ stateDir, lane: 'x-en', csvPath, pauseFilePath: pauseFile });
  assert.equal(pausedRes.paused, true);
  assert.equal(pausedRes.appended, 0);

  // Expire unbound draft older than 48h while collecting
  const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-stale-collect-'));
  const staleStateDir = path.join(staleDir, 'state');
  initStateDir(staleStateDir, ['x-en']);
  await runDraft({
    stateDir: staleStateDir,
    lane: 'x-en',
    platform: 'x',
    mode: 'regular',
    hook_text: 'Unpublished draft',
    hypothesis: 'h',
    p10: 5,
    p50: 10,
    p90: 20,
    kill_condition: 'impressions < 300'
  });
  const futureIso = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
  const staleCollect = await runCollect({
    stateDir: staleStateDir,
    lane: 'x-en',
    manualInput: [],
    nowIso: futureIso
  });
  assert.equal(staleCollect.expired, 1);
  assert.equal(
    readJsonl<PredictionRecord>(path.join(staleStateDir, 'ledger/x-en/predictions.jsonl'))[0].status,
    'expired'
  );
  assert.equal(stateCheck(staleStateDir, ['x-en']).ok, true);

  // Predictions remain valid under stateCheck
  const preds = readJsonl<PredictionRecord>(path.join(stateDir, 'ledger/x-en/predictions.jsonl'));
  assert.equal(preds[0].post_id, 'p1');
  assert.equal(stateCheck(stateDir, ['x-en']).ok, true);
});

test('runInit updates .gitignore, enforces 0600 credentials, and validates --import-state', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-ws-'));
  fs.mkdirSync(path.join(ws, '.git'));

  const initRes = await runInit({
    workspace: ws,
    lang: 'ko',
    nonInteractive: true
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.locale, 'ko');
  assert.equal(initRes.gitignore.updated, true);
  assert.match(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), /credentials\.json/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(initRes.credentialsPath).mode & 0o777, 0o600);
  }

  // runMemory sync & show
  const memSync = await runMemory({
    action: 'sync',
    stateDir: initRes.stateDir,
    memoryRoot: initRes.memoryRoot,
    lanes: initRes.lanes,
    locale: 'ko'
  });
  assert.equal(memSync.ok, true);
  const memShow = await runMemory({
    action: 'show',
    stateDir: initRes.stateDir,
    memoryRoot: initRes.memoryRoot,
    lanes: initRes.lanes,
    locale: 'ko'
  });
  assert.equal(memShow.ok, true);
  assert.match(memShow.content ?? '', /콘텐츠 학습 대시보드/);

  // runDoctor --json passes cleanly
  const docRes = await runDoctor({
    configPath: initRes.configPath,
    credentialsPath: initRes.credentialsPath,
    stateDir: initRes.stateDir,
    lanes: initRes.lanes,
    json: true
  });
  assert.equal(docRes.ok, true);
  assert.ok(docRes.json);
  const parsedDoc = JSON.parse(docRes.json);
  assert.equal(parsedDoc.ok, true);

  // Valid --import-state succeeds
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-legacy-ok-'));
  initStateDir(legacyDir, ['x-en']);
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-ws2-'));
  const impRes = await runInit({
    workspace: ws2,
    importStatePath: legacyDir,
    nonInteractive: true
  });
  assert.equal(impRes.ok, true);
  assert.equal(impRes.imported, true);

  // Corrupt --import-state rejects cleanly
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-legacy-bad-'));
  initStateDir(corruptDir, ['x-en']);
  fs.writeFileSync(path.join(corruptDir, 'ledger/x-en/posts.jsonl'), '{corrupt\n');
  const ws3 = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-ws3-'));
  await assert.rejects(
    () => runInit({ workspace: ws3, importStatePath: corruptDir, nonInteractive: true }),
    /state/i
  );
});

test('CLI entrypoint executes non-watch commands and exits cleanly with code 0', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cli-exec-'));
  const cliJs = path.resolve(process.cwd(), 'dist-test/src/cli.js');
  const initOut = execFileSync(process.execPath, [cliJs, 'init', '--workspace', ws, '--lang', 'en', '--non-interactive'], {
    encoding: 'utf8'
  });
  assert.match(initOut, /initialized/i);

  const doctorOut = execFileSync(process.execPath, [cliJs, 'doctor', '--workspace', ws, '--json'], {
    encoding: 'utf8'
  });
  const docJson = JSON.parse(doctorOut);
  assert.equal(docJson.ok, true);

  const demoOut = execFileSync(process.execPath, [cliJs, 'demo', '--lang', 'en'], {
    encoding: 'utf8'
  });
  assert.match(demoOut, /Demo completed/i);

  // Verify --profile override and review --export-prompt followed by --lane without arg collision
  execFileSync(process.execPath, [cliJs, 'init', '--workspace', ws, '--profile', 'work', '--lang', 'en', '--non-interactive'], {
    encoding: 'utf8'
  });
  const docWorkOut = execFileSync(process.execPath, [cliJs, 'doctor', '--workspace', ws, '--profile', 'work', '--json'], {
    encoding: 'utf8'
  });
  assert.equal(JSON.parse(docWorkOut).ok, true);

  const draftCliOut = execFileSync(
    process.execPath,
    [
      cliJs, 'draft', '--workspace', ws, '--profile', 'work', '--lane', 'x-en',
      '--hook', 'CLI test post', '--hypothesis', 'h', '--p10', '20', '--p50', '40', '--p90', '80',
      '--kill', 'impressions < 300'
    ],
    { encoding: 'utf8' }
  );
  assert.match(draftCliOut, /registered/i);

  const collectCliOut = execFileSync(
    process.execPath,
    [
      cliJs, 'collect', '--workspace', ws, '--profile', 'work', '--lane', 'x-en',
      '--manual', JSON.stringify([{
        id: 'cli-p1',
        hook_text: 'CLI test post',
        snapshot: { impressions: 500, likes: 5, replies: 0, reposts: 0 }
      }])
    ],
    { encoding: 'utf8' }
  );
  assert.match(collectCliOut, /Collected 1 new snapshots/i);

  const exportCliOut = execFileSync(
    process.execPath,
    [cliJs, 'review', '--workspace', ws, '--profile', 'work', '--export-prompt', '--lane', 'x-en'],
    { encoding: 'utf8' }
  );
  assert.match(exportCliOut, /review-prompt\.txt/);
});

test('runDraft quick mode normalizes quantiles, runCollect scores order-independently without stale overwrite, and interactive cancel exits cleanly', async () => {
  // 1) Quick mode normalizes out-of-order/partial quantiles so stateCheck stays valid
  const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-quick-draft-'));
  const qStateDir = path.join(qDir, 'state');
  initStateDir(qStateDir, ['x-en']);
  const quickRes = await runDraft({
    stateDir: qStateDir,
    lane: 'x-en',
    platform: 'x',
    mode: 'quick',
    hook_text: 'Quick thought',
    p10: 50,
    p50: 10,
    p90: 40
  });
  assert.equal(quickRes.ok, true);
  assert.ok(quickRes.prediction);
  assert.ok(quickRes.prediction.p10 <= quickRes.prediction.p50);
  assert.ok(quickRes.prediction.p50 <= quickRes.prediction.p90);
  assert.equal(stateCheck(qStateDir, ['x-en']).ok, true);

  // 2) Batch order-independent scoring & no overwrite of matchedPred.result on duplicate collect
  const makeSnap = (id: string, likes: number, bucket = '6h', at = '2026-12-03T06:00:00Z') => ({
    id,
    url: `https://x.com/u/${id}`,
    posted_at: '2026-12-03T00:00:00Z',
    format: 'text',
    hook_text: `Post ${id}`,
    snapshot: {
      at,
      window_bucket: bucket,
      impressions: 500,
      likes,
      replies: 0,
      reposts: 0,
      kpi: { name: 'likes', value: likes }
    }
  });

  const dirForward = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-order-fwd-'));
  const stateFwd = path.join(dirForward, 'state');
  initStateDir(stateFwd, ['x-en']);
  await runCollect({
    stateDir: stateFwd,
    lane: 'x-en',
    manualInput: [makeSnap('a', 30), makeSnap('b', 30), makeSnap('c', 30), makeSnap('d', 100)],
    nowIso: '2026-12-03T08:00:00Z'
  });

  const dirReverse = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-order-rev-'));
  const stateRev = path.join(dirReverse, 'state');
  initStateDir(stateRev, ['x-en']);
  await runCollect({
    stateDir: stateRev,
    lane: 'x-en',
    manualInput: [makeSnap('d', 100), makeSnap('c', 30), makeSnap('b', 30), makeSnap('a', 30)],
    nowIso: '2026-12-03T08:00:00Z'
  });

  const qFwd = readJsonl<PendingReviewItem>(path.join(stateFwd, 'queue/pending-review.jsonl')).map((q) => `${q.post_id}:${q.reason}`).sort();
  const qRev = readJsonl<PendingReviewItem>(path.join(stateRev, 'queue/pending-review.jsonl')).map((q) => `${q.post_id}:${q.reason}`).sort();
  assert.deepEqual(qFwd, qRev);
  assert.deepEqual(qFwd, ['d:win_outlier']);

  // Multi-window out-of-order [24h, 6h] stores latest snapshot result and does not overwrite on repeat collect
  const resDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-result-latest-'));
  const resState = path.join(resDir, 'state');
  initStateDir(resState, ['x-en']);
  await runDraft({
    stateDir: resState,
    lane: 'x-en',
    platform: 'x',
    mode: 'regular',
    hook_text: 'Post multi',
    hypothesis: 'h',
    p10: 10,
    p50: 25,
    p90: 60,
    kill_condition: 'impressions < 300'
  });
  await runCollect({
    stateDir: resState,
    lane: 'x-en',
    manualInput: [
      makeSnap('multi', 42, '24h', '2026-12-04T00:00:00Z'),
      makeSnap('multi', 4, '6h', '2026-12-03T06:00:00Z')
    ],
    nowIso: '2026-12-04T01:00:00Z'
  });
  const firstPred = readJsonl<PredictionRecord>(path.join(resState, 'ledger/x-en/predictions.jsonl'))[0];
  assert.equal(firstPred.result?.actual, 42);
  assert.equal(firstPred.result?.recorded_at, '2026-12-04T01:00:00Z');

  await runCollect({
    stateDir: resState,
    lane: 'x-en',
    manualInput: [makeSnap('multi', 4, '6h', '2026-12-03T06:00:00Z')],
    nowIso: '2026-12-05T01:00:00Z'
  });
  const secondPred = readJsonl<PredictionRecord>(path.join(resState, 'ledger/x-en/predictions.jsonl'))[0];
  assert.equal(secondPred.result?.recorded_at, '2026-12-04T01:00:00Z');

  // 3) Interactive draft menu cancel at p10/p50/p90 returns 0 cleanly without TypeError
  const wsCancel = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cancel-'));
  await runInit({ workspace: wsCancel, nonInteractive: true });
  const CANCEL = Symbol('cancel');
  let step = 0;
  const code = await runInteractiveMenu({
    workspace: wsCancel,
    prompter: {
      intro: () => {},
      note: () => {},
      outro: () => {},
      select: (async () => 'draft') as InteractivePrompter['select'],
      text: async () => {
        step++;
        if (step <= 2) return 'text value';
        return CANCEL as unknown as string; // Cancel at p10 prompt
      },
      isCancel: (v): v is symbol => v === CANCEL
    }
  });
  assert.equal(code, 0);
});

test('runCollect does not flag YouTube post with impressions=0 and views>=300 as undersampled miss', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-yt-minsample-'));
  try {
    const stateDir = path.join(dir, 'state');
    initStateDir(stateDir, ['yt-en']);
    await runDraft({
      stateDir,
      lane: 'yt-en',
      platform: 'youtube',
      mode: 'regular',
      hook_text: 'How local models beat cloud cost',
      hypothesis: 'Developers care about cost benchmarks',
      kpi: 'views',
      p10: 200,
      p50: 500,
      p90: 1000,
      kill_condition: 'views < 100',
      title: 'How local models beat cloud cost',
      opening_3s: 'We tested 4 local models',
      duration_sec: 45
    });

    const ytRes = await runCollect({
      stateDir,
      lane: 'yt-en',
      laneConfig: { platform: 'youtube', kpi: 'views', min_sample: 1000 },
      manualInput: [
        {
          id: 'yt-vid-1',
          platform: 'youtube',
          url: 'https://youtube.com/shorts/yt-vid-1',
          posted_at: '2026-12-03T00:00:00Z',
          format: 'shorts',
          hook_text: 'How local models beat cloud cost',
          snapshot: {
            at: '2026-12-03T12:00:00Z',
            window_bucket: '24h',
            impressions: 0,
            views: 500,
            likes: 35,
            replies: 4,
            reposts: 1,
            kpi: { name: 'views', value: 500 }
          }
        }
      ]
    });

    assert.equal(ytRes.ok, true);
    assert.equal(ytRes.appended, 1);
    assert.equal(ytRes.enqueued, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI collect and interactive collect wire BrowserDriver into runCollect and dispose it in finally', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cli-driver-'));
  const paths = resolveCrealoopPaths({ workspace: ws });
  const receivedDrivers: unknown[] = [];
  const driverCalls: Array<{ kind?: BrowserDriverKind; profileDir?: string; autoLaunch?: boolean }> = [];
  let closedCount = 0;

  const fakeDriver: BrowserDriver = {
    kind: 'cdp',
    withTempPage: async (_url, fn) => fn({} as any),
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true,
    close: async () => {
      closedCount++;
    }
  };

  const spyXProvider: ProviderAdapter = {
    id: xProvider.id,
    tier: xProvider.tier,
    authModes: xProvider.authModes,
    defaultWindowHours: xProvider.defaultWindowHours,
    defaultMinSample: xProvider.defaultMinSample,
    verifyAuth: (ctx) => xProvider.verifyAuth(ctx),
    fetchOutliers: (ctx) => xProvider.fetchOutliers(ctx),
    collectOwnPosts: async (ctx) => {
      receivedDrivers.push(ctx.driver);
      return { status: 'ok', posts: [] };
    }
  };

  registerProvider(spyXProvider);
  try {
    await runInit({
      workspace: ws,
      lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
      browserDriver: 'cdp',
      nonInteractive: true
    });

    // 1) CLI collect subcommand passes BrowserDriver and closes it
    const cliCode = await runCli(['collect', '--workspace', ws, '--lane', 'x-en'], {
      createBrowserDriverImpl: async (kind, opts) => {
        driverCalls.push({ kind, profileDir: opts?.profileDir, autoLaunch: opts?.autoLaunch });
        return fakeDriver;
      }
    });
    assert.equal(cliCode, 0);
    assert.equal(receivedDrivers.length, 1);
    assert.equal(receivedDrivers[0], fakeDriver);
    assert.equal(closedCount, 1);
    assert.equal(driverCalls[0].kind, 'cdp');
    assert.equal(driverCalls[0].profileDir, paths.browserProfileDir);
    assert.equal(driverCalls[0].autoLaunch, true);

    // 2) Interactive menu collect passes BrowserDriver when CSV is blank and closes it
    const interactiveCode = await runInteractiveMenu({
      workspace: ws,
      prompter: {
        intro: () => {},
        note: () => {},
        outro: () => {},
        select: (async () => 'collect') as InteractivePrompter['select'],
        text: async () => '',
        isCancel: (_v): _v is symbol => false
      },
      createBrowserDriverImpl: async (kind, opts) => {
        driverCalls.push({ kind, profileDir: opts?.profileDir, autoLaunch: opts?.autoLaunch });
        return fakeDriver;
      }
    });
    assert.equal(interactiveCode, 0);
    assert.equal(receivedDrivers.length, 2);
    assert.equal(receivedDrivers[1], fakeDriver);
    assert.equal(closedCount, 2);

    // 3) Manual/API-only collect skips BrowserDriver and still succeeds even if createBrowserDriver throws
    const throwingFactory = async () => {
      throw new Error('No Chrome/Chromium executable found');
    };
    const manualCode = await runCli(
      ['collect', '--workspace', ws, '--lane', 'x-en', '--manual', JSON.stringify([])],
      { createBrowserDriverImpl: throwingFactory }
    );
    assert.equal(manualCode, 0);

    saveCredentials(paths.credentialsPath, { x: { bearer_token: 'api-token-ok' } });
    const apiCode = await runCli(['collect', '--workspace', ws, '--lane', 'x-en'], {
      createBrowserDriverImpl: throwingFactory
    });
    assert.equal(apiCode, 0);
    assert.equal(receivedDrivers.length, 3);
    assert.equal(receivedDrivers[2], undefined);

    // 4) Non-API browser lane falls back cleanly to cdp_offline without crashing if driver creation throws
    saveCredentials(paths.credentialsPath, {});
    const cfg = loadConfig(paths.configPath);
    cfg.profiles[cfg.active_profile].browser_driver = 'playwright';
    saveConfig(paths.configPath, cfg);
    registerProvider(xProvider);
    const offlineCode = await runCli(['collect', '--workspace', ws, '--lane', 'x-en'], {
      createBrowserDriverImpl: throwingFactory
    });
    assert.equal(offlineCode, 1);
    const health = JSON.parse(
      fs.readFileSync(path.join(paths.stateDir, 'queue/health.json'), 'utf8')
    ) as HealthState;
    assert.equal(health.status, 'cdp_offline');
  } finally {
    registerProvider(xProvider);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('init CLI supports --platforms and --decision flags and interactive wizard configures multi-platform + Jev + CDP auth check', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-flags-'));
  try {
    const cliJs = path.resolve(process.cwd(), 'dist-test/src/cli.js');
    const out = execFileSync(
      process.execPath,
      [
        cliJs,
        'init',
        '--workspace',
        ws,
        '--lang',
        'en',
        '--platforms',
        'youtube,x,threads',
        '--decision',
        'pi',
        '--non-interactive'
      ],
      { encoding: 'utf8' }
    );
    assert.match(out, /initialized/i);

    const paths = resolveCrealoopPaths({ workspace: ws });
    const cfg = loadConfig(paths.configPath);
    const prof = cfg.profiles[cfg.active_profile];
    assert.deepEqual(Object.keys(prof.lanes).sort(), ['threads-en', 'x-en', 'yt-en']);
    assert.equal(prof.lanes['yt-en'].platform, 'youtube');
    assert.equal(prof.lanes['x-en'].platform, 'x');
    assert.equal(prof.lanes['threads-en'].platform, 'threads');
    assert.deepEqual(prof.decision, { mode: 'pi', model: '~typesafe/jev-latest' });
    assert.equal(stateCheck(paths.stateDir, ['yt-en', 'x-en', 'threads-en']).ok, true);

    // Non-interactive openrouter & none decision flags
    const wsOr = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-or-'));
    const wsNone = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-none-'));
    try {
      assert.equal(
        await runCli([
          'init',
          '--workspace',
          wsOr,
          '--lang',
          'en',
          '--platforms',
          'instagram,tiktok',
          '--decision',
          'openrouter',
          '--non-interactive'
        ]),
        0
      );
      const orCfg = loadConfig(resolveCrealoopPaths({ workspace: wsOr }).configPath);
      assert.equal(orCfg.profiles.default.decision?.mode, 'openrouter');
      assert.ok(orCfg.profiles.default.lanes['ig-en']);
      assert.ok(orCfg.profiles.default.lanes['tt-en']);

      assert.equal(
        await runCli([
          'init',
          '--workspace',
          wsNone,
          '--lang',
          'ko',
          '--platforms',
          'youtube',
          '--decision',
          'none',
          '--non-interactive'
        ]),
        0
      );
      const noneCfg = loadConfig(resolveCrealoopPaths({ workspace: wsNone }).configPath);
      assert.deepEqual(noneCfg.profiles.default.decision, { mode: 'none' });
      assert.ok(noneCfg.profiles.default.lanes['yt-ko']);

      await assert.rejects(
        () =>
          runCli([
            'init',
            '--workspace',
            wsNone,
            '--platforms',
            'unknown-plat',
            '--non-interactive'
          ]),
        /Unsupported platform/i
      );
      await assert.rejects(
        () =>
          runCli([
            'init',
            '--workspace',
            wsNone,
            '--decision',
            'bogus-mode',
            '--non-interactive'
          ]),
        /Invalid decision mode/i
      );
    } finally {
      fs.rmSync(wsOr, { recursive: true, force: true });
      fs.rmSync(wsNone, { recursive: true, force: true });
    }

    // Interactive one-stop wizard: multiselect platforms + auto-detected pi decision + CDP port scan + optional auth check
    const wsWiz = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-wiz-'));
    try {
      const notes: string[] = [];
      const authTargets: string[] = [];
      let decisionInitial: unknown;
      let multiselectCalled = false;

      const prompter: InitPrompter = {
        intro: () => {},
        note: (msg) => {
          if (msg) notes.push(msg);
        },
        outro: () => {},
        select: (async (opts: { message: string; initialValue?: unknown }) => {
          if (/language|언어/i.test(opts.message)) return 'en';
          if (/llm/i.test(opts.message)) return 'none';
          if (/jev|semantic|decision/i.test(opts.message)) {
            decisionInitial = opts.initialValue;
            return 'pi';
          }
          return 'none';
        }) as InitPrompter['select'],
        multiselect: (async () => {
          multiselectCalled = true;
          return ['youtube', 'threads'];
        }) as InitPrompter['multiselect'],
        text: (async (opts: { initialValue?: string }) => opts.initialValue ?? '') as InitPrompter['text'],
        password: (async () => '') as InitPrompter['password'],
        confirm: (async () => true) as InitPrompter['confirm'],
        isCancel: (_v): _v is symbol => false
      };

      const wizRes = await runInit({
        workspace: wsWiz,
        prompter,
        piKeyResolver: () => 'sk-or-pi-ready',
        scanCdpPortsFn: async () => [9223],
        runAuthFn: async (authOpts) => {
          const target = authOpts?.target ?? '';
          authTargets.push(target);
          return {
            ok: true,
            mode: 'browser',
            target,
            locale: 'en',
            message: `Authentication verified for ${target}.`
          };
        }
      });

      assert.equal(wizRes.ok, true);
      assert.equal(multiselectCalled, true);
      assert.equal(decisionInitial, 'pi');
      assert.deepEqual(wizRes.lanes.sort(), ['threads-en', 'yt-en']);
      assert.deepEqual(wizRes.detectedCdpPorts, [9223]);
      assert.ok(notes.some((n) => n.includes('9223')));
      assert.deepEqual(authTargets.sort(), ['threads', 'youtube']);
      assert.equal(wizRes.authChecks?.length, 2);
      assert.ok(notes.some((n) => /✓\s*youtube:/i.test(n)));
      assert.ok(notes.some((n) => /✓\s*threads:/i.test(n)));
    } finally {
      fs.rmSync(wsWiz, { recursive: true, force: true });
    }

    // Pressing Enter on empty @clack/prompts text/password (undefined) must not save "undefined",
    // and CLI init must print both pass (✓) and warn (⚠) authChecks outcomes to stdout.
    const wsEmptyPrompt = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-empty-'));
    try {
      const emptyNotes: string[] = [];
      const emptyPrompter: InitPrompter = {
        intro: () => {},
        note: (msg) => {
          if (msg) emptyNotes.push(msg);
        },
        outro: () => {},
        select: (async (opts: { message: string }) => {
          if (/language|언어/i.test(opts.message)) return 'en';
          if (/llm/i.test(opts.message)) return 'none';
          if (/jev|semantic|decision/i.test(opts.message)) return 'openrouter';
          return 'none';
        }) as InitPrompter['select'],
        multiselect: (async () => ['youtube', 'x']) as InitPrompter['multiselect'],
        text: (async () => undefined as unknown as string) as InitPrompter['text'],
        password: (async () => undefined as unknown as string) as InitPrompter['password'],
        confirm: (async () => true) as InitPrompter['confirm'],
        isCancel: (_v): _v is symbol => false
      };

      const emptyRes = await runInit({
        workspace: wsEmptyPrompt,
        prompter: emptyPrompter,
        piKeyResolver: () => '',
        scanCdpPortsFn: async () => [9223],
        runAuthFn: async (authOpts) => {
          const target = authOpts?.target ?? '';
          if (target === 'youtube') {
            return {
              ok: true,
              mode: 'browser',
              target,
              locale: 'en',
              message: 'authenticated'
            };
          }
          return {
            ok: false,
            mode: 'browser',
            target,
            locale: 'en',
            message: 'auth failed/timed out'
          };
        }
      });

      const emptyPaths = resolveCrealoopPaths({ workspace: wsEmptyPrompt });
      const emptyCfg = loadConfig(emptyPaths.configPath);
      const emptyCreds = loadCredentials(emptyPaths.credentialsPath);
      assert.equal(emptyRes.memoryRoot, path.join(wsEmptyPrompt, 'memory'));
      assert.equal(emptyCfg.profiles.default.memory_root, path.join(wsEmptyPrompt, 'memory'));
      assert.doesNotMatch(emptyCfg.profiles.default.memory_root, /undefined$/);
      assert.equal(emptyCreds.decision?.openrouter_api_key, undefined);
      assert.ok(emptyNotes.some((n) => n.includes('✓ youtube: authenticated')));
      assert.ok(emptyNotes.some((n) => n.includes('⚠ x: auth failed/timed out')));

      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await runCli(['init', '--workspace', wsEmptyPrompt], {
          runInitImpl: async () => emptyRes
        });
        assert.equal(code, 0);
      } finally {
        process.stdout.write = origWrite;
      }
      const stdoutText = chunks.join('');
      assert.match(stdoutText, /✓ youtube: authenticated/);
      assert.match(stdoutText, /⚠ x: auth failed\/timed out/);
    } finally {
      fs.rmSync(wsEmptyPrompt, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('runDoctor reports cdp and scheduler diagnostics cleanly without false failures', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-doc-cdp-'));
  try {
    await runInit({
      workspace: ws,
      platforms: ['x'],
      nonInteractive: true
    });

    // 1) Browser lane + open CDP port + installed scheduler -> both pass
    const passDoc = await runDoctor({
      workspace: ws,
      scanCdpPortsFn: async () => [9222, 9223],
      schedulerStatusFn: (driver) => ({
        ok: true,
        driver,
        installed: true,
        detail: 'All units enabled'
      })
    });
    assert.equal(passDoc.ok, true);
    const cdpPass = passDoc.checks.find((c) => c.name === 'cdp');
    const schedPass = passDoc.checks.find((c) => c.name === 'scheduler');
    assert.equal(cdpPass?.status, 'pass');
    assert.match(cdpPass?.detail ?? '', /9222.*9223/);
    assert.equal(schedPass?.status, 'pass');

    // 2) Browser lane + no CDP port + uninstalled scheduler -> warn only, doctor.ok stays true
    const warnDoc = await runDoctor({
      workspace: ws,
      scanCdpPortsFn: async () => [],
      schedulerStatusFn: (driver) => ({
        ok: true,
        driver,
        installed: false,
        detail: 'Not installed'
      })
    });
    assert.equal(warnDoc.ok, true);
    assert.equal(warnDoc.checks.find((c) => c.name === 'cdp')?.status, 'warn');
    assert.equal(warnDoc.checks.find((c) => c.name === 'scheduler')?.status, 'warn');

    // 3) API-configured or manual-only lane -> cdp passes even with no open CDP port
    const paths = resolveCrealoopPaths({ workspace: ws });
    saveCredentials(paths.credentialsPath, { x: { bearer_token: 'x-api-token' } });
    const apiDoc = await runDoctor({
      workspace: ws,
      scanCdpPortsFn: async () => [],
      schedulerStatusFn: (driver) => ({
        ok: true,
        driver,
        installed: false,
        detail: 'Not installed'
      })
    });
    assert.equal(apiDoc.ok, true);
    assert.equal(apiDoc.checks.find((c) => c.name === 'cdp')?.status, 'pass');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('draft CLI output prints concise Stage 0 memory preload summary', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-draft-preload-'));
  try {
    await runInit({ workspace: ws, lang: 'en', nonInteractive: true });
    const paths = resolveCrealoopPaths({ workspace: ws });
    const cfg = loadConfig(paths.configPath);
    const memoryRoot = cfg.profiles[cfg.active_profile].memory_root;

    writeYamlFile(path.join(paths.stateDir, 'playbook/x-en/rules.yaml'), {
      rules: [
        {
          id: 'rule-1',
          statement: 'Lead with concrete latency deltas',
          mechanism: 'Specific benchmarks trigger saves',
          lane: 'x-en',
          status: 'verified',
          evidence_grade: 'E2',
          last_validated: '2026-12-03'
        }
      ]
    });
    writeYamlFile(path.join(paths.stateDir, 'playbook/x-en/anti-patterns.yaml'), {
      anti_patterns: [
        {
          id: 'ap-1',
          statement: 'Avoid vague hype claims',
          status: 'locked',
          count: 3,
          last_validated: '2026-12-03',
          keywords: ['100x overnight']
        }
      ]
    });
    const lessonsDir = path.join(memoryRoot, '03_Resources', 'lessons');
    fs.mkdirSync(lessonsDir, { recursive: true });
    fs.writeFileSync(path.join(lessonsDir, '2026-12-03-benchmarks.md'), '# Lesson\n', 'utf8');

    const cliJs = path.resolve(process.cwd(), 'dist-test/src/cli.js');
    const draftOut = execFileSync(
      process.execPath,
      [
        cliJs,
        'draft',
        '--workspace',
        ws,
        '--lane',
        'x-en',
        '--hook',
        'Measured 42ms cold start improvement',
        '--hypothesis',
        'Concrete numbers drive builder engagement',
        '--p10',
        '15',
        '--p50',
        '35',
        '--p90',
        '80',
        '--kill',
        'impressions < 300'
      ],
      { encoding: 'utf8' }
    );
    assert.match(draftOut, /rules=1/i);
    assert.match(draftOut, /locked anti-patterns=1/i);
    assert.match(draftOut, /recent predictions=0/i);
    assert.match(draftOut, /lessons=1/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('withCollectBrowserDriver and runDoctor honor profile.cdp_port pinning', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cdp-pin-'));
  try {
    await runInit({
      workspace: ws,
      lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
      browserDriver: 'cdp',
      nonInteractive: true
    });
    const paths = resolveCrealoopPaths({ workspace: ws });
    const cfg = loadConfig(paths.configPath);
    cfg.profiles.default.cdp_port = 9223;
    saveConfig(paths.configPath, cfg);

    let capturedCdpPort: number | undefined;
    const fakeDriver: BrowserDriver = {
      kind: 'cdp',
      withTempPage: async (_url, fn) => fn({} as any),
      onJsonResponse: () => () => {},
      waitForLoggedIn: async () => true,
      close: async () => {}
    };
    const code = await runCli(['collect', '--workspace', ws, '--lane', 'x-en'], {
      createBrowserDriverImpl: async (_kind, opts) => {
        capturedCdpPort = opts?.cdpPort;
        return fakeDriver;
      },
      runCollectImpl: async () => ({
        ok: true,
        paused: false,
        status: 'ok',
        appended: 0,
        expired: 0,
        enqueued: 0,
        calibrationRows: 0,
        posts: []
      })
    });
    assert.equal(code, 0);
    assert.equal(capturedCdpPort, 9223);

    const docRes = await runDoctor({
      workspace: ws,
      scanCdpPortsFn: async () => [9223],
      schedulerStatusFn: () => ({ ok: true, driver: 'systemd', installed: false, detail: 'none' })
    });
    const cdpCheck = docRes.checks.find((c) => c.name === 'cdp');
    assert.equal(cdpCheck?.status, 'pass');
    assert.match(cdpCheck?.detail ?? '', /Pinned CDP port 9223/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
