import fs from 'node:fs';
import path from 'node:path';
import { appendJsonl } from '../core/state.js';
import type {
  AntiPatternEntry,
  DecisionAdapter,
  DecisionCalibrationRecord,
  DecisionImageInput,
  DecisionQuestion,
  DecisionThresholds,
  PlatformId,
  QaResult,
  ReviewOutput
} from '../types.js';

export const DEFAULT_DECISION_THRESHOLDS: Required<DecisionThresholds> = {
  antiFail: 0.75,
  antiWarn: 0.45,
  hookPass: 0.70,
  hookWarn: 0.45,
  demandPass: 0.70,
  demandWarn: 0.45
};

/** Input payload evaluated by Stage 2 semantic draft QA gates. */
export interface SemanticDraftInput {
  lane?: string;
  platform: PlatformId;
  mode?: 'regular' | 'quick';
  hook_text: string;
  hypothesis?: string;
  p10?: number;
  p50?: number;
  p90?: number;
  kill_condition?: string;
  title?: string;
  thumbnail_text?: string;
  opening_3s?: string;
  thumbnailPath?: string;
}

/** Options controlling semantic gate evaluation and calibration logging. */
export interface SemanticGateOptions {
  thresholds?: DecisionThresholds;
  strict?: boolean;
  stateDir?: string;
  lane?: string;
  thumbnailPath?: string;
  nowIso?: string;
}

/** Result returned by `crossCheckReviewWithJev()`. */
export interface ReviewCrossCheckResult {
  checked: boolean;
  warnings: string[];
  bottleneckProbability?: number;
  bottleneckChoice?: string;
  downgradedRules: string[];
}

const STATUS_SEVERITY: Record<QaResult['status'], number> = {
  PASS: 0,
  WARN: 1,
  FAIL: 2
};

function escalateStatus(
  current: QaResult['status'],
  next: QaResult['status']
): QaResult['status'] {
  return STATUS_SEVERITY[next] > STATUS_SEVERITY[current] ? next : current;
}

function cloneQaResults(results: QaResult[]): QaResult[] {
  return results.map((r) => ({
    gate: r.gate,
    status: r.status,
    reasons: [...r.reasons],
    ...(r.matchedIds ? { matchedIds: [...r.matchedIds] } : {})
  }));
}

function hasNonEmptyText(value?: string): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function getOrCreateGate(
  results: QaResult[],
  gate: QaResult['gate']
): QaResult {
  const existing = results.find((r) => r.gate === gate);
  if (existing) return existing;
  const created: QaResult = { gate, status: 'PASS', reasons: [] };
  results.push(created);
  return created;
}

function detectImageMimeType(filePath: string, buf: Buffer): DecisionImageInput['mimeType'] | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return null;
}

function tryLoadThumbnailImage(thumbnailPath?: string): DecisionImageInput | undefined {
  if (!thumbnailPath || !thumbnailPath.trim()) return undefined;
  try {
    if (!fs.existsSync(thumbnailPath)) return undefined;
    const stat = fs.statSync(thumbnailPath);
    if (!stat.isFile()) return undefined;
    const buf = fs.readFileSync(thumbnailPath);
    const mimeType = detectImageMimeType(thumbnailPath, buf);
    if (!mimeType) return undefined;
    return { mimeType, data: buf.toString('base64') };
  } catch {
    return undefined;
  }
}

function appendCalibrationRecords(
  stateDir: string | undefined,
  records: DecisionCalibrationRecord[]
): void {
  if (!stateDir || records.length === 0) return;
  const targetPath = path.join(stateDir, 'calibration', 'decisions.jsonl');
  for (const record of records) {
    appendJsonl(targetPath, record);
  }
}

/**
 * Map a calibrated probability in `[0, 1]` to a 3-band QA verdict:
 * - `direction: 'violation'`: `>= high` -> `'FAIL'`, `>= low` -> `'WARN'`, `< low` -> `'PASS'`
 * - `direction: 'compliance'`: `>= high` -> `'PASS'`, `>= low` -> `'WARN'`, `< low` -> `'FAIL'`
 */
