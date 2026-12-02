import { redactText } from '../core/redact.js';
import type {
  AntiPatternUpdatePatch,
  E3Proposal,
  Locale,
  PredictionRecord,
  ReviewOutput,
  RuleUpdatePatch
} from '../types.js';

const REQUIRED_REVIEW_KEYS = [
  'bottleneck',
  'peak_moment',
  'deltas',
  'rule_updates',
  'anti_pattern_updates',
  'ab_drafts',
  'new_predictions',
  'five_line_log'
] as const;

const RULE_ACTIONS = new Set(['add', 'update', 'promote', 'compost']);
const ANTI_ACTIONS = new Set(['add', 'increment', 'lock']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Build a structured diagnosis prompt from a review context bundle and pass the
 * entire output through `redactText()` before returning or dispatching to an LLM.
 */
export function buildReviewPrompt(
  bundle: Record<string, unknown>,
  locale: Locale = 'en'
): string {
  const serializedBundle = JSON.stringify(bundle, null, 2);
  const header =
    locale === 'ko'
      ? [
          '당신은 crealoop 콘텐츠 학습 분석가입니다.',
          '아래의 수집/예측/플레이북/아웃라이어 데이터를 진단하고, 설명 문장 없이 아래 스키마에 맞는 단일 JSON 객체(`ReviewOutput`)만 반환하세요.'
        ]
      : [
          'You are the crealoop content learning analyst.',
          'Diagnose the bundle below and return ONLY a single JSON object matching the `ReviewOutput` schema.'
        ];

  const schemaBlock = [
    '{',
    '  "bottleneck": "Distribution | Stop | Dwell | Amplify",',
    '  "peak_moment": "string",',
    '  "deltas": ["string"],',
    '  "rule_updates": [{ "id": "optional", "action": "add|update|promote|compost", "statement": "string", "mechanism": "string", "evidence_grade": "E0|E1|E2|E3", "status": "candidate|verified|retired" }],',
    '  "anti_pattern_updates": [{ "id": "optional", "action": "add|increment|lock", "statement": "string", "keywords": ["string"], "pattern": "optional regex" }],',
    '  "ab_drafts": ["string"],',
    '  "new_predictions": [{ "hook_text": "string", "kpi": "string", "p10": 0, "p50": 0, "p90": 0, "kill_condition": "string" }],',
    '  "five_line_log": "5-line summary string",',
    '  "e3_proposals": [{ "title": "string", "summary": "string", "diff": "string" }]',
    '}'
  ].join('\n');

  const prompt = [
    ...header,
    '',
    'Required ReviewOutput JSON schema:',
    schemaBlock,
    '',
    'Context Bundle (JSON):',
    serializedBundle
  ].join('\n');

  return redactText(prompt);
}

function extractJsonCandidates(raw: string): string[] {
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(raw)) !== null) {
    const inner = match[1]?.trim();
    if (inner) {
      candidates.push(inner);
    }
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = trimmed.slice(firstBrace, lastBrace + 1);
    if (!candidates.includes(sliced)) {
      candidates.push(sliced);
    }
  }

  return candidates;
}

function assertSafeOptionalLane(item: Record<string, unknown>, context: string): void {
  if (item.lane === undefined) return;
  if (
    typeof item.lane !== 'string' ||
    item.lane.trim().length === 0 ||
    /[/\\\0]|\.\./.test(item.lane)
  ) {
    throw new Error(`Invalid ReviewOutput: ${context}.lane is invalid`);
  }
}

function validateRulePatches(raw: unknown): RuleUpdatePatch[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid ReviewOutput: "rule_updates" must be an array');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`Invalid ReviewOutput: rule_updates[${idx}] must be an object`);
    }
    assertSafeOptionalLane(item, `rule_updates[${idx}]`);
    if (typeof item.action !== 'string' || !RULE_ACTIONS.has(item.action)) {
      throw new Error(`Invalid ReviewOutput: rule_updates[${idx}].action is invalid`);
    }
    if (typeof item.statement !== 'string' || item.statement.trim().length === 0) {
      throw new Error(`Invalid ReviewOutput: rule_updates[${idx}].statement must be a non-empty string`);
    }
    return item as unknown as RuleUpdatePatch;
  });
}

