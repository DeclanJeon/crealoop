# Contributing to crealoop

Thank you for contributing to `crealoop`! This guide explains the project structure, how to add a `ProviderAdapter` or `LlmAdapter`, and how to verify your changes.

## Development Setup

**Requirements:** Node.js `>= 20` and `npm`.

```bash
npm ci
npm run build
npm run typecheck
npm test
```

- **ESM & TypeScript**: All source files live in `src/` using TypeScript ESM (`"module": "NodeNext"`). Always use `.js` extensions on relative TypeScript imports (for example, `import { redactText } from '../core/redact.js';`).
- **TDD & Tests**: All tests live in `tests/` and use Node's built-in `node:test` runner with `node:assert/strict`.
- **Privacy Hygiene**: Never commit real usernames, user home paths, personal handles, or live API keys. `tests/compat-and-hygiene.test.ts` scans the repository on every test run.

---

## Adding a `ProviderAdapter`

Platform integrations implement `ProviderAdapter` from `src/types.ts`:

```ts
export interface ProviderAdapter {
  id: PlatformId;
  tier: 'tier1' | 'extensible';
  authModes: ProviderAuthMode[];
  defaultWindowHours: number;
  defaultMinSample: number;
  verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }>;
  collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult>;
  fetchOutliers(ctx: ProviderContext): Promise<OutlierPost[]>;
}
```

### Checklist

1. **Create the adapter module** under `src/providers/<platform>.ts` (or upgrade an existing extensible slot in `src/providers/extensible.ts`).
2. **Return normalized snapshots** (`NormalizedPostSnapshot`):
   - Include `id`, `lane`, `platform`, `url`, `posted_at` (ISO-8601), `format`, `hook_text`, and `snapshot` (`at`, `window_bucket`, `impressions`, `likes`, `replies`, `reposts`, `kpi: { name, value }`).
   - Support `--csv` and `--manual` fallback (you can delegate to `ManualCsvProvider` in `src/providers/manual-csv.ts` when `ctx.csvPath` or `ctx.manualInput` is supplied).
3. **Map errors cleanly** via `ProviderCollectResult`:
   - Return `status: 'auth_expired'`, `'cdp_offline'`, or `'parser_error'` instead of throwing unhandled exceptions on expected network/session failures.
   - Only emit `evidence_status: 'verified'` once real parsing and tests are in place; skeleton adapters should set `evidence_status: 'skeleton'`.
4. **Register the adapter** in `createDefaultRegistry()` in `src/providers/registry.ts` (and update `PlatformId` / `CrealoopCredentials` in `src/types.ts` if introducing a new platform ID).
5. **Add unit tests** in `tests/` using mocked HTTP (`fetchImpl`) or mocked `BrowserDriver` responses — never make live network requests in tests.

---

## Adding an `LlmAdapter`

LLM runners implement `LlmAdapter` from `src/types.ts`:

```ts
export interface LlmAdapter {
  id: string;
  kind: 'cli' | 'api';
  isAvailable(ctx: LlmContext): Promise<boolean>;
  complete(prompt: string, ctx: LlmContext): Promise<string>;
}
```

### Checklist

1. **Always redact prompts before dispatch**:
   ```ts
   import { redactText } from '../core/redact.js';

   const safePrompt = redactText(prompt);
   ```
   No credential, token, email, phone number, or local home path may leave `crealoop` unredacted.
2. **Avoid shell injection for CLI runners**:
   - Spawn child processes with `spawn(bin, args, { shell: false })` on POSIX and pass prompts via `stdin` rather than interpolating prompt text into shell strings.
3. **Resolve API secrets safely**:
   - Use `resolveSecretValue()` from `src/core/credentials.ts` so `env:VAR_NAME` indirection works consistently.
4. **Wire into `createLlmAdapter()`** in `src/llm/adapters.ts` (and update `LlmProviderKind` in `src/types.ts` if adding a new provider kind).
5. **Preserve the `ReviewOutput` JSON contract**:
   - `src/llm/contract.ts` parses and validates `ReviewOutput` (`bottleneck`, `peak_moment`, `deltas`, `rule_updates`, `anti_pattern_updates`, `ab_drafts`, `new_predictions`, `five_line_log`, optional `e3_proposals`). Invalid responses trigger automatic rollback in `runReview()`.
6. **Add unit tests** in `tests/` verifying `isAvailable()`, prompt redaction, and mocked `complete()` responses.

---

## Running Checks Before Opening a PR

```bash
npm run build && npm run typecheck && npm test
```

Ensure all checks pass with zero warnings or failures and that `tests/compat-and-hygiene.test.ts` passes cleanly.
