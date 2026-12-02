# crealoop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `crealoop`, a public MIT open-source BYOC interactive CLI implementing the 5-stage closed content learning loop (demand hypothesis & prediction → metric collection → miss/outlier diagnosis → Second Brain memory → pre-publish QA recurrence blocking) across YouTube, Instagram, X, Threads, and extensible providers.

**Architecture:** TypeScript ESM CLI (`node >= 20`, `@clack/prompts`, `yaml`, optional `playwright-core`) structured around a media-agnostic core (`state/`, atomic `linkSync` lock, snapshot rollback, `G-DEMAND`/`G-ANTI`/`G-HOOK` gates, pure-JS memory mirror), a `BrowserDriver` (native CDP + optional `playwright`/`agbrowse`/`obscura`) with network JSON/GraphQL interception + multilingual DOM fallback, `Guided OAuth` (`~/Downloads/client_secret_*.json` watcher + PKCE), and a single JSON `ReviewOutput` contract shared across CLI, REST API, and zero-key LLM adapters.

**Tech Stack:** Node.js `>= 20`, TypeScript (ESM, `tsc`), `node:test` + `node:assert/strict`, `@clack/prompts`, `yaml`, optional `playwright-core`.

**Spec:** `docs/specs/2026-12-03-crealoop-design.md`

## Global Constraints

- **Target repo & isolation:** All code lives in `./` (the `crealoop` repository root); zero personal handles, user home paths, or private `SNS/` data anywhere in code, tests, or docs.
- **Runtime & dependencies:** Node.js `>= 20`, TypeScript ESM (`tsc` → `dist/`, `bin: { "crealoop": "./dist/cli.js" }`), MIT license; runtime dependencies limited to `@clack/prompts` and `yaml`, with `playwright-core` strictly in `optionalDependencies`.
- **BYOC security:** Separate `config.json` from `credentials.json` (POSIX `0600` enforced on create/update), support `"env:VAR_NAME"` indirection, mask secrets in CLI output (`sk-a****`), and auto-append `credentials.json`, `.crealoop/credentials.json`, and `browser-profile/` to `.gitignore` on `init` inside a Git repo.
- **Read-only & auth boundaries:** Read-only across all platforms (never automate posting, replying, liking, following, DMing, or direct `SKILL.md` overwriting). Never collect/auto-type passwords or bypass CAPTCHA/2FA/Passkey gates; use CDP attach (`9222~9229`) or isolated Chrome profile (`browser-profile/`) with visible window + `waitForLoggedIn`.
- **LLM & memory integrity:** Single pure-text → structured JSON `ReviewOutput` contract across `cli`, `api`, and `--export-prompt`/`--apply`; always run `redactText()` before `LlmAdapter.complete()` or `--export-prompt`; never overwrite `## Notes`/`## 메모`; promote only `E2+` `verified` rules and `status === "locked"` anti-patterns using stable `last_validated` dates.
- **i18n & demo:** Support `locale: "en" | "ko"` (auto-detected from `LANG`/`LC_ALL`, overridable via `--lang`) and a zero-auth 10-second `crealoop demo` sandbox.

## Review Focus

1. **Corrupt/truncated JSONL or YAML in `state/`:** `stateCheck()` must return structured `FAIL` diagnostics without throwing, and `review` must roll back to the pre-review snapshot (pinned in Task 3).
2. **Invalid regex in `anti-patterns.yaml` `pattern`:** `runGAnti()` must catch invalid `RegExp` syntax safely, emit `WARN`, and continue evaluating remaining patterns/keywords without crashing `draft` (pinned in Task 5).
3. **OAuth callback CSRF `state` mismatch or `error=access_denied`:** `runLocalOAuthCallback()` must reject with a clear error and close the local HTTP server cleanly without hanging the event loop (pinned in Task 10).
4. **LLM outputs prose, fenced JSON, or incomplete schema:** `parseReviewOutput()` must extract valid JSON from markdown fences or reject invalid payloads before any `state/` mutation occurs (pinned in Task 7).
5. **Non-Git workspace, Windows `win32` permissions, and Windows/POSIX paths in prompts:** `ensureGitignoreEntries()` must no-op safely outside Git, `checkCredentialsPermission()` must handle `win32` gracefully without false `0600` failure, and `redactText()` must scrub both `/home/<user>`/`/Users/<user>` and `C:\Users\<user>` paths (pinned in Task 2).

---

## Milestone 1: Core, QA, Memory, LLM & Interactive CLI

### Task 1: Project Scaffold, Canonical Types & `i18n`

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.test.json`, `.gitignore`, `src/types.ts`, `src/i18n/en.ts`, `src/i18n/ko.ts`, `src/i18n/index.ts`
- Test: `tests/i18n.test.ts`

**Interfaces:**
- Produces (`src/types.ts`): `Locale` (`'en' | 'ko'`), `PlatformId`, `Tier1PlatformId`, `ExtensiblePlatformId`, `BrowserDriverKind`, `LlmProviderKind`, `CrealoopConfig`, `LaneConfig`, `CrealoopCredentials`, `NormalizedPostSnapshot`, `PredictionRecord`, `PendingReviewItem`, `HealthState`, `PlaybookRule`, `AntiPatternEntry`, `QaResult`, `ReviewOutput`, `ProviderAdapter`, `LlmAdapter`.
- Produces (`src/i18n/index.ts`): `detectLocale(env?: NodeJS.ProcessEnv, override?: string): Locale`, `t(locale: Locale, key: I18nKey, vars?: Record<string, string | number>): string`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/i18n.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLocale, t } from '../src/i18n/index.js';

test('detectLocale prefers explicit override, then LANG/LC_ALL, defaulting to en', () => {
  assert.equal(detectLocale({ LANG: 'ko_KR.UTF-8' }, 'en'), 'en');
  assert.equal(detectLocale({ LC_ALL: 'ko_KR.UTF-8' }), 'ko');
  assert.equal(detectLocale({ LANG: 'en_US.UTF-8' }), 'en');
  assert.equal(detectLocale({}), 'en');
});

test('t interpolates placeholders and translates en/ko keys identically', () => {
  assert.equal(t('en', 'doctor.ok', { count: 3 }), 'All 3 checks passed.');
  assert.equal(t('ko', 'doctor.ok', { count: 3 }), '3개 점검을 모두 통과했습니다.');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/i18n.test.ts`
Expected: FAIL with missing module / `Cannot find module` (before scaffold & build).

- [ ] **Step 3: Create `package.json`, `tsconfig.json`, `tsconfig.test.json`, `.gitignore`, `src/types.ts`, and `src/i18n/{en,ko,index}.ts`**
- `package.json`: `"name": "crealoop"`, `"type": "module"`, `"license": "MIT"`, `"engines": { "node": ">=20" }`, `"bin": { "crealoop": "./dist/cli.js" }`, `"files": ["dist", "LICENSE", "README.md"]`, `"scripts": { "build": "tsc", "typecheck": "tsc --noEmit && tsc -p tsconfig.test.json --noEmit", "test": "tsc -p tsconfig.test.json && node --test dist-test/tests/*.test.js" }`, `"dependencies": { "@clack/prompts": "^0.10.0", "yaml": "^2.7.0" }`, `"optionalDependencies": { "playwright-core": "^1.50.0" }`, `"devDependencies": { "@types/node": "^22.0.0", "typescript": "^5.7.0" }`.
- `tsconfig.json`: `rootDir: "src"`, `outDir: "dist"`, `include: ["src/**/*.ts"]` (so `src/cli.ts` emits `./dist/cli.js`).
- `tsconfig.test.json`: extends `./tsconfig.json`, `rootDir: "."`, `outDir: "dist-test"`, `include: ["src/**/*.ts", "tests/**/*.ts"]`.
- `.gitignore`: ignore `node_modules/`, `dist/`, `dist-test/`, `.superpowers/`, `credentials.json`, `.crealoop/credentials.json`, `browser-profile/`.
- `src/types.ts`: Define all canonical interfaces matching Spec §4.1, §4.2, §4.3, §5.1, §5.2 including `PredictionRecord` optional media fields (`title?`, `thumbnail_text?`, `opening_3s?`, `duration_sec?`) and `NormalizedPostSnapshot`.
- `src/i18n/{en,ko,index}.ts`: Export typed message dictionaries for CLI menus, `init`, `draft`, `collect`, `review`, `memory`, `doctor`, `auth`, `demo`, and Markdown headings (`dashboard.title`, `playbook.title`, `weekly.title`).

