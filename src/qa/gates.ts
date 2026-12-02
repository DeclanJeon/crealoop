import { tokenizeText } from '../core/matching.js';
import type { AntiPatternEntry, PlatformId, QaResult } from '../types.js';

const VIDEO_CAROUSEL_PLATFORMS = new Set<PlatformId>(['youtube', 'instagram', 'tiktok']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function hasSharedToken(a: Set<string>, b: Set<string>): boolean {
  for (const token of a) {
    if (b.has(token)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate pre-publish demand hypothesis, p10 <= p50 <= p90 bounds, and kill condition.
 * Missing or invalid fields FAIL in regular mode and WARN in quick mode.
 */
export function runGDemand(
  input: {
    hypothesis?: string;
    p10?: number;
    p50?: number;
    p90?: number;
    kill_condition?: string;
  },
  mode: 'regular' | 'quick'
): QaResult {
  const reasons: string[] = [];

  if (!isNonEmptyString(input.hypothesis)) {
    reasons.push('Missing hypothesis');
  }

  const p10Valid = isFiniteNumber(input.p10);
  const p50Valid = isFiniteNumber(input.p50);
  const p90Valid = isFiniteNumber(input.p90);

  if (!p10Valid) {
    reasons.push('Missing or non-finite p10');
  }
  if (!p50Valid) {
    reasons.push('Missing or non-finite p50');
  }
  if (!p90Valid) {
    reasons.push('Missing or non-finite p90');
  }

  if (p10Valid && p50Valid && p90Valid) {
    if (!(input.p10! <= input.p50! && input.p50! <= input.p90!)) {
      reasons.push('Expected numeric p10 <= p50 <= p90');
    }
  }

  if (!isNonEmptyString(input.kill_condition)) {
    reasons.push('Missing kill_condition');
  }

  if (reasons.length === 0) {
    return { gate: 'G-DEMAND', status: 'PASS', reasons: [] };
  }

  return {
    gate: 'G-DEMAND',
    status: mode === 'quick' ? 'WARN' : 'FAIL',
    reasons
  };
}

/**
 * Evaluate draft text against locked anti-patterns only.
 * Invalid regex patterns emit WARN and do not halt evaluation of remaining rules.
 */
export function runGAnti(text: string, antiPatterns: AntiPatternEntry[]): QaResult {
  const lockedEntries = antiPatterns.filter((entry) => entry.status === 'locked');
  const normalizedText = text.normalize('NFKC').toLowerCase();
  const matchedIds = new Set<string>();
  const failReasons: string[] = [];
  const warnReasons: string[] = [];

  for (const entry of lockedEntries) {
    if (Array.isArray(entry.keywords)) {
      for (const keyword of entry.keywords) {
        const normalizedKeyword =
          typeof keyword === 'string' ? keyword.normalize('NFKC').toLowerCase().trim() : '';
        if (normalizedKeyword.length > 0 && normalizedText.includes(normalizedKeyword)) {
          matchedIds.add(entry.id);
          failReasons.push(
            `Matched locked anti-pattern "${entry.id}" keyword "${keyword}": ${entry.statement}`
          );
          break;
        }
      }
    }

    if (isNonEmptyString(entry.pattern)) {
      try {
        const regex = new RegExp(entry.pattern, 'i');
        if (regex.test(text)) {
          matchedIds.add(entry.id);
          failReasons.push(`Matched locked anti-pattern "${entry.id}" pattern: ${entry.statement}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnReasons.push(`Invalid regex in anti-pattern "${entry.id}": ${message}`);
      }
    }
  }

  const reasons = [...failReasons, ...warnReasons];

  if (matchedIds.size > 0) {
    return {
      gate: 'G-ANTI',
      status: 'FAIL',
      reasons,
      matchedIds: Array.from(matchedIds)
    };
  }

  if (warnReasons.length > 0) {
    return {
      gate: 'G-ANTI',
      status: 'WARN',
      reasons: warnReasons
    };
  }

  return { gate: 'G-ANTI', status: 'PASS', reasons: [] };
}

/**
 * Enforce video/carousel hook completeness and opening-3s alignment against title/thumbnail text.
 */
export function runGHook(
  input: {
    platform: PlatformId;
    hook_text: string;
    title?: string;
    thumbnail_text?: string;
    opening_3s?: string;
  },
  mode: 'regular' | 'quick'
): QaResult {
  if (!VIDEO_CAROUSEL_PLATFORMS.has(input.platform)) {
    return { gate: 'G-HOOK', status: 'PASS', reasons: [] };
  }

  const hasHookText = isNonEmptyString(input.hook_text);
  const hasTitle = isNonEmptyString(input.title);
  const hasThumbnailText = isNonEmptyString(input.thumbnail_text);
  const hasOpening3s = isNonEmptyString(input.opening_3s);

  if (!hasHookText && !hasTitle && !hasOpening3s) {
    return {
      gate: 'G-HOOK',
      status: mode === 'quick' ? 'WARN' : 'FAIL',
      reasons: ['Missing hook_text and title/opening_3s for video/carousel platform']
    };
  }

  const reasons: string[] = [];

  if (!hasOpening3s) {
    reasons.push('Missing opening_3s for video/carousel platform');
  } else if (hasTitle || hasThumbnailText) {
    const openingTokens = tokenizeText(input.opening_3s!);
    const referenceTokens = tokenizeText(
      [input.title ?? '', input.thumbnail_text ?? ''].join(' ')
    );
    if (!hasSharedToken(openingTokens, referenceTokens)) {
      reasons.push('opening_3s shares 0 normalized tokens with title or thumbnail_text');
    }
  }

  if (reasons.length > 0) {
    return {
      gate: 'G-HOOK',
      status: 'WARN',
      reasons
    };
  }

  return { gate: 'G-HOOK', status: 'PASS', reasons: [] };
}
