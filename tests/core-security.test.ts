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
    'Key sk-proj-abc1234567890 ant sk-ant-api03-xyz987654 g AIzaSyDummyKey1234567890 ya29.a0AfH6SMDummyToken12345 gh ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456 Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig email a@b.com phone 010-1234-5678 date 2026-12-03 path /home/alice/x /Users/bob/y C:\\Users\\carol\\z';
  const out = redactText(raw);
  assert.doesNotMatch(
    out,
    /sk-proj-abc1234567890|sk-ant-api03-xyz987654|AIzaSyDummyKey1234567890|ya29\.a0AfH6SMDummyToken12345|ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456|eyJhbGciOiJIUzI1NiJ9|a@b\.com|010-1234-5678|\/home\/alice|\/Users\/bob|C:\\Users\\carol/
  );
  assert.match(out, /2026-12-03/);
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
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, created_at: new Date().toISOString() }));
  const release = acquireStateLock(dir, 100);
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