function validateAntiPatternPatches(raw: unknown): AntiPatternUpdatePatch[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid ReviewOutput: "anti_pattern_updates" must be an array');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`Invalid ReviewOutput: anti_pattern_updates[${idx}] must be an object`);
    }
    assertSafeOptionalLane(item, `anti_pattern_updates[${idx}]`);
    if (typeof item.action !== 'string' || !ANTI_ACTIONS.has(item.action)) {
      throw new Error(`Invalid ReviewOutput: anti_pattern_updates[${idx}].action is invalid`);
    }
    if (typeof item.statement !== 'string' || item.statement.trim().length === 0) {
      throw new Error(
        `Invalid ReviewOutput: anti_pattern_updates[${idx}].statement must be a non-empty string`
      );
    }
    return item as unknown as AntiPatternUpdatePatch;
  });
}

function validateNewPredictions(raw: unknown): Partial<PredictionRecord>[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid ReviewOutput: "new_predictions" must be an array');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`Invalid ReviewOutput: new_predictions[${idx}] must be an object`);
    }
    assertSafeOptionalLane(item, `new_predictions[${idx}]`);
    const { p10, p50, p90 } = item;
    if (p10 !== undefined || p50 !== undefined || p90 !== undefined) {
      if (
        typeof p10 !== 'number' ||
        typeof p50 !== 'number' ||
        typeof p90 !== 'number' ||
        !Number.isFinite(p10) ||
        !Number.isFinite(p50) ||
        !Number.isFinite(p90) ||
        !(p10 <= p50 && p50 <= p90)
      ) {
        throw new Error(
          `Invalid ReviewOutput: new_predictions[${idx}] violates p10 <= p50 <= p90`
        );
      }
    }
    return item as Partial<PredictionRecord>;
  });
}

function validateE3Proposals(raw: unknown): E3Proposal[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('Invalid ReviewOutput: "e3_proposals" must be an array');
  }
  return raw.map((item, idx) => {
    if (
      !isPlainObject(item) ||
      typeof item.title !== 'string' ||
      typeof item.summary !== 'string' ||
      typeof item.diff !== 'string'
    ) {
      throw new Error(
        `Invalid ReviewOutput: e3_proposals[${idx}] must include string title, summary, and diff`
      );
    }
    return item as unknown as E3Proposal;
  });
}

function validateStringArray(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
    throw new Error(`Invalid ReviewOutput: "${field}" must be an array of strings`);
  }
  return raw as string[];
}

/**
 * Strip markdown JSON fences if present, parse the JSON payload, and strictly validate
 * every required field of `ReviewOutput` before any state mutation occurs.
 */
export function parseReviewOutput(raw: string): ReviewOutput {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Invalid ReviewOutput: empty response');
  }

  const candidates = extractJsonCandidates(raw);
  if (candidates.length === 0) {
    throw new Error('Invalid ReviewOutput: no JSON object found in response');
  }

  let parsed: unknown;
  let lastParseErr: string | undefined;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch (err: unknown) {
      lastParseErr = err instanceof Error ? err.message : String(err);
    }
  }

  if (parsed === undefined) {
    throw new Error(`Invalid ReviewOutput: malformed JSON (${lastParseErr ?? 'parse failed'})`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid ReviewOutput: root value must be a JSON object');
  }

  const missing = REQUIRED_REVIEW_KEYS.filter(
    (key) => !Object.prototype.hasOwnProperty.call(parsed, key)
  );
  if (missing.length > 0) {
    throw new Error(`Invalid ReviewOutput: missing required key(s): ${missing.join(', ')}`);
  }

  if (typeof parsed.bottleneck !== 'string' || parsed.bottleneck.trim().length === 0) {
    throw new Error('Invalid ReviewOutput: "bottleneck" must be a non-empty string');
  }
  if (typeof parsed.peak_moment !== 'string') {
    throw new Error('Invalid ReviewOutput: "peak_moment" must be a string');
  }
  if (typeof parsed.five_line_log !== 'string' || parsed.five_line_log.trim().length === 0) {
    throw new Error('Invalid ReviewOutput: "five_line_log" must be a non-empty string');
  }

  const deltas = validateStringArray(parsed.deltas, 'deltas');
  const rule_updates = validateRulePatches(parsed.rule_updates);
  const anti_pattern_updates = validateAntiPatternPatches(parsed.anti_pattern_updates);
  const ab_drafts = validateStringArray(parsed.ab_drafts, 'ab_drafts');
  const new_predictions = validateNewPredictions(parsed.new_predictions);
  const e3_proposals = validateE3Proposals(parsed.e3_proposals);

  return {
    bottleneck: parsed.bottleneck,
    peak_moment: parsed.peak_moment,
    deltas,
    rule_updates,
    anti_pattern_updates,
    ab_drafts,
    new_predictions,
    five_line_log: parsed.five_line_log,
    ...(e3_proposals !== undefined ? { e3_proposals } : {})
  };
}
