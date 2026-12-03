import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Shared options for rendering or installing OS-native crealoop schedules. */
export interface SchedulerRenderOptions {
  binPath?: string;
  workspace?: string;
  profile?: string;
  collectIntervalMinutes?: number;
  reviewTimes?: string[];
  memoryTime?: string;
  unitDir?: string;
  launchAgentsDir?: string;
  env?: NodeJS.ProcessEnv;
  execSyncImpl?: (command: string) => string;
}

/** Rendered systemd `--user` unit and timer file contents. */
export interface SystemdUnits {
  collectService: string;
  collectTimer: string;
  reviewService: string;
  reviewTimer: string;
  memoryService: string;
  memoryTimer: string;
}

/** Result of installing, querying, or removing OS scheduler entries. */
export interface SchedulerActionResult {
  ok: boolean;
  driver: 'systemd' | 'launchd' | 'schtasks';
  installed?: boolean;
  files?: string[];
  commands?: string[];
  detail: string;
}

const DEFAULT_REVIEW_TIMES = ['09:30', '21:30'];

/** Parse a `HH:MM` clock string into numeric hour and minute components. */
export function parseClockTime(raw: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid clock time "${raw}"; expected HH:MM`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Out-of-range clock time "${raw}"`);
  }
  return { hour, minute };
}