export function evaluateTriState(
  probability: number,
  bounds: { direction: 'violation' | 'compliance'; high: number; low: number }
): 'PASS' | 'WARN' | 'FAIL' {
  if (!Number.isFinite(probability)) {
    return 'WARN';
  }
  if (bounds.direction === 'violation') {
    if (probability >= bounds.high) return 'FAIL';
    if (probability >= bounds.low) return 'WARN';
    return 'PASS';
  }
  if (probability >= bounds.high) return 'PASS';
  if (probability >= bounds.low) return 'WARN';
  return 'FAIL';
}

function applyFallbackStatus(
  deterministicResults: QaResult[],
  strict: boolean,
  reason: string
): QaResult[] {
  const results = cloneQaResults(deterministicResults);
  const target =
    results.find((r) => r.gate === 'G-DEMAND') ??
    results[0] ??
    getOrCreateGate(results, 'G-DEMAND');
  target.status = escalateStatus(target.status, strict ? 'FAIL' : 'WARN');
  target.reasons.push(reason);
  return results;
}

/**
 * Run Stage 2 semantic QA gates using a single batched `adapter.classify()` call after Stage 1
 * deterministic gates. Short-circuits with 0 API calls if any deterministic gate already failed or
 * if no active decision adapter is configured (`!adapter || adapter.id === 'none'`).
 */