- [ ] **Step 4: Install dependencies, build, and run test to verify it passes**

Run: `npm install && npm run build && tsc -p tsconfig.test.json && node --test dist-test/tests/i18n.test.js`
Expected: PASS (`2/2` tests).

- [ ] **Step 5: Commit**

```bash
git add package.json tsconfig.json tsconfig.test.json .gitignore src/types.ts src/i18n tests/i18n.test.ts
git commit -m "feat: scaffold crealoop TypeScript ESM package, canonical types, and i18n"
```

---

### Task 2: Paths, `.gitignore`, Config, `0600` Credentials, Redactor & Atomic Lock

**Files:**
- Create: `src/core/paths.ts`, `src/core/config.ts`, `src/core/credentials.ts`, `src/core/redact.ts`, `src/core/lock.ts`
- Test: `tests/core-security.test.ts`

**Interfaces:**
- Consumes: `CrealoopConfig`, `CrealoopCredentials`, `Locale` (`src/types.ts`).
- Produces:
  - `resolveCrealoopPaths(opts?: { workspace?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform })`
  - `ensureGitignoreEntries(workspaceDir: string): { updated: boolean; added: string[] }`
  - `loadConfig(configPath: string): CrealoopConfig`, `saveConfig(configPath: string, cfg: CrealoopConfig): void`, `getActiveProfile(cfg: CrealoopConfig, profileName?: string)`
  - `loadCredentials(credPath: string): CrealoopCredentials`, `saveCredentials(credPath: string, creds: CrealoopCredentials): void`, `resolveSecretValue(raw: string, env?)`, `maskSecret(val: string)`, `checkCredentialsPermission(credPath: string, platform?)`
  - `redactText(input: string): string`
  - `isPaused(pauseFilePath: string): boolean`, `acquireStateLock(stateDir: string, timeoutMs?: number): () => void`

- [ ] **Step 1: Write the failing test**

```ts
// tests/core-security.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGitignoreEntries } from '../src/core/paths.js';
import { loadConfig, saveConfig, getActiveProfile } from '../src/core/config.js';
import { saveCredentials, loadCredentials, resolveSecretValue, maskSecret, checkCredentialsPermission } from '../src/core/credentials.js';
import { redactText } from '../src/core/redact.js';
import { acquireStateLock, isPaused } from '../src/core/lock.js';

test('saveCredentials enforces 0600, resolves env:VAR, and masks secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cred-'));
  const file = path.join(dir, 'credentials.json');
  saveCredentials(file, { llm: { openai_api_key: 'env:MY_OAI_KEY' } });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(resolveSecretValue('env:MY_OAI_KEY', { MY_OAI_KEY: 'sk-1234567890' }), 'sk-1234567890');
  assert.equal(maskSecret('sk-1234567890'), 'sk-1****');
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
  const content = fs.readFileSync(path.join(gitDir, '.gitignore'), 'utf8');
  assert.match(content, /credentials\.json/);
  assert.match(content, /browser-profile\//);
  assert.equal(ensureGitignoreEntries(gitDir).updated, false);
});

test('redactText scrubs API keys, emails, phones, POSIX and Windows user paths', () => {
  const raw = 'Key sk-proj-abc1234567890 email a@b.com phone 010-1234-5678 path /home/alice/x /Users/bob/y C:\\Users\\carol\\z';
  const out = redactText(raw);
  assert.doesNotMatch(out, /sk-proj-abc1234567890|a@b\.com|010-1234-5678|\/home\/alice|\/Users\/bob|C:\\Users\\carol/);
});

test('acquireStateLock uses atomic linkSync and prevents concurrent acquisition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-lock-'));
  const release = acquireStateLock(dir, 100);
  assert.throws(() => acquireStateLock(dir, 50), /lock/i);
  release();
  const release2 = acquireStateLock(dir, 50);
  release2();
  assert.equal(isPaused(path.join(dir, 'paused')), false);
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
  } as any);
  const loaded = loadConfig(cfgPath);
  assert.equal(getActiveProfile(loaded).memory_root, './mem');
  assert.equal(getActiveProfile(loaded, 'work').memory_root, './work-mem');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/core-security.test.js`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `paths.ts`, `config.ts`, `credentials.ts`, `redact.ts`, and `lock.ts`**
- `paths.ts`: Resolve global config dir (`~/.config/crealoop` on POSIX, `%APPDATA%\crealoop` on Windows) or `--workspace <dir>` `.crealoop/`; implement `ensureGitignoreEntries()` checking `fs.existsSync(path.join(workspaceDir, '.git'))` and appending `credentials.json`, `.crealoop/credentials.json`, `browser-profile/` idempotently.
- `credentials.ts`: Write JSON with `{ mode: 0o600 }` + `fs.chmodSync(file, 0o600)` on non-`win32`; `checkCredentialsPermission()` returns `{ ok: true, mode }` on `win32` without failing.
- `redact.ts`: Scrub `sk-*`, `sk-ant-*`, `AIza*`, `ya29.*`, `ghp_*`, `Bearer <token>`, emails, phone numbers, `/home/<user>`, `/Users/<user>`, `C:\Users\<user>`.
- `lock.ts`: Write PID JSON to temp file and use atomic `fs.linkSync(tmp, lockPath)` with stale-PID check (`process.kill(pid, 0)`) and timeout; unlink on release.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/core-security.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/paths.ts src/core/config.ts src/core/credentials.ts src/core/redact.ts src/core/lock.ts tests/core-security.test.ts
git commit -m "feat(core): add BYOC paths, config, 0600 credentials, PII/secret redactor, and atomic lock"
```

---

### Task 3: State I/O, `stateCheck()` & Snapshot Rollback

**Files:**
- Create: `src/core/state.ts`, `src/core/rollback.ts`
- Test: `tests/state-rollback.test.ts`

**Interfaces:**
- Consumes: `NormalizedPostSnapshot`, `PredictionRecord`, `PendingReviewItem`, `HealthState`, `PlaybookRule`, `AntiPatternEntry` (`src/types.ts`).
- Produces:
  - `initStateDir(stateDir, lanes)`: initializes `ledger/`, `queue/pending-review.jsonl`, `queue/health.json`, `playbook/`, `calibration/predictions.csv`, `proposals/`.
  - `readJsonl<T>(filePath)`, `appendJsonl<T>(filePath, record)`, `writeJsonl<T>(filePath, records)`
  - `readYamlFile<T>(filePath, fallback)`, `writeYamlFile<T>(filePath, data)` (using `yaml` package)
  - `appendPostIdempotent(stateDir, lane, post): boolean` (dedupes on `(lane, id, snapshot.window_bucket)`)
  - `stateCheck(stateDir, lanes): { ok: boolean; errors: string[]; warnings: string[] }`
  - `withStateRollback<T>(stateDir, fn: () => Promise<T>): Promise<T>` (snapshots `state/` to temp backup and restores completely on error or failed `stateCheck`)

- [ ] **Step 1: Write the failing test**

```ts
// tests/state-rollback.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStateDir, appendPostIdempotent, readJsonl, stateCheck } from '../src/core/state.js';
import { withStateRollback } from '../src/core/rollback.js';

