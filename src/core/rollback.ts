import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateCheck } from './state.js';

/** Options controlling post-mutation state validation inside `withStateRollback()`. */
export interface StateRollbackOptions {
  lanes?: string[];
  validateAfter?: boolean;
}

function isLockEntry(entryName: string): boolean {
  return entryName.startsWith('.state.lock');
}

function listLaneDirs(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return [];
  return fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function discoverLanes(stateDir: string): string[] {
  const lanes = new Set<string>([
    ...listLaneDirs(path.join(stateDir, 'ledger')),
    ...listLaneDirs(path.join(stateDir, 'playbook'))
  ]);
  return [...lanes].sort();
}

function hasStateMarkers(stateDir: string): boolean {
  return (
    fs.existsSync(path.join(stateDir, 'queue', 'health.json')) ||
    fs.existsSync(path.join(stateDir, 'calibration', 'predictions.csv'))
  );
}

function restoreSnapshot(stateDir: string, backupDir: string, hadStateDir: boolean): void {
  if (!hadStateDir) {
    if (fs.existsSync(stateDir)) {
      for (const entry of fs.readdirSync(stateDir)) {
        if (!isLockEntry(entry)) {
          fs.rmSync(path.join(stateDir, entry), { recursive: true, force: true });
        }
      }
      if (fs.readdirSync(stateDir).length === 0) {
        fs.rmdirSync(stateDir);
      }
    }
    return;
  }

  fs.mkdirSync(stateDir, { recursive: true });
  for (const entry of fs.readdirSync(stateDir)) {
    if (!isLockEntry(entry)) {
      fs.rmSync(path.join(stateDir, entry), { recursive: true, force: true });
    }
  }
  for (const entry of fs.readdirSync(backupDir)) {
    fs.cpSync(path.join(backupDir, entry), path.join(stateDir, entry), {
      recursive: true,
      force: true
    });
  }
}

/**
 * Snapshot `stateDir` to a temporary backup directory before running `fn`,
 * restore the snapshot completely on any thrown error or failed `stateCheck()`,
 * and clean up the temporary backup directory in `finally`.
 * Lock files (`.state.lock*`) are excluded from backup/restore to preserve outer lock ownership.
 */
export async function withStateRollback<T>(
  stateDir: string,
  fn: () => Promise<T>,
  options?: StateRollbackOptions
): Promise<T> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-backup-'));
  const backupDir = path.join(tempRoot, 'state');

  try {
    const hadStateDir = fs.existsSync(stateDir);
    const preLanes = hadStateDir ? discoverLanes(stateDir) : [];

    if (hadStateDir) {
      fs.cpSync(stateDir, backupDir, {
        recursive: true,
        filter: (src) => !isLockEntry(path.basename(src))
      });
    }

    try {
      const result = await fn();

      const shouldValidate =
        options?.validateAfter !== false &&
        (options?.lanes !== undefined || hasStateMarkers(backupDir) || hasStateMarkers(stateDir));

      if (shouldValidate) {
        const lanes = options?.lanes ?? [...new Set([...preLanes, ...discoverLanes(stateDir)])];
        const check = stateCheck(stateDir, lanes);
        if (!check.ok) {
          throw new Error(`State validation failed after mutation: ${check.errors.join('; ')}`);
        }
      }

      return result;
    } catch (err: unknown) {
      restoreSnapshot(stateDir, backupDir, hadStateDir);
      throw err;
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
