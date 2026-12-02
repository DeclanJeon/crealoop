import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCrealoopArgs,
  parseClockTime,
  type SchedulerActionResult,
  type SchedulerRenderOptions
} from './systemd.js';

/** Rendered macOS `launchd` LaunchAgent plist XML documents. */
export interface LaunchdPlists {
  collectLabel: string;
  reviewLabel: string;
  memoryLabel: string;
  collectPlist: string;
  reviewPlist: string;
  memoryPlist: string;
}

const DEFAULT_REVIEW_TIMES = ['09:30', '21:30'];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderPlistEnvelope(bodyLines: string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...bodyLines,
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

function renderProgramArguments(binPath: string, args: string[]): string[] {
  return [
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[binPath, ...args].map((a) => `    <string>${escapeXml(a)}</string>`),
    '  </array>'
  ];
}

/** Resolve the user's macOS LaunchAgents directory dynamically. */
export function resolveLaunchAgentsDir(
  opts: Pick<SchedulerRenderOptions, 'launchAgentsDir' | 'env'> = {}
): string {
  if (opts.launchAgentsDir) return opts.launchAgentsDir;
  const env = opts.env ?? process.env;
  const home = env.HOME || os.homedir();
  return path.join(home, 'Library', 'LaunchAgents');
}

/** Render macOS `launchd` LaunchAgent plists for collect, review, and memory sync. */
export function renderLaunchdPlists(opts: SchedulerRenderOptions = {}): LaunchdPlists {
  const binPath = opts.binPath || 'crealoop';
  const intervalSec = Math.max(60, Math.floor(opts.collectIntervalMinutes ?? 30) * 60);
  const reviewTimes = (opts.reviewTimes && opts.reviewTimes.length > 0
    ? opts.reviewTimes
    : DEFAULT_REVIEW_TIMES
  ).map(parseClockTime);
  const memoryClock = parseClockTime(opts.memoryTime ?? '23:00');

  const collectLabel = 'com.crealoop.collect';
  const reviewLabel = 'com.crealoop.review';
  const memoryLabel = 'com.crealoop.memory';

  const collectPlist = renderPlistEnvelope([
    '  <key>Label</key>',
    `  <string>${escapeXml(collectLabel)}</string>`,
    ...renderProgramArguments(binPath, buildCrealoopArgs(['collect'], opts)),
    '  <key>StartInterval</key>',
    `  <integer>${intervalSec}</integer>`,
    '  <key>RunAtLoad</key>',
    '  <true/>'
  ]);

  const calendarDicts = reviewTimes.flatMap(({ hour, minute }) => [
    '    <dict>',
    '      <key>Hour</key>',
    `      <integer>${hour}</integer>`,
    '      <key>Minute</key>',
    `      <integer>${minute}</integer>`,
    '    </dict>'
  ]);

  const reviewPlist = renderPlistEnvelope([
    '  <key>Label</key>',
    `  <string>${escapeXml(reviewLabel)}</string>`,
    ...renderProgramArguments(binPath, buildCrealoopArgs(['review'], opts)),
    '  <key>StartCalendarInterval</key>',
    '  <array>',
    ...calendarDicts,
    '  </array>'
  ]);

  const memoryPlist = renderPlistEnvelope([
    '  <key>Label</key>',
    `  <string>${escapeXml(memoryLabel)}</string>`,
    ...renderProgramArguments(binPath, buildCrealoopArgs(['memory', 'sync'], opts)),
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    `    <integer>${memoryClock.hour}</integer>`,
    '    <key>Minute</key>',
    `    <integer>${memoryClock.minute}</integer>`,
    '  </dict>'
  ]);

  return {
    collectLabel,
    reviewLabel,
    memoryLabel,
    collectPlist,
    reviewPlist,
    memoryPlist
  };
}

const LAUNCHD_FILES: Array<[keyof LaunchdPlists, string]> = [
  ['collectPlist', 'com.crealoop.collect.plist'],
  ['reviewPlist', 'com.crealoop.review.plist'],
  ['memoryPlist', 'com.crealoop.memory.plist']
];

function defaultExec(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Write macOS LaunchAgent plists and load them via `launchctl`. */
export function installLaunchdPlists(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const dir = resolveLaunchAgentsDir(opts);
  const plists = renderLaunchdPlists(opts);
  const exec = opts.execSyncImpl ?? defaultExec;

  fs.mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  const commands: string[] = [];

  for (const [key, filename] of LAUNCHD_FILES) {
    const targetPath = path.join(dir, filename);
    fs.writeFileSync(targetPath, plists[key], 'utf8');
    files.push(targetPath);
    const loadCmd = `launchctl load -w "${targetPath}"`;
    commands.push(loadCmd);
    exec(loadCmd);
  }

  return {
    ok: true,
    driver: 'launchd',
    installed: true,
    files,
    commands,
    detail: `Installed ${files.length} launchd plists in ${dir}`
  };
}

/** Check whether crealoop macOS LaunchAgent plists exist and are loaded. */
export function getLaunchdStatus(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const dir = resolveLaunchAgentsDir(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  const existingFiles = LAUNCHD_FILES.map(([, f]) => path.join(dir, f)).filter((p) =>
    fs.existsSync(p)
  );
  if (existingFiles.length === 0) {
    return {
      ok: true,
      driver: 'launchd',
      installed: false,
      files: [],
      detail: `No launchd plists installed in ${dir}`
    };
  }

  let loadedCount = 0;
  try {
    const out = exec('launchctl list');
    for (const label of ['com.crealoop.collect', 'com.crealoop.review', 'com.crealoop.memory']) {
      if (out.includes(label)) loadedCount++;
    }
  } catch {
    loadedCount = 0;
  }

  return {
    ok: true,
    driver: 'launchd',
    installed: existingFiles.length === LAUNCHD_FILES.length,
    files: existingFiles,
    detail: `Launchd plists present (${existingFiles.length}/${LAUNCHD_FILES.length}, ${loadedCount} listed)`
  };
}

/** Unload and delete crealoop macOS LaunchAgent plists. */
export function removeLaunchdPlists(opts: SchedulerRenderOptions = {}): SchedulerActionResult {
  const dir = resolveLaunchAgentsDir(opts);
  const exec = opts.execSyncImpl ?? defaultExec;
  const removed: string[] = [];
  const commands: string[] = [];

  for (const [, filename] of LAUNCHD_FILES) {
    const targetPath = path.join(dir, filename);
    const unloadCmd = `launchctl unload "${targetPath}"`;
    commands.push(unloadCmd);
    try {
      exec(unloadCmd);
    } catch {
      // Ignore if not currently loaded.
    }
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      removed.push(targetPath);
    }
  }

  return {
    ok: true,
    driver: 'launchd',
    installed: false,
    files: removed,
    commands,
    detail: `Removed ${removed.length} launchd plists from ${dir}`
  };
}
