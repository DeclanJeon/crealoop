import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGitignoreEntries, resolveCrealoopPaths } from '../src/core/paths.js';
import { loadConfig, saveConfig, getActiveProfile } from '../src/core/config.js';
import {
  saveCredentials,
  loadCredentials,
  resolveSecretValue,
  maskSecret,
  checkCredentialsPermission
} from '../src/core/credentials.js';
import { redactText } from '../src/core/redact.js';
import { acquireStateLock, isPaused } from '../src/core/lock.js';

test('saveCredentials enforces 0600, resolves env:VAR, and masks secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cred-'));
  const file = path.join(dir, 'credentials.json');
  saveCredentials(file, { llm: { openai_api_key: 'env:MY_OAI_KEY' } });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(checkCredentialsPermission(file).ok, true);
    fs.chmodSync(file, 0o644);
    assert.equal(checkCredentialsPermission(file).ok, false);
  }
  assert.equal(resolveSecretValue('env:MY_OAI_KEY', { MY_OAI_KEY: 'sk-1234567890' }), 'sk-1234567890');
  assert.equal(resolveSecretValue('plain-value', {}), 'plain-value');
  assert.equal(maskSecret('sk-1234567890'), 'sk-1****');
  assert.equal(maskSecret('abcd'), '****');
  assert.equal(maskSecret(''), '');
  assert.equal(checkCredentialsPermission(file, 'win32').ok, true);
  assert.deepEqual(loadCredentials(file).llm, { openai_api_key: 'env:MY_OAI_KEY' });
});

test('ensureGitignoreEntries appends secret entries in git repo and no-ops outside git', () => {
  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-nongit-'));
  assert.deepEqual(ensureGitignoreEntries(nonGit), { updated: false, added: [] });

  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-git-'));
  fs.mkdirSync(path.join(gitDir, '.git'));
  const res = ensureGitignoreEntries(gitDir);
  assert.equal(res.updated, true);
  assert.deepEqual(res.added, ['credentials.json', '.crealoop/credentials.json', 'browser-profile/']);
  const content = fs.readFileSync(path.join(gitDir, '.gitignore'), 'utf8');
  assert.match(content, /credentials\.json/);
  assert.match(content, /\.crealoop\/credentials\.json/);
  assert.match(content, /browser-profile\//);
  assert.deepEqual(ensureGitignoreEntries(gitDir), { updated: false, added: [] });
});

test('resolveCrealoopPaths supports workspace, POSIX global, and Windows APPDATA', () => {
  const ws = resolveCrealoopPaths({ workspace: '/tmp/my-ws' });
  assert.equal(ws.rootDir, path.resolve('/tmp/my-ws', '.crealoop'));
  assert.equal(ws.configPath, path.resolve('/tmp/my-ws', '.crealoop', 'config.json'));
  assert.equal(ws.credentialsPath, path.resolve('/tmp/my-ws', '.crealoop', 'credentials.json'));
  assert.equal(ws.stateDir, path.resolve('/tmp/my-ws', '.crealoop', 'state'));
  assert.equal(ws.browserProfileDir, path.resolve('/tmp/my-ws', '.crealoop', 'browser-profile'));
  assert.equal(ws.pauseFilePath, path.resolve('/tmp/my-ws', '.crealoop', 'paused'));

  const posix = resolveCrealoopPaths({ env: { HOME: '/home/tester' }, platform: 'linux' });
  assert.equal(posix.rootDir, '/home/tester/.config/crealoop');
  assert.equal(posix.configPath, '/home/tester/.config/crealoop/config.json');

  const win = resolveCrealoopPaths({
    env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    platform: 'win32'
  });
  assert.equal(win.rootDir, 'C:\\Users\\tester\\AppData\\Roaming\\crealoop');
  assert.equal(win.credentialsPath, 'C:\\Users\\tester\\AppData\\Roaming\\crealoop\\credentials.json');
});

test('redactText scrubs API keys, emails, phones, POSIX and Windows user paths', () => {
  const raw =
    'Key sk-proj-abc1234567890 ant sk-ant-api03-xyz987654 g AIzaSyDummyKey1234567890 ya29.a0AfH6SMDummyToken12345 gh ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456 Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig auth Authorization: bearer tok_secret_9876 email a@b.com phone 010-1234-5678 date 2026-12-03 path /home/alice/x /Users/bob/y C:\\Users\\carol\\z';
  const out = redactText(raw);
  assert.doesNotMatch(
    out,
    /sk-proj-abc1234567890|sk-ant-api03-xyz987654|AIzaSyDummyKey1234567890|ya29\.a0AfH6SMDummyToken12345|ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456|eyJhbGciOiJIUzI1NiJ9|tok_secret_9876|a@b\.com|010-1234-5678|\/home\/alice|\/Users\/bob|C:\\Users\\carol/
  );
  assert.match(out, /2026-12-03/);

  const jsonEscaped = JSON.stringify({
    winPath: 'C:\\Users\\carol\\notes',
    fwdPath: 'C:/Users/bob/docs',
    drivePath: 'D:\\Users\\carol\\secret.txt'
  });
  const redactedJson = redactText(jsonEscaped);
  assert.doesNotMatch(redactedJson, /carol|bob/i);
  assert.doesNotMatch(redactedJson, /C:\\\\Users\\\\carol|C:\/Users\/bob|D:\\\\Users\\\\carol/i);
  assert.match(redactedJson, /\[REDACTED_USER\]/);
});

test('redactText preserves ordinary English prose using the word bearer', () => {
  const prose =
    'Do not shoot the bearer of bad news when a bearer token or Bearer authentication scheme is discussed.';
  assert.equal(redactText(prose), prose);
});

test('acquireStateLock uses atomic linkSync and prevents concurrent acquisition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-lock-'));
  const release = acquireStateLock(dir, 100);
  assert.throws(() => acquireStateLock(dir, 50), /lock/i);
  release();
  release();
  const release2 = acquireStateLock(dir, 50);
  release2();

  assert.equal(isPaused(path.join(dir, 'paused')), false);
  fs.writeFileSync(path.join(dir, 'paused'), '');
  assert.equal(isPaused(path.join(dir, 'paused')), true);
});