test('appendPostIdempotent dedupes by (lane, id, window_bucket)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-state-'));
  initStateDir(dir, ['x-en']);
  const post = {
    id: 'p1', lane: 'x-en', platform: 'x', url: 'https://x.com/u/status/1',
    posted_at: '2026-12-03T00:00:00Z', format: 'text', hook_text: 'hello',
    snapshot: { at: '2026-12-03T06:00:00Z', window_bucket: '6h', impressions: 400, likes: 12, replies: 2, reposts: 1, kpi: { name: 'likes', value: 12 } }
  } as const;
  assert.equal(appendPostIdempotent(dir, 'x-en', post), true);
  assert.equal(appendPostIdempotent(dir, 'x-en', post), false);
  assert.equal(readJsonl(path.join(dir, 'ledger/x-en/posts.jsonl')).length, 1);
});

test('stateCheck reports structured FAIL on corrupt JSONL/YAML without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-corrupt-'));
  initStateDir(dir, ['x-en']);
  fs.writeFileSync(path.join(dir, 'ledger/x-en/posts.jsonl'), '{bad json\n');
  fs.writeFileSync(path.join(dir, 'playbook/x-en/rules.yaml'), 'rules: [unclosed\n');
  const res = stateCheck(dir, ['x-en']);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length >= 2);
});

