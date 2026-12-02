import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface LockPayload {
  pid: number;
  token: string;
  created_at: string;
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function readLockSnapshot(lockPath: string): { ino: number; payload: Partial<LockPayload> } | null {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8');
    const payload = JSON.parse(raw) as Partial<LockPayload>;
    return { ino: stat.ino, payload };
  } catch {
    return null;
  }
}

function isStalePayload(payload: Partial<LockPayload>): boolean {
  return typeof payload.pid === 'number' && payload.pid !== process.pid && !isPidAlive(payload.pid);
}

function unlinkIfOwned(filePath: string, expectedIno: number, expectedToken: string): void {
  try {
    const snapshot = readLockSnapshot(filePath);
    if (!snapshot) return;
    if (snapshot.ino !== expectedIno || snapshot.payload.token !== expectedToken) {
      return;
    }
    fs.unlinkSync(filePath);
  } catch {
    // Lock already removed or replaced.
  }
}

function tryRemoveStaleLock(lockPath: string, stateDir: string): boolean {
  const initial = readLockSnapshot(lockPath);
  if (!initial || !isStalePayload(initial.payload)) {
    return false;
  }

  const reclaimPath = path.join(stateDir, '.state.lock.reclaim');
  const reclaimTmpPath = path.join(
    stateDir,
    `.state.lock.reclaim.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  );
  const reclaimToken = crypto.randomUUID();
  const reclaimPayload: LockPayload = {
    pid: process.pid,
    token: reclaimToken,
    created_at: new Date().toISOString()
  };

  fs.writeFileSync(reclaimTmpPath, `${JSON.stringify(reclaimPayload)}\n`, 'utf8');

  let reclaimAcquired = false;
  let reclaimIno = -1;

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.linkSync(reclaimTmpPath, reclaimPath);
        reclaimIno = fs.statSync(reclaimPath).ino;
        reclaimAcquired = true;
        break;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }
        const existingReclaim = readLockSnapshot(reclaimPath);
        if (existingReclaim && isStalePayload(existingReclaim.payload)) {
          try {
            fs.unlinkSync(reclaimPath);
            continue;
          } catch {
            return false;
          }
        }
        return false;
      }
    }

    if (!reclaimAcquired) {
      return false;
    }

    const confirmed = readLockSnapshot(lockPath);
    if (
      !confirmed ||
      confirmed.ino !== initial.ino ||
      confirmed.payload.token !== initial.payload.token ||
      !isStalePayload(confirmed.payload)
    ) {
      return false;
    }

    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    if (reclaimAcquired) {
      unlinkIfOwned(reclaimPath, reclaimIno, reclaimToken);
    }
    if (fs.existsSync(reclaimTmpPath)) {
      try {
        fs.unlinkSync(reclaimTmpPath);
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}

/** Return true when the crealoop killswitch pause file exists. */
export function isPaused(pauseFilePath: string): boolean {
  return fs.existsSync(pauseFilePath);
}

/**
 * Acquire an exclusive state directory lock via atomic `fs.linkSync(tmp, lockPath)`,
 * reclaiming stale locks safely under a secondary atomic `.state.lock.reclaim` lock.
 * Returns an idempotent, ownership-verified release function.
 */
export function acquireStateLock(stateDir: string, timeoutMs = 5000): () => void {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, '.state.lock');
  const tmpPath = path.join(
    stateDir,
    `.state.lock.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  );

  const ownedToken = crypto.randomUUID();
  const payload: LockPayload = {
    pid: process.pid,
    token: ownedToken,
    created_at: new Date().toISOString()
  };
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');

  const deadline = Date.now() + Math.max(0, timeoutMs);

  try {
    while (true) {
      try {
        fs.linkSync(tmpPath, lockPath);
        const ownedIno = fs.statSync(lockPath).ino;
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore temp cleanup error once hard link succeeded.
        }
        let released = false;
        return () => {
          if (released) return;
          released = true;
          unlinkIfOwned(lockPath, ownedIno, ownedToken);
        };
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }
        if (tryRemoveStaleLock(lockPath, stateDir)) {
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for state lock at ${lockPath}`);
        }
        sleepSync(Math.min(25, remaining));
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}
