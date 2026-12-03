import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateCheck } from '../src/core/state.js';

const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-test',
  '.git',
  '.superpowers',
  'docs'
]);

function scanRepoFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED_DIRS.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? scanRepoFiles(full) : [full];
  });
}

const SYNTHETIC_REDACTION_FIXTURE_ALLOWLIST = new Set([
  'core-security.test.ts',
  'llm-and-review.test.ts'
]);

const SYNTHETIC_FIXTURE_TOKEN_RE =
  /(?:\/home\/(?:alice|tester)\/|\/Users\/bob\/|C:\\Users\\(?:carol|tester)\\|AIzaSyDummyKey[0-9]+)/g;

test('crealoop repo contains zero user home paths or hardcoded live API keys', () => {
  const forbidden: RegExp[] = [
    /\/home\/[a-z0-9._-]+\//i,
    /\/Users\/[a-z0-9._-]+\//,
    /C:\\Users\\[^\\]+\\/i,
    /sk-[A-Za-z0-9]{20,}/,
    /AIza[0-9A-Za-z_-]{20,}/
  ];

  const customPattern = process.env.CREALOOP_FORBIDDEN_REGEX?.trim();
  const customRegex = customPattern ? new RegExp(customPattern, 'i') : null;

  for (const file of scanRepoFiles(process.cwd())) {
    const base = path.basename(file);
    if (base === 'compat-and-hygiene.test.ts') continue;
    const rawContent = fs.readFileSync(file, 'utf8');
    if (customRegex) {
      assert.doesNotMatch(
        rawContent,
        customRegex,
        `Forbidden CREALOOP_FORBIDDEN_REGEX match found in ${file}`
      );
    }
    const content = SYNTHETIC_REDACTION_FIXTURE_ALLOWLIST.has(base)
      ? rawContent.replace(SYNTHETIC_FIXTURE_TOKEN_RE, '[SYNTHETIC_TEST_FIXTURE]')
      : rawContent;
    for (const pat of forbidden) {
      assert.doesNotMatch(content, pat, `Forbidden pattern ${pat} found in ${file}`);
    }
  }
});

test('OSS release documentation, license, prepare build script, and CI workflow exist', () => {
  for (const rel of ['LICENSE', 'README.md', 'CONTRIBUTING.md', '.github/workflows/ci.yml']) {
    assert.equal(
      fs.existsSync(path.join(process.cwd(), rel)),
      true,
      `Expected OSS release file to exist: ${rel}`
    );
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.prepare, 'npm run build');
});

test('stateCheck accepts legacy SNS state schema layout (synthetic fixture + optional local dir)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-legacy-'));
  try {
    for (const rel of ['ledger/x-jp', 'playbook/x-jp', 'queue', 'calibration', 'proposals']) {
      fs.mkdirSync(path.join(tmp, rel), { recursive: true });
    }
    fs.writeFileSync(path.join(tmp, 'ledger/x-jp/posts.jsonl'), '');
    fs.writeFileSync(
      path.join(tmp, 'ledger/x-jp/predictions.jsonl'),
      JSON.stringify({
        id: 'legacy-pred-1',
        post_id: null,
        made_at: '2025-01-01T00:00:00Z',
        kpi: 'likes',
        p10: 5,
        p50: 15,
        p90: 40
      }) + '\n'
    );
    fs.writeFileSync(path.join(tmp, 'playbook/x-jp/rules.yaml'), 'rules: []\n');
    fs.writeFileSync(path.join(tmp, 'playbook/x-jp/anti-patterns.yaml'), 'anti_patterns: []\n');
    fs.writeFileSync(path.join(tmp, 'queue/pending-review.jsonl'), '');
    fs.writeFileSync(
      path.join(tmp, 'queue/health.json'),
      JSON.stringify({
        status: 'ok',
        consecutive_parser_failures: 0,
        updated_at: '2026-12-03T00:00:00Z'
      })
    );
    fs.writeFileSync(
      path.join(tmp, 'calibration/predictions.csv'),
      'date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir\n'
    );

    const syntheticCheck = stateCheck(tmp, ['x-jp']);
    assert.equal(syntheticCheck.ok, true, syntheticCheck.errors.join('; '));
    assert.ok(
      syntheticCheck.warnings.some((w) => /legacy-pred-1/i.test(w) && /status/i.test(w)),
      `Expected warning for legacy prediction without status, got: ${syntheticCheck.warnings.join('; ')}`
    );

    // Invalid quantiles on a legacy prediction without status must still be rejected
    fs.writeFileSync(
      path.join(tmp, 'ledger/x-jp/predictions.jsonl'),
      JSON.stringify({
        id: 'legacy-bad-q',
        made_at: '2025-01-01T00:00:00Z',
        kpi: 'likes',
        p10: 50,
        p50: 15,
        p90: 40
      }) + '\n'
    );
    const badQuantileCheck = stateCheck(tmp, ['x-jp']);
    assert.equal(badQuantileCheck.ok, false);
    assert.ok(
      badQuantileCheck.errors.some((e) => /p10|quantile/i.test(e)),
      `Expected quantile error for legacy prediction, got: ${badQuantileCheck.errors.join('; ')}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const legacyDir = process.env.CREALOOP_LEGACY_STATE_DIR;
  if (legacyDir && fs.existsSync(legacyDir)) {
    const discoveredLanes = fs
      .readdirSync(path.join(legacyDir, 'ledger'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    assert.ok(discoveredLanes.length > 0, 'Expected at least one lane directory in legacy ledger');
    const localCheck = stateCheck(legacyDir, discoveredLanes);
    assert.equal(localCheck.ok, true, localCheck.errors.join('; '));
  }
});
