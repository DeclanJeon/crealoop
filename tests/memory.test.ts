import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendJsonl, initStateDir, writeYamlFile } from '../src/core/state.js';
import { extractUserNotes, syncMemoryMirror } from '../src/memory/mirror.js';
import { promoteLessons } from '../src/memory/lesson-promoter.js';
import type { AntiPatternEntry, PlaybookRule } from '../src/types.js';

test('syncMemoryMirror preserves ## Notes / ## 메모 and promotes only E2+/locked using last_validated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-mem-'));
  const stateDir = path.join(root, 'state');
  const memRoot = path.join(root, 'memory');
  initStateDir(stateDir, ['yt-en']);
  writeYamlFile(path.join(stateDir, 'playbook/yt-en/rules.yaml'), {
    rules: [
      { id: 'r1', statement: 'E1 rule', mechanism: 'm', lane: 'yt-en', status: 'verified', evidence_grade: 'E1', last_validated: '2026-12-01' },
      { id: 'r2', statement: 'E2 verified rule', mechanism: 'm', lane: 'yt-en', status: 'verified', evidence_grade: 'E2', last_validated: '2026-12-02' }
    ]
  });
  writeYamlFile(path.join(stateDir, 'playbook/yt-en/anti-patterns.yaml'), {
    anti_patterns: [
      { id: 'a1', statement: 'Candidate anti', status: 'candidate', count: 4, last_validated: '2026-12-02' },
      { id: 'a2', statement: 'Locked anti', status: 'locked', count: 3, last_validated: '2026-12-03' }
    ]
  });
  const dashPath = path.join(memRoot, '02_Areas/01_SNS-Growth/00_Dashboard.md');
  fs.mkdirSync(path.dirname(dashPath), { recursive: true });
  fs.writeFileSync(dashPath, '# Old\n\n## 메모\nKeep my personal note!\n');
  fs.appendFileSync(path.join(stateDir, 'calibration/predictions.csv'), '2026-12-02,yt-en,views,100,200,400,250,true,in\n');
  const hookOut = path.join(root, 'hook-ran.txt');

  const res = syncMemoryMirror({
    memoryRoot: memRoot,
    stateDir,
    lanes: ['yt-en'],
    locale: 'en',
    postSyncCmd: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(hookOut)}, 'ok')`]
  });
  assert.equal(res.lessonsPromoted, 2);
  assert.match(fs.readFileSync(dashPath, 'utf8'), /Keep my personal note!/);
  assert.match(fs.readFileSync(dashPath, 'utf8'), /100%/);
  assert.ok(fs.existsSync(hookOut));
  assert.ok(fs.readdirSync(path.join(memRoot, '02_Areas/01_SNS-Growth/02_Weekly')).some((f) => f.endsWith('-yt-en.md')));
  const lessons = fs.readdirSync(path.join(memRoot, '03_Resources/lessons'));
  assert.equal(lessons.length, 2);
  assert.ok(lessons.some((f) => f.startsWith('2026-12-02-')));
  assert.ok(lessons.some((f) => f.startsWith('2026-12-03-')));
});

test('extractUserNotes extracts ## Notes or ## 메모 verbatim until next H2 heading or EOF', () => {
  assert.equal(extractUserNotes('# Dashboard\n\n## System Health\n- ok\n'), null);

  const mdWithNextH2 = [
    '# Title',
    '',
    '## Notes',
    'Line 1',
    '### Subheading inside notes',
    '- bullet item',
    '',
    '## Other Section',
    'Should not be included'
  ].join('\n');
  assert.equal(
    extractUserNotes(mdWithNextH2),
    '## Notes\nLine 1\n### Subheading inside notes\n- bullet item'
  );

  const mdKoreanEof = '# 제목\r\n\r\n## 메모\r\n첫 줄\r\n둘째 줄\r\n';
  assert.equal(extractUserNotes(mdKoreanEof), '## 메모\n첫 줄\n둘째 줄');

  assert.equal(extractUserNotes('# Title\n\n## Notes Extra\nIgnored\n'), null);
});

test('promoteLessons filters strictly to verified E2/E3 rules and locked anti-patterns without daily duplicates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-promote-'));
  const rules: PlaybookRule[] = [
    { id: 'r-cand', statement: 'Candidate E3', mechanism: 'm', lane: 'x-en', status: 'candidate', evidence_grade: 'E3', last_validated: '2026-12-01' },
    { id: 'r-ret', statement: 'Retired E2', mechanism: 'm', lane: 'x-en', status: 'retired', evidence_grade: 'E2', last_validated: '2026-12-01' },
    { id: 'r-e1', statement: 'Verified E1', mechanism: 'm', lane: 'x-en', status: 'verified', evidence_grade: 'E1', last_validated: '2026-12-01' },
    { id: 'r-e2', statement: 'Short opening hook', mechanism: 'increases retention', lane: 'x-en', status: 'verified', evidence_grade: 'E2', last_validated: '2026-12-02' },
    { id: 'r-e3', statement: 'Cross-context contrast', mechanism: 'works across lanes', lane: 'x-en', status: 'verified', evidence_grade: 'E3', last_validated: '2026-12-03' }
  ];
  const antiPatterns: AntiPatternEntry[] = [
    { id: 'a-cand', statement: 'Candidate anti', status: 'candidate', count: 5, last_validated: '2026-12-01' },
    { id: 'a-lock', statement: 'Vague clickbait title', status: 'locked', count: 3, last_validated: '2026-12-04' }
  ];

  const firstCount = promoteLessons(root, rules, antiPatterns);
  assert.equal(firstCount, 3);

  const lessonsDir = path.join(root, '03_Resources/lessons');
  const filesFirst = fs.readdirSync(lessonsDir).sort();
  assert.equal(filesFirst.length, 3);
  assert.ok(filesFirst.some((f) => f.startsWith('2026-12-02-')));
  assert.ok(filesFirst.some((f) => f.startsWith('2026-12-03-')));
  assert.ok(filesFirst.some((f) => f.startsWith('2026-12-04-')));

  // Re-running on a different day must overwrite the same last_validated-slug files, not create duplicates.
  const secondCount = promoteLessons(root, rules, antiPatterns);
  assert.equal(secondCount, 3);
  assert.deepEqual(fs.readdirSync(lessonsDir).sort(), filesFirst);
});

test('syncMemoryMirror preserves notes in playbook and weekly files, computes partial calibration hit-rate, and localizes ko', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-mem-ko-'));
  const stateDir = path.join(root, 'state');
  const memRoot = path.join(root, 'memory');
  initStateDir(stateDir, ['x-ko']);

  fs.writeFileSync(
    path.join(stateDir, 'queue/health.json'),
    JSON.stringify({ status: 'parser_error', consecutive_parser_failures: 1, last_error: 'DOM changed', updated_at: '2026-12-03T00:00:00Z' })
  );
  appendJsonl(path.join(stateDir, 'queue/pending-review.jsonl'), {
    id: 'rev-1',
    lane: 'x-ko',
    post_id: 'p-1',
    reason: 'miss',
    status: 'pending',
    created_at: '2026-12-03T00:00:00Z',
    window_bucket: '6h',
    summary: 'Low impressions'
  });
  fs.appendFileSync(
    path.join(stateDir, 'calibration/predictions.csv'),
    '2026-12-01,x-ko,replies,5,10,20,12,true,in\n2026-12-02,x-ko,replies,5,10,20,2,false,below\n'
  );

  const areaDir = path.join(memRoot, '02_Areas/01_SNS-Growth');
  const playbookPath = path.join(areaDir, '01_Playbook-x-ko.md');
  fs.mkdirSync(areaDir, { recursive: true });
  fs.writeFileSync(playbookPath, '# Old Playbook\n\n## Notes\nPreserve playbook note.\n');

  const res = syncMemoryMirror({ memoryRoot: memRoot, stateDir, lanes: ['x-ko'], locale: 'ko' });
  assert.equal(res.lessonsPromoted, 0);
  assert.ok(res.filesWritten.length >= 3);

  const dash = fs.readFileSync(path.join(areaDir, '00_Dashboard.md'), 'utf8');
  assert.match(dash, /콘텐츠 학습 대시보드/);
  assert.match(dash, /50%/);
  assert.match(dash, /parser_error/);
  assert.match(dash, /rev-1/);
  assert.match(dash, /## 메모/);

  const playbook = fs.readFileSync(playbookPath, 'utf8');
  assert.match(playbook, /레인 플레이북/);
  assert.match(playbook, /Preserve playbook note\./);

  const weeklyDir = path.join(areaDir, '02_Weekly');
  const weeklyFiles = fs.readdirSync(weeklyDir).filter((f) => f.endsWith('-x-ko.md'));
  assert.equal(weeklyFiles.length, 1);
  assert.match(weeklyFiles[0], /^\d{4}-W\d{2}-x-ko\.md$/);

  // Preserve weekly notes across regeneration
  const weeklyPath = path.join(weeklyDir, weeklyFiles[0]);
  fs.writeFileSync(weeklyPath, `${fs.readFileSync(weeklyPath, 'utf8')}\nWeekly personal reflection\n`);
  syncMemoryMirror({ memoryRoot: memRoot, stateDir, lanes: ['x-ko'], locale: 'ko' });
  assert.match(fs.readFileSync(weeklyPath, 'utf8'), /Weekly personal reflection/);
});