export async function runSemanticDraftGates(
  draftInput: SemanticDraftInput,
  antiPatterns: AntiPatternEntry[],
  deterministicResults: QaResult[],
  adapter: DecisionAdapter | undefined | null,
  opts: SemanticGateOptions = {}
): Promise<QaResult[]> {
  if (deterministicResults.some((r) => r.status === 'FAIL')) {
    return deterministicResults;
  }
  if (!adapter || adapter.id === 'none') {
    return deterministicResults;
  }

  const strict = Boolean(opts.strict);
  try {
    const available = await adapter.isAvailable();
    if (!available) {
      return applyFallbackStatus(
        deterministicResults,
        strict,
        `Semantic judge (${adapter.mode}) unavailable; ${strict ? 'blocked by --strict-judge' : 'falling back to Stage 1 deterministic gates'}`
      );
    }

    const lockedAntiPatterns = antiPatterns.filter((entry) => entry.status === 'locked');
    const questions: Record<string, DecisionQuestion> = {};
    const effectiveThumbnailPath = opts.thumbnailPath ?? draftInput.thumbnailPath;
    const includeHookAlignment =
      hasNonEmptyText(draftInput.title) ||
      hasNonEmptyText(draftInput.thumbnail_text) ||
      hasNonEmptyText(effectiveThumbnailPath) ||
      hasNonEmptyText(draftInput.opening_3s);
    const isQuickMode = draftInput.mode === 'quick';

    lockedAntiPatterns.forEach((entry, index) => {
      questions[`ap_${index}`] = {
        type: 'bool',
        instructions: `Does this draft violate locked anti-pattern "${entry.id}" (${entry.statement})?`,
        criteria: {
          true: `The draft repeats or implies the forbidden anti-pattern: ${entry.statement}`,
          false: `The draft avoids the anti-pattern: ${entry.statement}`
        }
      };
    });

    if (includeHookAlignment) {
      questions.hook_aligned = {
        type: 'bool',
        instructions:
          'Is the hook semantically aligned with the title, thumbnail text/image, and opening 3 seconds without misleading clickbait?',
        criteria: {
          true: 'Hook, title, thumbnail, and opening 3s promise the same core topic and angle.',
          false: 'Hook, title, thumbnail, or opening 3s contradict each other or misrepresent the content.'
        }
      };
    }

    questions.demand_grounded = {
      type: 'bool',
      instructions:
        'Is the demand hypothesis concrete, falsifiable, and coherent with the stated p10/p50/p90 prediction and kill condition?',
      criteria: {
        true: 'Hypothesis specifies a concrete audience/mechanism and matches the prediction bounds and kill condition.',
        false: 'Hypothesis is vague, unfalsifiable, or disconnected from the hook and prediction.'
      }
    };

    const state: Record<string, unknown> = {
      platform: draftInput.platform,
      ...(draftInput.lane ?? opts.lane ? { lane: draftInput.lane ?? opts.lane } : {}),
      hook_text: draftInput.hook_text,
      ...(draftInput.title ? { title: draftInput.title } : {}),
      ...(draftInput.thumbnail_text ? { thumbnail_text: draftInput.thumbnail_text } : {}),
      ...(draftInput.opening_3s ? { opening_3s: draftInput.opening_3s } : {}),
      ...(draftInput.hypothesis ? { hypothesis: draftInput.hypothesis } : {}),
      ...(draftInput.p10 !== undefined ? { p10: draftInput.p10 } : {}),
      ...(draftInput.p50 !== undefined ? { p50: draftInput.p50 } : {}),
      ...(draftInput.p90 !== undefined ? { p90: draftInput.p90 } : {}),
      ...(draftInput.kill_condition ? { kill_condition: draftInput.kill_condition } : {}),
      locked_anti_patterns: lockedAntiPatterns.map((entry, idx) => ({
        question_id: `ap_${idx}`,
        id: entry.id,
        statement: entry.statement
      }))
    };

    const thumbImage = tryLoadThumbnailImage(effectiveThumbnailPath);
    const classifyRes = await adapter.classify({
      state,
      questions,
      ...(thumbImage ? { images: [thumbImage] } : {})
    });

    const thresholds = { ...DEFAULT_DECISION_THRESHOLDS, ...(opts.thresholds ?? {}) };
    const results = cloneQaResults(deterministicResults);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const lane = opts.lane ?? draftInput.lane;
    const calRecords: DecisionCalibrationRecord[] = [];
    const matchedAntiIds = new Set<string>(
      results.find((r) => r.gate === 'G-ANTI')?.matchedIds ?? []
    );

    const gAnti = getOrCreateGate(results, 'G-ANTI');
    lockedAntiPatterns.forEach((entry, index) => {
      const qId = `ap_${index}`;
      const ans = classifyRes.answers[qId];
      if (!ans || ans.type !== 'bool') return;
      const status = evaluateTriState(ans.probability, {
        direction: 'violation',
        high: thresholds.antiFail,
        low: thresholds.antiWarn
      });
      if (status !== 'PASS') {
        gAnti.status = escalateStatus(gAnti.status, status);
        gAnti.reasons.push(
          `Semantic anti-pattern "${entry.id}" (p=${ans.probability.toFixed(2)}): ${entry.statement}`
        );
        if (status === 'FAIL') {
          matchedAntiIds.add(entry.id);
        }
      }
      calRecords.push({
        at: nowIso,
        stage: 'draft',
        ...(lane ? { lane } : {}),
        model: classifyRes.model || adapter.model,
        question_id: qId,
        question_type: 'bool',
        probability: ans.probability,
        status,
        target_id: entry.id,
        ...(classifyRes.usage?.cost !== undefined ? { cost: classifyRes.usage.cost } : {})
      });
    });
    if (matchedAntiIds.size > 0) {
      gAnti.matchedIds = Array.from(matchedAntiIds);
    }

    if (includeHookAlignment) {
      const hookAns = classifyRes.answers.hook_aligned;
      if (hookAns && hookAns.type === 'bool') {
        const rawHookStatus = evaluateTriState(hookAns.probability, {
          direction: 'compliance',
          high: thresholds.hookPass,
          low: thresholds.hookWarn
        });
        const hookStatus = isQuickMode && rawHookStatus === 'FAIL' ? 'WARN' : rawHookStatus;
        if (hookStatus !== 'PASS') {
          const gHook = getOrCreateGate(results, 'G-HOOK');
          gHook.status = escalateStatus(gHook.status, hookStatus);
          gHook.reasons.push(
            `Semantic hook alignment ${hookStatus === 'FAIL' ? 'failed' : 'uncertain'} (p=${hookAns.probability.toFixed(2)})`
          );
        }
        calRecords.push({
          at: nowIso,
          stage: 'draft',
          ...(lane ? { lane } : {}),
          model: classifyRes.model || adapter.model,
          question_id: 'hook_aligned',
          question_type: 'bool',
          probability: hookAns.probability,
          status: hookStatus,
          ...(classifyRes.usage?.cost !== undefined ? { cost: classifyRes.usage.cost } : {})
        });
      }
    }

    const demandAns = classifyRes.answers.demand_grounded;
    if (demandAns && demandAns.type === 'bool') {
      const rawDemandStatus = evaluateTriState(demandAns.probability, {
        direction: 'compliance',
        high: thresholds.demandPass,
        low: thresholds.demandWarn
      });
      const demandStatus = isQuickMode && rawDemandStatus === 'FAIL' ? 'WARN' : rawDemandStatus;
      if (demandStatus !== 'PASS') {
        const gDemand = getOrCreateGate(results, 'G-DEMAND');
        gDemand.status = escalateStatus(gDemand.status, demandStatus);
        gDemand.reasons.push(
          `Semantic demand grounding ${demandStatus === 'FAIL' ? 'failed' : 'uncertain'} (p=${demandAns.probability.toFixed(2)})`
        );
      }
      calRecords.push({
        at: nowIso,
        stage: 'draft',
        ...(lane ? { lane } : {}),
        model: classifyRes.model || adapter.model,
        question_id: 'demand_grounded',
        question_type: 'bool',
        probability: demandAns.probability,
        status: demandStatus,
        ...(classifyRes.usage?.cost !== undefined ? { cost: classifyRes.usage.cost } : {})
      });
    }

    appendCalibrationRecords(opts.stateDir, calRecords);
    return results;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return applyFallbackStatus(
      deterministicResults,
      strict,
      `Semantic judge error (${msg}); ${strict ? 'blocked by --strict-judge' : 'falling back to Stage 1 deterministic gates'}`
    );
  }
}

