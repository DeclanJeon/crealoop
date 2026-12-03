# crealoop

Open-source, local-first **BYOC** (Bring Your Own Credentials / Browser / LLM) interactive CLI for closed-loop content learning across social platforms.

Every post becomes a calibrated experiment: **pre-publish hypothesis & `p10/p50/p90` prediction -> golden-window metric collection -> miss/outlier diagnosis -> Markdown playbook & Second Brain memory**.

- **Zero-key friendly**: try `crealoop demo` in 10 seconds with no account, API key, or network access.
- **Browser-first auth**: reuse your own logged-in browser session (`cdp` / `playwright` / `agbrowse` / `obscura`), guided OAuth, or CSV/manual import.
- **Bilingual CLI & Memory**: English (`en`) and Korean (`ko`) supported via `--lang en|ko` or `config.json`.

---

## Quick Start (English)

**Requirements:** Node.js `>= 20`

### 1. Run the 10-second offline sandbox

```bash
npx crealoop demo
```

This creates an isolated temporary workspace, demonstrates a `G-ANTI` pre-publish block, registers a valid prediction, collects a `miss` and `win_outlier`, runs a deterministic diagnosis, and writes `00_Dashboard.md` with zero credentials or network calls.

### 2. Initialize a workspace & launch the interactive TUI

```bash
# Workspace-local setup (<dir>/.crealoop)
npx crealoop init --workspace . --lang en

# Or launch the interactive menu directly
npx crealoop --workspace .
```

If `--workspace` is omitted, `crealoop` stores configuration and state in your OS user config directory (`$XDG_CONFIG_HOME/crealoop` / `~/.config/crealoop` on POSIX, `%APPDATA%\crealoop` on Windows).

---

## 빠른 시작 (한국어 / Korean)

**요구 사항:** Node.js `>= 20`

### 1. 인증 없이 10초 샌드박스 체험

```bash
npx crealoop demo --lang ko
```

네트워크나 API 키 없이 임시 샌드박스에서 `G-ANTI` 사전 차단, `miss` / `win_outlier` 수집, 구조화된 원인 진단, `00_Dashboard.md` 생성까지 전체 폐루프를 즉시 체험할 수 있습니다.

### 2. 워크스페이스 초기화 및 대화형 메뉴 실행

```bash
# 현재 프로젝트에 로컬 워크스페이스(.crealoop) 초기화
npx crealoop init --workspace . --lang ko

# 대화형 TUI 메뉴 실행
npx crealoop --workspace . --lang ko
```

기존 상태 디렉터리를 가져오려면 `--import-state <path>` 옵션을 함께 사용하세요:

```bash
npx crealoop init --workspace . --import-state ./legacy-state
```

---

## Closed-Loop 4-Stage Workflow

| Stage | Command | Purpose |
| :--- | :--- | :--- |
| **Stage 0** | `crealoop draft` | Preload lane memory, enforce `G-DEMAND` / `G-ANTI` / `G-HOOK` QA gates, and lock `p10/p50/p90` predictions. |
| **Stage 1** | `crealoop collect` | Collect metrics (browser/API/`--csv`/`--manual`), bind snapshots idempotently by window bucket, infer lanes, score calibration, and enqueue misses/outliers. |
| **Stage 2** | `crealoop review` | Compare misses & D5 outliers, dispatch redacted context to your configured LLM (or export/apply prompts manually), validate `ReviewOutput` JSON, and roll back on failure. |
| **Stage 3** | `crealoop memory` | Sync `00_Dashboard.md`, lane playbooks, and promoted `E2`/`E3` lessons to your Second Brain Markdown directory (`sync` / `show`). |
| **Ops** | `crealoop doctor` / `schedule` | Verify config, `0600` credentials, `stateCheck()`, pause flag, and install OS automation (`systemd`, `launchd`, `schtasks`, or `watch`). |

### Example Non-Interactive Run

