import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initStateDir,
  readJsonl,
  appendJsonl,
  writeJsonl,
  readYamlFile,
  writeYamlFile,
  appendPostIdempotent,
  stateCheck
} from '../src/core/state.js';
import { withStateRollback } from '../src/core/rollback.js';
import { acquireStateLock } from '../src/core/lock.js';
import type { NormalizedPostSnapshot, PredictionRecord } from '../src/types.js';

function makePrediction(overrides: Partial<PredictionRecord> = {}): PredictionRecord {
  return {
    id: 'pred-1',
    post_id: null,
    status: 'active',
    made_at: new Date().toISOString(),
    hook_text: 'Hook text',
    kpi: 'likes',
    p10: 5,
    p50: 15,
    p90: 40,
    confidence: 'medium',
    kill_condition: 'impressions < 100',
    observe_at: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
    ...overrides
  };
}

test('initStateDir creates required structure and preserves existing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-init-'));
  initStateDir(dir, ['x-en', 'yt-en']);

  assert.equal(fs.existsSync(path.join(dir, 'ledger/x-en/posts.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'ledger/x-en/predictions.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'ledger/yt-en/posts.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'queue/pending-review.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'queue/health.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'playbook/x-en/rules.yaml')), true);
  assert.equal(fs.existsSync(path.join(dir, 'playbook/x-en/anti-patterns.yaml')), true);
  assert.equal(fs.existsSync(path.join(dir, 'calibration/predictions.csv')), true);
  assert.equal(fs.existsSync(path.join(dir, 'proposals')), true);

  assert.equal(stateCheck(dir, ['x-en', 'yt-en']).ok, true);

  // Re-running initStateDir must not clobber existing data
  appendJsonl(path.join(dir, 'ledger/x-en/posts.jsonl'), { id: 'keep-me' });
  initStateDir(dir, ['x-en']);
  assert.equal(readJsonl<{ id: string }>(path.join(dir, 'ledger/x-en/posts.jsonl')).length, 1);
});

test('appendPostIdempotent dedupes by (lane, id, window_bucket)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-state-'));
  initStateDir(dir, ['x-en']);
  const post: NormalizedPostSnapshot = {
    id: 'p1',
    lane: 'x-en',
    platform: 'x',
    url: 'https://x.com/u/status/1',
    posted_at: '2026-12-03T00:00:00Z',
    format: 'text',
    hook_text: 'hello',
    snapshot: {
      at: '2026-12-03T06:00:00Z',
      window_bucket: '6h',
      impressions: 400,
      likes: 12,
      replies: 2,
      reposts: 1,
      kpi: { name: 'likes', value: 12 }
    }
  };
  assert.equal(appendPostIdempotent(dir, 'x-en', post), true);
  assert.equal(appendPostIdempotent(dir, 'x-en', post), false);

  const laterWindow: NormalizedPostSnapshot = {
    ...post,
    snapshot: { ...post.snapshot, at: '2026-12-04T00:00:00Z', window_bucket: '24h' }
  };
  assert.equal(appendPostIdempotent(dir, 'x-en', laterWindow), true);
  assert.equal(readJsonl(path.join(dir, 'ledger/x-en/posts.jsonl')).length, 2);
});

test('YAML and JSONL helpers handle missing files, roundtrips, and trailing newlines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-io-'));
  const yamlPath = path.join(dir, 'nested/rules.yaml');
  assert.deepEqual(readYamlFile(yamlPath, { rules: [] }), { rules: [] });
  writeYamlFile(yamlPath, { rules: [{ id: 'r1' }] });
  assert.deepEqual(readYamlFile(yamlPath, { rules: [] }), { rules: [{ id: 'r1' }] });

  const jsonlPath = path.join(dir, 'nested/items.jsonl');
  assert.deepEqual(readJsonl(jsonlPath), []);
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, '{"a":1}', 'utf8');
  appendJsonl(jsonlPath, { a: 2 });
  assert.deepEqual(readJsonl<{ a: number }>(jsonlPath), [{ a: 1 }, { a: 2 }]);
  writeJsonl(jsonlPath, [{ a: 3 }]);
  assert.deepEqual(readJsonl<{ a: number }>(jsonlPath), [{ a: 3 }]);
});

test('stateCheck reports structured FAIL on corrupt JSONL/YAML without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-corrupt-'));
  initStateDir(dir, ['x-en']);
  fs.writeFileSync(path.join(dir, 'ledger/x-en/posts.jsonl'), '{bad json\n');
  fs.writeFileSync(path.join(dir, 'playbook/x-en/rules.yaml'), 'rules: [unclosed\n');
  const res = stateCheck(dir, ['x-en']);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length >= 2);
});