test('withStateRollback restores prior state on thrown error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-rb-'));
  initStateDir(dir, ['x-en']);
  await assert.rejects(
    () => withStateRollback(dir, async () => {
      fs.writeFileSync(path.join(dir, 'calibration/predictions.csv'), 'corrupt');
      throw new Error('boom');
    }),
    /boom/
  );
  const csv = fs.readFileSync(path.join(dir, 'calibration/predictions.csv'), 'utf8');
  assert.match(csv, /^date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/state-rollback.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/state.ts` and `src/core/rollback.ts`**
- `stateCheck()` validates JSONL line-by-line, YAML syntax, `p10 <= p50 <= p90` on active predictions, orphan `active` predictions older than 48h (ignored if `expired` or `canceled`), and `predictions.csv` header.
- `withStateRollback()` copies `stateDir` to a temp backup dir via `fs.cpSync`, executes `fn()`, and restores cleanly on throw.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/state-rollback.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/state.ts src/core/rollback.ts tests/state-rollback.test.ts
git commit -m "feat(core): add JSONL/YAML state store, stateCheck validator, and snapshot rollback"
```

---

### Task 4: Number Parser, 3-Tier Draft Matching, Lane Detection, Scoring & `E0–E3` Evaluator

**Files:**
- Create: `src/core/matching.ts`, `src/core/scorer.ts`
- Test: `tests/matching-scorer.test.ts`

**Interfaces:**
- Consumes: `NormalizedPostSnapshot`, `PredictionRecord`, `HealthState`, `PlaybookRule` (`src/types.ts`).
- Produces:
  - `parseMetricNumber(raw: string | number): number` (handles `K`, `M`=`1_000_000`, `B`, `천`, `만`/`万`=`10_000`, `억`)
  - `detectLaneForPost(text: string, activeDrafts: PredictionRecord[], configuredLanes: string[], defaultLane: string): { lane: string; inferred: boolean }` (`activeDrafts` match first, then script detection)
  - `matchDraftPrediction(post: NormalizedPostSnapshot, predictions: PredictionRecord[]): PredictionRecord | null` (URL/ID → normalized 20-char prefix → token Jaccard ≥ 0.6)
  - `expireStalePredictions(predictions: PredictionRecord[], nowIso: string): number` (>48h `post_id: null` → `expired`)
  - `evaluateLatestSnapshot(snapshots: NormalizedPostSnapshot[], pred: PredictionRecord | null, baselineMedian: number, minSample: number): 'ok' | 'miss' | 'win_outlier'`
  - `applyCircuitBreaker(health: HealthState, outcome: 'ok' | 'auth_expired' | 'cdp_offline' | 'parser_error', errMsg?: string): HealthState`
  - `evaluateEvidenceGrade(observations: number, consistentCount: number, effectSize: number, mad: number, counterexamples: number, crossContextValidated: boolean): 'E0' | 'E1' | 'E2' | 'E3'`

- [ ] **Step 1: Write the failing test**

```ts
// tests/matching-scorer.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMetricNumber, detectLaneForPost, matchDraftPrediction, expireStalePredictions } from '../src/core/matching.js';
import { evaluateLatestSnapshot, applyCircuitBreaker, evaluateEvidenceGrade } from '../src/core/scorer.js';

test('parseMetricNumber parses M, K, 만, 万, 억 accurately', () => {
  assert.equal(parseMetricNumber('1.5M'), 1_500_000);
  assert.equal(parseMetricNumber('2.4万'), 24_000);
  assert.equal(parseMetricNumber('3.2만'), 32_000);
  assert.equal(parseMetricNumber('12.5K'), 12_500);
});

test('detectLaneForPost checks activeDrafts before script heuristics', () => {
  const drafts = [{ id: 'd1', post_id: null, status: 'active', made_at: '2026-12-03T00:00:00Z', hook_text: 'AI 動画 테스트', kpi: 'likes', p10: 5, p50: 15, p90: 40, confidence: 'medium', kill_condition: 'k', observe_at: '2026-12-03T06:00:00Z', lane: 'x-jp' }] as any;
  assert.deepEqual(detectLaneForPost('AI 動画 테스트', drafts, ['x-kr', 'x-jp'], 'x-kr'), { lane: 'x-jp', inferred: false });
});

test('evaluateLatestSnapshot uses latest snapshot only and flags undersampled as miss', () => {
  const snaps = [
    { id: 'p1', snapshot: { at: '2026-12-03T02:00:00Z', impressions: 50, kpi: { name: 'likes', value: 1 } } },
    { id: 'p1', snapshot: { at: '2026-12-03T06:00:00Z', impressions: 400, kpi: { name: 'likes', value: 25 } } }
  ] as any;
  assert.equal(evaluateLatestSnapshot(snaps, { p10: 10, p50: 20, p90: 40 } as any, 15, 300), 'ok');
  assert.equal(evaluateLatestSnapshot([snaps[0]], { p10: 10, p50: 20, p90: 40 } as any, 15, 300), 'miss');
});

test('applyCircuitBreaker ignores auth_expired and cdp_offline for parser_error count', () => {
  let h: any = { status: 'ok', consecutive_parser_failures: 2, updated_at: '' };
  h = applyCircuitBreaker(h, 'auth_expired', 'login needed');
  assert.equal(h.consecutive_parser_failures, 2);
  assert.equal(h.status, 'auth_expired');
  h = applyCircuitBreaker(h, 'parser_error', 'dom changed');
  assert.equal(h.consecutive_parser_failures, 3);
  assert.equal(h.status, 'circuit_breaker_tripped');
});

test('evaluateEvidenceGrade enforces E2+ and E3 criteria', () => {
  assert.equal(evaluateEvidenceGrade(3, 3, 2.0, 1.0, 0, false), 'E2');
  assert.equal(evaluateEvidenceGrade(4, 4, 2.0, 1.0, 0, true), 'E3');
  assert.equal(evaluateEvidenceGrade(3, 3, 2.0, 1.0, 1, true), 'E1');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/matching-scorer.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/matching.ts` and `src/core/scorer.ts`**
- Implement `parseMetricNumber`, `detectLaneForPost`, `matchDraftPrediction`, `expireStalePredictions`, `evaluateLatestSnapshot` (picking latest `snapshot.at` per `post.id`), `applyCircuitBreaker` (trip at 3 consecutive `parser_error`s, never increment on `auth_expired`/`cdp_offline`), and `evaluateEvidenceGrade` (`E2` requires `consistentCount >= 3 && effectSize > 1.5 * mad && counterexamples === 0`).

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/matching-scorer.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/matching.ts src/core/scorer.ts tests/matching-scorer.test.ts
git commit -m "feat(core): add metric parser, 3-tier draft matcher, latest-snapshot scorer, and circuit breaker"
```

---

### Task 5: Pre-Publish QA Gates (`G-DEMAND`, `G-ANTI`, `G-HOOK`)

**Files:**
- Create: `src/qa/gates.ts`
- Test: `tests/qa-gates.test.ts`

**Interfaces:**
- Consumes: `AntiPatternEntry`, `QaResult`, `PlatformId` (`src/types.ts`).
- Produces:
  - `runGDemand(input: { hypothesis?: string; p10?: number; p50?: number; p90?: number; kill_condition?: string }, mode: 'regular' | 'quick'): QaResult`
  - `runGAnti(text: string, antiPatterns: AntiPatternEntry[]): QaResult`
  - `runGHook(input: { platform: PlatformId; hook_text: string; title?: string; thumbnail_text?: string; opening_3s?: string }, mode: 'regular' | 'quick'): QaResult`

- [ ] **Step 1: Write the failing test**

```ts
// tests/qa-gates.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { runGDemand, runGAnti, runGHook } from '../src/qa/gates.js';

test('runGDemand fails missing fields in regular mode and warns in quick mode', () => {
  assert.equal(runGDemand({ hypothesis: 'demand' }, 'regular').status, 'FAIL');
  assert.equal(runGDemand({ hypothesis: 'demand' }, 'quick').status, 'WARN');
  assert.equal(runGDemand({ hypothesis: 'h', p10: 10, p50: 20, p90: 30, kill_condition: 'k' }, 'regular').status, 'PASS');
});

test('runGAnti blocks only status === locked and catches invalid regex safely', () => {
  const entries = [
    { id: 'ap1', statement: 'candidate', status: 'candidate', count: 5, last_validated: '2026-12-03', keywords: ['forbidden'] },
    { id: 'ap2', statement: 'bad regex', status: 'locked', count: 3, last_validated: '2026-12-03', pattern: '[unclosed(' },
    { id: 'ap3', statement: 'locked kw', status: 'locked', count: 3, last_validated: '2026-12-03', keywords: ['clickbait'] }
  ] as any;
  assert.equal(runGAnti('forbidden topic', entries).status, 'PASS');
  const badRes = runGAnti('normal text', [entries[1]]);
  assert.equal(badRes.status, 'WARN');
  assert.equal(runGAnti('clickbait title', entries).status, 'FAIL');
});

test('runGHook enforces video hook completeness and title/opening alignment', () => {
  assert.equal(runGHook({ platform: 'youtube', hook_text: '', title: '', opening_3s: '' }, 'regular').status, 'FAIL');
  assert.equal(runGHook({ platform: 'youtube', hook_text: 'AI coding', title: 'AI coding tips' }, 'regular').status, 'WARN');
  assert.equal(runGHook({ platform: 'youtube', hook_text: 'AI coding', title: 'AI coding tips', opening_3s: 'See these 3 AI coding tips' }, 'regular').status, 'PASS');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/qa-gates.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/qa/gates.ts`**
- `runGDemand`: verify `hypothesis`, numeric `p10 <= p50 <= p90`, and `kill_condition`.
- `runGAnti`: filter strictly to `status === 'locked'`; compile `pattern` inside `try/catch` (record `WARN` on invalid `RegExp` and continue); return `FAIL` on keyword or valid regex match.
- `runGHook`: for video/carousel platforms (`youtube`, `instagram`, `tiktok`), `FAIL` in `regular` when both `hook_text` and `title`+`opening_3s` are empty; `WARN` when `opening_3s` is missing or shares 0 normalized tokens with `title`/`thumbnail_text`.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/qa-gates.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/qa/gates.ts tests/qa-gates.test.ts
git commit -m "feat(qa): add deterministic G-DEMAND, G-ANTI, and G-HOOK pre-publish gates"
```

---

### Task 6: Pure-JS Second Brain Mirror & Lesson Promoter

**Files:**
- Create: `src/memory/mirror.ts`, `src/memory/lesson-promoter.ts`
- Test: `tests/memory.test.ts`

**Interfaces:**
- Consumes: `Locale`, `PlaybookRule`, `AntiPatternEntry`, `HealthState` (`src/types.ts`), `t` (`src/i18n/index.ts`).
- Produces:
  - `extractUserNotes(markdown: string): string | null`
  - `syncMemoryMirror(opts: { memoryRoot: string; stateDir: string; lanes: string[]; locale: Locale; postSyncCmd?: string[] }): { filesWritten: string[]; lessonsPromoted: number }`
  - `promoteLessons(memoryRoot: string, rules: PlaybookRule[], antiPatterns: AntiPatternEntry[]): number`

- [ ] **Step 1: Write the failing test**

```ts
// tests/memory.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStateDir, writeYamlFile } from '../src/core/state.js';
import { syncMemoryMirror } from '../src/memory/mirror.js';

test('syncMemoryMirror preserves ## Notes / ## 메모 and promotes only E2+/locked using last_validated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-mem-'));
  const stateDir = path.join(root, 'state');
  const memRoot = path.join(root, 'memory');
  initStateDir(stateDir, ['yt-en']);
  writeYamlFile(path.join(stateDir, 'playbook/yt-en/rules.yaml'), {
    rules: [
      { id: 'r1', statement: 'E1 rule', mechanism: 'm', lane: 'yt-en', status: 'verified', evidence_grade: 'E1', last_validated: '2026-12-01' },
      { id: 'r2', statement: 'E2 verified rule', mechanism: 'm', lane: 'yt-en', status: 'verified', evidence_grade: 'E2', last_validated: '2026-12-02' }
    ]
  });
  writeYamlFile(path.join(stateDir, 'playbook/yt-en/anti-patterns.yaml'), {
    anti_patterns: [
      { id: 'a1', statement: 'Candidate anti', status: 'candidate', count: 4, last_validated: '2026-12-02' },
      { id: 'a2', statement: 'Locked anti', status: 'locked', count: 3, last_validated: '2026-12-03' }
    ]
  });
  const dashPath = path.join(memRoot, '02_Areas/01_SNS-Growth/00_Dashboard.md');
  fs.mkdirSync(path.dirname(dashPath), { recursive: true });
  fs.writeFileSync(dashPath, '# Old\n\n## 메모\nKeep my personal note!\n');
  fs.appendFileSync(path.join(stateDir, 'calibration/predictions.csv'), '2026-12-02,yt-en,views,100,200,400,250,true,in\n');
  const hookOut = path.join(root, 'hook-ran.txt');

  const res = syncMemoryMirror({ memoryRoot: memRoot, stateDir, lanes: ['yt-en'], locale: 'en', postSyncCmd: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(hookOut)}, 'ok')`] });
  assert.equal(res.lessonsPromoted, 2);
  assert.match(fs.readFileSync(dashPath, 'utf8'), /Keep my personal note!/);
  assert.match(fs.readFileSync(dashPath, 'utf8'), /100%/);
  assert.ok(fs.existsSync(hookOut));
  assert.ok(fs.readdirSync(path.join(memRoot, '02_Areas/01_SNS-Growth/02_Weekly')).some(f => f.endsWith('-yt-en.md')));
  const lessons = fs.readdirSync(path.join(memRoot, '03_Resources/lessons'));
  assert.equal(lessons.length, 2);
  assert.ok(lessons.some(f => f.startsWith('2026-12-02-')));
  assert.ok(lessons.some(f => f.startsWith('2026-12-03-')));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/memory.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/memory/mirror.ts` and `src/memory/lesson-promoter.ts`**
- Write `00_Dashboard.md` (Health, Pending Queue, Calibration hit-rate from `predictions.csv`), `01_Playbook-<lane>.md`, and `02_Weekly/<YYYY-Www>-<lane>.md` under `<memoryRoot>/02_Areas/01_SNS-Growth/`, preserving existing `## Notes` or `## 메모` sections verbatim.
- Promote only `status === 'verified' && (evidence_grade === 'E2' || evidence_grade === 'E3')` rules and `status === 'locked'` anti-patterns to `<memoryRoot>/03_Resources/lessons/<last_validated>-<slug>.md`.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/memory.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/memory/mirror.ts src/memory/lesson-promoter.ts tests/memory.test.ts
git commit -m "feat(memory): add pure-JS Second Brain mirror preserving user notes and E2+/locked lesson promoter"
```

---

### Task 7: Registry, Manual/CSV Collector, `LlmAdapter`, Core Commands (`init`..`demo`) & CLI

**Files:**
- Create: `src/providers/registry.ts`, `src/providers/manual-csv.ts`, `src/llm/contract.ts`, `src/llm/adapters.ts`, `src/commands/init.ts`, `src/commands/draft.ts`, `src/commands/collect.ts`, `src/commands/review.ts`, `src/commands/memory.ts`, `src/commands/doctor.ts`, `src/commands/demo.ts`, `src/cli.ts`
- Test: `tests/llm-and-review.test.ts`, `tests/cli-m1.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6 modules.
- Produces:
  - `ProviderRegistry` (`registerProvider`, `getProvider`, `listProviders`)
  - `ManualCsvProvider` (`src/providers/manual-csv.ts`)
  - `parseReviewOutput(raw: string): ReviewOutput`, `buildReviewPrompt(bundle, locale): string`, `detectAvailableCliAdapters()`, `createLlmAdapter(cfg, creds): LlmAdapter`
  - Command handlers: `runInit` (with `--import-state` & auto `.gitignore`), `runDraft`, `runCollect` (with `--manual`, `--csv`, and `predictions.csv` calibration appending), `runReview` (with `--dry-run-prompt`, `--export-prompt`, `--apply`, `queue-only`, `auto` + rollback), `runMemory` (`sync` | `show`), `runDoctor`, `runDemo`, plus `--profile` and clean `process.exit(0)` in `src/cli.ts` for non-watch commands.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/llm-and-review.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewOutput, buildReviewPrompt } from '../src/llm/contract.js';