```bash
# Stage 0: Lock a prediction before publishing
crealoop draft --workspace . --lane x-en \
  --hook "How we cut build latency by 42%" \
  --hypothesis "Concrete benchmarks earn builder likes" \
  --p10 15 --p50 40 --p90 85 --kill "impressions < 300"

# Stage 1: Import metrics via CSV or JSON
crealoop collect --workspace . --lane x-en --csv ./metrics.csv

# Stage 2: Preview the redacted LLM prompt without spending tokens
crealoop review --workspace . --dry-run-prompt

# Stage 3: Inspect the generated Second Brain dashboard
crealoop memory show --workspace .
```

---

## BYOC Auth Guide (Browser-First & Guided OAuth)

`crealoop` never ships shared developer API keys. You bring your own session or credentials:

### 1. Browser-First Zero-Key Auth (Recommended Default)

Log in once in a persistent browser profile (`cdp`, `playwright`, `agbrowse`, or `obscura`) so `crealoop` can read your own studio/analytics views with zero API keys:

```bash
# Interactive target selection or automatic repair of expired sessions
crealoop auth --workspace .

# Connect a specific platform browser session
crealoop auth x --workspace .
crealoop auth threads --workspace .
crealoop auth instagram --workspace .
crealoop auth youtube --workspace .
```

When a collector marks a session as `auth_expired` in `queue/health.json`, running `crealoop auth` detects the expired platforms and guides you through re-authentication.

### 2. Guided YouTube OAuth 2.0 (PKCE)

If you prefer official YouTube Data + Analytics API tokens without copying raw client secrets manually:

```bash
crealoop auth youtube --api --workspace .
```

Guided OAuth automatically:
1. Opens Google Cloud Console deep links for enabling YouTube Data API v3, YouTube Analytics API, and OAuth Desktop credentials.
2. Watches your Downloads directory for `client_secret_*.json` (or accepts manual path/input).
3. Runs a loopback `http://127.0.0.1:<port>/callback` server with RFC 7636 PKCE (`S256`) and CSRF `state` verification.
4. Exchanges tokens, lists your YouTube channels, pins the selected `channel_id` in `config.json`, and saves tokens to `0600` `credentials.json`.

### 3. API Tokens & Env Var Indirection

```bash
# Store a token directly or reference an environment variable with env:
crealoop auth x --api --token env:X_BEARER_TOKEN --workspace .
crealoop auth threads --api --token env:THREADS_TOKEN --user-id 123456 --workspace .
```

### 4. Zero-Credential CSV / Manual Ingestion

Every provider works offline with `--csv <file>` or `--manual <json>` during `crealoop collect` or `crealoop provider test`.

---

## Supported Providers (Tier-1 & Extensible)

Run `crealoop provider list` to inspect all registered adapters, or `crealoop provider add <platform>` and `crealoop provider test <platform>` to configure a lane.

### Tier-1 Providers (`tier1` / `verified`)

| Platform | ID | Auth Modes | Default Window | Default Min Sample | Default KPI |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **YouTube** | `youtube` | `browser`, `oauth2`, `manual`, `csv` | `24h` | `1000` | `views` |
| **Instagram** | `instagram` | `browser`, `api_token`, `manual`, `csv` | `24h` | `300` | `reach` |
| **X (Twitter)** | `x` | `browser`, `api_token`, `oauth2`, `manual`, `csv` | `6h` | `300` | `likes` (`replies` on `kr`/`ko` lanes) |
| **Threads** | `threads` | `browser`, `api_token`, `manual`, `csv` | `6h` | `300` | `replies` |

### Extensible Provider Slots (`extensible` / `skeleton`)

| Platform | ID | Auth Modes | Default Window | Default Min Sample | Default KPI |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **TikTok** | `tiktok` | `manual`, `csv` | `24h` | `300` | `views` |
| **Reddit** | `reddit` | `manual`, `csv` | `24h` | `300` | `impressions` |
| **LinkedIn** | `linkedin` | `manual`, `csv` | `24h` | `300` | `impressions` |
| **Facebook** | `facebook` | `manual`, `csv` | `24h` | `300` | `reach` |
| **Custom** | `custom` | `manual`, `csv` | `24h` | `300` | `impressions` |

