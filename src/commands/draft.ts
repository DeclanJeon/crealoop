import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireStateLock } from '../core/lock.js';
import { appendJsonl, readJsonl, readYamlFile } from '../core/state.js';
import { getPlatformDefaults } from '../providers/registry.js';
import { runGAnti, runGDemand, runGHook } from '../qa/gates.js';
import { runSemanticDraftGates } from '../qa/semantic-gates.js';
import type {
  AntiPatternEntry,
  DecisionAdapter,
  DecisionThresholds,
  Locale,
  PlatformId,
  PlaybookRule,
  PredictionRecord,
  QaResult
} from '../types.js';

/** Input options for Stage 0 `runDraft()`. */
export interface DraftOptions {
  stateDir: string;
  lane: string;
  platform: PlatformId;
  mode?: 'regular' | 'quick';
  hook_text: string;
  hypothesis?: string;
  p10?: number;
  p50?: number;
  p90?: number;
  kill_condition?: string;
  kpi?: string;
  confidence?: 'low' | 'medium' | 'high' | string;
  title?: string;
  thumbnail_text?: string;
  thumbnailPath?: string;
  opening_3s?: string;
  duration_sec?: number;
  golden_window_hours?: number;
  memoryRoot?: string;
  locale?: Locale;
  decisionAdapter?: DecisionAdapter;
  decisionThresholds?: DecisionThresholds;
  strictJudge?: boolean;
}

/** Memory preloaded during Stage 0 before draft creation. */
export interface DraftPreloadedMemory {
  rules: PlaybookRule[];
  antiPatterns: AntiPatternEntry[];
  recentPredictions: PredictionRecord[];
  lessonFiles: string[];
}

/** Structured result returned by `runDraft()`. */
export interface DraftResult {
  ok: boolean;
  id?: string;
  draftId?: string;
  blockedBy?: 'G-DEMAND' | 'G-ANTI' | 'G-HOOK';
  prediction?: PredictionRecord;
  qaResults: QaResult[];
  preloaded: DraftPreloadedMemory;
}

function loadLessonFiles(memoryRoot?: string): string[] {
  if (!memoryRoot) return [];
  const lessonsDir = path.join(memoryRoot, '03_Resources', 'lessons');
  if (!fs.existsSync(lessonsDir)) return [];
  return fs
    .readdirSync(lessonsDir)
    .filter((f) => f.endsWith('.md'))
    .sort();
}

/**
 * Stage 0: Preload lane playbook rules, anti-patterns, recent predictions, and lessons;
 * run deterministic `G-DEMAND`, `G-ANTI`, and `G-HOOK` gates; register an unbound active
 * prediction record when all gates pass or warn without FAIL.
 */
