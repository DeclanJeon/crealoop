import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getActiveProfile } from '../core/config.js';
import { acquireStateLock, isPaused } from '../core/lock.js';
import { withStateRollback } from '../core/rollback.js';
import {
  appendJsonl,
  readJsonl,
  readYamlFile,
  writeJsonl,
  writeYamlFile
} from '../core/state.js';
import { createDecisionAdapter } from '../decision/openrouter-jev.js';
import { createLlmAdapter } from '../llm/adapters.js';
import { buildReviewPrompt, parseReviewOutput } from '../llm/contract.js';
import { syncMemoryMirror } from '../memory/mirror.js';
import { inferPlatformFromLane, prefetchOutliers } from '../providers/outliers.js';
import { getProvider } from '../providers/registry.js';
import {
  crossCheckReviewWithJev,
  type ReviewCrossCheckResult
} from '../qa/semantic-gates.js';
import type {
  AntiPatternEntry,
  CrealoopConfig,
  CrealoopCredentials,
  DecisionAdapter,
  DecisionThresholds,
  HealthState,
  LaneConfig,
  LlmAdapter,
  LlmContext,
  Locale,
  NormalizedPostSnapshot,
  PendingReviewItem,
  PlaybookRule,
  PredictionRecord,
  ProviderAdapter,
  ReviewOutput
} from '../types.js';

/** Options for Stage 2 `runReview()`. */
export interface ReviewOptions {
  stateDir: string;
  memoryRoot?: string;
  lanes: string[];
  profileName?: string;
  config?: CrealoopConfig;
  credentials?: CrealoopCredentials;
  llmAdapter?: LlmAdapter;
  decisionAdapter?: DecisionAdapter;
  decisionThresholds?: DecisionThresholds;
  providerAdapters?: Map<string, ProviderAdapter>;
  mode?: 'queue-only' | 'auto';
  dryRun?: boolean;
  dryRunPrompt?: boolean;
  exportPromptPath?: string | boolean;
  applyPath?: string;
  maxReviewsPerRun?: number;
  xMaxQueries?: number;
  maxAgeDays?: number;
  pauseFilePath?: string;
  locale?: Locale;
  postSyncCmd?: string[];
  outliersByLane?: Record<string, unknown[]>;
  nowIso?: string;
}

/** Structured result returned by `runReview()`. */
export interface ReviewResult {
  ok: boolean;
  paused?: boolean;
  skipped?: boolean;
  dryRun?: boolean;
  dryRunPrompt?: boolean;
  exportedPromptPath?: string;
  mode?: 'queue-only' | 'auto';
  prompt?: string;
  processed: number;
  pendingCount?: number;
  rolledBack?: boolean;
  error?: string;
  failedIds?: string[];
  proposalPath?: string;
  output?: ReviewOutput;
  decisionCrossCheck?: ReviewCrossCheckResult;
}

interface CompostRecord {
  id?: string;
  statement: string;
  mechanism?: string;
  lane: string;
  retired_at: string;
}

function selectPendingBatch(
  items: PendingReviewItem[],
  lanes: string[],
  maxPerLane: number
): PendingReviewItem[] {
  const laneSet = new Set(lanes);
  const perLaneCount = new Map<string, number>();
  const selected: PendingReviewItem[] = [];

  for (const item of items) {
    if (item.status !== 'pending') continue;
    if (laneSet.size > 0 && !laneSet.has(item.lane)) continue;
    const count = perLaneCount.get(item.lane) ?? 0;
    if (count >= maxPerLane) continue;
    perLaneCount.set(item.lane, count + 1);
    selected.push(item);
  }
  return selected;
}

