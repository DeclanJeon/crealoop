import { normalizeClockTime } from './systemd.js';

/** Options controlling the foreground `crealoop schedule watch` loop. */
export interface WatchLoopOptions {
  collectIntervalMs?: number;
  reviewTimes?: string[];
  memoryTime?: string;
  tickIntervalMs?: number;
  runImmediateCollect?: boolean;
  signal?: AbortSignal;
  maxTicks?: number;
  onCollect?: () => Promise<void>;
  onReview?: () => Promise<void>;
  onMemory?: () => Promise<void>;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  now?: () => Date;
}

/** Summary returned when `runWatchLoop` stops via signal or tick limit. */
export interface WatchLoopResult {
  stoppedReason: 'signal' | 'aborted' | 'max_ticks';
  ticks: number;
  collectRuns: number;
  reviewRuns: number;
  memoryRuns: number;
}

const DEFAULT_COLLECT_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_TICK_INTERVAL_MS = 1000;
const DEFAULT_REVIEW_TIMES = ['09:30', '21:30'];

function formatDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatClockKey(date: Date): string {
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${hour}:${minute}`;
}

async function runSafely(
  fn: (() => Promise<void>) | undefined,
  label: string,
  onError: (err: unknown) => void
): Promise<boolean> {
  if (!fn) return false;
  try {
    await fn();
    return true;
  } catch (err: unknown) {
    onError(err instanceof Error ? err : new Error(`${label} failed: ${String(err)}`));
    return false;
  }
}

/**
 * Foreground cross-platform scheduler loop (`crealoop schedule watch`).
 * Stays alive until `SIGINT`, `SIGTERM`, `opts.signal`, or `opts.maxTicks`.
 */
export async function runWatchLoop(opts: WatchLoopOptions = {}): Promise<WatchLoopResult> {
  const collectIntervalMs = Math.max(10, opts.collectIntervalMs ?? DEFAULT_COLLECT_INTERVAL_MS);
  const tickIntervalMs = Math.max(5, opts.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
  const reviewTimes = new Set(
    (opts.reviewTimes && opts.reviewTimes.length > 0 ? opts.reviewTimes : DEFAULT_REVIEW_TIMES).map(
      normalizeClockTime
    )
  );
  const memoryTime = normalizeClockTime(opts.memoryTime ?? '23:00');
  const now = opts.now ?? (() => new Date());
  const onLog = opts.onLog ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const onError =
    opts.onError ??
    ((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[watch] error: ${msg}\n`);
    });

  let ticks = 0;
  let collectRuns = 0;
  let reviewRuns = 0;
  let memoryRuns = 0;
  let lastCollectAtMs = opts.runImmediateCollect === false ? now().getTime() : 0;
  const completedReviewSlots = new Set<string>();
  const completedMemoryDays = new Set<string>();

  if (opts.signal?.aborted) {
    return { stoppedReason: 'aborted', ticks, collectRuns, reviewRuns, memoryRuns };
  }

  return new Promise<WatchLoopResult>((resolve) => {
    let stopped = false;
    let inFlight = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = (reason: WatchLoopResult['stoppedReason']) => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ stoppedReason: reason, ticks, collectRuns, reviewRuns, memoryRuns });
    };

    const onSigInt = () => cleanup('signal');
    const onSigTerm = () => cleanup('signal');
    const onAbort = () => cleanup('aborted');

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    onLog(`[watch] started (collectIntervalMs=${collectIntervalMs})`);

    const scheduleNext = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        void step();
      }, tickIntervalMs);
    };

    const step = async () => {
      if (stopped) return;
      if (inFlight) {
        scheduleNext();
        return;
      }
      inFlight = true;
      ticks++;

      try {
        const current = now();
        const currentMs = current.getTime();
        const dateKey = formatDateKey(current);
        const clockKey = formatClockKey(current);

        if (lastCollectAtMs === 0 || currentMs - lastCollectAtMs >= collectIntervalMs) {
          lastCollectAtMs = currentMs;
          const ok = await runSafely(opts.onCollect, 'collect', onError);
          if (ok) {
            collectRuns++;
            onLog(`[watch] collect completed at ${current.toISOString()}`);
          }
        }

        if (!stopped && reviewTimes.has(clockKey)) {
          const slotKey = `${dateKey} ${clockKey}`;
          if (!completedReviewSlots.has(slotKey)) {
            completedReviewSlots.add(slotKey);
            const ok = await runSafely(opts.onReview, 'review', onError);
            if (ok) {
              reviewRuns++;
              onLog(`[watch] review completed for slot ${slotKey}`);
            }
          }
        }

        if (!stopped && clockKey === memoryTime && !completedMemoryDays.has(dateKey)) {
          completedMemoryDays.add(dateKey);
          const ok = await runSafely(opts.onMemory, 'memory', onError);
          if (ok) {
            memoryRuns++;
            onLog(`[watch] memory sync completed for ${dateKey}`);
          }
        }
      } finally {
        inFlight = false;
      }

      if (opts.maxTicks !== undefined && ticks >= opts.maxTicks) {
        cleanup('max_ticks');
        return;
      }

      scheduleNext();
    };

    if (opts.runImmediateCollect !== false) {
      void step();
    } else {
      scheduleNext();
    }
  });
}
