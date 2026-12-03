#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as clack from '@clack/prompts';
import { runAuth } from './commands/auth.js';
import { runCollect, withCollectBrowserDriver } from './commands/collect.js';
import type { BrowserDriver, createBrowserDriver } from './browser/driver.js';
import { runDemo } from './commands/demo.js';
import { runDoctor } from './commands/doctor.js';
import { runDraft } from './commands/draft.js';
import { formatAuthCheckLines, parseDecisionMode, parsePlatformsCsv, runInit } from './commands/init.js';
import { runMemory } from './commands/memory.js';
import { runProvider } from './commands/provider.js';
import { runReview } from './commands/review.js';
import { runSchedule } from './commands/schedule.js';
import { getActiveProfile, loadConfig } from './core/config.js';
import { loadCredentials } from './core/credentials.js';
import { resolveCrealoopPaths } from './core/paths.js';
import { readJsonl } from './core/state.js';
import { createDecisionAdapter } from './decision/openrouter-jev.js';
import { detectLocale, t } from './i18n/index.js';
import type { OsSchedulerDriver } from './scheduler/index.js';
import type {
  CrealoopConfig,
  DecisionAdapter,
  HealthState,
  Locale,
  NormalizedPostSnapshot,
  PendingReviewItem,
  PlatformId,
  ProfileConfig
} from './types.js';

const VERSION = '0.1.0';

