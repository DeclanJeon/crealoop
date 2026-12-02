import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLocale, t } from '../src/i18n/index.js';

test('detectLocale prefers explicit override, then LANG/LC_ALL, defaulting to en', () => {
  assert.equal(detectLocale({ LANG: 'ko_KR.UTF-8' }, 'en'), 'en');
  assert.equal(detectLocale({ LC_ALL: 'ko_KR.UTF-8' }), 'ko');
  assert.equal(detectLocale({ LANG: 'en_US.UTF-8' }), 'en');
  assert.equal(detectLocale({}), 'en');
});

test('t interpolates placeholders and translates en/ko keys identically', () => {
  assert.equal(t('en', 'doctor.ok', { count: 3 }), 'All 3 checks passed.');
  assert.equal(t('ko', 'doctor.ok', { count: 3 }), '3개 점검을 모두 통과했습니다.');
});