Extensible slots work out of the box with CSV/manual ingestion and mark snapshots as `evidence_status: "skeleton"` until upgraded with a dedicated `ProviderAdapter`.

---

## LLM Modes (`none` / `cli` / `api`)

- **`mode: "none"` (Copy-Paste / Offline)**: Export a redacted prompt and apply a reviewed JSON file manually:
  ```bash
  crealoop review --workspace . --export-prompt ./review-prompt.md
  crealoop review --workspace . --apply ./review-output.json
  ```
- **`mode: "cli"` (Local Agent CLI)**: Auto-detects or targets `claude`, `codex`, `pi`, `gemini`, `opencode`, or a custom `custom_cmd` argv array via stdin/stdout (`shell: false`).
- **`mode: "api"` (BYOK REST)**: Supports `openai`, `anthropic`, `gemini`, and `openai-compatible` (e.g., Ollama, vLLM, LM Studio via `base_url`).

---

## Jev 2-Stage Semantic QA & Pi Integration (`~typesafe/jev-latest`)

### English

`crealoop` optionally pairs Stage 1 deterministic gates (`G-DEMAND`, `G-ANTI`, `G-HOOK`) with Stage 2 calibrated semantic classification via OpenRouter's Jev (`~typesafe/jev-latest` over `POST /systemone`):

- **2-Stage Short-Circuit**: If Stage 1 deterministic QA already returns `FAIL` (or `decision.mode` is `"none"`), Stage 2 makes **0 API calls**.
- **Single-Call Batched Draft Judge**: Evaluates all locked anti-patterns (`ap_<index>`), multimodal `hook_aligned` (attaching `--thumbnail <path>` PNG/JPEG/WebP via `state-image-urls`), and `demand_grounded` in one batched request using 3-band thresholds (`antiFail=0.75`, `antiWarn=0.45`, `hookPass=0.70`, `demandPass=0.70`).
- **Graceful Degradation vs `--strict-judge`**: Falls back to Stage 1 deterministic results + `WARN` if Jev is unavailable or errors, unless `--strict-judge` (or `decision.strict: true`) is enabled.
- **Stage 2 Review Cross-Check & Calibration**: `crealoop review` cross-checks `bottleneck` and `E2`/`E3` `rule_updates`, downgrading unsupported claims (`p < 0.45`) to `E1` before lesson promotion and logging probabilities to `calibration/decisions.jsonl`.
- **Two Auth Modes (`openrouter` | `pi`)**: Configure `decision` in `config.json` with `mode: "openrouter"` (`OPENROUTER_API_KEY` / `credentials.json`) or `mode: "pi"` (resolves `pi auth print-api-key --provider openrouter` in memory with `shell: false`, never persisted to disk).
- **Reusable Pi Extension**: Copy or load [`integrations/pi/jev-verifier.ts`](./integrations/pi/jev-verifier.ts) inside Pi to expose the `jev_verify` tool and `/jev-check <claim>` slash command with automatic model fallback (`~typesafe/jev-latest` -> `typesafe/jev-1.14` -> `typesafe/jev-1.13` -> `opencode/jev-1.13-free`).

```json
"decision": {
  "mode": "pi",
  "model": "~typesafe/jev-latest",
  "strict": false
}
```

```bash
crealoop draft --workspace . --lane yt-en \
  --hook "Benchmarking 4 local models" --title "4 Local Models Benchmarked" \
  --opening "We ran 4 local models on the same prompt" \
  --hypothesis "Builders engage with reproducible latency charts" \
  --p10 200 --p50 600 --p90 1500 --kill "views < 150" \
  --thumbnail ./thumb.png
```

### 한국어 (Korean)

