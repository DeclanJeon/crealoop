import type { Locale } from '../types.js';
import { en, type I18nKey } from './en.js';
import { ko } from './ko.js';

export type { I18nKey } from './en.js';
export { en } from './en.js';
export { ko } from './ko.js';

const dictionaries: Record<Locale, Record<I18nKey, string>> = { en, ko };

function normalizeLocaleTag(raw?: string): Locale | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith('ko')) return 'ko';
  if (lower.startsWith('en')) return 'en';
  return null;
}

/**
 * Detect CLI locale from an explicit override first, then LC_ALL / LC_MESSAGES / LANG,
 * defaulting to `'en'`.
 */
export function detectLocale(
  env: NodeJS.ProcessEnv = process.env,
  override?: string
): Locale {
  const fromOverride = normalizeLocaleTag(override);
  if (fromOverride) return fromOverride;

  const candidates = [env.LC_ALL, env.LC_MESSAGES, env.LANG];
  for (const candidate of candidates) {
    const detected = normalizeLocaleTag(candidate);
    if (detected) return detected;
  }

  return 'en';
}

/**
 * Translate a message key for the given locale and interpolate `{var}` placeholders.
 */
export function t(
  locale: Locale,
  key: I18nKey,
  vars?: Record<string, string | number>
): string {
  const dict = dictionaries[locale] ?? dictionaries.en;
  const template = dict[key] ?? dictionaries.en[key];
  if (!vars) return template;

  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      return String(vars[name]);
    }
    return match;
  });
}