test('acquireStateLock reclaims stale lock from non-existent PID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-stale-lock-'));
  const lockPath = path.join(dir, '.state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'stale-1', created_at: new Date().toISOString() }));
  const release = acquireStateLock(dir, 100);
  const active = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number; token: string };
  assert.equal(active.pid, process.pid);
  assert.equal(typeof active.token, 'string');
  assert.ok(active.token.length > 0);
  assert.equal(fs.existsSync(path.join(dir, '.state.lock.reclaim')), false);
  release();
});

test('acquireStateLock release verifies ownership and does not unlink another owner lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-lock-owner-'));
  const lockPath = path.join(dir, '.state.lock');
  const release1 = acquireStateLock(dir, 100);

  // Simulate another owner replacing the lock after expiration/reclaim
  fs.unlinkSync(lockPath);
  const release2 = acquireStateLock(dir, 100);
  const owner2Payload = fs.readFileSync(lockPath, 'utf8');

  release1();
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), owner2Payload);

  release2();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireStateLock serializes stale reclaim via .state.lock.reclaim', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-reclaim-lock-'));
  const lockPath = path.join(dir, '.state.lock');
  const reclaimPath = path.join(dir, '.state.lock.reclaim');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'stale-2', created_at: new Date().toISOString() }));
  fs.writeFileSync(reclaimPath, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));

  // Live reclaim lock prevents another process from racing to unlink .state.lock
  assert.throws(() => acquireStateLock(dir, 60), /lock/i);
  assert.equal(fs.existsSync(lockPath), true);

  // Dead reclaim lock can be recovered
  fs.writeFileSync(reclaimPath, JSON.stringify({ pid: 99999998, created_at: new Date().toISOString() }));
  const release = acquireStateLock(dir, 100);
  assert.equal(fs.existsSync(reclaimPath), false);
  release();
});

test('config supports multi-profile resolution with --profile override', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cfg-'));
  const cfgPath = path.join(dir, 'config.json');
  saveConfig(cfgPath, {
    locale: 'en',
    active_profile: 'default',
    profiles: {
      default: { lanes: {}, memory_root: './mem', llm: { mode: 'none' } },
      work: { lanes: {}, memory_root: './work-mem', llm: { mode: 'cli' } }
    }
  });
  const loaded = loadConfig(cfgPath);
  assert.equal(getActiveProfile(loaded).memory_root, './mem');
  assert.equal(getActiveProfile(loaded, 'work').memory_root, './work-mem');
  assert.throws(() => getActiveProfile(loaded, 'missing'), /missing/);
});