`crealoop`는 1단계 결정론적 QA 게이트(`G-DEMAND`, `G-ANTI`, `G-HOOK`) 통과 후 OpenRouter Jev(`~typesafe/jev-latest`, `POST /systemone`) 기반의 2단계 의미론적 판별 레이어를 선택적으로 연동할 수 있습니다:

- **2단계 단락(Short-Circuit)**: 1단계 결정론적 게이트에서 이미 `FAIL`이 발생하거나 `decision.mode`가 `"none"`이면 API를 **0회** 호출합니다.
- **단일 배치 초안 판정**: 잠긴 안티패턴(`ap_<index>`), `--thumbnail <path>` 이미지(PNG/JPEG/WebP, `state-image-urls`)를 포함한 `hook_aligned`, `demand_grounded`를 1회 요청으로 묶어 3구간 임계값(`PASS` / `WARN` / `FAIL`)으로 평가합니다.
- **안전한 폴백 및 `--strict-judge`**: 판별 모델이 일시적으로 불가하거나 오류가 나면 기본적으로 1단계 결과 + `WARN`으로 폴백하며, `--strict-judge`(또는 `decision.strict: true`) 지정 시에만 차단(`FAIL`)합니다.
- **회고 교차 검증 및 캘리브레이션 기록**: `crealoop review`에서 LLM 회고 결과의 `bottleneck`과 `E2`/`E3` 규칙 제안을 교차 검증해 근거가 부족한 규칙(`p < 0.45`)은 메모리 승격 전 `E1`으로 자동 하향 조정하고 `calibration/decisions.jsonl`에 확률을 누적 기록합니다.
- **인증 모드 (`openrouter` | `pi`)**: `OPENROUTER_API_KEY`/`credentials.json`을 직접 쓰거나 `mode: "pi"`로 `pi auth print-api-key --provider openrouter`(`shell: false`, 디스크 미저장 메모리 캐시)를 재사용합니다.
- **재사용 가능한 Pi 확장**: [`integrations/pi/jev-verifier.ts`](./integrations/pi/jev-verifier.ts)를 Pi에 연결하면 `jev_verify` 도구와 `/jev-check <claim>` 슬래시 명령(`~typesafe/jev-latest` → `typesafe/jev-1.14` → `typesafe/jev-1.13` → `opencode/jev-1.13-free` 순차 폴백)을 바로 사용할 수 있습니다.

---

## OS Automation (`crealoop schedule`)

```bash
# Preview or install OS-native schedules (systemd on Linux, launchd on macOS, schtasks on Windows)
crealoop schedule install --workspace . --dry-run
crealoop schedule install --workspace .

# Check status or run foreground watch loop
crealoop schedule status --workspace .
crealoop schedule watch --workspace .
```

---

## Security & Privacy Boundaries

1. **Prompt Redaction (`redactText`)**: Every `CliLlmAdapter`, `ApiLlmAdapter`, `--dry-run-prompt`, and `--export-prompt` pass scrubs API keys (`sk-`, `AIza`, `ya29.`, `ghp_`), `Bearer` tokens, email addresses, phone numbers, and POSIX/Windows user home paths before any data leaves `crealoop`.
2. **Separated `0600` Credentials**: Tokens and API keys are stored exclusively in `credentials.json` with POSIX `0600` permissions (never in `config.json`), and support `env:VAR_NAME` references.
3. **Automatic `.gitignore` Protection**: `crealoop init` inside a Git repository appends `credentials.json`, `.crealoop/credentials.json`, and `browser-profile/` to `.gitignore`.
4. **Atomic State Lock & Rollback**: State mutations acquire an atomic lock (`linkSync`), validate YAML/JSONL invariants via `stateCheck()`, snapshot files before `review`, and automatically roll back on invalid LLM output.
5. **Kill-Switch & Diagnostics**: Creating the `paused` file in the crealoop root pauses scheduled collection/reviews cleanly; `crealoop doctor` audits permissions, state integrity, and adapter readiness.

---

## License

[MIT](./LICENSE)