export async function runDraft(opts: DraftOptions): Promise<DraftResult> {
  const mode = opts.mode ?? 'regular';
  const rulesPath = path.join(opts.stateDir, 'playbook', opts.lane, 'rules.yaml');
  const antiPath = path.join(opts.stateDir, 'playbook', opts.lane, 'anti-patterns.yaml');
  const predsPath = path.join(opts.stateDir, 'ledger', opts.lane, 'predictions.jsonl');

  const release = acquireStateLock(opts.stateDir);
  try {
    const rulesDoc = readYamlFile<{ rules?: PlaybookRule[] }>(rulesPath, { rules: [] });
    const antiDoc = readYamlFile<{ anti_patterns?: AntiPatternEntry[] }>(antiPath, {
      anti_patterns: []
    });
    const existingPreds = readJsonl<PredictionRecord>(predsPath);

    const rules = Array.isArray(rulesDoc.rules) ? rulesDoc.rules : [];
    const antiPatterns = Array.isArray(antiDoc.anti_patterns) ? antiDoc.anti_patterns : [];
    const recentPredictions = existingPreds.slice(-3);
    const lessonFiles = loadLessonFiles(opts.memoryRoot);
    const preloaded: DraftPreloadedMemory = {
      rules,
      antiPatterns,
      recentPredictions,
      lessonFiles
    };

    const gDemand = runGDemand(
      {
        hypothesis: opts.hypothesis,
        p10: opts.p10,
        p50: opts.p50,
        p90: opts.p90,
        kill_condition: opts.kill_condition
      },
      mode
    );

    const combinedText = [
      opts.hook_text,
      opts.title,
      opts.thumbnail_text,
      opts.opening_3s,
      opts.hypothesis
    ]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n');
    const gAnti = runGAnti(combinedText, antiPatterns);

    const gHook = runGHook(
      {
        platform: opts.platform,
        hook_text: opts.hook_text,
        title: opts.title,
        thumbnail_text: opts.thumbnail_text,
        opening_3s: opts.opening_3s
      },
      mode
    );

    const deterministicResults = [gDemand, gAnti, gHook];
    const qaResults = await runSemanticDraftGates(
      {
        lane: opts.lane,
        platform: opts.platform,
        mode,
        hook_text: opts.hook_text,
        hypothesis: opts.hypothesis,
        p10: opts.p10,
        p50: opts.p50,
        p90: opts.p90,
        kill_condition: opts.kill_condition,
        title: opts.title,
        thumbnail_text: opts.thumbnail_text,
        opening_3s: opts.opening_3s,
        thumbnailPath: opts.thumbnailPath
      },
      antiPatterns,
      deterministicResults,
      opts.decisionAdapter,
      {
        thresholds: opts.decisionThresholds,
        strict: opts.strictJudge,
        stateDir: opts.stateDir,
        lane: opts.lane,
        thumbnailPath: opts.thumbnailPath
      }
    );
    const failing = qaResults.find((res) => res.status === 'FAIL');
    if (failing) {
      return {
        ok: false,
        blockedBy: failing.gate,
        qaResults,
        preloaded
      };
    }

    const defaults = getPlatformDefaults(opts.platform, opts.lane);
    const windowHours = opts.golden_window_hours ?? defaults.windowHours;
    const nowMs = Date.now();
    const madeAt = new Date(nowMs).toISOString();
    const observeAt = new Date(nowMs + windowHours * 3600 * 1000).toISOString();

    const rawP10 = typeof opts.p10 === 'number' && Number.isFinite(opts.p10) ? opts.p10 : 0;
    const rawP50 = typeof opts.p50 === 'number' && Number.isFinite(opts.p50) ? opts.p50 : rawP10;
    const rawP90 =
      typeof opts.p90 === 'number' && Number.isFinite(opts.p90)
        ? opts.p90
        : Math.max(rawP10, rawP50);
    const [p10, p50, p90] = [rawP10, rawP50, rawP90].sort((a, b) => a - b);

    const id = `pred-${crypto.randomUUID().slice(0, 8)}`;
    const draftId = `draft-${crypto.randomUUID().slice(0, 8)}`;

    const prediction: PredictionRecord = {
      id,
      post_id: null,
      draft_id: draftId,
      lane: opts.lane,
      status: 'active',
      made_at: madeAt,
      hook_text: opts.hook_text,
      ...(opts.hypothesis ? { hypothesis: opts.hypothesis } : {}),
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.thumbnail_text ? { thumbnail_text: opts.thumbnail_text } : {}),
      ...(opts.opening_3s ? { opening_3s: opts.opening_3s } : {}),
      ...(opts.duration_sec !== undefined ? { duration_sec: opts.duration_sec } : {}),
      kpi: opts.kpi ?? defaults.kpi,
      p10,
      p50,
      p90,
      confidence: opts.confidence ?? 'medium',
      kill_condition: opts.kill_condition?.trim() || 'quick-mode-none',
      observe_at: observeAt
    };

    appendJsonl(predsPath, prediction);

    return {
      ok: true,
      id,
      draftId,
      prediction,
      qaResults,
      preloaded
    };
  } finally {
    release();
  }
}
