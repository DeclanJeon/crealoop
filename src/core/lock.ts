import fs from 'node:fs';
import path from 'node:path';

interface LockPayload {
  pid: number;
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

function tryRemoveStaleLock(lockPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === 'number' && parsed.pid !== process.pid && !isPidAlive(parsed.pid)) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // Lock file may have been unlinked concurrently or is unreadable; let caller retry or time out.
  }
  return false;
}

/** Return true when the crealoop killswitch pause file exists. */
export function isPaused(pauseFilePath: string): boolean {
  return fs.existsSync(pauseFilePath);
}

/**
 * Acquire an exclusive state directory lock via atomic `fs.linkSync(tmp, lockPath)`,
 * reclaiming stale locks whose PID is no longer alive. Returns an idempotent release fn.
 */
export function acquireStateLock(stateDir: string, timeoutMs = 5000): () => void {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, '.state.lock');
  const tmpPath = path.join(
    stateDir,
    `.state.lock.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  );

  const payload: LockPayload = {
    pid: process.pid,
    created_at: new Date().toISOString()
  };
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');

  const deadline = Date.now() + Math.max(0, timeoutMs);

  try {
    while (true) {
      try {
        fs.linkSync(tmpPath, lockPath);
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore temp cleanup error once hard link succeeded.
        }
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Lock already removed.
          }
        };
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }
        if (tryRemoveStaleLock(lockPath)) {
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
