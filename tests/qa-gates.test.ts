import test from 'node:test';
import assert from 'node:assert/strict';
import { runGDemand, runGAnti, runGHook } from '../src/qa/gates.js';
import type { AntiPatternEntry } from '../src/types.js';

test('runGDemand fails missing fields in regular mode and warns in quick mode', () => {
  assert.equal(runGDemand({ hypothesis: 'demand' }, 'regular').status, 'FAIL');
  assert.equal(runGDemand({ hypothesis: 'demand' }, 'quick').status, 'WARN');
  assert.equal(
    runGDemand({ hypothesis: 'h', p10: 10, p50: 20, p90: 30, kill_condition: 'k' }, 'regular').status,
    'PASS'
  );
});

test('runGDemand validates numeric p10 <= p50 <= p90 ordering and non-empty strings', () => {
  const equalBounds = runGDemand(
    { hypothesis: 'steady baseline', p10: 10, p50: 10, p90: 10, kill_condition: 'views < 5' },
    'regular'
  );
  assert.equal(equalBounds.gate, 'G-DEMAND');
  assert.equal(equalBounds.status, 'PASS');
  assert.deepEqual(equalBounds.reasons, []);

  const badOrder = runGDemand(
    { hypothesis: 'h', p10: 50, p50: 20, p90: 30, kill_condition: 'k' },
    'regular'
  );
  assert.equal(badOrder.status, 'FAIL');
  assert.ok(badOrder.reasons.some((r) => r.includes('p10 <= p50 <= p90')));

  const nanField = runGDemand(
    { hypothesis: 'h', p10: Number.NaN, p50: 20, p90: 30, kill_condition: 'k' },
    'regular'
  );
  assert.equal(nanField.status, 'FAIL');

  const blankStrings = runGDemand(
    { hypothesis: '   ', p10: 1, p50: 2, p90: 3, kill_condition: '' },
    'quick'
  );
  assert.equal(blankStrings.status, 'WARN');
  assert.equal(blankStrings.reasons.length, 2);
});

test('runGAnti blocks only status === locked and catches invalid regex safely', () => {
  const entries = [
    {
      id: 'ap1',
      statement: 'candidate',
      status: 'candidate',
      count: 5,
      last_validated: '2026-12-03',
      keywords: ['forbidden']
    },
    {
      id: 'ap2',
      statement: 'bad regex',
      status: 'locked',
      count: 3,
      last_validated: '2026-12-03',
      pattern: '[unclosed('
    },
    {
      id: 'ap3',
      statement: 'locked kw',
      status: 'locked',
      count: 3,
      last_validated: '2026-12-03',
      keywords: ['clickbait']
    }
  ] as AntiPatternEntry[];

  assert.equal(runGAnti('forbidden topic', [entries[0], entries[2]]).status, 'PASS');
  assert.equal(runGAnti('forbidden topic', entries).status, 'WARN');
  const badRes = runGAnti('normal text', [entries[1]]);
  assert.equal(badRes.status, 'WARN');
  assert.ok(badRes.reasons.some((r) => r.includes('ap2')));

  const blockedRes = runGAnti('clickbait title', entries);
  assert.equal(blockedRes.status, 'FAIL');
  assert.deepEqual(blockedRes.matchedIds, ['ap3']);
});

test('runGAnti continues evaluating remaining patterns and keywords after invalid regex', () => {
  const entries: AntiPatternEntry[] = [
    {
      id: 'ap-invalid',
      statement: 'broken pattern',
      status: 'locked',
      count: 3,
      last_validated: '2026-12-03',
      pattern: '(unclosed'
    },
    {
      id: 'ap-regex',
      statement: 'avoid hype claim',
      status: 'locked',
      count: 4,
      last_validated: '2026-12-03',
      pattern: '\\bguaranteed\\s+10x\\b'
    }
  ];

  const res = runGAnti('GUARANTEED 10X growth overnight', entries);
  assert.equal(res.gate, 'G-ANTI');
  assert.equal(res.status, 'FAIL');
  assert.deepEqual(res.matchedIds, ['ap-regex']);
  assert.ok(res.reasons.some((r) => r.includes('ap-invalid')));
  assert.ok(res.reasons.some((r) => r.includes('ap-regex')));
});

test('runGHook enforces video hook completeness and title/opening alignment', () => {
  assert.equal(
    runGHook({ platform: 'youtube', hook_text: '', title: '', opening_3s: '' }, 'regular').status,
    'FAIL'
  );
  assert.equal(
    runGHook({ platform: 'youtube', hook_text: 'AI coding', title: 'AI coding tips' }, 'regular').status,
    'WARN'
  );
  assert.equal(
    runGHook(
      {
        platform: 'youtube',
        hook_text: 'AI coding',
        title: 'AI coding tips',
        opening_3s: 'See these 3 AI coding tips'
      },
      'regular'
    ).status,
    'PASS'
  );
});

test('runGHook handles quick mode, instagram/tiktok, thumbnail alignment, and text platforms', () => {
  const quickEmpty = runGHook(
    { platform: 'tiktok', hook_text: '', title: '', opening_3s: '' },
    'quick'
  );
  assert.equal(quickEmpty.gate, 'G-HOOK');
  assert.equal(quickEmpty.status, 'WARN');

  const misaligned = runGHook(
    {
      platform: 'instagram',
      hook_text: 'Morning routine',
      title: 'Productivity desk setup',
      thumbnail_text: 'Minimal Desk',
      opening_3s: 'Here is my coffee recipe'
    },
    'regular'
  );
  assert.equal(misaligned.status, 'WARN');

  const thumbAligned = runGHook(
    {
      platform: 'instagram',
      hook_text: 'Desk setup guide',
      thumbnail_text: 'Minimal Desk',
      opening_3s: 'Inside my minimal workspace'
    },
    'regular'
  );
  assert.equal(thumbAligned.status, 'PASS');

  const textPlatform = runGHook({ platform: 'x', hook_text: 'Short thread hook' }, 'regular');
  assert.equal(textPlatform.status, 'PASS');
});
