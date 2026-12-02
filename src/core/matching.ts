import type { NormalizedPostSnapshot, PredictionRecord } from '../types.js';

const UNIT_MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
  천: 1_000,
  千: 1_000,
  만: 10_000,
  万: 10_000,
  억: 100_000_000,
  億: 100_000_000
};

const DRAFT_EXPIRY_MS = 48 * 60 * 60 * 1000;
const PREFIX_LENGTH = 20;
const JACCARD_THRESHOLD = 0.6;

/**
 * Parse human-formatted social metric strings (supporting K, M, B, 천, 만/万, 억)
 * or raw numbers into a finite numeric value.
 */
export function parseMetricNumber(raw: string | number): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : 0;
  }
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned || /^[-—–]+$/.test(cleaned)) {
    return 0;
  }
  const match = cleaned.match(
    /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(K|M|B|천|千|만|万|억|億)?(?=$|[^A-Za-z])/i
  );
  if (!match) {
    return 0;
  }
  const base = Number(match[1]);
  if (!Number.isFinite(base)) {
    return 0;
  }
  const unit = match[2]?.toLowerCase();
  const multiplier = unit ? (UNIT_MULTIPLIERS[unit] ?? 1) : 1;
  return multiplier === 1 ? base : Number((base * multiplier).toPrecision(12));
}

