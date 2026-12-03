import fs from 'node:fs';
import path from 'node:path';
import { getActiveProfile, loadConfig } from '../core/config.js';
import { loadCredentials } from '../core/credentials.js';
import { resolveCrealoopPaths } from '../core/paths.js';
import { detectLocale, t } from '../i18n/index.js';
import {
  detectSchedulerDriver,
  getScheduleStatus,
  installSchedule,
  removeSchedule,
  renderSchedulePreview,
  runWatchLoop,
  type OsSchedulerDriver,
  type SchedulerActionResult,
  type SchedulerDriver,
  type WatchLoopResult
} from '../scheduler/index.js';
import type { BrowserDriver, createBrowserDriver } from '../browser/driver.js';
import type { Locale } from '../types.js';
import { runCollect, withCollectBrowserDriver } from './collect.js';
import { runMemory } from './memory.js';
import { runReview } from './review.js';

/** Options for `runSchedule()`. */
export interface RunScheduleOptions {
  action?: 'install' | 'status' | 'remove' | 'watch';
  driver?: OsSchedulerDriver;
  dryRun?: boolean;
  binPath?: string;
  workspace?: string;
  profileName?: string;
  langOverride?: string;
  unitDir?: string;
  launchAgentsDir?: string;
  collectIntervalMinutes?: number;
  reviewTimes?: string[];
  memoryTime?: string;
  tickIntervalMs?: number;
  signal?: AbortSignal;
  maxTicks?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execSyncImpl?: (command: string) => string;
  onLog?: (message: string) => void;
  browserDriver?: BrowserDriver;
  createBrowserDriverImpl?: typeof createBrowserDriver;
  runCollectImpl?: typeof runCollect;
}

/** Structured result returned by `runSchedule()`. */
export interface RunScheduleResult {
  ok: boolean;
  action: 'install' | 'status' | 'remove' | 'watch';
  driver: SchedulerDriver;
  locale: Locale;
  installed?: boolean;
  preview?: string;
  files?: string[];
  commands?: string[];
  watchResult?: WatchLoopResult;
  message: string;
}