function buildBundle(
  stateDir: string,
  lanes: string[],
  selected: PendingReviewItem[],
  outliersByLane?: Record<string, unknown[]>
): Record<string, unknown> {
  const laneData: Record<string, unknown> = {};
  for (const lane of lanes) {
    const posts = readJsonl<NormalizedPostSnapshot>(
      path.join(stateDir, 'ledger', lane, 'posts.jsonl')
    ).slice(-10);
    const predictions = readJsonl<PredictionRecord>(
      path.join(stateDir, 'ledger', lane, 'predictions.jsonl')
    ).slice(-10);
    const rules = readYamlFile<{ rules?: PlaybookRule[] }>(
      path.join(stateDir, 'playbook', lane, 'rules.yaml'),
      { rules: [] }
    ).rules ?? [];
    const antiPatterns = readYamlFile<{ anti_patterns?: AntiPatternEntry[] }>(
      path.join(stateDir, 'playbook', lane, 'anti-patterns.yaml'),
      { anti_patterns: [] }
    ).anti_patterns ?? [];

    laneData[lane] = {
      recent_posts: posts,
      recent_predictions: predictions,
      rules,
      anti_patterns: antiPatterns,
      ...(outliersByLane?.[lane]?.length ? { outliers: outliersByLane[lane] } : {})
    };
  }

  return {
    pending_items: selected,
    lanes: laneData
  };
}

function resolveReviewAdapters(
  lanes: string[],
  laneConfigs?: Record<string, LaneConfig>
): Map<string, ProviderAdapter> {
  const adapters = new Map<string, ProviderAdapter>();
  for (const lane of lanes) {
    const platform = laneConfigs?.[lane]?.platform ?? inferPlatformFromLane(lane);
    const adapter = getProvider(platform);
    if (adapter) {
      adapters.set(lane, adapter);
      adapters.set(platform, adapter);
    }
  }
  return adapters;
}

function readHealth(healthPath: string, nowIso: string): HealthState {
  if (!fs.existsSync(healthPath)) {
    return { status: 'ok', consecutive_parser_failures: 0, updated_at: nowIso };
  }
  try {
    return JSON.parse(fs.readFileSync(healthPath, 'utf8')) as HealthState;
  } catch {
    return { status: 'parser_error', consecutive_parser_failures: 0, updated_at: nowIso };
  }
}

function writeHealth(healthPath: string, health: HealthState): void {
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  fs.writeFileSync(healthPath, `${JSON.stringify(health, null, 2)}\n`, 'utf8');
}

function validateTargetLane(targetLane: string, allowedLanes: Set<string>): void {
  if (
    !targetLane ||
    targetLane.trim().length === 0 ||
    /[/\\\0]|\.\./.test(targetLane) ||
    (allowedLanes.size > 0 && !allowedLanes.has(targetLane))
  ) {
    throw new Error(
      `Invalid target lane "${targetLane}" in ReviewOutput (allowed: ${Array.from(allowedLanes).join(', ') || 'none'})`
    );
  }
}