function normalizeHookText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tokenize text using NFKC normalization, lowercase word splitting, and CJK bigrams. */
export function tokenizeText(text: string): Set<string> {
  const normalized = normalizeHookText(text);
  const tokens = new Set<string>();
  if (!normalized) {
    return tokens;
  }
  for (const part of normalized.split(' ')) {
    if (!part) continue;
    if (/^[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\u4E00-\u9FFF]{3,}$/.test(part)) {
      for (let i = 0; i < part.length - 1; i++) {
        tokens.add(part.slice(i, i + 2));
      }
    } else {
      tokens.add(part);
    }
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection++;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function matchTexts(
  postText: string,
  candidateTexts: string[]
): { tier: 2 | 3; score: number } | null {
  const normPost = normalizeHookText(postText);
  if (!normPost) {
    return null;
  }
  const postPrefix = normPost.slice(0, PREFIX_LENGTH);
  for (const candidate of candidateTexts) {
    const normCand = normalizeHookText(candidate);
    if (!normCand) continue;
    if (postPrefix === normCand.slice(0, PREFIX_LENGTH)) {
      return { tier: 2, score: 1 };
    }
  }

  const postTokens = tokenizeText(postText);
  let bestJaccard = 0;
  for (const candidate of candidateTexts) {
    const score = jaccardSimilarity(postTokens, tokenizeText(candidate));
    if (score > bestJaccard) {
      bestJaccard = score;
    }
  }
  if (bestJaccard >= JACCARD_THRESHOLD) {
    return { tier: 3, score: bestJaccard };
  }
  return null;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function extractUrlId(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const vParam = parsed.searchParams.get('v');
    if (vParam) return vParam;
    const segments = parsed.pathname.split('/').filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : null;
  } catch {
    return null;
  }
}

function isUnboundPrediction(pred: PredictionRecord): boolean {
  return pred.post_id === null || pred.post_id === undefined || pred.post_id === '';
}

function candidateTextsForPrediction(pred: PredictionRecord): string[] {
  return [pred.hook_text, pred.title].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
}

/**
 * Resolve the content lane for a post by matching active drafts first (to avoid
 * misclassifying mixed-script posts), then falling back to character script detection.
 */
export function detectLaneForPost(
  text: string,
  activeDrafts: PredictionRecord[],
  configuredLanes: string[],
  defaultLane: string
): { lane: string; inferred: boolean } {
  const eligibleDrafts = activeDrafts.filter(
    (draft) =>
      draft.status === 'active' &&
      typeof draft.lane === 'string' &&
      draft.lane.length > 0 &&
      (configuredLanes.length === 0 || configuredLanes.includes(draft.lane))
  );

  let bestTier3: { lane: string; score: number } | null = null;
  for (const draft of eligibleDrafts) {
    const match = matchTexts(text, candidateTextsForPrediction(draft));
    if (!match) continue;
    if (match.tier === 2) {
      return { lane: draft.lane!, inferred: false };
    }
    if (!bestTier3 || match.score > bestTier3.score) {
      bestTier3 = { lane: draft.lane!, score: match.score };
    }
  }
  if (bestTier3) {
    return { lane: bestTier3.lane, inferred: false };
  }

  const hangulCount = (text.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g) ?? []).length;
  const kanaCount = (text.match(/[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF]/g) ?? []).length;
  const hanCount = (text.match(/[\u4E00-\u9FFF]/g) ?? []).length;
  const latinCount = (text.match(/[A-Za-z]/g) ?? []).length;

  let tags: string[] = [];
  if (kanaCount > 0 && kanaCount >= hangulCount) {
    tags = ['jp', 'ja'];
  } else if (hangulCount > 0 && hangulCount >= kanaCount) {
    tags = ['ko', 'kr'];
  } else if (hanCount > 0) {
    tags = ['zh', 'cn', 'jp', 'ja'];
  } else if (latinCount > 0) {
    tags = ['en'];
  }

  for (const tag of tags) {
    const matchedLane = configuredLanes.find((lane) =>
      lane
        .toLowerCase()
        .split(/[-_]/)
        .includes(tag)
    );
    if (matchedLane) {
      return { lane: matchedLane, inferred: true };
    }
  }

  return { lane: defaultLane, inferred: true };
}

/**
 * Match a collected post against active predictions using 3 tiers:
 * 1) URL or post ID match, 2) normalized 20-char prefix, 3) token Jaccard >= 0.6.
 */
export function matchDraftPrediction(
  post: NormalizedPostSnapshot,
  predictions: PredictionRecord[]
): PredictionRecord | null {
  const eligible = predictions.filter(
    (pred) =>
      pred.status === 'active' &&
      (!pred.lane || !post.lane || pred.lane === post.lane)
  );

  const normPostUrl = post.url ? normalizeUrl(post.url) : '';
  const postUrlId = post.url ? extractUrlId(post.url) : null;

  // Tier 1: Exact ID or URL match
  for (const pred of eligible) {
    if (pred.post_id) {
      if (pred.post_id === post.id) {
        return pred;
      }
      if (normPostUrl && normalizeUrl(pred.post_id) === normPostUrl) {
        return pred;
      }
      if (postUrlId && pred.post_id === postUrlId) {
        return pred;
      }
    }
    if (pred.draft_id && pred.draft_id === post.id) {
      return pred;
    }
  }

  // Tiers 2 & 3 only bind to unbound active draft predictions
  const unbound = eligible.filter(isUnboundPrediction);

  // Tier 2: Normalized 20-char prefix
  for (const pred of unbound) {
    const match = matchTexts(post.hook_text, candidateTextsForPrediction(pred));
    if (match?.tier === 2) {
      return pred;
    }
  }

  // Tier 3: Token Jaccard >= 0.6 (pick highest similarity)
  let bestMatch: { pred: PredictionRecord; score: number } | null = null;
  for (const pred of unbound) {
    const match = matchTexts(post.hook_text, candidateTextsForPrediction(pred));
    if (match?.tier === 3 && (!bestMatch || match.score > bestMatch.score)) {
      bestMatch = { pred, score: match.score };
    }
  }

  return bestMatch ? bestMatch.pred : null;
}

/**
 * Mark unbound active predictions older than 48 hours as `expired` and return the count updated.
 */
export function expireStalePredictions(
  predictions: PredictionRecord[],
  nowIso: string
): number {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) {
    throw new Error(`Invalid ISO timestamp: ${nowIso}`);
  }
  let expiredCount = 0;
  for (const pred of predictions) {
    if (pred.status !== 'active' || !isUnboundPrediction(pred)) {
      continue;
    }
    const madeAtMs = Date.parse(pred.made_at);
    if (!Number.isNaN(madeAtMs) && nowMs - madeAtMs > DRAFT_EXPIRY_MS) {
      pred.status = 'expired';
      expiredCount++;
    }
  }
  return expiredCount;
}