/** Normalize a `HH:MM` clock string to `HH:MM` (zero-padded). */
export function normalizeClockTime(raw: string): string {
  const { hour, minute } = parseClockTime(raw);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Build CLI argument array for a crealoop subcommand invocation. */
export function buildCrealoopArgs(subcommand: string[], opts: SchedulerRenderOptions): string[] {
  const args = [...subcommand];
  if (opts.workspace) {
    args.push('--workspace', opts.workspace);
  }
  if (opts.profile) {
    args.push('--profile', opts.profile);
  }
  return args;
}

function quoteSystemdArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatExecStart(binPath: string, args: string[]): string {
  const parts = path.isAbsolute(binPath)
    ? [binPath, ...args]
    : ['/usr/bin/env', binPath, ...args];
  return parts.map(quoteSystemdArg).join(' ');
}

/** Resolve the user's systemd `--user` unit directory without hardcoding any home path. */
export function resolveSystemdUnitDir(opts: Pick<SchedulerRenderOptions, 'unitDir' | 'env'> = {}): string {
  if (opts.unitDir) return opts.unitDir;
  const env = opts.env ?? process.env;
  const home = env.HOME || os.homedir();
  const configBase = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  return path.join(configBase, 'systemd', 'user');
}

/**
 * Render Linux `systemd --user` service and timer units for collect, review, and memory sync.
 * Emits separate `OnCalendar=` lines for each review time (never comma-separated calendars).
 */
export function renderSystemdUnits(opts: SchedulerRenderOptions = {}): SystemdUnits {
  const binPath = opts.binPath || 'crealoop';
  const intervalMin = Math.max(1, Math.floor(opts.collectIntervalMinutes ?? 30));
  const reviewTimes = (opts.reviewTimes && opts.reviewTimes.length > 0
    ? opts.reviewTimes
    : DEFAULT_REVIEW_TIMES
  ).map(normalizeClockTime);
  const memoryTime = normalizeClockTime(opts.memoryTime ?? '23:00');

  const collectExec = formatExecStart(binPath, buildCrealoopArgs(['collect'], opts));
  const reviewExec = formatExecStart(binPath, buildCrealoopArgs(['review'], opts));
  const memoryExec = formatExecStart(binPath, buildCrealoopArgs(['memory', 'sync'], opts));

  const reviewOnCalendarLines = reviewTimes
    .map((time) => `OnCalendar=*-*-* ${time}:00`)
    .join('\n');

  const collectService = [
    '[Unit]',
    'Description=crealoop Stage 1 metric collection',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${collectExec}`,
    'TimeoutStartSec=180s',
    'NoNewPrivileges=yes',
    ''
  ].join('\n');

  const collectTimer = [
    '[Unit]',
    'Description=crealoop Stage 1 collection timer',
    '',
    '[Timer]',
    'OnBootSec=5m',
    `OnUnitActiveSec=${intervalMin}m`,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    ''
  ].join('\n');

  const reviewService = [
    '[Unit]',
    'Description=crealoop Stage 2 event-driven review',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${reviewExec}`,
    'TimeoutStartSec=360s',
    'NoNewPrivileges=yes',
    ''
  ].join('\n');

  const reviewTimer = [
    '[Unit]',
    'Description=crealoop Stage 2 review timer',
    '',
    '[Timer]',
    reviewOnCalendarLines,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    ''
  ].join('\n');

  const memoryService = [
    '[Unit]',
    'Description=crealoop Stage 3 Second Brain memory mirror sync',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${memoryExec}`,
    'TimeoutStartSec=120s',
    'NoNewPrivileges=yes',
    ''
  ].join('\n');

  const memoryTimer = [
    '[Unit]',
    'Description=crealoop Stage 3 memory mirror timer',
    '',
    '[Timer]',
    `OnCalendar=*-*-* ${memoryTime}:00`,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    ''
  ].join('\n');

  return {
    collectService,
    collectTimer,
    reviewService,
    reviewTimer,
    memoryService,
    memoryTimer
  };
}

const SYSTEMD_UNIT_MAP: Array<[keyof SystemdUnits, string]> = [
  ['collectService', 'crealoop-collect.service'],
  ['collectTimer', 'crealoop-collect.timer'],
  ['reviewService', 'crealoop-review.service'],
  ['reviewTimer', 'crealoop-review.timer'],
  ['memoryService', 'crealoop-memory.service'],
  ['memoryTimer', 'crealoop-memory.timer']
];

const SYSTEMD_TIMERS = ['crealoop-collect.timer', 'crealoop-review.timer', 'crealoop-memory.timer'];

function defaultExec(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Write systemd `--user` unit/timer files and enable timers via `systemctl --user`. */
export function installSystemdUnits(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const unitDir = resolveSystemdUnitDir(opts);
  const units = renderSystemdUnits(opts);
  const exec = opts.execSyncImpl ?? defaultExec;

  fs.mkdirSync(unitDir, { recursive: true });
  const files: string[] = [];
  for (const [key, filename] of SYSTEMD_UNIT_MAP) {
    const targetPath = path.join(unitDir, filename);
    fs.writeFileSync(targetPath, units[key], 'utf8');
    files.push(targetPath);
  }

  const commands = [
    'systemctl --user daemon-reload',
    ...SYSTEMD_TIMERS.map((timer) => `systemctl --user enable --now ${timer}`)
  ];
  for (const cmd of commands) {
    exec(cmd);
  }

  return {
    ok: true,
    driver: 'systemd',
    installed: true,
    files,
    commands,
    detail: `Installed ${files.length} systemd user units in ${unitDir}`
  };
}

/** Check whether crealoop systemd `--user` unit files are installed and enabled. */
export function getSystemdStatus(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const unitDir = resolveSystemdUnitDir(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  const existingFiles = SYSTEMD_UNIT_MAP.map(([, f]) => path.join(unitDir, f)).filter((p) =>
    fs.existsSync(p)
  );
  if (existingFiles.length === 0) {
    return {
      ok: true,
      driver: 'systemd',
      installed: false,
      files: [],
      detail: `No systemd user units installed in ${unitDir}`
    };
  }

  const statuses: string[] = [];
  for (const timer of SYSTEMD_TIMERS) {
    try {
      const out = exec(`systemctl --user is-enabled ${timer}`).trim();
      statuses.push(`${timer}=${out || 'unknown'}`);
    } catch {
      statuses.push(`${timer}=inactive`);
    }
  }

  return {
    ok: true,
    driver: 'systemd',
    installed: existingFiles.length === SYSTEMD_UNIT_MAP.length,
    files: existingFiles,
    detail: `Systemd units present (${existingFiles.length}/${SYSTEMD_UNIT_MAP.length}): ${statuses.join(', ')}`
  };
}

/** Disable and remove crealoop systemd `--user` unit and timer files. */
export function removeSystemdUnits(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const unitDir = resolveSystemdUnitDir(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  const commands: string[] = [];

  for (const timer of SYSTEMD_TIMERS) {
    const cmd = `systemctl --user disable --now ${timer}`;
    commands.push(cmd);
    try {
      exec(cmd);
    } catch {
      // Ignore missing/already-stopped timers during cleanup.
    }
  }

  const removed: string[] = [];
  for (const [, filename] of SYSTEMD_UNIT_MAP) {
    const targetPath = path.join(unitDir, filename);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      removed.push(targetPath);
    }
  }

  try {
    const reloadCmd = 'systemctl --user daemon-reload';
    commands.push(reloadCmd);
    exec(reloadCmd);
  } catch {
    // Ignore daemon-reload failure when systemd user bus is unavailable.
  }

  return {
    ok: true,
    driver: 'systemd',
    installed: false,
    files: removed,
    commands,
    detail: `Removed ${removed.length} systemd user unit files from ${unitDir}`
  };
}