function resolveDefaultBinPath(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (explicit) return explicit;
  const pathEnv = env.PATH ?? env.Path ?? '';
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.CMD;.EXE;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `crealoop${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue scanning PATH.
      }
    }
  }
  const entry = process.argv[1];
  if (entry && path.isAbsolute(entry) && /(?:crealoop|cli\.js)$/i.test(entry)) {
    try {
      fs.accessSync(entry, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return entry;
    } catch {
      // Fallback below.
    }
  }
  return 'crealoop';
}

/**
 * Manage cross-platform crealoop automation (`install`, `status`, `remove`, `watch`).
 */
export async function runSchedule(opts: RunScheduleOptions = {}): Promise<RunScheduleResult> {
  const action = opts.action ?? 'status';
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const driver: OsSchedulerDriver = opts.driver ?? detectSchedulerDriver(platform);
  const paths = resolveCrealoopPaths({ workspace: opts.workspace, env, platform });

  let configLocale: string | undefined = opts.langOverride;
  if (!configLocale && fs.existsSync(paths.configPath)) {
    try {
      configLocale = loadConfig(paths.configPath).locale;
    } catch {
      // Ignore invalid/missing config locale fallback.
    }
  }
  const locale = detectLocale(env, configLocale);

  if (action === 'watch') {
    const intervalMs = Math.max(1000, Math.floor((opts.collectIntervalMinutes ?? 30) * 60 * 1000));
    const watchResult = await runWatchLoop({
      collectIntervalMs: intervalMs,
      reviewTimes: opts.reviewTimes,
      memoryTime: opts.memoryTime,
      tickIntervalMs: opts.tickIntervalMs,
      signal: opts.signal,
      maxTicks: opts.maxTicks,
      onLog: opts.onLog,
      onCollect: async () => {
        if (!fs.existsSync(paths.configPath)) return;
        const cfg = loadConfig(paths.configPath);
        const profile = getActiveProfile(cfg, opts.profileName);
        const stateDir = profile.state_dir ?? paths.stateDir;
        const creds = loadCredentials(paths.credentialsPath);
        const activeLanes = Object.keys(profile.lanes).filter(
          (lane) => profile.lanes[lane]?.enabled !== false
        );
        if (activeLanes.length === 0) return;

        const collectFn = opts.runCollectImpl ?? runCollect;
        await withCollectBrowserDriver(
          {
            lanes: activeLanes.map((lane) => ({ lane, laneConfig: profile.lanes[lane] })),
            credentials: creds,
            profile,
            browserProfileDir: paths.browserProfileDir,
            pauseFilePath: paths.pauseFilePath,
            browserDriver: opts.browserDriver,
            createBrowserDriverImpl: opts.createBrowserDriverImpl,
            env,
            platform
          },
          async (driver) => {
            for (const lane of activeLanes) {
              await collectFn({
                stateDir,
                lane,
                laneConfig: profile.lanes[lane],
                credentials: creds,
                driver,
                pauseFilePath: paths.pauseFilePath,
                locale
              });
            }
          }
        );
      },
      onReview: async () => {
        if (!fs.existsSync(paths.configPath)) return;
        const cfg = loadConfig(paths.configPath);
        const profile = getActiveProfile(cfg, opts.profileName);
        const stateDir = profile.state_dir ?? paths.stateDir;
        const creds = loadCredentials(paths.credentialsPath);
        await runReview({
          stateDir,
          memoryRoot: profile.memory_root,
          lanes: Object.keys(profile.lanes),
          profileName: opts.profileName,
          config: cfg,
          credentials: creds,
          mode: profile.review_mode ?? 'auto',
          maxReviewsPerRun: profile.max_reviews_per_run,
          pauseFilePath: paths.pauseFilePath,
          locale,
          postSyncCmd: profile.post_sync_cmd
        });
      },
      onMemory: async () => {
        if (!fs.existsSync(paths.configPath)) return;
        const cfg = loadConfig(paths.configPath);
        const profile = getActiveProfile(cfg, opts.profileName);
        const stateDir = profile.state_dir ?? paths.stateDir;
        await runMemory({
          action: 'sync',
          stateDir,
          memoryRoot: profile.memory_root,
          lanes: Object.keys(profile.lanes),
          locale,
          postSyncCmd: profile.post_sync_cmd
        });
      }
    });

    return {
      ok: true,
      action: 'watch',
      driver: 'watch',
      locale,
      watchResult,
      message: `Watch loop stopped (${watchResult.stoppedReason}) after ${watchResult.collectRuns} collects`
    };
  }

  const renderOpts = {
    binPath: resolveDefaultBinPath(opts.binPath, env, platform),
    workspace: opts.workspace,
    profile: opts.profileName,
    collectIntervalMinutes: opts.collectIntervalMinutes,
    reviewTimes: opts.reviewTimes,
    memoryTime: opts.memoryTime,
    unitDir: opts.unitDir,
    launchAgentsDir: opts.launchAgentsDir,
    env,
    execSyncImpl: opts.execSyncImpl
  };

  if (action === 'install' && opts.dryRun) {
    const preview = renderSchedulePreview(driver, renderOpts);
    return {
      ok: true,
      action: 'install',
      driver,
      locale,
      installed: false,
      preview,
      message: preview
    };
  }

  let res: SchedulerActionResult;
  if (action === 'install') {
    res = installSchedule(driver, renderOpts);
    return {
      ok: res.ok,
      action: 'install',
      driver,
      locale,
      installed: res.installed,
      files: res.files,
      commands: res.commands,
      message: `${t(locale, 'schedule.installed', { driver })} (${res.detail})`
    };
  }

  if (action === 'remove') {
    res = removeSchedule(driver, renderOpts);
    return {
      ok: res.ok,
      action: 'remove',
      driver,
      locale,
      installed: res.installed,
      files: res.files,
      commands: res.commands,
      message: res.detail
    };
  }

  // status
  res = getScheduleStatus(driver, renderOpts);
  return {
    ok: res.ok,
    action: 'status',
    driver,
    locale,
    installed: res.installed,
    files: res.files,
    commands: res.commands,
    message: res.detail
  };
}
