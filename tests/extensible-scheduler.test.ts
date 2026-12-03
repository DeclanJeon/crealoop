import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createExtensibleProvider, EXTENSIBLE_PLATFORM_IDS } from '../src/providers/extensible.js';
import { createDefaultRegistry, getProvider, listProviders } from '../src/providers/registry.js';
import { renderSystemdUnits, installSystemdUnits, getSystemdStatus, removeSystemdUnits } from '../src/scheduler/systemd.js';
import { renderLaunchdPlists, installLaunchdPlists, getLaunchdStatus, removeLaunchdPlists } from '../src/scheduler/launchd.js';
import { renderSchtasksCommands } from '../src/scheduler/schtasks.js';
import { runWatchLoop } from '../src/scheduler/watch.js';
import { detectSchedulerDriver } from '../src/scheduler/index.js';
import { runProvider } from '../src/commands/provider.js';
import { runSchedule } from '../src/commands/schedule.js';
import { runInit } from '../src/commands/init.js';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/core/config.js';
import { resolveCrealoopPaths } from '../src/core/paths.js';
import { registerProvider } from '../src/providers/registry.js';
import { xProvider } from '../src/providers/x.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import type { BrowserDriverKind, ProviderAdapter } from '../src/types.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('extensible providers register with skeleton label and conservative defaults', () => {
  const tk = createExtensibleProvider('tiktok');
  assert.equal(tk.tier, 'extensible');
  assert.equal(tk.defaultWindowHours, 24);
  assert.equal(tk.defaultMinSample, 300);
  assert.equal(tk.evidence_status, 'skeleton');
  assert.deepEqual(tk.authModes, ['manual', 'csv']);

  const registry = createDefaultRegistry();
  for (const id of EXTENSIBLE_PLATFORM_IDS) {
    const adapter = registry.getProvider(id);
    assert.ok(adapter, `Expected ${id} in default registry`);
    assert.equal(adapter.tier, 'extensible');
    assert.equal(adapter.defaultWindowHours, 24);
    assert.equal(adapter.defaultMinSample, 300);
    assert.ok(getProvider(id), `Expected ${id} in shared registry`);
  }
  assert.ok(listProviders().length >= 9);
});