function printHelp(locale: Locale): void {
  const lines = [
    t(locale, 'cli.title'),
    '',
    'Usage:',
    '  crealoop [command] [options]',
    '',
    'Commands:',
    '  init       Initialize workspace/global config, 0600 credentials, state, and .gitignore',
    '  auth       Authenticate browser sessions, repair expired auth, or set up API/OAuth',
    '  draft      Stage 0: Preload memory, lock prediction & run G-DEMAND/G-ANTI/G-HOOK (+ Jev QA)',
    '  collect    Stage 1: Collect metrics (--csv <file> | --manual <json>), bind & score',
    '  review     Stage 2: Diagnose misses/outliers with redaction, rollback & Jev cross-check',
    '  memory     Stage 3: Sync or show Second Brain Markdown mirror (sync | show)',
    '  provider   Manage extensible provider slots (list | add | test)',
    '  schedule   Manage OS automation (install | status | remove | watch)',
    '  doctor     Inspect config, 0600 credentials, stateCheck, pause flag, LLM, Jev, CDP & scheduler health',
    '  demo       Run isolated 10-second closed-loop sandbox without auth',
    '',
    'Init options:',
    '  --platforms <csv>           Configure default lanes for 1+ platforms (e.g. youtube,x,threads)',
    '  --decision <none|openrouter|pi>  Configure Stage 2 Jev semantic QA mode',
    '  --import-state <dir>        Import and validate an existing legacy state directory',
    '  --non-interactive           Skip interactive setup wizard',
    '',
    'Draft options:',
    '  --thumbnail <path>  Attach PNG/JPEG/WebP thumbnail for semantic G-HOOK check (or text fallback)',
    '  --strict-judge      Fail draft if configured Jev semantic judge is unavailable or errors',
    '',
    'Global options:',
    '  --workspace <dir>   Use local <dir>/.crealoop workspace',
    '  --profile <name>    Select config profile name',
    '  --lang <en|ko>      Override CLI language',
    '  -h, --help          Show help',
    '  -v, --version       Show version'
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function readDashboardBannerStats(stateDir: string): {
  status: string;
  pending: number;
  hitRate: string;
} {
  let status = 'ok';
  const healthPath = path.join(stateDir, 'queue', 'health.json');
  if (fs.existsSync(healthPath)) {
    try {
      const h = JSON.parse(fs.readFileSync(healthPath, 'utf8')) as Partial<HealthState>;
      if (h.status) status = h.status;
    } catch {
      status = 'parser_error';
    }
  }

  const queuePath = path.join(stateDir, 'queue', 'pending-review.jsonl');
  let pending = 0;
  if (fs.existsSync(queuePath)) {
    try {
      pending = readJsonl<PendingReviewItem>(queuePath).filter(
        (item) => item.status === 'pending'
      ).length;
    } catch {
      pending = 0;
    }
  }

  let hitRate = 'N/A (0/0)';
  const csvPath = path.join(stateDir, 'calibration', 'predictions.csv');
  if (fs.existsSync(csvPath)) {
    const lines = fs
      .readFileSync(csvPath, 'utf8')
      .split(/\r?\n/)
      .slice(1)
      .filter((l) => l.trim().length > 0);
    let total = 0;
    let hits = 0;
    for (const line of lines) {
      const col = line.split(',')[7]?.trim().toLowerCase();
      if (col === 'true' || col === 'false') {
        total++;
        if (col === 'true') hits++;
      }
    }
    if (total > 0) {
      hitRate = `${Math.round((hits / total) * 100)}% (${hits}/${total})`;
    }
  }

  return { status, pending, hitRate };
}

function resolveOptionalDecisionAdapter(
  workspace?: string,
  profileName?: string
): DecisionAdapter | undefined {
  try {
    const paths = resolveCrealoopPaths({ workspace });
    if (!fs.existsSync(paths.configPath)) return undefined;
    const config = loadConfig(paths.configPath);
    const creds = loadCredentials(paths.credentialsPath);
    return createDecisionAdapter(config, creds, { profileName });
  } catch {
    return undefined;
  }
}

function resolveDraftThumbnailInputs(
  thumbnailFlag: unknown,
  thumbnailTextFlag: unknown
): { thumbnailPath?: string; thumbnailText?: string } {
  let thumbnailPath: string | undefined;
  let thumbnailText = typeof thumbnailTextFlag === 'string' ? thumbnailTextFlag : undefined;
  if (typeof thumbnailFlag === 'string' && thumbnailFlag.trim().length > 0) {
    const trimmed = thumbnailFlag.trim();
    const looksLikeImagePath = /\.(png|jpe?g|webp)$/i.test(trimmed);
    let isExistingFile = false;
    try {
      isExistingFile = fs.existsSync(trimmed) && fs.statSync(trimmed).isFile();
    } catch {
      isExistingFile = false;
    }
    if (looksLikeImagePath || isExistingFile) {
      thumbnailPath = trimmed;
    } else if (!thumbnailText) {
      thumbnailText = trimmed;
    }
  }
  return { thumbnailPath, thumbnailText };
}

function loadRuntimeContext(opts: {
  workspace?: string;
  profileName?: string;
  langOverride?: string;
}): {
  paths: ReturnType<typeof resolveCrealoopPaths>;
  config: CrealoopConfig;
  creds: ReturnType<typeof loadCredentials>;
  profile: ProfileConfig;
  stateDir: string;
  lanes: string[];
  locale: Locale;
} {
  const paths = resolveCrealoopPaths({ workspace: opts.workspace });
  if (!fs.existsSync(paths.configPath)) {
    throw new Error(
      `crealoop is not initialized at ${paths.configPath}. Run "crealoop init" first.`
    );
  }
  const config = loadConfig(paths.configPath);
  const creds = loadCredentials(paths.credentialsPath);
  const profile = getActiveProfile(config, opts.profileName);
  const stateDir = profile.state_dir ?? paths.stateDir;
  const lanes = Object.keys(profile.lanes);
  const locale = detectLocale(process.env, opts.langOverride ?? config.locale);
  return { paths, config, creds, profile, stateDir, lanes, locale };
}

export interface InteractivePrompter {
  intro: typeof clack.intro;
  note: typeof clack.note;
  outro: typeof clack.outro;
  select: typeof clack.select;
  text: typeof clack.text;
  isCancel: typeof clack.isCancel;
}

/** Optional dependency overrides for `runCli()` and `runInteractiveMenu()`. */
export interface CliDependencies {
  browserDriver?: BrowserDriver;
  createBrowserDriverImpl?: typeof createBrowserDriver;
  runCollectImpl?: typeof runCollect;
  runInitImpl?: typeof runInit;
}

export async function runInteractiveMenu(opts: {
  workspace?: string;
  profileName?: string;
  langOverride?: string;
  prompter?: InteractivePrompter;
  browserDriver?: BrowserDriver;
  createBrowserDriverImpl?: typeof createBrowserDriver;
  runCollectImpl?: typeof runCollect;
}): Promise<number> {
  const ui = opts.prompter ?? clack;
  const initialLocale = detectLocale(process.env, opts.langOverride);
  const paths = resolveCrealoopPaths({ workspace: opts.workspace });

  if (!fs.existsSync(paths.configPath)) {
    const initRes = await runInit({
      workspace: opts.workspace,
      lang: opts.langOverride,
      profile: opts.profileName
    });
    ui.outro(t(initRes.locale, 'init.complete', { path: initRes.configPath }));
  }

  const ctx = loadRuntimeContext(opts);
  const stats = readDashboardBannerStats(ctx.stateDir);
  ui.intro(t(ctx.locale, 'cli.title'));
  ui.note(
    t(ctx.locale, 'cli.banner.health', {
      status: stats.status,
      pending: stats.pending,
      hitRate: stats.hitRate
    })
  );

  const action = await ui.select({
    message: t(ctx.locale, 'cli.menu.prompt'),
    options: [
      { value: 'draft', label: t(ctx.locale, 'cli.menu.draft') },
      { value: 'collect', label: t(ctx.locale, 'cli.menu.collect') },
      { value: 'review', label: t(ctx.locale, 'cli.menu.review') },
      { value: 'memory', label: t(ctx.locale, 'cli.menu.memory') },
      { value: 'doctor', label: t(ctx.locale, 'cli.menu.doctor') },
      { value: 'auth_provider_schedule', label: t(ctx.locale, 'cli.menu.auth_provider_schedule') },
      { value: 'demo', label: t(ctx.locale, 'cli.menu.demo') },
      { value: 'exit', label: t(ctx.locale, 'cli.menu.exit') }
    ]
  });

  if (ui.isCancel(action) || action === 'exit') {
    ui.outro(t(ctx.locale, 'cli.cancelled'));
    return 0;
  }

  if (action === 'demo') {
    const res = await runDemo({ locale: ctx.locale });
    ui.outro(
      t(ctx.locale, 'demo.complete', { ms: res.durationMs, path: res.dashboardPath })
    );
    return 0;
  }

  if (action === 'doctor') {
    const res = await runDoctor({
      workspace: opts.workspace,
      profileName: opts.profileName,
      decisionAdapter: resolveOptionalDecisionAdapter(opts.workspace, opts.profileName)
    });
    for (const check of res.checks) {
      process.stdout.write(`[${check.status.toUpperCase()}] ${check.name}: ${check.detail}\n`);
    }
    ui.outro(
      res.ok
        ? t(ctx.locale, 'doctor.ok', { count: res.checks.length })
        : t(ctx.locale, 'doctor.issues', { passed: res.passed, failed: res.failed })
    );
    return res.ok ? 0 : 1;
  }

  if (action === 'memory') {
    const res = await runMemory({
      action: 'sync',
      stateDir: ctx.stateDir,
      memoryRoot: ctx.profile.memory_root,
      lanes: ctx.lanes,
      locale: ctx.locale,
      postSyncCmd: ctx.profile.post_sync_cmd
    });
    ui.outro(
      t(ctx.locale, 'memory.synced', {
        files: res.filesWritten?.length ?? 0,
        lessons: res.lessonsPromoted ?? 0
      })
    );
    return 0;
  }

  if (action === 'review') {
    const decisionAdapter = createDecisionAdapter(ctx.config, ctx.creds, {
      profileName: opts.profileName
    });
    const res = await runReview({
      stateDir: ctx.stateDir,
      memoryRoot: ctx.profile.memory_root,
      lanes: ctx.lanes,
      profileName: opts.profileName,
      config: ctx.config,
      credentials: ctx.creds,
      decisionAdapter,
      decisionThresholds: ctx.profile.decision?.thresholds,
      mode: ctx.profile.review_mode ?? 'auto',
      maxReviewsPerRun: ctx.profile.max_reviews_per_run,
      pauseFilePath: ctx.paths.pauseFilePath,
      locale: ctx.locale,
      postSyncCmd: ctx.profile.post_sync_cmd
    });
    ui.outro(
      res.skipped
        ? t(ctx.locale, 'review.empty')
        : res.ok
          ? t(ctx.locale, 'review.done', { processed: res.processed })
          : t(ctx.locale, 'review.rolled_back')
    );
    return res.ok ? 0 : 1;
  }

  if (action === 'draft') {
    const lane = ctx.lanes[0] ?? 'x-en';
    const laneConfig = ctx.profile.lanes[lane] ?? { platform: 'x' as PlatformId };
    const hookText = await ui.text({ message: 'Hook text' });
    if (ui.isCancel(hookText)) return 0;
    const hypothesis = await ui.text({ message: 'Hypothesis' });
    if (ui.isCancel(hypothesis)) return 0;
    const p10Raw = await ui.text({ message: 'p10', initialValue: '10' });
    if (ui.isCancel(p10Raw)) return 0;
    const p50Raw = await ui.text({ message: 'p50', initialValue: '25' });
    if (ui.isCancel(p50Raw)) return 0;
    const p90Raw = await ui.text({ message: 'p90', initialValue: '60' });
    if (ui.isCancel(p90Raw)) return 0;
    const p10 = Number(p10Raw);
    const p50 = Number(p50Raw);
    const p90 = Number(p90Raw);
    const kill = await ui.text({ message: 'Kill condition', initialValue: 'impressions < 300' });
    if (ui.isCancel(kill)) return 0;

    const decisionAdapter = createDecisionAdapter(ctx.config, ctx.creds, {
      profileName: opts.profileName
    });
    const draftRes = await runDraft({
      stateDir: ctx.stateDir,
      memoryRoot: ctx.profile.memory_root,
      lane,
      platform: laneConfig.platform,
      mode: 'regular',
      hook_text: String(hookText),
      hypothesis: String(hypothesis),
      p10,
      p50,
      p90,
      kill_condition: String(kill),
      kpi: laneConfig.kpi,
      golden_window_hours: laneConfig.golden_window_hours,
      locale: ctx.locale,
      decisionAdapter,
      decisionThresholds: ctx.profile.decision?.thresholds,
      strictJudge: ctx.profile.decision?.strict
    });
    const lockedAntiCount = draftRes.preloaded.antiPatterns.filter(
      (item) => item.status === 'locked'
    ).length;
    ui.note(
      t(ctx.locale, 'draft.preloaded', {
        lane,
        rules: draftRes.preloaded.rules.length,
        lockedAnti: lockedAntiCount,
        predictions: draftRes.preloaded.recentPredictions.length,
        lessons: draftRes.preloaded.lessonFiles.length
      })
    );
    if (!draftRes.ok) {
      const reasons = draftRes.qaResults
        .filter((q) => q.status === 'FAIL')
        .flatMap((q) => q.reasons)
        .join('; ');
      ui.outro(
        t(ctx.locale, 'draft.blocked', { gate: draftRes.blockedBy ?? 'QA', reasons })
      );
      return 1;
    }
    ui.outro(t(ctx.locale, 'draft.passed', { id: draftRes.id ?? '', lane }));
    return 0;
  }

  if (action === 'collect') {
    const csvInput = await ui.text({ message: 'CSV file path' });
    if (ui.isCancel(csvInput)) return 0;
    const csvPath = String(csvInput).trim() || undefined;
    const lane = ctx.lanes[0] ?? 'x-en';
    const laneConfig = ctx.profile.lanes[lane];
    const creds = loadCredentials(ctx.paths.credentialsPath);
    const collectFn = opts.runCollectImpl ?? runCollect;
    const res = await withCollectBrowserDriver(
      {
        lanes: [{ lane, laneConfig }],
        credentials: creds,
        profile: ctx.profile,
        browserProfileDir: ctx.paths.browserProfileDir,
        csvPath,
        pauseFilePath: ctx.paths.pauseFilePath,
        browserDriver: opts.browserDriver,
        createBrowserDriverImpl: opts.createBrowserDriverImpl
      },
      (driver) =>
        collectFn({
          stateDir: ctx.stateDir,
          lane,
          laneConfig,
          credentials: creds,
          driver,
          csvPath,
          pauseFilePath: ctx.paths.pauseFilePath,
          locale: ctx.locale
        })
    );
    ui.outro(
      t(ctx.locale, 'collect.summary', {
        appended: res.appended,
        expired: res.expired,
        enqueued: res.enqueued
      })
    );
    return res.ok ? 0 : 1;
  }

  ui.outro(
    initialLocale === 'ko'
      ? 'Auth / Provider / Schedule 서브커맨드는 `crealoop --help`를 참고하세요.'
      : 'Use subcommands `auth`, `provider`, or `schedule` directly (`crealoop --help`).'
  );
  return 0;
}

function normalizeOptionalExportPromptArg(argv: string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--export-prompt') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        normalized.push('--export-prompt=');
        continue;
      }
    }
    normalized.push(arg);
  }
  return normalized;
}