test('stateCheck validates p10 <= p50 <= p90, CSV header, and orphan active predictions (>48h)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-pred-check-'));
  initStateDir(dir, ['x-en']);
  const now = Date.parse('2026-12-03T12:00:00Z');
  const olderThan48h = '2026-12-01T00:00:00Z';
  const within48h = '2026-12-03T00:00:00Z';

  // Expired and canceled >48h unlinked predictions must be ignored; bound >48h must be allowed; <48h active must be allowed
  writeJsonl(path.join(dir, 'ledger/x-en/predictions.jsonl'), [
    makePrediction({ id: 'exp-1', post_id: null, status: 'expired', made_at: olderThan48h }),
    makePrediction({ id: 'can-1', post_id: null, status: 'canceled', made_at: olderThan48h }),
    makePrediction({ id: 'bound-1', post_id: 'p1', status: 'active', made_at: olderThan48h }),
    makePrediction({ id: 'fresh-1', post_id: null, status: 'active', made_at: within48h })
  ]);
  assert.equal(stateCheck(dir, ['x-en'], now).ok, true);

  // Orphan active (>48h, post_id: null) + invalid quantile ordering + bad CSV header
  writeJsonl(path.join(dir, 'ledger/x-en/predictions.jsonl'), [
    makePrediction({ id: 'orphan-1', post_id: null, status: 'active', made_at: olderThan48h }),
    makePrediction({ id: 'bad-q', post_id: 'p2', status: 'active', made_at: within48h, p10: 50, p50: 20, p90: 40 })
  ]);
  fs.writeFileSync(path.join(dir, 'calibration/predictions.csv'), 'wrong,header\n');

  const bad = stateCheck(dir, ['x-en'], now);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /orphan/i.test(e)));
  assert.ok(bad.errors.some((e) => /p10|quantile/i.test(e)));
  assert.ok(bad.errors.some((e) => /predictions\.csv/i.test(e)));
});

test('withStateRollback restores prior state on thrown error and cleans up backup dir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-rb-'));
  initStateDir(dir, ['x-en']);
  const beforeBackups = new Set(
    fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('crealoop-backup-'))
  );

  await assert.rejects(
    () =>
      withStateRollback(dir, async () => {
        fs.writeFileSync(path.join(dir, 'calibration/predictions.csv'), 'corrupt');
        fs.writeFileSync(path.join(dir, 'extra-file.txt'), 'should be removed');
        throw new Error('boom');
      }),
    /boom/
  );

  const csv = fs.readFileSync(path.join(dir, 'calibration/predictions.csv'), 'utf8');
  assert.match(csv, /^date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir/);
  assert.equal(fs.existsSync(path.join(dir, 'extra-file.txt')), false);

  const afterBackups = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('crealoop-backup-'));
  for (const name of afterBackups) {
    assert.equal(beforeBackups.has(name), true, `Leaked temp backup directory: ${name}`);
  }
});

test('withStateRollback restores state on failed stateCheck and preserves outer state lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-rb-check-'));
  initStateDir(dir, ['x-en']);
  const release = acquireStateLock(dir, 500);

  try {
    await assert.rejects(
      () =>
        withStateRollback(
          dir,
          async () => {
            fs.writeFileSync(path.join(dir, 'playbook/x-en/rules.yaml'), 'rules: [unclosed\n');
          },
          { lanes: ['x-en'] }
        ),
      /validation failed/i
    );
    assert.equal(stateCheck(dir, ['x-en']).ok, true);
    assert.equal(fs.existsSync(path.join(dir, '.state.lock')), true);
  } finally {
    release();
  }
  assert.equal(fs.existsSync(path.join(dir, '.state.lock')), false);
});

test('withStateRollback preserves original stateDir if snapshot backup fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-rb-snapfail-'));
  initStateDir(dir, ['x-en']);
  const markerPath = path.join(dir, 'calibration/predictions.csv');
  const beforeCsv = fs.readFileSync(markerPath, 'utf8');

  let fnCalled = false;
  t.mock.method(fs, 'cpSync', () => {
    throw new Error('disk full during snapshot');
  });

  await assert.rejects(
    () =>
      withStateRollback(dir, async () => {
        fnCalled = true;
      }),
    /disk full during snapshot/
  );

  assert.equal(fnCalled, false);
  assert.equal(fs.existsSync(markerPath), true);
  assert.equal(fs.readFileSync(markerPath, 'utf8'), beforeCsv);
  assert.equal(stateCheck(dir, ['x-en']).ok, true);
});
