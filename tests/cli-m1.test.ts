import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ProviderRegistry } from '../src/providers/registry.js';
import { ManualCsvProvider } from '../src/providers/manual-csv.js';
import { runInit } from '../src/commands/init.js';
import { runDraft } from '../src/commands/draft.js';
import { runCollect } from '../src/commands/collect.js';
import { runMemory } from '../src/commands/memory.js';
import { runDoctor } from '../src/commands/doctor.js';
import { runDemo } from '../src/commands/demo.js';
import { runInteractiveMenu, type InteractivePrompter } from '../src/cli.js';
import { initStateDir, readJsonl, stateCheck, writeYamlFile } from '../src/core/state.js';
import type { PendingReviewItem, PredictionRecord } from '../src/types.js';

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