/** Parse CLI arguments, dispatch the target command, and return a process exit code. */
export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  const normalizedArgv = normalizeOptionalExportPromptArg(argv);
  const { values, positionals } = parseArgs({
    args: normalizedArgv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      workspace: { type: 'string' },
      profile: { type: 'string' },
      lang: { type: 'string' },
      'import-state': { type: 'string' },
      'non-interactive': { type: 'boolean' },
      platforms: { type: 'string' },
      decision: { type: 'string' },
      lane: { type: 'string' },
      platform: { type: 'string' },
      mode: { type: 'string' },
      hook: { type: 'string' },
      hypothesis: { type: 'string' },
      p10: { type: 'string' },
      p50: { type: 'string' },
      p90: { type: 'string' },
      kill: { type: 'string' },
      kpi: { type: 'string' },
      title: { type: 'string' },
      thumbnail: { type: 'string' },
      'thumbnail-text': { type: 'string' },
      'strict-judge': { type: 'boolean' },
      opening: { type: 'string' },
      duration: { type: 'string' },
      csv: { type: 'string' },
      manual: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'dry-run-prompt': { type: 'boolean' },
      'export-prompt': { type: 'string' },
      apply: { type: 'string' },
      'max-reviews': { type: 'string' },
      json: { type: 'boolean' },
      api: { type: 'boolean' },
      token: { type: 'string' },
      'user-id': { type: 'string' },
      channel: { type: 'string' },
      'downloads-dir': { type: 'string' },
      timeout: { type: 'string' },
      driver: { type: 'string' },
      window: { type: 'string' },
      'min-sample': { type: 'string' },
      handle: { type: 'string' },
      interval: { type: 'string' },
      bin: { type: 'string' }
    }
  });

  const langOpt = typeof values.lang === 'string' ? values.lang : undefined;
  const workspaceOpt = typeof values.workspace === 'string' ? values.workspace : undefined;
  const profileOpt = typeof values.profile === 'string' ? values.profile : undefined;
  const locale = detectLocale(process.env, langOpt);

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (values.help) {
    printHelp(locale);
    return 0;
  }

  const command = positionals[0];
  if (!command) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      printHelp(locale);
      return 0;
    }
    return runInteractiveMenu({
      workspace: workspaceOpt,
      profileName: profileOpt,
      langOverride: langOpt
    });
  }

  switch (command) {
    case 'init': {
      const initFn = deps.runInitImpl ?? runInit;
      const res = await initFn({
        workspace: workspaceOpt,
        lang: langOpt,
        profile: profileOpt,
        platforms:
          typeof values.platforms === 'string' ? parsePlatformsCsv(values.platforms) : undefined,
        decisionMode:
          typeof values.decision === 'string' ? parseDecisionMode(values.decision) : undefined,
        importStatePath:
          typeof values['import-state'] === 'string' ? values['import-state'] : undefined,
        nonInteractive: Boolean(values['non-interactive'])
      });
      process.stdout.write(`${t(res.locale, 'init.complete', { path: res.configPath })}\n`);
      if (res.lanes.length > 0) {
        process.stdout.write(`Lanes: ${res.lanes.join(', ')}\n`);
      }
      if (res.decision) {
        process.stdout.write(
          `Decision QA: ${res.decision.mode}${res.decision.model ? ` (${res.decision.model})` : ''}\n`
        );
      }
      if (res.authChecks && res.authChecks.length > 0) {
        for (const line of formatAuthCheckLines(res.authChecks)) {
          process.stdout.write(`${line}\n`);
        }
      }
      if (res.gitignore.updated) {
        process.stdout.write(
          `${t(res.locale, 'init.gitignore_updated', {
            entries: res.gitignore.added.join(', ')
          })}\n`
        );
      }
      if (res.imported) {
        process.stdout.write(
          `${t(res.locale, 'init.imported_state', { path: res.stateDir })}\n`
        );
      }
      return 0;
    }

    case 'demo': {
      const res = await runDemo({ locale });
      process.stdout.write(
        `${t(locale, 'demo.complete', { ms: res.durationMs, path: res.dashboardPath })}\n`
      );
      return res.ok ? 0 : 1;
    }

    case 'doctor': {
      const res = await runDoctor({
        workspace: workspaceOpt,
        profileName: profileOpt,
        json: Boolean(values.json),
        decisionAdapter: resolveOptionalDecisionAdapter(workspaceOpt, profileOpt)
      });
      if (values.json && res.json) {
        process.stdout.write(`${res.json}\n`);
      } else {
        process.stdout.write(`${t(locale, 'doctor.title')}\n`);
        for (const c of res.checks) {
          process.stdout.write(`- [${c.status.toUpperCase()}] ${c.name}: ${c.detail}\n`);
        }
        process.stdout.write(
          `${
            res.ok
              ? t(locale, 'doctor.ok', { count: res.checks.length })
              : t(locale, 'doctor.issues', { passed: res.passed, failed: res.failed })
          }\n`
        );
      }
      return res.ok ? 0 : 1;
    }

    case 'draft': {
      const ctx = loadRuntimeContext({
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      const lane =
        typeof values.lane === 'string' ? values.lane : (ctx.lanes[0] ?? 'x-en');
      const laneConfig = ctx.profile.lanes[lane];
      const platform =
        (typeof values.platform === 'string' ? (values.platform as PlatformId) : undefined) ??
        laneConfig?.platform ??
        'x';
      const mode = values.mode === 'quick' ? 'quick' : 'regular';

      const numOrUndef = (v: unknown): number | undefined => {
        if (typeof v !== 'string') return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };

      const decisionAdapter = createDecisionAdapter(ctx.config, ctx.creds, {
        profileName: profileOpt
      });
      const { thumbnailPath, thumbnailText } = resolveDraftThumbnailInputs(
        values.thumbnail,
        values['thumbnail-text']
      );

      const res = await runDraft({
        stateDir: ctx.stateDir,
        memoryRoot: ctx.profile.memory_root,
        lane,
        platform,
        mode,
        hook_text: typeof values.hook === 'string' ? values.hook : '',
        hypothesis: typeof values.hypothesis === 'string' ? values.hypothesis : undefined,
        p10: numOrUndef(values.p10),
        p50: numOrUndef(values.p50),
        p90: numOrUndef(values.p90),
        kill_condition: typeof values.kill === 'string' ? values.kill : undefined,
        kpi: typeof values.kpi === 'string' ? values.kpi : laneConfig?.kpi,
        title: typeof values.title === 'string' ? values.title : undefined,
        thumbnail_text: thumbnailText,
        thumbnailPath,
        opening_3s: typeof values.opening === 'string' ? values.opening : undefined,
        duration_sec: numOrUndef(values.duration),
        golden_window_hours: laneConfig?.golden_window_hours,
        locale: ctx.locale,
        decisionAdapter,
        decisionThresholds: ctx.profile.decision?.thresholds,
        strictJudge: Boolean(values['strict-judge']) || Boolean(ctx.profile.decision?.strict)
      });

      const lockedAntiCount = res.preloaded.antiPatterns.filter(
        (item) => item.status === 'locked'
      ).length;
      process.stdout.write(
        `${t(ctx.locale, 'draft.preloaded', {
          lane,
          rules: res.preloaded.rules.length,
          lockedAnti: lockedAntiCount,
          predictions: res.preloaded.recentPredictions.length,
          lessons: res.preloaded.lessonFiles.length
        })}\n`
      );

      if (!res.ok) {
        const reasons = res.qaResults
          .filter((q) => q.status === 'FAIL')
          .flatMap((q) => q.reasons)
          .join('; ');
        process.stderr.write(
          `${t(ctx.locale, 'draft.blocked', { gate: res.blockedBy ?? 'QA', reasons })}\n`
        );
        return 1;
      }

      for (const warn of res.qaResults.filter((q) => q.status === 'WARN')) {
        process.stdout.write(
          `${t(ctx.locale, 'draft.warn', { gate: warn.gate, reasons: warn.reasons.join('; ') })}\n`
        );
      }
      process.stdout.write(`${t(ctx.locale, 'draft.passed', { id: res.id ?? '', lane })}\n`);
      return 0;
    }

    case 'collect': {
      const ctx = loadRuntimeContext({
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      const targetLanes =
        typeof values.lane === 'string' ? [values.lane] : ctx.lanes;
      const creds = loadCredentials(ctx.paths.credentialsPath);
      const csvPath = typeof values.csv === 'string' ? values.csv : undefined;
      const manualInput =
        typeof values.manual === 'string'
          ? (JSON.parse(values.manual) as Partial<NormalizedPostSnapshot>[])
          : undefined;
      const collectFn = deps.runCollectImpl ?? runCollect;

      return withCollectBrowserDriver(
        {
          lanes: targetLanes.map((lane) => ({ lane, laneConfig: ctx.profile.lanes[lane] })),
          credentials: creds,
          profile: ctx.profile,
          browserProfileDir: ctx.paths.browserProfileDir,
          csvPath,
          manualInput,
          pauseFilePath: ctx.paths.pauseFilePath,
          browserDriver: deps.browserDriver,
          createBrowserDriverImpl: deps.createBrowserDriverImpl
        },
        async (driver) => {
          let totalAppended = 0;
          let totalExpired = 0;
          let totalEnqueued = 0;
          let hadError = false;

          for (const lane of targetLanes) {
            const res = await collectFn({
              stateDir: ctx.stateDir,
              lane,
              laneConfig: ctx.profile.lanes[lane],
              credentials: creds,
              driver,
              csvPath,
              manualInput,
              dryRun: Boolean(values['dry-run']),
              pauseFilePath: ctx.paths.pauseFilePath,
              locale: ctx.locale
            });
            if (res.paused) {
              process.stdout.write(`${t(ctx.locale, 'collect.paused')}\n`);
              return 0;
            }
            if (!res.ok) {
              hadError = true;
              process.stderr.write(`${res.error ?? res.status ?? 'collect failed'}\n`);
            }
            totalAppended += res.appended;
            totalExpired += res.expired;
            totalEnqueued += res.enqueued;
          }

          process.stdout.write(
            `${t(ctx.locale, 'collect.summary', {
              appended: totalAppended,
              expired: totalExpired,
              enqueued: totalEnqueued
            })}\n`
          );
          return hadError ? 1 : 0;
        }
      );
    }

    case 'review': {
      const ctx = loadRuntimeContext({
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      const lanes =
        typeof values.lane === 'string' ? [values.lane] : ctx.lanes;
      const mode =
        values.mode === 'queue-only'
          ? 'queue-only'
          : values.mode === 'auto'
            ? 'auto'
            : (ctx.profile.review_mode ?? 'auto');
      const decisionAdapter = createDecisionAdapter(ctx.config, ctx.creds, {
        profileName: profileOpt
      });

      const res = await runReview({
        stateDir: ctx.stateDir,
        memoryRoot: ctx.profile.memory_root,
        lanes,
        profileName: profileOpt,
        config: ctx.config,
        credentials: ctx.creds,
        decisionAdapter,
        decisionThresholds: ctx.profile.decision?.thresholds,
        mode,
        dryRun: Boolean(values['dry-run']),
        dryRunPrompt: Boolean(values['dry-run-prompt']),
        exportPromptPath:
          typeof values['export-prompt'] === 'string'
            ? (values['export-prompt'].length > 0 ? values['export-prompt'] : true)
            : false,
        applyPath: typeof values.apply === 'string' ? values.apply : undefined,
        maxReviewsPerRun:
          typeof values['max-reviews'] === 'string'
            ? Number(values['max-reviews'])
            : ctx.profile.max_reviews_per_run,
        pauseFilePath: ctx.paths.pauseFilePath,
        locale: ctx.locale,
        postSyncCmd: ctx.profile.post_sync_cmd
      });

      if (res.dryRunPrompt && res.prompt) {
        process.stdout.write(`${res.prompt}\n`);
        return 0;
      }
      if (res.exportedPromptPath) {
        process.stdout.write(
          `${t(ctx.locale, 'review.exported_prompt', { path: res.exportedPromptPath })}\n`
        );
        return 0;
      }
      if (res.skipped) {
        process.stdout.write(`${t(ctx.locale, 'review.empty')}\n`);
        return 0;
      }
      if (!res.ok) {
        process.stderr.write(`${t(ctx.locale, 'review.rolled_back')} (${res.error ?? ''})\n`);
        return 1;
      }
      if (res.decisionCrossCheck) {
        for (const warning of res.decisionCrossCheck.warnings) {
          process.stdout.write(`${t(ctx.locale, 'review.decision_warning', { warning })}\n`);
        }
        if (res.decisionCrossCheck.downgradedRules.length > 0) {
          process.stdout.write(
            `${t(ctx.locale, 'review.decision_downgraded', {
              count: res.decisionCrossCheck.downgradedRules.length,
              rules: res.decisionCrossCheck.downgradedRules.join(', ')
            })}\n`
          );
        }
      }
      process.stdout.write(
        `${t(ctx.locale, 'review.done', { processed: res.processed })}\n`
      );
      return 0;
    }

    case 'memory': {
      const sub = positionals[1] === 'show' ? 'show' : 'sync';
      const ctx = loadRuntimeContext({
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      const res = await runMemory({
        action: sub,
        stateDir: ctx.stateDir,
        memoryRoot: ctx.profile.memory_root,
        lanes: ctx.lanes,
        locale: ctx.locale,
        postSyncCmd: ctx.profile.post_sync_cmd
      });
      if (sub === 'show') {
        process.stdout.write(`${res.content ?? ''}\n`);
      } else {
        process.stdout.write(
          `${t(ctx.locale, 'memory.synced', {
            files: res.filesWritten?.length ?? 0,
            lessons: res.lessonsPromoted ?? 0
          })}\n`
        );
      }
      return 0;
    }

    case 'auth': {
      const target = positionals[1];
      const timeoutVal =
        typeof values.timeout === 'string' && Number.isFinite(Number(values.timeout))
          ? Number(values.timeout)
          : undefined;
      const res = await runAuth({
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt,
        target,
        api: Boolean(values.api),
        token: typeof values.token === 'string' ? values.token : undefined,
        userId: typeof values['user-id'] === 'string' ? values['user-id'] : undefined,
        channelId: typeof values.channel === 'string' ? values.channel : undefined,
        downloadsDir:
          typeof values['downloads-dir'] === 'string' ? values['downloads-dir'] : undefined,
        timeoutMs: timeoutVal,
        onStatus: (msg) => process.stdout.write(`${msg}\n`)
      });
      if (!res.ok) {
        process.stderr.write(`${res.message}\n`);
        return 1;
      }
      process.stdout.write(`${res.message}\n`);
      if (res.channelId) {
        process.stdout.write(`Pinned channel: ${res.channelId}\n`);
      }
      if (res.maskedToken) {
        process.stdout.write(`Credential: ${res.maskedToken}\n`);
      }
      return 0;
    }

    case 'provider': {
      const subRaw = positionals[1] ?? 'list';
      if (subRaw !== 'list' && subRaw !== 'add' && subRaw !== 'test') {
        process.stderr.write(`Unknown provider subcommand: ${subRaw}\n`);
        return 1;
      }
      const numOpt = (v: unknown): number | undefined => {
        if (typeof v !== 'string') return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };
      const manualInput =
        typeof values.manual === 'string'
          ? (JSON.parse(values.manual) as Partial<NormalizedPostSnapshot>[])
          : undefined;
      const res = await runProvider({
        action: subRaw,
        target:
          positionals[2] ?? (typeof values.platform === 'string' ? values.platform : undefined),
        lane: typeof values.lane === 'string' ? values.lane : undefined,
        kpi: typeof values.kpi === 'string' ? values.kpi : undefined,
        windowHours: numOpt(values.window),
        minSample: numOpt(values['min-sample']),
        handle: typeof values.handle === 'string' ? values.handle : undefined,
        csvPath: typeof values.csv === 'string' ? values.csv : undefined,
        manualInput,
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      if (values.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return res.ok ? 0 : 1;
      }
      if (!res.ok) {
        process.stderr.write(`${res.message}\n`);
        return 1;
      }
      process.stdout.write(`${res.message}\n`);
      if (subRaw === 'list') {
        for (const p of res.providers) {
          process.stdout.write(
            `- ${p.id} [${p.tier}/${p.evidenceStatus}] auth=${p.authModes.join(',')} window=${p.defaultWindowHours}h minSample=${p.defaultMinSample}\n`
          );
        }
      }
      return 0;
    }

    case 'schedule': {
      const subRaw = positionals[1] ?? 'status';
      if (
        subRaw !== 'install' &&
        subRaw !== 'status' &&
        subRaw !== 'remove' &&
        subRaw !== 'watch'
      ) {
        process.stderr.write(`Unknown schedule subcommand: ${subRaw}\n`);
        return 1;
      }
      const driverOpt =
        values.driver === 'systemd' || values.driver === 'launchd' || values.driver === 'schtasks'
          ? (values.driver as OsSchedulerDriver)
          : undefined;
      const intervalMin =
        typeof values.interval === 'string' && Number.isFinite(Number(values.interval))
          ? Number(values.interval)
          : undefined;
      const res = await runSchedule({
        action: subRaw,
        driver: driverOpt,
        dryRun: Boolean(values['dry-run']),
        binPath: typeof values.bin === 'string' ? values.bin : undefined,
        collectIntervalMinutes: intervalMin,
        workspace: workspaceOpt,
        profileName: profileOpt,
        langOverride: langOpt
      });
      if (values.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return res.ok ? 0 : 1;
      }
      if (!res.ok) {
        process.stderr.write(`${res.message}\n`);
        return 1;
      }
      process.stdout.write(`${res.message}\n`);
      return 0;
    }

    default: {
      process.stderr.write(`${t(locale, 'cli.unknown_command', { command })}\n`);
      printHelp(locale);
      return 1;
    }
  }
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${msg}\n`);
      process.exit(1);
    });
}