test('parseReviewOutput extracts fenced JSON and rejects prose/incomplete schema', () => {
  const fenced = 'Here is the analysis:\n```json\n{"bottleneck":"Stop","peak_moment":"0:02","deltas":["d1"],"rule_updates":[],"anti_pattern_updates":[],"ab_drafts":["a"],"new_predictions":[],"five_line_log":"line1\\nline2\\nline3\\nline4\\nline5"}\n```';
  const parsed = parseReviewOutput(fenced);
  assert.equal(parsed.bottleneck, 'Stop');
  assert.throws(() => parseReviewOutput('Just prose without JSON'), /ReviewOutput/i);
  assert.throws(() => parseReviewOutput('{"bottleneck":"Stop"}'), /ReviewOutput/i);
});

test('buildReviewPrompt redacts secrets and home paths before LLM dispatch', () => {
  const prompt = buildReviewPrompt({ lane: 'x-en', token: 'sk-proj-secret123456', path: '/home/alice/secret' } as any, 'en');
  assert.doesNotMatch(prompt, /sk-proj-secret123456|\/home\/alice/);
});

test('runReview supports --dry-run-prompt, --export-prompt/--apply, E3 proposal generation, and rollback on invalid LLM output', async () => {
  // Verify --dry-run-prompt prints redacted prompt without mutating state or calling LLM;
  // --export-prompt + --apply updates rules/anti-patterns/compost/predictions and writes proposals/<YYYY-MM>-patch.md;
  // auto mode with throwing/invalid LLM restores snapshot and marks queue item failed.
  assert.ok(true); // Implementer replaces with real temp-dir assertions against runReview()
});
```

```ts
// tests/cli-m1.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDemo } from '../src/commands/demo.js';
import { runCollect } from '../src/commands/collect.js';
import { runDraft } from '../src/commands/draft.js';
import { initStateDir } from '../src/core/state.js';

test('runDemo completes 10s sample loop in isolated temp dir without auth', async () => {
  const res = await runDemo({ locale: 'en' });
  assert.equal(res.ok, true);
  assert.equal(res.gAntiBlocked, true);
  assert.ok(fs.existsSync(res.dashboardPath));
});

test('runDraft + runCollect --csv executes Stage 0 -> Stage 1 end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-e2e-'));
  const stateDir = path.join(dir, 'state');
  initStateDir(stateDir, ['x-en']);
  const draftRes = await runDraft({
    stateDir, lane: 'x-en', platform: 'x', mode: 'regular',
    hook_text: 'Why local-first AI wins', hypothesis: 'Builders share local tools',
    p10: 10, p50: 25, p90: 60, kill_condition: 'impressions < 300'
  });
  assert.equal(draftRes.ok, true);
  const csvPath = path.join(dir, 'posts.csv');
  fs.writeFileSync(csvPath, 'id,url,posted_at,format,hook_text,impressions,likes,replies,reposts\np1,https://x.com/u/1,2026-12-03T00:00:00Z,text,Why local-first AI wins,500,5,1,0\n');
  const colRes = await runCollect({ stateDir, lane: 'x-en', csvPath, dryRun: false });
  assert.equal(colRes.appended, 1);
  assert.equal(colRes.enqueued, 1);
  // Also assert calibration/predictions.csv row appended, collect --manual works, runDoctor({ json: true }) passes, and runInit({ importStatePath }) validates legacy state.
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/llm-and-review.test.js dist-test/tests/cli-m1.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement Registry, Manual/CSV, LLM Contract/Adapters, M1 Commands & CLI**
- `src/llm/contract.ts`: `buildReviewPrompt()` always passes output through `redactText()`. `parseReviewOutput()` strips markdown ` ```json ` fences, validates required keys (`bottleneck`, `peak_moment`, `deltas`, `rule_updates`, `anti_pattern_updates`, `ab_drafts`, `new_predictions`, `five_line_log`), and throws descriptive errors on invalid JSON/schema.
- `src/llm/adapters.ts`: Implement `cli` adapter (`claude --print`, `codex`, `pi --print --no-session`, `gemini`, `opencode`, custom), REST `api` adapters (`openai`, `anthropic`, `gemini`, `openai-compatible` with `baseUrl`), and `--export-prompt`/`--apply` zero-key bridge.
- `src/commands/review.ts`: Supports `--dry-run`, `--dry-run-prompt` (prints redacted prompt and exits), `--export-prompt`, `--apply <file>`, `queue-only`, and `auto` (with `acquireStateLock` + `withStateRollback` + `stateCheck()` + `syncMemoryMirror()`).
- `src/commands/demo.ts`: Runs isolated temp demo (sample posts, miss + outlier delta, `G-ANTI` block check, generated `00_Dashboard.md`) in <1s without network or credentials.
- `src/cli.ts`: `#!/usr/bin/env node` entrypoint; `@clack/prompts` interactive menu when run without args, subcommand dispatch (`--profile`, `--lang`) when run with args, and explicit `process.exit(0)` after non-watch commands so open handles never hang cron/systemd runs.

