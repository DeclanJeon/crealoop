import { execSync } from 'node:child_process';
import {
  buildCrealoopArgs,
  normalizeClockTime,
  type SchedulerActionResult,
  type SchedulerRenderOptions
} from './systemd.js';

/** Rendered Windows Task Scheduler (`schtasks`) command strings. */
export interface SchtasksCommands {
  collectTaskName: string;
  reviewTaskNames: string[];
  memoryTaskName: string;
  collectCmd: string;
  reviewCmd: string;
  reviewCmds: string[];
  memoryCmd: string;
  queryCmds: string[];
  deleteCmds: string[];
}

const DEFAULT_REVIEW_TIMES = ['09:30', '21:30'];

function formatTaskRun(binPath: string, args: string[]): string {
  return [binPath, ...args]
    .map((part) => (/\s/.test(part) ? `\\"${part}\\"` : part))
    .join(' ');
}

/** Render Windows `schtasks` CLI commands for collect, review, and memory sync. */
export function renderSchtasksCommands(opts: SchedulerRenderOptions = {}): SchtasksCommands {
  const binPath = opts.binPath || 'crealoop';
  const intervalMin = Math.max(1, Math.floor(opts.collectIntervalMinutes ?? 30));
  const reviewTimes = (opts.reviewTimes && opts.reviewTimes.length > 0
    ? opts.reviewTimes
    : DEFAULT_REVIEW_TIMES
  ).map(normalizeClockTime);
  const memoryTime = normalizeClockTime(opts.memoryTime ?? '23:00');

  const collectTaskName = 'crealoop-collect';
  const memoryTaskName = 'crealoop-memory';
  const reviewTaskNames = reviewTimes.map((t) => `crealoop-review-${t.replace(':', '')}`);

  const collectRun = formatTaskRun(binPath, buildCrealoopArgs(['collect'], opts));
  const reviewRun = formatTaskRun(binPath, buildCrealoopArgs(['review'], opts));
  const memoryRun = formatTaskRun(binPath, buildCrealoopArgs(['memory', 'sync'], opts));

  const collectCmd = `schtasks /Create /F /TN "${collectTaskName}" /SC MINUTE /MO ${intervalMin} /TR "${collectRun}"`;
  const reviewCmds = reviewTimes.map(
    (time, idx) =>
      `schtasks /Create /F /TN "${reviewTaskNames[idx]}" /SC DAILY /ST ${time} /TR "${reviewRun}"`
  );
  const reviewCmd = reviewCmds[0] ?? '';
  const memoryCmd = `schtasks /Create /F /TN "${memoryTaskName}" /SC DAILY /ST ${memoryTime} /TR "${memoryRun}"`;

  const allNames = [collectTaskName, ...reviewTaskNames, memoryTaskName];
  const queryCmds = allNames.map((name) => `schtasks /Query /TN "${name}"`);
  const deleteCmds = allNames.map((name) => `schtasks /Delete /F /TN "${name}"`);

  return {
    collectTaskName,
    reviewTaskNames,
    memoryTaskName,
    collectCmd,
    reviewCmd,
    reviewCmds,
    memoryCmd,
    queryCmds,
    deleteCmds
  };
}

function defaultExec(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Register Windows scheduled tasks via `schtasks /Create`. */
export function installSchtasks(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const rendered = renderSchtasksCommands(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  const commands = [rendered.collectCmd, ...rendered.reviewCmds, rendered.memoryCmd];
  for (const cmd of commands) {
    exec(cmd);
  }
  return {
    ok: true,
    driver: 'schtasks',
    installed: true,
    commands,
    detail: `Installed ${commands.length} Windows scheduled tasks`
  };
}

/** Query Windows Task Scheduler registration status via `schtasks /Query`. */
export function getSchtasksStatus(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const rendered = renderSchtasksCommands(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  let present = 0;
  for (const cmd of rendered.queryCmds) {
    try {
      exec(cmd);
      present++;
    } catch {
      // Task missing.
    }
  }
  return {
    ok: true,
    driver: 'schtasks',
    installed: present === rendered.queryCmds.length,
    commands: rendered.queryCmds,
    detail: `Windows scheduled tasks present (${present}/${rendered.queryCmds.length})`
  };
}

/** Delete crealoop Windows scheduled tasks via `schtasks /Delete`. */
export function removeSchtasks(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const rendered = renderSchtasksCommands(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  for (const cmd of rendered.deleteCmds) {
    try {
      exec(cmd);
    } catch {
      // Ignore tasks that do not exist.
    }
  }
  return {
    ok: true,
    driver: 'schtasks',
    installed: false,
    commands: rendered.deleteCmds,
    detail: `Removed ${rendered.deleteCmds.length} Windows scheduled tasks`
  };
}