function applyReviewMutations(
  stateDir: string,
  lanes: string[],
  selected: PendingReviewItem[],
  output: ReviewOutput,
  nowIso: string
): { proposalPath?: string } {
  const today = nowIso.slice(0, 10);
  const defaultLane = selected[0]?.lane ?? lanes[0];
  const allowedLanes = new Set(lanes);

  const groupByLane = <T extends { lane?: string }>(items: T[]): Map<string, T[]> => {
    const grouped = new Map<string, T[]>();
    for (const item of items) {
      const targetLane = item.lane ?? defaultLane;
      if (!targetLane) {
        throw new Error('ReviewOutput patch requires a target lane when no lane is configured');
      }
      validateTargetLane(targetLane, allowedLanes);
      const list = grouped.get(targetLane);
      if (list) {
        list.push(item);
      } else {
        grouped.set(targetLane, [item]);
      }
    }
    return grouped;
  };

  const ruleGroups = groupByLane(output.rule_updates as Array<ReviewOutput['rule_updates'][number] & { lane?: string }>);
  const antiGroups = groupByLane(output.anti_pattern_updates as Array<ReviewOutput['anti_pattern_updates'][number] & { lane?: string }>);
  const predGroups = groupByLane(output.new_predictions);

  const touchedLanes = new Set<string>([
    ...ruleGroups.keys(),
    ...antiGroups.keys(),
    ...predGroups.keys()
  ]);

  for (const targetLane of touchedLanes) {
    const laneRulePatches = ruleGroups.get(targetLane) ?? [];
    if (laneRulePatches.length > 0) {
      const rulesPath = path.join(stateDir, 'playbook', targetLane, 'rules.yaml');
      const compostPath = path.join(stateDir, 'playbook', targetLane, 'compost.yaml');
      const rulesDoc = readYamlFile<{ rules?: PlaybookRule[] }>(rulesPath, { rules: [] });
      const rules = Array.isArray(rulesDoc.rules) ? [...rulesDoc.rules] : [];
      const compostDoc = readYamlFile<{ compost?: CompostRecord[] }>(compostPath, { compost: [] });
      const compost = Array.isArray(compostDoc.compost) ? [...compostDoc.compost] : [];

      for (const patch of laneRulePatches) {
        if (patch.action === 'add') {
          rules.push({
            id: patch.id ?? `rule-${crypto.randomUUID().slice(0, 8)}`,
            statement: patch.statement,
            mechanism: patch.mechanism ?? '',
            lane: targetLane,
            status: patch.status ?? 'candidate',
            evidence_grade: patch.evidence_grade ?? 'E0',
            count: 1,
            last_validated: today
          });
        } else if (patch.action === 'compost') {
          const matchIdx = rules.findIndex(
            (r) => (patch.id && r.id === patch.id) || r.statement === patch.statement
          );
          if (matchIdx !== -1) {
            const [removed] = rules.splice(matchIdx, 1);
            compost.push({
              id: removed.id,
              statement: removed.statement,
              mechanism: removed.mechanism,
              lane: targetLane,
              retired_at: today
            });
          } else {
            compost.push({
              ...(patch.id ? { id: patch.id } : {}),
              statement: patch.statement,
              ...(patch.mechanism ? { mechanism: patch.mechanism } : {}),
              lane: targetLane,
              retired_at: today
            });
          }
        } else {
          const existing = rules.find(
            (r) => (patch.id && r.id === patch.id) || r.statement === patch.statement
          );
          if (existing) {
            existing.statement = patch.statement;
            if (patch.mechanism !== undefined) existing.mechanism = patch.mechanism;
            if (patch.evidence_grade !== undefined) existing.evidence_grade = patch.evidence_grade;
            if (patch.status !== undefined) {
              existing.status = patch.status;
            } else if (patch.action === 'promote') {
              existing.status = 'verified';
            }
            existing.count = (existing.count ?? 0) + 1;
            existing.last_validated = today;
          } else {
            rules.push({
              id: patch.id ?? `rule-${crypto.randomUUID().slice(0, 8)}`,
              statement: patch.statement,
              mechanism: patch.mechanism ?? '',
              lane: targetLane,
              status: patch.status ?? (patch.action === 'promote' ? 'verified' : 'candidate'),
              evidence_grade: patch.evidence_grade ?? 'E1',
              count: 1,
              last_validated: today
            });
          }
        }
      }

      writeYamlFile(rulesPath, { rules });
      writeYamlFile(compostPath, { compost });
    }

    const laneAntiPatches = antiGroups.get(targetLane) ?? [];
    if (laneAntiPatches.length > 0) {
      const antiPath = path.join(stateDir, 'playbook', targetLane, 'anti-patterns.yaml');
      const antiDoc = readYamlFile<{ anti_patterns?: AntiPatternEntry[] }>(antiPath, {
        anti_patterns: []
      });
      const antiPatterns = Array.isArray(antiDoc.anti_patterns) ? [...antiDoc.anti_patterns] : [];

      for (const patch of laneAntiPatches) {
        const existing = antiPatterns.find(
          (a) => (patch.id && a.id === patch.id) || a.statement === patch.statement
        );
        if (existing) {
          existing.statement = patch.statement;
          existing.count = (existing.count ?? 0) + 1;
          existing.last_validated = today;
          if (patch.action === 'lock') {
            existing.status = 'locked';
          }
          if (patch.keywords) existing.keywords = patch.keywords;
          if (patch.pattern) existing.pattern = patch.pattern;
        } else {
          antiPatterns.push({
            id: patch.id ?? `ap-${crypto.randomUUID().slice(0, 8)}`,
            statement: patch.statement,
            status: patch.action === 'lock' ? 'locked' : 'candidate',
            count: 1,
            last_validated: today,
            ...(patch.keywords ? { keywords: patch.keywords } : {}),
            ...(patch.pattern ? { pattern: patch.pattern } : {})
          });
        }
      }
      writeYamlFile(antiPath, { anti_patterns: antiPatterns });
    }

    const lanePredPatches = predGroups.get(targetLane) ?? [];
    if (lanePredPatches.length > 0) {
      const predsPath = path.join(stateDir, 'ledger', targetLane, 'predictions.jsonl');
      for (const draft of lanePredPatches) {
        const p10 = typeof draft.p10 === 'number' ? draft.p10 : 0;
        const p50 = typeof draft.p50 === 'number' ? draft.p50 : p10;
        const p90 = typeof draft.p90 === 'number' ? draft.p90 : p50;
        const record: PredictionRecord = {
          id: draft.id ?? `pred-${crypto.randomUUID().slice(0, 8)}`,
          post_id: null,
          draft_id: draft.draft_id ?? `draft-${crypto.randomUUID().slice(0, 8)}`,
          lane: targetLane,
          status: 'active',
          made_at: nowIso,
          hook_text: draft.hook_text ?? 'Follow-up A/B test draft',
          ...(draft.hypothesis ? { hypothesis: draft.hypothesis } : {}),
          kpi: draft.kpi ?? 'likes',
          p10,
          p50,
          p90,
          confidence: draft.confidence ?? 'medium',
          kill_condition: draft.kill_condition ?? 'review-generated',
          observe_at: draft.observe_at ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString()
        };
        appendJsonl(predsPath, record);
      }
    }
  }

  let proposalPath: string | undefined;
  if (output.e3_proposals && output.e3_proposals.length > 0) {
    const monthPrefix = nowIso.slice(0, 7);
    proposalPath = path.join(stateDir, 'proposals', `${monthPrefix}-patch.md`);
    fs.mkdirSync(path.dirname(proposalPath), { recursive: true });
    const sections = output.e3_proposals.map((p) =>
      [
        `## ${p.title}`,
        '',
        p.summary,
        '',
        '```diff',
        p.diff,
        '```',
        ''
      ].join('\n')
    );
    const header = fs.existsSync(proposalPath)
      ? fs.readFileSync(proposalPath, 'utf8')
      : `# E3 Cross-Context Patch Proposals (${monthPrefix})\n\n`;
    fs.writeFileSync(proposalPath, `${header}${sections.join('\n')}`, 'utf8');
  }

  if (selected.length > 0) {
    const queuePath = path.join(stateDir, 'queue', 'pending-review.jsonl');
    const selectedIds = new Set(selected.map((s) => s.id));
    const allItems = readJsonl<PendingReviewItem>(queuePath);
    const updated = allItems.map((item) =>
      selectedIds.has(item.id) ? { ...item, status: 'done' as const } : item
    );
    writeJsonl(queuePath, updated);
  }

  const healthPath = path.join(stateDir, 'queue', 'health.json');
  const currentHealth = readHealth(healthPath, nowIso);
  if (currentHealth.status === 'review_failed') {
    const { last_error: _clearedError, ...rest } = currentHealth;
    writeHealth(healthPath, {
      ...rest,
      status: 'ok',
      consecutive_parser_failures: currentHealth.consecutive_parser_failures,
      updated_at: nowIso
    });
  }

  return { proposalPath };
}

