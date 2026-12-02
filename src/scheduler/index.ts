import {
  getLaunchdStatus,
  installLaunchdPlists,
  removeLaunchdPlists,
  renderLaunchdPlists,
  type LaunchdPlists
} from './launchd.js';
import {
  getSchtasksStatus,
  installSchtasks,
  removeSchtasks,
  renderSchtasksCommands,
  type SchtasksCommands
} from './schtasks.js';
import {
  getSystemdStatus,
  installSystemdUnits,
  removeSystemdUnits,
  renderSystemdUnits,
  type SchedulerActionResult,
  type SchedulerRenderOptions,
  type SystemdUnits
} from './systemd.js';
import { runWatchLoop, type WatchLoopOptions, type WatchLoopResult } from './watch.js';

export type OsSchedulerDriver = 'systemd' | 'launchd' | 'schtasks';
export type SchedulerDriver = OsSchedulerDriver | 'watch';

export {
  renderSystemdUnits,
  installSystemdUnits,
  getSystemdStatus,
  removeSystemdUnits,
  renderLaunchdPlists,
  installLaunchdPlists,
  getLaunchdStatus,
  removeLaunchdPlists,
  renderSchtasksCommands,
  installSchtasks,
  getSchtasksStatus,
  removeSchtasks,
  runWatchLoop
};

export type {
  LaunchdPlists,
  SchtasksCommands,
  SystemdUnits,
  SchedulerActionResult,
  SchedulerRenderOptions,
  WatchLoopOptions,
  WatchLoopResult
};

/** Detect the native OS scheduler driver for the given Node platform. */
export function detectSchedulerDriver(
  platform: NodeJS.Platform = process.platform
): OsSchedulerDriver {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'win32') return 'schtasks';
  return 'systemd';
}

/** Render human-readable preview output for a native OS scheduler driver. */
export function renderSchedulePreview(
  driver: OsSchedulerDriver,
  opts: SchedulerRenderOptions = {}
): string {
  if (driver === 'systemd') {
    const units = renderSystemdUnits(opts);
    return [
      '# crealoop-collect.service',
      units.collectService,
      '# crealoop-collect.timer',
      units.collectTimer,
      '# crealoop-review.service',
      units.reviewService,
      '# crealoop-review.timer',
      units.reviewTimer,
      '# crealoop-memory.service',
      units.memoryService,
      '# crealoop-memory.timer',
      units.memoryTimer
    ].join('\n');
  }
  if (driver === 'launchd') {
    const plists = renderLaunchdPlists(opts);
    return [
      `<!-- ${plists.collectLabel}.plist -->`,
      plists.collectPlist,
      `<!-- ${plists.reviewLabel}.plist -->`,
      plists.reviewPlist,
      `<!-- ${plists.memoryLabel}.plist -->`,
      plists.memoryPlist
    ].join('\n');
  }
  const cmds = renderSchtasksCommands(opts);
  return [cmds.collectCmd, ...cmds.reviewCmds, cmds.memoryCmd].join('\n');
}

/** Install OS-native scheduler automation for the selected or detected driver. */
export function installSchedule(
  driver: OsSchedulerDriver = detectSchedulerDriver(),
  opts: SchedulerRenderOptions = {}
): SchedulerActionResult {
  if (driver === 'launchd') return installLaunchdPlists(opts);
  if (driver === 'schtasks') return installSchtasks(opts);
  return installSystemdUnits(opts);
}

/** Inspect OS-native scheduler installation status for the selected or detected driver. */
export function getScheduleStatus(
  driver: OsSchedulerDriver = detectSchedulerDriver(),
  opts: SchedulerRenderOptions = {}
): SchedulerActionResult {
  if (driver === 'launchd') return getLaunchdStatus(opts);
  if (driver === 'schtasks') return getSchtasksStatus(opts);
  return getSystemdStatus(opts);
}

/** Remove OS-native scheduler automation for the selected or detected driver. */
export function removeSchedule(
  driver: OsSchedulerDriver = detectSchedulerDriver(),
  opts: SchedulerRenderOptions = {}
): SchedulerActionResult {
  if (driver === 'launchd') return removeLaunchdPlists(opts);
  if (driver === 'schtasks') return removeSchtasks(opts);
  return removeSystemdUnits(opts);
}
