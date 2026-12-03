import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBrowserDriver, type BrowserDriver } from '../browser/driver.js';
import { resolveSecretValue } from '../core/credentials.js';
import { acquireStateLock, isPaused } from '../core/lock.js';
import { expireStalePredictions, matchDraftPrediction } from '../core/matching.js';
import { applyCircuitBreaker, evaluateLatestSnapshot } from '../core/scorer.js';
import {
  PREDICTIONS_CSV_HEADER,
  appendJsonl,
  appendPostIdempotent,
  readJsonl,
  writeJsonl
} from '../core/state.js';
import { ManualCsvProvider } from '../providers/manual-csv.js';
import { getPlatformDefaults, getProvider } from '../providers/registry.js';
import type {
  CrealoopCredentials,
  HealthState,
  LaneConfig,
  Locale,
  NormalizedPostSnapshot,
  PendingReviewItem,
  PlatformId,
  PredictionRecord,
  ProfileConfig,
  ProviderAdapter
} from '../types.js';

/** Options for Stage 1 `runCollect()`. */
export interface CollectOptions {
  stateDir: string;
  lane: string;
  laneConfig?: LaneConfig;
  credentials?: CrealoopCredentials;
  provider?: ProviderAdapter;
  driver?: unknown;
  csvPath?: string;
  manualInput?: Partial<NormalizedPostSnapshot>[];
  dryRun?: boolean;
  pauseFilePath?: string;
  nowIso?: string;
  locale?: Locale;
}

/** Result returned by `runCollect()`. */
export interface CollectResult {
  ok: boolean;
  paused: boolean;
  status?: 'ok' | 'auth_expired' | 'cdp_offline' | 'parser_error';
  error?: string;
  appended: number;
  expired: number;
  enqueued: number;
  calibrationRows: number;
  posts: NormalizedPostSnapshot[];
}

function inferPlatformFromLane(lane: string): PlatformId {
  const lower = lane.toLowerCase();
  if (lower.startsWith('yt') || lower.includes('youtube')) return 'youtube';
  if (lower.startsWith('ig') || lower.includes('instagram')) return 'instagram';
  if (lower.startsWith('th') || lower.includes('threads')) return 'threads';
  if (lower.startsWith('x-') || lower === 'x' || lower.startsWith('x_')) return 'x';
  if (lower.startsWith('tt') || lower.includes('tiktok')) return 'tiktok';
  if (lower.includes('reddit')) return 'reddit';
  if (lower.includes('linkedin')) return 'linkedin';
  if (lower.includes('facebook') || lower.startsWith('fb')) return 'facebook';
  return 'custom';
}

function hasApiTokenForPlatform(
  platform: PlatformId,
  creds: CrealoopCredentials,
  env?: NodeJS.ProcessEnv
): boolean {
  switch (platform) {
    case 'youtube':
      return Boolean(resolveSecretValue(creds.youtube?.access_token ?? '', env));
    case 'instagram':
      return Boolean(resolveSecretValue(creds.instagram?.access_token ?? '', env));
    case 'x':
      return Boolean(
        resolveSecretValue(creds.x?.oauth_token ?? '', env) ||
          resolveSecretValue(creds.x?.bearer_token ?? '', env)
      );
    case 'threads':
      return Boolean(resolveSecretValue(creds.threads?.access_token ?? '', env));
    default:
      return false;
  }
}

function laneNeedsBrowserDriver(
  lane: string,
  laneConfig: LaneConfig | undefined,
  credentials: CrealoopCredentials,
  env?: NodeJS.ProcessEnv
): boolean {
  if (laneConfig?.enabled === false) return false;
  const platform = laneConfig?.platform ?? inferPlatformFromLane(lane);
  const provider = getProvider(platform);
  if (!provider || !provider.authModes.includes('browser')) {
    return false;
  }
  return !hasApiTokenForPlatform(platform, credentials, env);
}