test('extensible provider wraps manual and csv ingestion and tags snapshots as skeleton', async () => {
  const dir = makeTmpDir('crealoop-ext-csv-');
  try {
    const csvPath = path.join(dir, 'tiktok.csv');
    fs.writeFileSync(
      csvPath,
      'id,hook_text,views,likes,comments,shares\ntt-1,"Short story hook",1200,90,12,8\n',
      'utf8'
    );

    const tk = createExtensibleProvider('tiktok');
    const auth = await tk.verifyAuth({
      lane: 'tt-en',
      laneConfig: { platform: 'tiktok' },
      credentials: {}
    });
    assert.equal(auth.ok, true);

    const csvRes = await tk.collectOwnPosts({
      lane: 'tt-en',
      laneConfig: { platform: 'tiktok', kpi: 'views' },
      credentials: {},
      csvPath
    });
    assert.equal(csvRes.status, 'ok');
    assert.equal(csvRes.posts.length, 1);
    assert.equal(csvRes.posts[0].evidence_status, 'skeleton');
    assert.equal(csvRes.posts[0].platform, 'tiktok');
    assert.equal(csvRes.posts[0].snapshot.kpi.value, 1200);

    const rd = createExtensibleProvider('reddit');
    const manualRes = await rd.collectOwnPosts({
      lane: 'rd-en',
      laneConfig: { platform: 'reddit' },
      credentials: {},
      manualInput: [
        {
          id: 'rd-1',
          hook_text: 'Manual reddit entry',
          snapshot: {
            at: '2026-12-03T10:00:00Z',
            window_bucket: '24h',
            impressions: 500,
            likes: 20,
            replies: 5,
            reposts: 1,
            kpi: { name: 'impressions', value: 500 }
          }
        }
      ]
    });
    assert.equal(manualRes.status, 'ok');
    assert.equal(manualRes.posts.length, 1);
    assert.equal(manualRes.posts[0].evidence_status, 'skeleton');
    assert.deepEqual(
      await rd.fetchOutliers({
        lane: 'rd-en',
        laneConfig: { platform: 'reddit' },
        credentials: {}
      }),
      []
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderSystemdUnits emits two separate OnCalendar= lines (no comma-separated calendar bug)', () => {
  const units = renderSystemdUnits({ binPath: 'crealoop', workspace: '/tmp/ws' });
  const matches = units.reviewTimer.match(/^OnCalendar=/gm) ?? [];
  assert.equal(matches.length, 2);
  assert.doesNotMatch(units.reviewTimer, /09:30,21:30/);
  assert.match(units.reviewTimer, /^OnCalendar=\*-\*-\* 09:30:00$/m);
  assert.match(units.reviewTimer, /^OnCalendar=\*-\*-\* 21:30:00$/m);
  assert.match(units.collectService, /^ExecStart=\/usr\/bin\/env crealoop collect/m);
  assert.match(units.collectService, /TimeoutStartSec=180s/);
  assert.match(units.collectService, /NoNewPrivileges=yes/);
  assert.match(units.collectTimer, /OnUnitActiveSec=30m/);

  const absUnits = renderSystemdUnits({ binPath: '/opt/bin/crealoop', workspace: '/tmp/ws' });
  assert.match(absUnits.collectService, /^ExecStart=\/opt\/bin\/crealoop collect/m);

  const launchd = renderLaunchdPlists({ binPath: 'crealoop', workspace: '/tmp/ws' });
  assert.match(launchd.collectPlist, /<plist/);
  assert.match(launchd.reviewPlist, /<key>StartCalendarInterval<\/key>/);
  assert.match(launchd.reviewPlist, /<integer>9<\/integer>/);
  assert.match(launchd.reviewPlist, /<integer>21<\/integer>/);

  const schtasks = renderSchtasksCommands({ binPath: 'crealoop', workspace: '/tmp/ws' });
  assert.match(schtasks.collectCmd, /schtasks/i);
  assert.equal(schtasks.reviewCmds.length, 2);
});

test('systemd and launchd install, status, and remove manage unit files cleanly without touching user home', () => {
  const dir = makeTmpDir('crealoop-sched-files-');
  try {
    const unitDir = path.join(dir, 'systemd-user');
    const calls: string[] = [];
    const execMock = (cmd: string): string => {
      calls.push(cmd);
      if (cmd.includes('is-enabled')) return 'enabled\n';
      return '';
    };

    const installed = installSystemdUnits({
      binPath: 'crealoop',
      workspace: '/tmp/ws',
      unitDir,
      execSyncImpl: execMock
    });
    assert.equal(installed.ok, true);
    assert.ok(fs.existsSync(path.join(unitDir, 'crealoop-review.timer')));
    assert.ok(calls.some((c) => c.includes('systemctl --user daemon-reload')));

    const status = getSystemdStatus({ unitDir, execSyncImpl: execMock });
    assert.equal(status.installed, true);

    const removed = removeSystemdUnits({ unitDir, execSyncImpl: execMock });
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(path.join(unitDir, 'crealoop-review.timer')), false);

    const launchAgentsDir = path.join(dir, 'LaunchAgents');
    const launchCalls: string[] = [];
    const launchExec = (cmd: string): string => {
      launchCalls.push(cmd);
      return '';
    };
    const lInstall = installLaunchdPlists({
      binPath: 'crealoop',
      workspace: '/tmp/ws',
      launchAgentsDir,
      execSyncImpl: launchExec
    });
    assert.equal(lInstall.ok, true);
    assert.ok(fs.existsSync(path.join(launchAgentsDir, 'com.crealoop.collect.plist')));
    assert.equal(getLaunchdStatus({ launchAgentsDir, execSyncImpl: launchExec }).installed, true);
    assert.equal(removeLaunchdPlists({ launchAgentsDir, execSyncImpl: launchExec }).ok, true);
    assert.equal(fs.existsSync(path.join(launchAgentsDir, 'com.crealoop.collect.plist')), false);

    assert.equal(detectSchedulerDriver('linux'), 'systemd');
    assert.equal(detectSchedulerDriver('darwin'), 'launchd');
    assert.equal(detectSchedulerDriver('win32'), 'schtasks');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runWatchLoop executes collect, scheduled review/memory, survives errors, and exits on AbortSignal', async () => {
  const controller = new AbortController();
  let collectCount = 0;
  let reviewCount = 0;
  let memoryCount = 0;
  const errors: unknown[] = [];

  let tick = 0;
  const result = await runWatchLoop({
    collectIntervalMs: 30,
    tickIntervalMs: 10,
    reviewTimes: ['09:30', '21:30'],
    memoryTime: '23:00',
    runImmediateCollect: true,
    signal: controller.signal,
    now: () => {
      tick++;
      if (tick === 1) return new Date(2026, 11, 3, 9, 30, 0);
      if (tick === 2) return new Date(2026, 11, 3, 10, 0, 0);
      return new Date(2026, 11, 3, 23, 0, 0);
    },
    onCollect: async () => {
      collectCount++;
      if (collectCount === 1) {
        throw new Error('transient collect failure');
      }
    },
    onReview: async () => {
      reviewCount++;
    },
    onMemory: async () => {
      memoryCount++;
      if (collectCount >= 2 && reviewCount >= 1) {
        controller.abort();
      }
    },
    onError: (err) => {
      errors.push(err);
    }
  });

  assert.equal(result.stoppedReason, 'aborted');
  assert.ok(collectCount >= 2);
  assert.equal(reviewCount, 1);
  assert.equal(memoryCount, 1);
  assert.equal(errors.length, 1);
});

test('crealoop provider and schedule commands work through CLI and runSchedule/runProvider', async () => {
  const ws = makeTmpDir('crealoop-cli-t12-');
  try {
    await runInit({ workspace: ws, nonInteractive: true });

    const listRes = await runProvider({ action: 'list', workspace: ws });
    assert.equal(listRes.ok, true);
    assert.ok(listRes.providers.some((p) => p.id === 'tiktok'));

    const addRes = await runProvider({
      action: 'add',
      target: 'tiktok',
      lane: 'tt-en',
      workspace: ws
    });
    assert.equal(addRes.ok, true);
    const cfg = loadConfig(path.join(ws, '.crealoop', 'config.json'));
    assert.equal(cfg.profiles[cfg.active_profile].lanes['tt-en'].platform, 'tiktok');
    assert.equal(cfg.profiles[cfg.active_profile].lanes['tt-en'].golden_window_hours, 24);
    assert.equal(cfg.profiles[cfg.active_profile].lanes['tt-en'].min_sample, 300);

    const csvPath = path.join(ws, 'sample-tt.csv');
    fs.writeFileSync(csvPath, 'id,hook_text,views,likes\nv1,"Test hook",450,30\n', 'utf8');
    const testRes = await runProvider({
      action: 'test',
      target: 'tiktok',
      lane: 'tt-en',
      csvPath,
      workspace: ws
    });
    assert.equal(testRes.ok, true);
    assert.equal(testRes.postsCount, 1);
    assert.equal(testRes.evidenceStatus, 'skeleton');

    const unknownTestRes = await runProvider({
      action: 'test',
      target: 'unknown-typo',
      workspace: ws
    });
    assert.equal(unknownTestRes.ok, false);
    assert.match(unknownTestRes.message, /unknown-typo/i);

    const omittedTestRes = await runProvider({ action: 'test', workspace: ws });
    assert.equal(omittedTestRes.ok, true);
    assert.equal(omittedTestRes.providerId, 'custom');

    const schedDry = await runSchedule({
      action: 'install',
      driver: 'systemd',
      dryRun: true,
      workspace: ws
    });
    assert.equal(schedDry.ok, true);
    assert.match(schedDry.preview ?? '', /OnCalendar=\*-\*-\* 09:30:00/);

    assert.equal(await runCli(['provider', 'list', '--workspace', ws]), 0);
    assert.equal(
      await runCli(['provider', 'add', 'reddit', '--lane', 'rd-cli', '--workspace', ws]),
      0
    );
    assert.equal(await runCli(['provider', 'test', 'reddit', '--workspace', ws]), 0);
    assert.equal(await runCli(['provider', 'test', 'unknown-typo', '--workspace', ws]), 1);
    assert.equal(await runCli(['schedule', 'install', '--dry-run', '--workspace', ws]), 0);
    assert.equal(await runCli(['schedule', 'status', '--workspace', ws]), 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('crealoop schedule watch stays running without immediate process.exit(0) until SIGTERM', async () => {
  const ws = makeTmpDir('crealoop-watch-proc-');
  try {
    await runInit({ workspace: ws, lanes: { 'tt-watch': { platform: 'tiktok' } }, nonInteractive: true });
    const cliEntry = path.resolve('dist-test/src/cli.js');
    const child = spawn(
      process.execPath,
      [cliEntry, 'schedule', 'watch', '--workspace', ws, '--interval', '60'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let exitedEarly = false;
    child.once('exit', () => {
      exitedEarly = true;
    });

    await new Promise<void>((resolve, reject) => {
      let stdout = '';
      const timeout = setTimeout(() => reject(new Error(`Watch did not start in time: ${stdout}`)), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('[watch] started')) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(exitedEarly, false, 'schedule watch must remain running until signal');

    const exitCode = await new Promise<number | null>((resolve) => {
      child.removeAllListeners('exit');
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('runSchedule watch onCollect wires BrowserDriver into runCollect and closes it in finally', async () => {
  const ws = makeTmpDir('crealoop-watch-driver-');
  const paths = resolveCrealoopPaths({ workspace: ws });
  const receivedDrivers: unknown[] = [];
  const driverCalls: Array<{ kind?: BrowserDriverKind; profileDir?: string; autoLaunch?: boolean }> = [];
  let closedCount = 0;

  const fakeDriver: BrowserDriver = {
    kind: 'cdp',
    withTempPage: async (_url, fn) => fn({} as any),
    onJsonResponse: () => () => {},
    waitForLoggedIn: async () => true,
    close: async () => {
      closedCount++;
    }
  };

  const spyXProvider: ProviderAdapter = {
    id: xProvider.id,
    tier: xProvider.tier,
    authModes: xProvider.authModes,
    defaultWindowHours: xProvider.defaultWindowHours,
    defaultMinSample: xProvider.defaultMinSample,
    verifyAuth: (ctx) => xProvider.verifyAuth(ctx),
    fetchOutliers: (ctx) => xProvider.fetchOutliers(ctx),
    collectOwnPosts: async (ctx) => {
      receivedDrivers.push(ctx.driver);
      return { status: 'ok', posts: [] };
    }
  };

  registerProvider(spyXProvider);
  try {
    await runInit({
      workspace: ws,
      lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
      browserDriver: 'cdp',
      nonInteractive: true
    });

    const controller = new AbortController();
    const res = await runSchedule({
      action: 'watch',
      workspace: ws,
      tickIntervalMs: 10,
      maxTicks: 1,
      signal: controller.signal,
      onLog: () => {},
      createBrowserDriverImpl: async (kind, opts) => {
        driverCalls.push({ kind, profileDir: opts?.profileDir, autoLaunch: opts?.autoLaunch });
        return fakeDriver;
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.watchResult?.collectRuns, 1);
    assert.equal(receivedDrivers.length, 1);
    assert.equal(receivedDrivers[0], fakeDriver);
    assert.equal(closedCount, 1);
    assert.equal(driverCalls[0].kind, 'cdp');
    assert.equal(driverCalls[0].profileDir, paths.browserProfileDir);
    assert.equal(driverCalls[0].autoLaunch, true);
  } finally {
    registerProvider(xProvider);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