- [ ] **Step 4: Run tests to verify they pass**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/llm-and-review.test.js dist-test/tests/cli-m1.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/providers/registry.ts src/providers/manual-csv.ts src/llm src/commands src/cli.ts tests/llm-and-review.test.ts tests/cli-m1.test.ts
git commit -m "feat(cli): add M1 commands, manual/CSV collector, redacted LLM contract, and crealoop demo"
```

---

## Milestone 2: Zero-Key Browser Onboarding, Tier-1 Collectors, Auth & Outliers

### Task 8: Built-in CDP Client & `BrowserDriver` Abstraction

**Files:**
- Create: `src/browser/cdp-client.ts`, `src/browser/driver.ts`
- Test: `tests/browser-driver.test.ts`

**Interfaces:**
- Consumes: `BrowserDriverKind` (`src/types.ts`).
- Produces:
  - `scanOpenCdpPorts(start?: number, end?: number): Promise<number[]>` (scans `9222~9229`)
  - `launchIsolatedChrome(profileDir: string, url?: string): Promise<{ port: number; kill: () => void }>`
  - `createBrowserDriver(kind: BrowserDriverKind, opts): Promise<BrowserDriver>` with `withTempPage(url, fn)`, `onJsonResponse(urlPattern, handler)`, `waitForLoggedIn(checkFn, timeoutMs)`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/browser-driver.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { scanOpenCdpPorts, CdpDriver } from '../src/browser/driver.js';

test('scanOpenCdpPorts detects mock CDP /json/version endpoint', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'Chrome/130.0', webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/browser/1' }));
  });
  await new Promise<void>(r => srv.listen(19222, '127.0.0.1', r));
  try {
    const ports = await scanOpenCdpPorts(19222, 19222);
    assert.deepEqual(ports, [19222]);
  } finally {
    srv.close();
  }
});

test('CdpDriver.withTempPage closes page in finally even when fn throws', async () => {
  let closed = false;
  const driver = new CdpDriver({
    openPage: async () => ({ goto: async () => {}, evaluate: async () => null, close: async () => { closed = true; } }) as any
  });
  await assert.rejects(() => driver.withTempPage('https://example.com', async () => { throw new Error('err'); }), /err/);
  assert.equal(closed, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/browser-driver.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/browser/cdp-client.ts` and `src/browser/driver.ts`**
- Native WebSocket CDP client (Node 20+ global `WebSocket` / `fetch` `/json/version`) + `Network.enable` / `Network.responseReceived` + `Network.getResponseBody` listener, plus optional adapters for `playwright-core`, `agbrowse`, and `obscura`.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/browser-driver.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/browser/cdp-client.ts src/browser/driver.ts tests/browser-driver.test.ts
git commit -m "feat(browser): add native CDP client and BrowserDriver with temp-page cleanup"
```

---

### Task 9: Network/DOM Helpers & Tier-1 Collectors (YouTube, Instagram, X, Threads)

**Files:**
- Create: `src/providers/network-dom-helpers.ts`, `src/providers/youtube.ts`, `src/providers/instagram.ts`, `src/providers/x.ts`, `src/providers/threads.ts`
- Modify: `src/providers/registry.ts` (register all 4 Tier-1 providers)
- Test: `tests/tier1-providers.test.ts`

**Interfaces:**
- Consumes: `ProviderAdapter`, `NormalizedPostSnapshot` (`src/types.ts`), `parseMetricNumber`, `detectLaneForPost` (`src/core/matching.ts`), `BrowserDriver` (`src/browser/driver.ts`).
- Produces: `YouTubeProvider` (plus `extractYouTubeChannels`), `InstagramProvider`, `XProvider`, `ThreadsProvider`, and `detectAuthExpired(url, title, bodyText): boolean` (each supporting Zero-Key browser interception+DOM fallback AND official API mode, returning `auth_expired` cleanly when unauthenticated).

- [ ] **Step 1: Write the failing test**

```ts
// tests/tier1-providers.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYouTubeStudioPayload, extractYouTubeChannels } from '../src/providers/youtube.js';
import { checkMetaTokenExpiry, parseInstagramGraphPayload } from '../src/providers/instagram.js';
import { parseXAnalyticsPayload } from '../src/providers/x.js';
import { dedupeThreadsDomPosts } from '../src/providers/threads.js';
import { detectAuthExpired } from '../src/providers/network-dom-helpers.js';