/** Options for `withCollectBrowserDriver()`. */
export interface CollectBrowserDriverOptions {
  lanes: Array<{ lane: string; laneConfig?: LaneConfig }>;
  credentials: CrealoopCredentials;
  profile: ProfileConfig;
  browserProfileDir: string;
  csvPath?: string;
  manualInput?: unknown;
  pauseFilePath?: string;
  browserDriver?: BrowserDriver;
  createBrowserDriverImpl?: typeof createBrowserDriver;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function resolveConfiguredCdpPort(
  profile: ProfileConfig,
  env?: NodeJS.ProcessEnv
): number | undefined {
  if (
    typeof profile.cdp_port === 'number' &&
    Number.isInteger(profile.cdp_port) &&
    profile.cdp_port > 0 &&
    profile.cdp_port <= 65535
  ) {
    return profile.cdp_port;
  }
  const raw = env?.CREALOOP_CDP_PORT ?? process.env.CREALOOP_CDP_PORT;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Instantiate and dispose a `BrowserDriver` around one or more `runCollect()` calls
 * when any target non-manual/non-csv lane requires browser collection.
 */
export async function withCollectBrowserDriver<T>(
  opts: CollectBrowserDriverOptions,
  fn: (driver: BrowserDriver | undefined) => Promise<T>
): Promise<T> {
  if ((opts.pauseFilePath && isPaused(opts.pauseFilePath)) || opts.csvPath || opts.manualInput) {
    return fn(undefined);
  }

  const needsBrowser = opts.lanes.some(({ lane, laneConfig }) =>
    laneNeedsBrowserDriver(lane, laneConfig, opts.credentials, opts.env)
  );
  if (!needsBrowser) {
    return fn(undefined);
  }

  if (opts.browserDriver) {
    return fn(opts.browserDriver);
  }

  const factory = opts.createBrowserDriverImpl ?? createBrowserDriver;
  const cdpPort = resolveConfiguredCdpPort(opts.profile, opts.env);
  let driver: BrowserDriver | undefined;
  let ownsDriver = false;
  try {
    driver = await factory(opts.profile.browser_driver ?? 'auto', {
      profileDir: opts.browserProfileDir,
      autoLaunch: true,
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.platform ? { platform: opts.platform } : {})
    });
    ownsDriver = true;
  } catch {
    driver = undefined;
  }

  try {
    return await fn(driver);
  } finally {
    if (ownsDriver && driver && typeof driver.close === 'function') {
      await driver.close();
    }
  }
}

function pickLatestSnapshot(
  a: NormalizedPostSnapshot,
  b: NormalizedPostSnapshot
): NormalizedPostSnapshot {
  const aMs = Date.parse(a.snapshot.at);
  const bMs = Date.parse(b.snapshot.at);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    return bMs >= aMs ? b : a;
  }
  return b.snapshot.at >= a.snapshot.at ? b : a;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function readHealth(healthPath: string, nowIso: string): HealthState {
  if (!fs.existsSync(healthPath)) {
    return {
      status: 'ok',
      consecutive_parser_failures: 0,
      updated_at: nowIso
    };
  }
  try {
    return JSON.parse(fs.readFileSync(healthPath, 'utf8')) as HealthState;
  } catch {
    return {
      status: 'parser_error',
      consecutive_parser_failures: 0,
      updated_at: nowIso
    };
  }
}

function writeHealth(healthPath: string, health: HealthState): void {
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  fs.writeFileSync(healthPath, `${JSON.stringify(health, null, 2)}\n`, 'utf8');
}

function appendCalibrationRow(
  csvPath: string,
  row: {
    date: string;
    lane: string;
    kpi: string;
    p10: number;
    p50: number;
    p90: number;
    actual: number;
    inInterval: boolean;
    biasDir: 'below' | 'in' | 'above';
  }
): void {
  fs.mkdirSync(path.dirname(csvPath), { recursive: true });
  if (!fs.existsSync(csvPath) || fs.readFileSync(csvPath, 'utf8').trim().length === 0) {
    fs.writeFileSync(csvPath, `${PREDICTIONS_CSV_HEADER}\n`, 'utf8');
  }
  const line = `${row.date},${row.lane},${row.kpi},${row.p10},${row.p50},${row.p90},${row.actual},${row.inInterval},${row.biasDir}\n`;
  fs.appendFileSync(csvPath, line, 'utf8');
}

/**
 * Stage 1: Check killswitch pause file, acquire atomic state lock, collect post snapshots
 * via the selected `ProviderAdapter`, bind drafts, expire stale >48h drafts, score latest
 * snapshots, append calibration rows, and enqueue `miss` / `win_outlier` items.
 */
export async function runCollect(opts: CollectOptions): Promise<CollectResult> {
  const nowIso = opts.nowIso ?? new Date().toISOString();

  if (opts.pauseFilePath && isPaused(opts.pauseFilePath)) {
    return {
      ok: true,
      paused: true,
      status: 'ok',
      appended: 0,
      expired: 0,
      enqueued: 0,
      calibrationRows: 0,
      posts: []
    };
  }

  const laneConfig: LaneConfig = opts.laneConfig ?? {
    platform: inferPlatformFromLane(opts.lane)
  };
  const defaults = getPlatformDefaults(laneConfig.platform, opts.lane, laneConfig);

  const provider: ProviderAdapter =
    opts.provider ??
    (opts.csvPath || opts.manualInput
      ? new ManualCsvProvider(laneConfig.platform)
      : getProvider(laneConfig.platform) ?? new ManualCsvProvider(laneConfig.platform));

  const release = opts.dryRun ? () => {} : acquireStateLock(opts.stateDir);
  try {
    const predsPath = path.join(opts.stateDir, 'ledger', opts.lane, 'predictions.jsonl');
    const postsPath = path.join(opts.stateDir, 'ledger', opts.lane, 'posts.jsonl');
    const queuePath = path.join(opts.stateDir, 'queue', 'pending-review.jsonl');
    const healthPath = path.join(opts.stateDir, 'queue', 'health.json');
    const calibrationPath = path.join(opts.stateDir, 'calibration', 'predictions.csv');

    const allPreds = readJsonl<PredictionRecord>(predsPath);
    const allLanePosts = readJsonl<NormalizedPostSnapshot>(postsPath);
    const existingQueue = readJsonl<PendingReviewItem>(queuePath);
    const currentHealth = readHealth(healthPath, nowIso);
    const activeDrafts = allPreds.filter((p) => p.status === 'active');

    const collectRes = await provider.collectOwnPosts({
      lane: opts.lane,
      laneConfig,
      credentials: opts.credentials ?? {},
      driver: opts.driver,
      activeDrafts,
      csvPath: opts.csvPath,
      manualInput: opts.manualInput
    });

    if (collectRes.status !== 'ok') {
      const nextHealth = applyCircuitBreaker(
        currentHealth,
        collectRes.status,
        collectRes.error,
        laneConfig.platform
      );
      if (!opts.dryRun) {
        writeHealth(healthPath, nextHealth);
      }
      return {
        ok: false,
        paused: false,
        status: collectRes.status,
        error: collectRes.error,
        appended: 0,
        expired: 0,
        enqueued: 0,
        calibrationRows: 0,
        posts: []
      };
    }

    if (opts.dryRun) {
      return {
        ok: true,
        paused: false,
        status: 'ok',
        appended: collectRes.posts.length,
        expired: 0,
        enqueued: 0,
        calibrationRows: 0,
        posts: collectRes.posts
      };
    }

    let appended = 0;
    let enqueued = 0;
    let calibrationRows = 0;
    let predsChanged = false;
    const minSample = laneConfig.min_sample ?? defaults.minSample;

    const collectedEntries: Array<{
      post: NormalizedPostSnapshot;
      matchedPred: PredictionRecord | null;
      didAppend: boolean;
    }> = [];

    // Pass 1: match drafts and idempotently persist all collected snapshots first
    // so baseline median calculations in Pass 2 are batch-order independent.
    for (const rawPost of collectRes.posts) {
      const post: NormalizedPostSnapshot = { ...rawPost, lane: opts.lane };
      const matchedPred = matchDraftPrediction(post, allPreds);
      if (!matchedPred) {
        post.unpredicted = true;
      }

      const didAppend = appendPostIdempotent(opts.stateDir, opts.lane, post);
      if (didAppend) {
        appended++;
        allLanePosts.push(post);
      }

      if (matchedPred && !matchedPred.post_id) {
        matchedPred.post_id = post.id;
        predsChanged = true;
      }

      collectedEntries.push({ post, matchedPred, didAppend });
    }

    const latestByPostId = new Map<string, NormalizedPostSnapshot>();
    for (const entry of allLanePosts) {
      const prev = latestByPostId.get(entry.id);
      latestByPostId.set(entry.id, prev ? pickLatestSnapshot(prev, entry) : entry);
    }

    // Pass 2: score each entry against latest-snapshot-per-post baselineMedian,
    // record calibration rows for newly appended snapshots, and update matchedPred.result
    // only on new appends or unset results using the latest snapshot for that post.
    const updatedPredResults = new Set<string>();
    for (const { post, matchedPred, didAppend } of collectedEntries) {
      const postSnapshots = allLanePosts.filter((entry) => entry.id === post.id);
      const otherLatestValues: number[] = [];
      for (const [otherId, latestSnap] of latestByPostId.entries()) {
        if (otherId !== post.id) {
          otherLatestValues.push(latestSnap.snapshot.kpi.value);
        }
      }
      const baselineMedian = computeMedian(otherLatestValues);

      const outcome = evaluateLatestSnapshot(
        postSnapshots,
        matchedPred,
        baselineMedian,
        minSample
      );

      if (matchedPred) {
        const latestSnap = latestByPostId.get(post.id) ?? post;
        if ((didAppend || !matchedPred.result) && !updatedPredResults.has(matchedPred.id)) {
          const latestActual = latestSnap.snapshot.kpi.value;
          const latestInInterval =
            latestActual >= matchedPred.p10 && latestActual <= matchedPred.p90;
          matchedPred.result = {
            actual: latestActual,
            error: latestActual - matchedPred.p50,
            in_interval: latestInInterval,
            recorded_at: nowIso
          };
          updatedPredResults.add(matchedPred.id);
          predsChanged = true;
        }

        if (didAppend) {
          const actual = post.snapshot.kpi.value;
          const inInterval = actual >= matchedPred.p10 && actual <= matchedPred.p90;
          const biasDir: 'below' | 'in' | 'above' =
            actual < matchedPred.p10 ? 'below' : actual > matchedPred.p90 ? 'above' : 'in';
          appendCalibrationRow(calibrationPath, {
            date: nowIso.slice(0, 10),
            lane: opts.lane,
            kpi: matchedPred.kpi,
            p10: matchedPred.p10,
            p50: matchedPred.p50,
            p90: matchedPred.p90,
            actual,
            inInterval,
            biasDir
          });
          calibrationRows++;
        }
      }

      if (didAppend && (outcome === 'miss' || outcome === 'win_outlier')) {
        const latestSnap = latestByPostId.get(post.id) ?? post;
        const duplicateQueue = existingQueue.some(
          (item) =>
            item.lane === opts.lane &&
            item.post_id === post.id &&
            item.window_bucket === latestSnap.snapshot.window_bucket &&
            item.reason === outcome
        );
        if (!duplicateQueue) {
          const item: PendingReviewItem = {
            id: `rev-${crypto.randomUUID().slice(0, 8)}`,
            lane: opts.lane,
            post_id: post.id,
            reason: outcome,
            status: 'pending',
            created_at: nowIso,
            window_bucket: latestSnap.snapshot.window_bucket,
            summary: `${outcome}: ${latestSnap.hook_text.slice(0, 80)} (${latestSnap.snapshot.kpi.name}=${latestSnap.snapshot.kpi.value}, impressions=${latestSnap.snapshot.impressions})`
          };
          appendJsonl(queuePath, item);
          existingQueue.push(item);
          enqueued++;
        }
      }
    }

    const expired = expireStalePredictions(allPreds, nowIso);
    if (expired > 0) {
      predsChanged = true;
    }
    if (predsChanged) {
      writeJsonl(predsPath, allPreds);
    }

    writeHealth(
      healthPath,
      applyCircuitBreaker(currentHealth, 'ok', undefined, laneConfig.platform)
    );

    return {
      ok: true,
      paused: false,
      status: 'ok',
      appended,
      expired,
      enqueued,
      calibrationRows,
      posts: collectRes.posts
    };
  } finally {
    release();
  }
}