/**
 * Cross-check an LLM `ReviewOutput` against Jev in a single batched `classify()` call:
 * evaluates the primary `bottleneck` (`Distribution | Stop | Dwell | Amplify`) and checks whether
 * proposed `'E2'`/`'E3'` `rule_updates` are empirically supported, downgrading unsupported rules
 * (`p < 0.45`) to `'E1'` and logging calibration records to `calibration/decisions.jsonl`.
 */
export async function crossCheckReviewWithJev(
  bundle: Record<string, unknown>,
  reviewOutput: ReviewOutput,
  adapter: DecisionAdapter | undefined | null,
  opts: { thresholds?: DecisionThresholds; stateDir?: string; nowIso?: string } = {}
): Promise<ReviewCrossCheckResult> {
  if (!adapter || adapter.id === 'none') {
    return { checked: false, warnings: [], downgradedRules: [] };
  }

  try {
    const available = await adapter.isAvailable();
    if (!available) {
      return {
        checked: false,
        warnings: [`Jev review cross-check skipped: adapter (${adapter.mode}) unavailable`],
        downgradedRules: []
      };
    }

    const questions: Record<string, DecisionQuestion> = {
      bottleneck: {
        type: 'choice',
        instructions:
          'Given the post metrics, predictions, and outlier comparisons in state, classify the primary performance bottleneck.',
        criteria: {
          Distribution:
            'Impressions or reach fell below minimum sample or channel baseline despite acceptable engagement.',
          Stop: 'Impressions arrived, but opening hook hold, CTR, or initial stop rate failed.',
          Dwell:
            'Users stopped/clicked initially, but average view duration, retention, or read depth dropped early.',
          Amplify:
            'Retention and core engagement held, but shares, saves, quotes, or replies failed to amplify reach.'
        }
      }
    };

    const e23Targets: Array<{ idx: number; qId: string }> = [];
    reviewOutput.rule_updates.forEach((patch, idx) => {
      if (patch.evidence_grade === 'E2' || patch.evidence_grade === 'E3') {
        const qId = `rule_evidence_${idx}`;
        e23Targets.push({ idx, qId });
        questions[qId] = {
          type: 'bool',
          instructions: `Is the proposed ${patch.evidence_grade} rule "${patch.statement}" (mechanism: "${patch.mechanism ?? ''}") supported by repeated empirical evidence in the review bundle?`,
          criteria: {
            true: 'Multiple observations or consistent win/miss comparisons in the bundle support this rule.',
            false: 'Evidence in the bundle is single-sample, speculative, or contradicts this claim.'
          }
        };
      }
    });

    const classifyRes = await adapter.classify({
      state: {
        bundle,
        proposed_review: {
          bottleneck: reviewOutput.bottleneck,
          deltas: reviewOutput.deltas,
          rule_updates: reviewOutput.rule_updates
        }
      },
      questions
    });

    const nowIso = opts.nowIso ?? new Date().toISOString();
    const warnings: string[] = [];
    const downgradedRules: string[] = [];
    const calRecords: DecisionCalibrationRecord[] = [];
    const downgradeCutoff = opts.thresholds?.demandWarn ?? DEFAULT_DECISION_THRESHOLDS.demandWarn;

    let bottleneckChoice: string | undefined;
    let bottleneckProbability: number | undefined;
    const bottleneckAns = classifyRes.answers.bottleneck;
    if (bottleneckAns && bottleneckAns.type === 'choice') {
      bottleneckChoice = bottleneckAns.choice;
      bottleneckProbability =
        bottleneckAns.probabilities[bottleneckAns.choice] ?? bottleneckAns.confidence;
      if (bottleneckAns.choice !== reviewOutput.bottleneck) {
        warnings.push(
          `Jev bottleneck "${bottleneckAns.choice}" (p=${bottleneckProbability.toFixed(2)}) differs from LLM bottleneck "${reviewOutput.bottleneck}"`
        );
      }
      calRecords.push({
        at: nowIso,
        stage: 'review',
        model: classifyRes.model || adapter.model,
        question_id: 'bottleneck',
        question_type: 'choice',
        choice: bottleneckAns.choice,
        probabilities: bottleneckAns.probabilities,
        confidence: bottleneckAns.confidence,
        probability: bottleneckProbability,
        ...(classifyRes.usage?.cost !== undefined ? { cost: classifyRes.usage.cost } : {})
      });
    }

    for (const { idx, qId } of e23Targets) {
      const patch = reviewOutput.rule_updates[idx];
      const ans = classifyRes.answers[qId];
      if (!ans || ans.type !== 'bool') continue;
      let status: 'PASS' | 'FAIL' = 'PASS';
      if (ans.probability < downgradeCutoff) {
        status = 'FAIL';
        const prevGrade = patch.evidence_grade;
        patch.evidence_grade = 'E1';
        const ruleLabel = patch.id ?? patch.statement;
        downgradedRules.push(ruleLabel);
        warnings.push(
          `Downgraded rule "${ruleLabel}" from ${prevGrade} to E1 (Jev support p=${ans.probability.toFixed(2)} < ${downgradeCutoff})`
        );
      }
      calRecords.push({
        at: nowIso,
        stage: 'review',
        model: classifyRes.model || adapter.model,
        question_id: qId,
        question_type: 'bool',
        probability: ans.probability,
        status,
        target_id: patch.id ?? patch.statement,
        ...(classifyRes.usage?.cost !== undefined ? { cost: classifyRes.usage.cost } : {})
      });
    }

    appendCalibrationRecords(opts.stateDir, calRecords);

    return {
      checked: true,
      warnings,
      ...(bottleneckProbability !== undefined ? { bottleneckProbability } : {}),
      ...(bottleneckChoice !== undefined ? { bottleneckChoice } : {}),
      downgradedRules
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      checked: false,
      warnings: [`Jev review cross-check skipped due to error: ${msg}`],
      downgradedRules: []
    };
  }
}