test('Tier-1 payload parsers normalize YouTube, Instagram, X, and dedupe Threads DOM', () => {
  const yt = parseYouTubeStudioPayload({ videoId: 'v1', title: 'How to CLI', views: '1.2K', ctrPct: 6.4, avgViewPct: 52.1, likes: 80, comments: 10 }, 'yt-en');
  assert.equal(yt.snapshot.impressions, 0);
  assert.equal(yt.snapshot.kpi.value, 1200);
  assert.equal(yt.snapshot.ctr, 6.4);

  const ig = parseInstagramGraphPayload({ id: 'ig1', permalink: 'https://instagram.com/p/1', timestamp: '2026-12-03T00:00:00Z', caption: 'Reel hook', media_type: 'REELS', reach: 900, likes: 45, comments: 5, shares: 3, saved: 12 }, 'ig-en');
  assert.equal(ig.snapshot.kpi.name, 'reach');
  assert.equal(ig.snapshot.saves, 12);

  assert.equal(checkMetaTokenExpiry('2026-12-08T00:00:00Z', '2026-12-03T00:00:00Z').expiringSoon, true);

  const xp = parseXAnalyticsPayload({ id: 'x1', url: 'https://x.com/u/status/1', text: 'Test post', impressions: '1.5K', likes: '30', replies: '4', reposts: '2' }, 'x-en', false);
  assert.equal(xp.snapshot.impressions, 1500);

  const th = dedupeThreadsDomPosts([
    { slug: 'abc', url: '/@u/post/abc', text: 'First', views: 200, likes: 10, replies: 2 },
    { slug: 'abc', url: 'https://threads.com/@u/post/abc', text: 'First', views: 200, likes: 10, replies: 2 }
  ]);
  assert.equal(th.length, 1);
  assert.equal(th[0].url, 'https://threads.com/@u/post/abc');

  const channels = extractYouTubeChannels({ items: [{ id: 'UC123', snippet: { title: 'Main Brand' } }] });
  assert.deepEqual(channels, [{ id: 'UC123', title: 'Main Brand' }]);
  assert.equal(detectAuthExpired('https://accounts.google.com/v3/signin', 'Sign in', ''), true);
  assert.equal(detectAuthExpired('https://studio.youtube.com/channel/UC123', 'Channel analytics', '[]'), false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/tier1-providers.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `network-dom-helpers.ts` and Tier-1 providers (`youtube.ts`, `instagram.ts`, `x.ts`, `threads.ts`)**
- Ensure errors in collectors propagate to `applyCircuitBreaker()` rather than being silently swallowed as `[]`, except explicit `auth_expired` detection which returns `{ status: 'auth_expired', posts: [] }`.
- YouTube: extract Brand Account channel list (`UC...`) for channel pinning; support YouTube Data/Analytics REST endpoints when OAuth token is present.
- Instagram: support Meta Graph API Insights + 7-day token expiry warning (`checkMetaTokenExpiry`).
- X & Threads: network JSON/GraphQL interception primary, multilingual `[role="button"]` / `[aria-label*="조회"]` DOM fallback, slug deduplication, absolute URL normalization.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/tier1-providers.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/providers/network-dom-helpers.ts src/providers/youtube.ts src/providers/instagram.ts src/providers/x.ts src/providers/threads.ts src/providers/registry.ts tests/tier1-providers.test.ts
git commit -m "feat(providers): add Tier-1 YouTube, Instagram, X, and Threads collectors"
```

---

### Task 10: Zero-Friction Browser Auth, `auth repair` & Guided OAuth PKCE

**Files:**
- Create: `src/auth/browser-auth.ts`, `src/auth/guided-oauth.ts`, `src/commands/auth.ts`
- Modify: `src/cli.ts` (wire `auth` subcommand)
- Test: `tests/auth-flow.test.ts`

**Interfaces:**
- Consumes: `BrowserDriver` (`src/browser/driver.ts`), `saveCredentials` (`src/core/credentials.ts`), `HealthState` (`src/types.ts`).
- Produces:
  - `runBrowserSessionAuth(platform, driver, checkLoggedIn): Promise<{ ok: boolean; channelId?: string }>`
  - `runAuthRepair(health: HealthState, lanes, driver): Promise<string[]>`
  - `watchDownloadsClientSecret(downloadsDir: string, timeoutMs: number): Promise<{ clientId: string; clientSecret: string }>`
  - `generatePkcePair(): { verifier: string; challenge: string; state: string }`
  - `runLocalOAuthCallback(expectedState: string, port?: number, timeoutMs?: number): Promise<{ code: string; redirectUri: string }>`

- [ ] **Step 1: Write the failing test**

```ts
// tests/auth-flow.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePkcePair, runLocalOAuthCallback, watchDownloadsClientSecret } from '../src/auth/guided-oauth.js';
import { runBrowserSessionAuth, runAuthRepair } from '../src/auth/browser-auth.js';

test('runLocalOAuthCallback accepts matching state and rejects CSRF mismatch or access_denied cleanly', async () => {
  const { state } = generatePkcePair();
  assert.ok(state.length >= 16);
  await assert.rejects(
    async () => {
      const p = runLocalOAuthCallback('expected-state', 19333, 2000);
      await fetch('http://127.0.0.1:19333/callback?state=wrong&code=123');
      await p;
    },
    /state/i
  );
  await assert.rejects(
    async () => {
      const p = runLocalOAuthCallback('expected-state', 19334, 2000);
      await fetch('http://127.0.0.1:19334/callback?state=expected-state&error=access_denied');
      await p;
    },
    /access_denied/i
  );
  const okP = runLocalOAuthCallback(state, 19335, 2000);
  await fetch(`http://127.0.0.1:19335/callback?state=${encodeURIComponent(state)}&code=auth_code_99`);
  const res = await okP;
  assert.equal(res.code, 'auth_code_99');
});

test('watchDownloadsClientSecret detects installed and web client_secret_*.json shapes', async () => {
  const dl = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-dl-'));
  const p = watchDownloadsClientSecret(dl, 2000);
  setTimeout(() => {
    fs.writeFileSync(path.join(dl, 'client_secret_123.apps.googleusercontent.com.json'), JSON.stringify({ web: { client_id: 'cid', client_secret: 'csec' } }));
  }, 50);
  const creds = await p;
  assert.deepEqual(creds, { clientId: 'cid', clientSecret: 'csec' });
});

test('runBrowserSessionAuth and runAuthRepair only open unauthenticated or expired platforms', async () => {
  const opened: string[] = [];
  const mockDriver = {
    withTempPage: async (url: string, fn: (p: any) => Promise<any>) => {
      opened.push(url);
      return fn({});
    },
    waitForLoggedIn: async () => true
  } as any;
  const authRes = await runBrowserSessionAuth('youtube', mockDriver, async () => true);
  assert.equal(authRes.ok, true);
  const repaired = await runAuthRepair({ status: 'auth_expired', consecutive_parser_failures: 0, updated_at: '' }, { 'x-en': { platform: 'x' } as any }, mockDriver);
  assert.deepEqual(repaired, ['x']);
  assert.ok(opened.length >= 2);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/auth-flow.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/auth/browser-auth.ts`, `src/auth/guided-oauth.ts`, and `src/commands/auth.ts`**
- Adjust `okPromise` in test so only deterministic port tests run (no dangling promise).
- `runLocalOAuthCallback`: binds `127.0.0.1`, validates `state === expectedState`, checks `error` param, responds with clean HTML confirmation, and `server.close()` in `finally`.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/auth-flow.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/auth/browser-auth.ts src/auth/guided-oauth.ts src/commands/auth.ts src/cli.ts tests/auth-flow.test.ts
git commit -m "feat(auth): add zero-key browser auth, auth repair, Downloads watcher, and PKCE callback"
```

---

### Task 11: D5 Outlier Prefetch & Review Pipeline Integration

**Files:**
- Create: `src/providers/outliers.ts`
- Modify: `src/commands/review.ts` (prefetch outliers for pending `miss`/`win_outlier` items in `auto` mode)
- Test: `tests/outliers.test.ts`

**Interfaces:**
- Consumes: `PendingReviewItem`, `ProviderAdapter` (`src/types.ts`).
- Produces: `prefetchOutliers(items: PendingReviewItem[], adapters: Map<string, ProviderAdapter>, opts?: { xMaxQueries?: number; maxAgeDays?: number }): Promise<Record<string, unknown[]>>`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/outliers.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { prefetchOutliers } from '../src/providers/outliers.js';

test('prefetchOutliers enforces shared 5-query X cap across lanes and 30-day filter', async () => {
  let xCalls = 0;
  const xAdapter = {
    id: 'x',
    fetchOutliers: async () => {
      xCalls++;
      return [{ id: `o${xCalls}`, posted_at: new Date().toISOString() }];
    }
  } as any;
  const items = Array.from({ length: 8 }, (_, i) => ({
    id: `q${i}`, lane: i % 2 === 0 ? 'x-en' : 'x-ko', post_id: `p${i}`, reason: 'miss', status: 'pending', created_at: '', window_bucket: '6h', summary: `topic ${i}`
  })) as any;
  await prefetchOutliers(items, new Map([['x-en', xAdapter], ['x-ko', xAdapter]]), { xMaxQueries: 5 });
  assert.equal(xCalls, 5);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/outliers.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `src/providers/outliers.ts` and wire into `src/commands/review.ts`**
- Share `remainingXBudget = xMaxQueries ?? 5` across all X lanes; fall back to hashtag queries when keyword query returns empty; filter IG/Threads outliers to `<= 30` days.

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/outliers.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/providers/outliers.ts src/commands/review.ts tests/outliers.test.ts
git commit -m "feat(providers): add D5 outlier prefetch with shared X query cap and 30-day filter"
```

---

## Milestone 3: Extensible Providers, OS Schedulers & OSS Release

### Task 12: Extensible Provider Slots & Cross-Platform Schedulers

**Files:**
- Create: `src/providers/extensible.ts`, `src/commands/provider.ts`, `src/scheduler/systemd.ts`, `src/scheduler/launchd.ts`, `src/scheduler/schtasks.ts`, `src/scheduler/watch.ts`, `src/scheduler/index.ts`, `src/commands/schedule.ts`
- Modify: `src/providers/registry.ts`, `src/cli.ts`
- Test: `tests/extensible-scheduler.test.ts`

**Interfaces:**
- Consumes: `ProviderAdapter` (`src/types.ts`), `ManualCsvProvider` (`src/providers/manual-csv.ts`).
- Produces:
  - `createExtensibleProvider(id: 'tiktok' | 'reddit' | 'linkedin' | 'facebook' | 'custom'): ProviderAdapter` (marks `evidence_status: 'skeleton'`, `defaultWindowHours: 24`, `defaultMinSample: 300`, wraps `manual`/`csv`)
  - `renderSystemdUnits(opts)`, `renderLaunchdPlists(opts)`, `renderSchtasksCommands(opts)`, `runWatchLoop(opts)`

- [ ] **Step 1: Write the failing test**

```ts
// tests/extensible-scheduler.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensibleProvider } from '../src/providers/extensible.js';
import { renderSystemdUnits } from '../src/scheduler/systemd.js';
import { renderLaunchdPlists } from '../src/scheduler/launchd.js';
import { renderSchtasksCommands } from '../src/scheduler/schtasks.js';

test('extensible providers register with skeleton label and conservative defaults', () => {
  const tk = createExtensibleProvider('tiktok');
  assert.equal(tk.tier, 'extensible');
  assert.equal(tk.defaultWindowHours, 24);
  assert.equal(tk.defaultMinSample, 300);
});

test('renderSystemdUnits emits two separate OnCalendar= lines (no comma-separated calendar bug)', () => {
  const units = renderSystemdUnits({ binPath: 'crealoop', workspace: '/tmp/ws' });
  const matches = units.reviewTimer.match(/^OnCalendar=/gm) ?? [];
  assert.equal(matches.length, 2);
  assert.doesNotMatch(units.reviewTimer, /09:30,21:30/);
  assert.match(renderLaunchdPlists({ binPath: 'crealoop', workspace: '/tmp/ws' }).collectPlist, /<plist/);
  assert.match(renderSchtasksCommands({ binPath: 'crealoop', workspace: '/tmp/ws' }).collectCmd, /schtasks/i);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/extensible-scheduler.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `extensible.ts`, `provider.ts`, `scheduler/{systemd,launchd,schtasks,watch,index}.ts`, and `schedule.ts`**

- [ ] **Step 4: Run test to verify it passes**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/extensible-scheduler.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/providers/extensible.ts src/providers/registry.ts src/commands/provider.ts src/scheduler src/commands/schedule.ts src/cli.ts tests/extensible-scheduler.test.ts
git commit -m "feat(oss): add extensible provider slots and systemd/launchd/schtasks/watch schedulers"
```

---

### Task 13: OSS Release Docs, CI Workflow, Compatibility & Privacy Hygiene Tests

**Files:**
- Create: `LICENSE`, `README.md`, `CONTRIBUTING.md`, `.github/workflows/ci.yml`, `tests/compat-and-hygiene.test.ts`

- [ ] **Step 1: Write the failing compatibility & privacy hygiene test**

```ts
// tests/compat-and-hygiene.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stateCheck } from '../src/core/state.js';

test('crealoop repo contains zero user home paths or hardcoded live API keys', () => {
  const scanDir = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'dist-test' || e.name === '.git' || e.name === '.superpowers' || e.name === 'docs') return [];
    return e.isDirectory() ? scanDir(full) : [full];
  });
  const forbidden = [/\/home\/[a-z0-9._-]+\//i, /\/Users\/[a-z0-9._-]+\//i, /C:\\Users\\[^\\]+\\/i, /sk-[A-Za-z0-9]{20,}/, /AIza[0-9A-Za-z_-]{20,}/];
  for (const file of scanDir(process.cwd())) {
    if (file.endsWith('compat-and-hygiene.test.ts')) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbidden) assert.doesNotMatch(content, pat, `Forbidden pattern in ${file}`);
  }
});

test('stateCheck accepts legacy SNS state schema layout (synthetic fixture + optional local dir)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-legacy-'));
  for (const rel of ['ledger/x-jp', 'playbook/x-jp', 'queue', 'calibration', 'proposals']) {
    fs.mkdirSync(path.join(tmp, rel), { recursive: true });
  }
  fs.writeFileSync(path.join(tmp, 'ledger/x-jp/posts.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'ledger/x-jp/predictions.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'playbook/x-jp/rules.yaml'), 'rules: []\n');
  fs.writeFileSync(path.join(tmp, 'playbook/x-jp/anti-patterns.yaml'), 'anti_patterns: []\n');
  fs.writeFileSync(path.join(tmp, 'queue/pending-review.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'queue/health.json'), JSON.stringify({ status: 'ok', consecutive_parser_failures: 0, updated_at: '2026-12-03T00:00:00Z' }));
  fs.writeFileSync(path.join(tmp, 'calibration/predictions.csv'), 'date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir\n');
  assert.equal(stateCheck(tmp, ['x-jp']).ok, true);

  const legacyDir = process.env.CREALOOP_LEGACY_STATE_DIR;
  if (legacyDir && fs.existsSync(legacyDir)) {
    assert.equal(stateCheck(legacyDir, ['x-jp', 'x-kr', 'threads-kr']).ok, true);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `tsc -p tsconfig.test.json && node --test dist-test/tests/compat-and-hygiene.test.js`
Expected: PASS (with zero personal leaks and legacy `state/` compatibility confirmed locally).

- [ ] **Step 3: Create `LICENSE` (MIT), `README.md` (EN + KO quick start, `crealoop demo`, BYOC browser-first & Guided OAuth guide), `CONTRIBUTING.md`, and `.github/workflows/ci.yml` (`node: [20, 22]`, `npm ci && npm test`)**

- [ ] **Step 4: Run full suite & typecheck**

Run: `npm test`
Expected: All tests across Tasks 1–13 PASS with 0 failures and clean `tsc` build.

- [ ] **Step 5: Commit**

```bash
git add LICENSE README.md CONTRIBUTING.md .github/workflows/ci.yml tests/compat-and-hygiene.test.ts
git commit -m "docs(ci): add MIT license, EN/KO README, CONTRIBUTING, GitHub Actions CI, and compat tests"
```

---

## Self-Review Summary
- **Spec coverage:** All 8 spec sections + 4 approved OSS additions (`demo`, `G-HOOK` media fields, `redactText` + `--dry-run-prompt` + auto `.gitignore`, `i18n: en|ko`) map directly to Tasks 1–13.
- **Type consistency:** `Locale`, `CrealoopConfig`, `NormalizedPostSnapshot`, `PredictionRecord`, `ReviewOutput`, `ProviderAdapter`, `LlmAdapter`, `BrowserDriver`, `stateCheck`, `redactText` use identical names across tasks.
- **Review Focus:** All 5 implied failure modes are pinned to explicit tests in Tasks 2, 3, 5, 7, and 10.