function markQueueItemsFailed(
  stateDir: string,
  selected: PendingReviewItem[],
  errorMsg: string,
  nowIso: string
): string[] {
  const failedIds = selected.map((s) => s.id);
  const failedSet = new Set(failedIds);
  const queuePath = path.join(stateDir, 'queue', 'pending-review.jsonl');
  const allItems = readJsonl<PendingReviewItem>(queuePath);
  const updated = allItems.map((item) =>
    failedSet.has(item.id) ? { ...item, status: 'failed' as const, error: errorMsg } : item
  );
  writeJsonl(queuePath, updated);

  const healthPath = path.join(stateDir, 'queue', 'health.json');
  const prevHealth = readHealth(healthPath, nowIso);
  writeHealth(healthPath, {
    ...prevHealth,
    status: 'review_failed',
    last_error: errorMsg,
    updated_at: nowIso
  });

  return failedIds;
}

/**
 * Stage 2: Execute event-driven diagnosis and state/playbook updates with prompt redaction,
 * `--dry-run-prompt`, `--export-prompt`/`--apply`, `queue-only`, and atomic rollback on
 * invalid LLM output or failed `stateCheck()`.
 */
export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const locale: Locale = opts.locale ?? opts.config?.locale ?? 'en';
  const mode = opts.mode ?? 'auto';
  const maxPerLane = opts.maxReviewsPerRun ?? 3;

  if (opts.pauseFilePath && isPaused(opts.pauseFilePath)) {
    return { ok: true, paused: true, processed: 0 };
  }

  const queuePath = path.join(opts.stateDir, 'queue', 'pending-review.jsonl');
  const healthPath = path.join(opts.stateDir, 'queue', 'health.json');
  const allQueue = readJsonl<PendingReviewItem>(queuePath);
  const selected = selectPendingBatch(allQueue, opts.lanes, maxPerLane);

  const resolvedDecisionAdapter =
    opts.decisionAdapter ??
    (opts.config
      ? createDecisionAdapter(opts.config, opts.credentials ?? {}, { profileName: opts.profileName })
      : undefined);

  // Zero-key bridge: --apply <file> validates ReviewOutput before acquiring lock/mutating
  if (opts.applyPath) {
    const raw = fs.readFileSync(opts.applyPath, 'utf8');
    const output = parseReviewOutput(raw);

    const release = acquireStateLock(opts.stateDir);
    try {
      let decisionCrossCheck: ReviewCrossCheckResult | undefined;
      const { proposalPath } = await withStateRollback(
        opts.stateDir,
        async () => {
          if (resolvedDecisionAdapter && resolvedDecisionAdapter.id !== 'none') {
            const applyBundle = buildBundle(opts.stateDir, opts.lanes, selected, opts.outliersByLane);
            decisionCrossCheck = await crossCheckReviewWithJev(
              applyBundle,
              output,
              resolvedDecisionAdapter,
              {
                thresholds: opts.decisionThresholds,
                stateDir: opts.stateDir,
                nowIso
              }
            );
          }
          return applyReviewMutations(opts.stateDir, opts.lanes, selected, output, nowIso);
        },
        { lanes: opts.lanes }
      );

      if (opts.memoryRoot) {
        syncMemoryMirror({
          memoryRoot: opts.memoryRoot,
          stateDir: opts.stateDir,
          lanes: opts.lanes,
          locale,
          postSyncCmd: opts.postSyncCmd
        });
      }

      return {
        ok: true,
        processed: selected.length,
        proposalPath,
        output,
        ...(decisionCrossCheck ? { decisionCrossCheck } : {})
      };
    } finally {
      release();
    }
  }

  if (selected.length === 0) {
    const health = readHealth(healthPath, nowIso);
    if (health.status !== 'ok' && opts.memoryRoot && !opts.dryRun && !opts.dryRunPrompt) {
      syncMemoryMirror({
        memoryRoot: opts.memoryRoot,
        stateDir: opts.stateDir,
        lanes: opts.lanes,
        locale,
        postSyncCmd: opts.postSyncCmd
      });
    }
    return {
      ok: true,
      skipped: true,
      processed: 0,
      pendingCount: 0
    };
  }

  let outliersByLane = opts.outliersByLane;
  if (!outliersByLane && mode === 'auto') {
    const outlierTargets = selected.filter(
      (item) => item.status === 'pending' && (item.reason === 'miss' || item.reason === 'win_outlier')
    );
    if (outlierTargets.length > 0) {
      let laneConfigs: Record<string, LaneConfig> | undefined;
      if (opts.config) {
        try {
          laneConfigs = getActiveProfile(opts.config, opts.profileName).lanes;
        } catch {
          laneConfigs = undefined;
        }
      }
      const targetLanes = Array.from(new Set([...opts.lanes, ...outlierTargets.map((i) => i.lane)]));
      const adapters = opts.providerAdapters ?? resolveReviewAdapters(targetLanes, laneConfigs);
      outliersByLane = await prefetchOutliers(outlierTargets, adapters, {
        credentials: opts.credentials,
        laneConfigs,
        nowIso,
        xMaxQueries: opts.xMaxQueries,
        maxAgeDays: opts.maxAgeDays
      });
    }
  }

  const bundle = buildBundle(opts.stateDir, opts.lanes, selected, outliersByLane);
  const prompt = buildReviewPrompt(bundle, locale);

  if (opts.dryRunPrompt) {
    return {
      ok: true,
      dryRunPrompt: true,
      prompt,
      processed: 0,
      pendingCount: selected.length
    };
  }

  if (opts.exportPromptPath) {
    const targetPath =
      typeof opts.exportPromptPath === 'string'
        ? opts.exportPromptPath
        : path.join(opts.stateDir, 'proposals', 'review-prompt.txt');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, `${prompt}\n`, 'utf8');
    return {
      ok: true,
      exportedPromptPath: targetPath,
      prompt,
      processed: 0,
      pendingCount: selected.length
    };
  }

  if (mode === 'queue-only') {
    if (opts.memoryRoot && !opts.dryRun) {
      syncMemoryMirror({
        memoryRoot: opts.memoryRoot,
        stateDir: opts.stateDir,
        lanes: opts.lanes,
        locale,
        postSyncCmd: opts.postSyncCmd
      });
    }
    return {
      ok: true,
      mode: 'queue-only',
      processed: 0,
      pendingCount: selected.length
    };
  }

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      prompt,
      processed: 0,
      pendingCount: selected.length
    };
  }

  const creds = opts.credentials ?? {};
  const fallbackConfig: CrealoopConfig = opts.config ?? {
    locale,
    active_profile: 'default',
    profiles: {
      default: {
        lanes: {},
        memory_root: opts.memoryRoot ?? '',
        state_dir: opts.stateDir,
        llm: { mode: 'none' }
      }
    }
  };
  const adapter =
    opts.llmAdapter ??
    createLlmAdapter(fallbackConfig, creds, { profileName: opts.profileName });
  const llmCtx: LlmContext = {
    config: fallbackConfig,
    credentials: creds,
    locale
  };

  const release = acquireStateLock(opts.stateDir);
  try {
    let parsedOutput: ReviewOutput | undefined;
    let proposalPath: string | undefined;
    let decisionCrossCheck: ReviewCrossCheckResult | undefined;

    try {
      await withStateRollback(
        opts.stateDir,
        async () => {
          const rawResponse = await adapter.complete(prompt, llmCtx);
          parsedOutput = parseReviewOutput(rawResponse);
          if (resolvedDecisionAdapter && resolvedDecisionAdapter.id !== 'none') {
            decisionCrossCheck = await crossCheckReviewWithJev(
              bundle,
              parsedOutput,
              resolvedDecisionAdapter,
              {
                thresholds: opts.decisionThresholds,
                stateDir: opts.stateDir,
                nowIso
              }
            );
          }
          const applied = applyReviewMutations(
            opts.stateDir,
            opts.lanes,
            selected,
            parsedOutput,
            nowIso
          );
          proposalPath = applied.proposalPath;
        },
        { lanes: opts.lanes }
      );
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const failedIds = markQueueItemsFailed(opts.stateDir, selected, errorMsg, nowIso);
      return {
        ok: false,
        rolledBack: true,
        error: errorMsg,
        processed: 0,
        failedIds
      };
    }

    if (opts.memoryRoot) {
      syncMemoryMirror({
        memoryRoot: opts.memoryRoot,
        stateDir: opts.stateDir,
        lanes: opts.lanes,
        locale,
        postSyncCmd: opts.postSyncCmd
      });
    }

    return {
      ok: true,
      mode: 'auto',
      processed: selected.length,
      proposalPath,
      output: parsedOutput,
      ...(decisionCrossCheck ? { decisionCrossCheck } : {})
    };
  } finally {
    release();
  }
}
