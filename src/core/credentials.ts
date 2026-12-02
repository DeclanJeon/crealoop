import fs from 'node:fs';
import path from 'node:path';
import type { CrealoopCredentials } from '../types.js';

/** Result of checking `credentials.json` file permissions. */
export interface CredentialsPermissionCheck {
  ok: boolean;
  mode?: number;
  reason?: string;
}

/** Load stored credentials from disk, returning an empty object if absent. */
export function loadCredentials(credPath: string): CrealoopCredentials {
  if (!fs.existsSync(credPath)) {
    return {};
  }
  const raw = fs.readFileSync(credPath, 'utf8');
  const parsed = JSON.parse(raw) as CrealoopCredentials;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid credentials format at ${credPath}`);
  }
  return parsed;
}

/**
 * Save credentials to disk and enforce POSIX `0600` permissions on non-Windows
 * platforms even when overwriting an existing file.
 */
export function saveCredentials(
  credPath: string,
  creds: CrealoopCredentials,
  platform: NodeJS.Platform = process.platform
): void {
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  const payload = `${JSON.stringify(creds, null, 2)}\n`;
  if (platform === 'win32') {
    fs.writeFileSync(credPath, payload, { encoding: 'utf8' });
    return;
  }
  fs.writeFileSync(credPath, payload, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(credPath, 0o600);
}

/** Resolve a credential string, dereferencing `"env:VAR_NAME"` from `env`. */
export function resolveSecretValue(
  raw: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!raw) return '';
  if (raw.startsWith('env:')) {
    const varName = raw.slice(4).trim();
    return varName ? (env[varName] ?? '') : '';
  }
  return raw;
}

/** Mask a secret value for CLI display, keeping at most the first 4 characters. */
export function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 4) return '****';
  return `${val.slice(0, 4)}****`;
}

/**
 * Verify that `credentials.json` is not readable/writable by group or others on
 * POSIX platforms, while returning `{ ok: true, mode }` gracefully on `win32`.
 */
export function checkCredentialsPermission(
  credPath: string,
  platform: NodeJS.Platform = process.platform
): CredentialsPermissionCheck {
  if (!fs.existsSync(credPath)) {
    return { ok: false, reason: 'missing' };
  }
  const mode = fs.statSync(credPath).mode & 0o777;
  if (platform === 'win32') {
    return { ok: true, mode };
  }
  const ok = (mode & 0o077) === 0;
  return ok ? { ok: true, mode } : { ok: false, mode, reason: 'insecure_permissions' };
}
